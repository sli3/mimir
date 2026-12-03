import { useEffect, useRef, useState } from 'react'
import { PREDICTION_HORIZON_SEC } from '../utils/pathPrediction.js'

/**
 * Glass cockpit reasoning column with a manual Analyse path with LLM button.
 * Request states and selection/unmount guards belong to this component.
 *
 * This component owns ALL request state for the manual LLM trajectory
 * analysis. It is only ever mounted by PathPredictionPanel in State 3
 * (a selected aircraft with 2+ trail fixes). The trigger is available in
 * idle, error and expired result states, and disabled while loading.
 *
 * Four states:
 *   1. idle    — button enabled, inviting the click.
 *   2. loading — button disabled with a two-stage message: "ANALYSING…"
 *      for the first 10 s, then "ANALYSING — SERVER BUSY…" past 10 s.
 *   3. result  — verdict headline, confidence word (colour-coded), notes.
 *      After PREDICTION_HORIZON_SEC, retain a dimmed, expired result and
 *      offer the button again.
 *   4. error   — a user-facing message, mapped from the
 *      structured cause the fetch wrapper attaches (see ERROR_MESSAGES).
 *      The button allows an immediate retry, clearing the error on click.
 *
 * Lifecycle guards (the sharp edges of this state machine):
 *   a. Reset to idle during render whenever the selected ICAO changes,
 *      before a stale verdict for aircraft A can display against aircraft B.
 *   b. Every fetch carries an AbortController; the in-flight request is
 *      aborted when the ICAO changes or the component unmounts.
 *   c. A late response (resolving after the ICAO changed) is dropped:
 *      the request's captured ICAO is compared against a ref updated in
 *      an effect before the selection-change abort effect.
 *   d. No setState after unmount: a mounted ref is checked before every
 *      state transition in the async continuation and expiry timeout.
 *      The expiry timeout is cleared when leaving its result or unmounting.
 *
 * Passive receive display only — the endpoint performs inference over
 * already-received ADS-B data; no TX capability of any kind.
 *
 * @param {string} icao - Selected aircraft ICAO address (6 hex chars)
 * @param {string|null} callsign - Last known callsign, or null
 * @param {string|null} squawk - Transponder code, or null. Squawk has been
 *   live since Phase 54: DF5 surveillance replies are decoded and surfaced
 *   through AdsbDecoder and AdsbFieldTracker in dashboard/adsb_field_tracker.py. Null
 *   means this aircraft is not currently sending a DF5 identity reply, not
 *   that the field is unpopulated.
 * @param {number|null} altitude_ft
 * @param {number|null} track
 * @param {number|null} groundspeed
 * @param {number|null} vertical_rate
 * @param {number} bearing_deg - Current bearing from receiver (degrees)
 * @param {number} range_nm - Current range from receiver (nautical miles)
 * @param {{thetaDegPerSec: number, deltaRNmPerSec: number}|null} vector -
 *   derivePredictionVector() result (non-null in State 3)
 * @param {{bearing_deg: number, range_nm: number}|null} projected -
 *   predictPosition() result (non-null in State 3)
 * @param {number} trailLength - Number of trail fixes the vector was
 *   derived from
 * @param {Function} [onResult] - Receive the guarded click-time path and
 *   clamped confidence and shared result receivedAt on each success, or
 *   null on each request failure, including a failed retry
 */

// Milliseconds before the loading message escalates to the "server busy"
// variant. Matches the two-stage copy defined in the Phase 53 spec.
const BUSY_MESSAGE_DELAY_MS = 10000

const LOADING_MESSAGE = 'ANALYSING…'
const LOADING_BUSY_MESSAGE = 'ANALYSING — SERVER BUSY…'

// User-facing error text keyed on the structured cause attached by
// postReasonRequest (or forwarded from the server's unavailable payload).
// Anything unrecognised falls through to the generic message.
// "rejected" (Phase 55) covers HTTP 400 validation rejections - see the
// comment at the !res.ok branch in postReasonRequest for why a 400 must
// not be disguised as a connectivity failure. The copy is terse with no
// trailing full stop, matching the existing entries.
const ERROR_MESSAGES = {
  timeout: 'LLM timed out — server busy, retry shortly',
  network: 'LLM unreachable',
  parse: 'Response unreadable',
  rejected: 'Invalid request — payload rejected',
}
const ERROR_MESSAGE_GENERIC = 'LLM unavailable'

// Shared initial and selection-reset state for the request lifecycle.
const IDLE_STATE = { status: 'idle' }

/**
 * POST the reasoning request. Isolates all network logic from the React
 * state machine: resolves with the parsed body on success, or rejects
 * with an Error carrying a `.cause` field of "timeout" | "network" |
 * "parse" | "rejected" (400 validation rejection, Phase 55). An
 * AbortError from the caller's own controller propagates
 * unchanged so the effect can recognise and ignore it.
 *
 * The server never 500s on LLM failure — it returns 200 with
 * status:"unavailable" and a cause — so a structured failure body is
 * translated into the same thrown-Error shape as a transport failure.
 */
async function postReasonRequest({ payload, signal }) {
  let res
  try {
    res = await fetch('/api/radar/reason', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    // fetch only rejects on transport failure — no connection, DNS, etc.
    const wrapped = new Error('LLM request failed at transport level')
    wrapped.cause = 'network'
    throw wrapped
  }

  let body
  try {
    body = await res.json()
  } catch (err) {
    // Re-throw AbortError from the body read — the first catch handles
    // aborts during the fetch() call itself; this one catches aborts that
    // fire while reading the stream. Making the docstring exactly true.
    if (err?.name === 'AbortError') throw err
    const wrapped = new Error('LLM response was not valid JSON')
    wrapped.cause = 'parse'
    throw wrapped
  }

  if (!res.ok) {
    // 400 is a validation rejection: the panel sent a payload the server
    // could not accept. This is now an operator-visible condition
    // (since Phase 55 widened the theta bound, a 400 is no longer
    // only a Mimir-side programming error) and must not be disguised
    // as a connectivity failure.
    //
    // Every other non-200 status (500, 502, 503, ...) is still a
    // network-class error: the request reached the server but the
    // server did not produce a usable answer.
    const cause = res.status === 400 ? 'rejected' : 'network'
    const wrapped = new Error(body?.error || 'Request rejected by server')
    wrapped.cause = cause
    throw wrapped
  }

  if (body?.status !== 'ok') {
    const serverCause = body?.cause
    const wrapped = new Error(body?.notes || 'LLM unavailable')
    // Forward the server's cause when it is one the UI distinguishes;
    // "http"/"unknown"/missing all collapse to "network" (unreachable-ish).
    wrapped.cause =
      serverCause === 'timeout' || serverCause === 'parse'
        ? serverCause
        : 'network'
    throw wrapped
  }

  return body
}

export default function LlmReasoningPanel({
  icao,
  callsign = null,
  squawk = null,
  altitude_ft = null,
  track = null,
  groundspeed = null,
  vertical_rate = null,
  bearing_deg,
  range_nm,
  vector = null,
  projected = null,
  trailLength = 0,
  onResult = undefined,
}) {
  const [state, setState] = useState(IDLE_STATE)
  const [loadingMessage, setLoadingMessage] = useState(LOADING_MESSAGE)
  const [prevIcao, setPrevIcao] = useState(icao)

  // Guard (a): reset before committing a changed selection, never on mount.
  if (prevIcao !== icao) {
    setPrevIcao(icao)
    setState(IDLE_STATE)
  }

  // Guard (d): no setState after unmount. Flipped false by the unmount
  // cleanup below and checked before async and expiry state transitions.
  const mountedRef = useRef(true)
  // Guard (b): the in-flight request's controller, so a new selection or
  // an unmount can abort it.
  const abortRef = useRef(null)
  // Guard (c): mirror the committed selection before the abort effect so
  // async continuations can compare it with their request's captured ICAO.
  const icaoRef = useRef(icao)
  useEffect(() => {
    icaoRef.current = icao
  }, [icao])

  // Unmount: mark unmounted and abort any in-flight request.
  useEffect(() => {
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  // Guard (b): abort and release the previous selection's controller.
  // The render-time adjustment above handles the idle reset; this effect
  // also runs on mount, when there is no in-flight request to abort.
  useEffect(() => {
    abortRef.current?.abort()
    abortRef.current = null
  }, [icao])

  // Two-stage loading message: escalate the copy after
  // BUSY_MESSAGE_DELAY_MS so an operator waiting on a loaded 4B model
  // can tell "thinking" apart from "stuck". The timeout is cleared on
  // unmount and on any transition out of the loading state.
  useEffect(() => {
    if (state.status !== 'loading') return undefined
    const timer = setTimeout(() => {
      if (mountedRef.current) setLoadingMessage(LOADING_BUSY_MESSAGE)
    }, BUSY_MESSAGE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [state.status])

  // Expiry follows the parent's path lifetime, measured from the shared result time.
  useEffect(() => {
    if (state.status !== 'result') return undefined
    const resultTime = state.receivedAt
    const remainingMs = Math.max(0, resultTime + PREDICTION_HORIZON_SEC * 1000 - Date.now())
    const timer = setTimeout(() => {
      if (!mountedRef.current) return
      setState((prev) => prev.status === 'result' && prev.receivedAt === resultTime
        ? { ...prev, expired: true }
        : prev)
    }, remainingMs)
    return () => clearTimeout(timer)
  }, [state.status, state.receivedAt])

  // Analyse or retry a click-time snapshot, replacing prior result/error state.
  // Notify the parent only while selection and lifecycle guards pass.
  const handleClick = () => {
    const controller = new AbortController()
    abortRef.current = controller
    // Capture the selection this request belongs to — the late-response
    // guard compares it against icaoRef.current when the fetch resolves.
    const requestIcao = icao

    // The payload mirrors the endpoint's validated schema exactly:
    // snake_case keys, nulls (not undefined) for absent per-frame fields,
    // and defensive fallbacks for vector/projected even though State 3
    // guarantees both are non-null.
    const payload = {
      icao,
      callsign: callsign ?? null,
      squawk: squawk ?? null,
      altitude_ft: altitude_ft ?? null,
      track: track ?? null,
      groundspeed: groundspeed ?? null,
      vertical_rate: vertical_rate ?? null,
      bearing_deg,
      range_nm,
      theta_deg_per_sec: vector?.thetaDegPerSec ?? 0,
      delta_r_nm_per_sec: vector?.deltaRNmPerSec ?? 0,
      projected_bearing_deg: projected?.bearing_deg ?? bearing_deg,
      projected_range_nm: projected?.range_nm ?? range_nm,
      trail_length: trailLength ?? 0,
    }

    setLoadingMessage(LOADING_MESSAGE)
    setState({ status: 'loading' })

    postReasonRequest({ payload, signal: controller.signal })
      .then((body) => {
        // Guards (c) + (d): drop a response that arrives after unmount,
        // after abort, or after the operator changed selection.
        if (!mountedRef.current || controller.signal.aborted) return
        if (requestIcao !== icaoRef.current) return
        // Defensive clamp: the server already clamps confidence to the
        // allowed set, but never let an unexpected value reach a CSS
        // class name.
        const confidence = ['high', 'medium', 'low'].includes(body.confidence)
          ? body.confidence
          : 'low'
        const receivedAt = Date.now()
        onResult?.({
          icao: requestIcao,
          confidence,
          origin: { bearing_deg: payload.bearing_deg, range_nm: payload.range_nm },
          projected: {
            bearing_deg: payload.projected_bearing_deg,
            range_nm: payload.projected_range_nm,
          },
          receivedAt,
        })
        setState({
          status: 'result',
          receivedAt,
          expired: false,
          verdict: String(body.verdict ?? ''),
          confidence,
          notes: String(body.notes ?? ''),
        })
      })
      .catch((err) => {
        // Our own abort is a normal lifecycle event, not an error.
        if (err?.name === 'AbortError') return
        if (!mountedRef.current || controller.signal.aborted) return
        if (requestIcao !== icaoRef.current) return
        onResult?.(null)
        setState({
          status: 'error',
          message: ERROR_MESSAGES[err?.cause] ?? ERROR_MESSAGE_GENERIC,
        })
      })
  }

  return (
    <div className="radar-prediction-llm" data-testid="radar-prediction-llm">
      {(state.status === 'idle' || state.status === 'error'
        || (state.status === 'result' && state.expired)) && (
        <div className="radar-prediction-llm-idle">
          <button
            type="button"
            className="gc-button radar-prediction-llm-idle-button"
            onClick={handleClick}
          >
            Analyse path with LLM
          </button>
        </div>
      )}
      {state.status === 'loading' && (
        <div className="radar-prediction-llm-loading">
          <button
            type="button"
            className="gc-button radar-prediction-llm-idle-button"
            disabled
          >
            Analyse path with LLM
          </button>
          <span className="radar-prediction-llm-loading-message">
            {loadingMessage}
          </span>
        </div>
      )}
      {state.status === 'result' && (
        <div className={`radar-prediction-llm-result${state.expired ? ' radar-prediction-llm-result-expired' : ''}`}>
          {state.expired && <span className="radar-prediction-llm-expired-label">Expired</span>}
          <div className="radar-prediction-llm-verdict">{state.verdict}</div>
          <div
            className={`radar-prediction-llm-confidence radar-prediction-llm-confidence-${state.confidence}`}
          >
            {state.confidence.toUpperCase()} CONFIDENCE
          </div>
          <div className="radar-prediction-llm-notes">{state.notes}</div>
        </div>
      )}
      {state.status === 'error' && (
        <div className="radar-prediction-llm-error">{state.message}</div>
      )}
    </div>
  )
}
