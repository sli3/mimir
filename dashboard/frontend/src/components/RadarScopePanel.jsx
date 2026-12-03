import { Fragment, useMemo, useRef } from 'react'
import { projectToScope, isWithinRange, isValidContact, isAdsbFrequency } from './radar/projection.js'
import { PREDICTION_HORIZON_SEC, derivePredictionVector, predictPosition } from '../utils/pathPrediction.js'
import { formatDeltaR } from '../utils/aircraftFormat.js'

// The timestamp arriving from the backend is an ISO 8601 string (see server.py:666),
// and the trail buffer does arithmetic on it, so it must be coerced to numeric ms
// at the point of use. See parseFrameTs.js for the full rationale.
import { parseFrameTs } from '../utils/parseFrameTs.js'

// Nearby contact labels can overlap; the selected contact uses its existing
// prediction box instead of a second plain label.

const SCOPE_CX = 190
const SCOPE_CY = 162.5
const SCOPE_MAX_R = 150

// The trail cap also supplies RadarPage's metadata.
// TRAIL_STALE_MS mirrors useSocket.js's adsbAircraft cutoff (useSocket.js:193) and the backend's AIRCRAFT_EXPIRY_SEC — both
// are meant to represent "how long before we consider an aircraft's last
// known position too old to trust", but are currently three independent
// hardcoded literals with no shared source. Documented pre-existing
// pattern; not something Phase 50 fixes.
export const TRAIL_MAX_POINTS = 8
const TRAIL_STALE_MS = 90000
// With roughly 1 s fixes, settled points are roughly 4 to 5 s apart:
// overwriting retains the last fix before the threshold. Eight points then
// cover roughly 28 to 35 s while the newest point stays current.
const TRAIL_MIN_INTERVAL_MS = 5000

// Ignore small horizontal direction changes when placing the selected box.
const BOX_SIDE_SWITCH_THRESHOLD = 3 // SVG viewBox units.

// Round to 2 decimal places so no float noise (e.g. 162.49999999999999)
// ever reaches an SVG attribute.
const r2 = (n) => Number(n.toFixed(2))

/** Format rounded hundreds of feet with a leading minus, except at zero. */
function formatContactAltitude(altitudeFt) {
  if (!Number.isFinite(altitudeFt)) return '—'
  const hundreds = Math.round(altitudeFt / 100)
  return `${hundreds < 0 ? '-' : ''}${String(Math.abs(hundreds)).padStart(3, '0')}`
}

/**
 * Glass cockpit SVG polar plot of decoded ADS-B aircraft. Finite tracks
 * use clockwise arrows from north; absent tracks retain dot markers.
 * Two-line labels show identity, altitude in hundreds of feet, vertical
 * direction and speed. Negative altitudes keep a leading minus sign unless
 * rounded to zero. Passive receive display only.
 *
 * Rendering boundary: projection.js produces renderer-agnostic scope
 * coordinates; this component maps them straight onto SVG primitives
 * inside a fixed 380x325 viewBox. preserveAspectRatio scales the scope
 * to whatever size the panel body ends up, so no runtime measurement,
 * ResizeObserver, or font metric is involved. CSS enlarges contact, ring
 * and compass labels on narrow screens.
 *
 * Header: RadarPage owns the page-level header (title, contact count,
 * range readout) exclusively. This panel renders scope content only —
 * see TD-49-6 / Phase 50 header-dedup fix.
 *
 * Trail and passthrough: Each aircraft maintains a breadcrumb trail of
 * up to 8 historical positions (TRAIL_MAX_POINTS). Merged records retain
 * positionTimestamp across position-less frames, so only fresh positions
 * update the trail and restart the ping ring. Rapid fixes overwrite the newest
 * point until it is time to settle another point, keeping the current position
 * in history. Positions older than 90 seconds relative to the latest frame
 * are hidden without clearing history. Raw
 * records with invalid positions can pass through from recent stored history
 * without extending the trail or drawing a ping.
 * The deliberate shared trail Map is updated in the contacts memo and read
 * when rendering predictions, with local react-hooks/refs exemptions.
 * The memo also depends on the stable shared or local trail ref.
 * Selected box sides persist through small direction changes and missing
 * vectors until deselection or removal. Decorations ignore pointer events
 * so only contact markers and plain labels activate pointer selection.
 * Prediction direction uses aircraft track/groundspeed when available,
 * falling back to polar trail rates. The θ/Δr readouts always use trail rates.
 *
 * @param {Object} adsbAircraft - Map of ICAO address -> aircraft state
 * @param {number|null} focusedFreq - Currently tuned frequency in Hz
 * @param {number} maxRangeNm - Maximum displayed range, in nautical miles
 * @param {string|null} selectedIcao - ICAO of the currently selected
 *   aircraft; its blip gets an amber highlight ring (Phase 51)
 * @param {Function} [onSelectAircraft] - Called with the icao string
 *   when a blip is clicked or activated with Enter or Space
 */
export default function RadarScopePanel({
  adsbAircraft = {},
  focusedFreq,
  maxRangeNm = 40,
  selectedIcao = null,
  onSelectAircraft,
  trailsRef: trailsRefProp = null,   // Optional shared history owned by RadarPage.
}) {
  const isAdsbFreq = isAdsbFrequency(focusedFreq)

  // Per-ICAO trail history: icao -> [{ bearing_deg, range_nm, ts }, ...],
  // oldest first, capped at TRAIL_MAX_POINTS; ts is the position timestamp,
  // not the latest position-less frame's timestamp. A ref, not state, because
  // trail mutation is a side effect of processing adsbAircraft and must
  // not itself trigger an extra re-render.
  // Phase 52: trailsRef is normally owned by RadarPage so the new
  // PathPredictionPanel can read the same history. The own-ref fallback
  // keeps standalone mounting (e.g. existing tests) working without
  // violating the rules of hooks: useRef is called unconditionally
  // every render, the ?? pick is just at the read site.
  const ownTrailsRef = useRef(new Map())
  const trailsRef = trailsRefProp ?? ownTrailsRef

  // Per-selection placement memory; idempotent writes do not trigger renders.
  const boxSidesRef = useRef(new Map())

  // Four rings share the configured range; the centre ring and dot mark
  // the receiver. Compass and lower-left range labels use theme fonts
  // and responsive classes for narrow screens.
  const chrome = useMemo(() => {
    const rings = []
    for (let i = 1; i <= 4; i++) {
      const outer = i === 4
      rings.push(
        <circle
          key={`ring-${i}`}
          data-testid="radar-range-ring"
          cx={SCOPE_CX}
          cy={SCOPE_CY}
          r={r2(SCOPE_MAX_R * i / 4)}
          stroke={outer ? 'var(--line-strong)' : 'var(--line)'}
          fill="none"
          strokeWidth={outer ? 1 : 0.6}
        />
      )
      // CSS enlarges range labels on narrow screens through this class.
      rings.push(
        <text
          key={`ring-label-${i}`}
          className="radar-ring-label"
          x={r2(SCOPE_CX - SCOPE_MAX_R * i / 4 * 0.34)}
          y={r2(SCOPE_CY + SCOPE_MAX_R * i / 4 * 0.94)}
          textAnchor="end"
          fontFamily="var(--font-mono)"
          fontSize={6}
          fill="var(--text-dim)"
        >
          {`${maxRangeNm * i / 4} NM`}
        </text>
      )
    }
    const spokes = []
    for (let s = 0; s < 12; s++) {
      const deg = s * 30
      const t = deg * Math.PI / 180
      const cardinal = deg % 90 === 0
      spokes.push(
        <line
          key={`spoke-${deg}`}
          x1={SCOPE_CX}
          y1={SCOPE_CY}
          x2={r2(SCOPE_CX + Math.sin(t) * SCOPE_MAX_R)}
          y2={r2(SCOPE_CY - Math.cos(t) * SCOPE_MAX_R)}
          stroke="var(--line)"
          strokeWidth={cardinal ? 0.7 : 0.4}
          opacity={cardinal ? 0.6 : 0.2}
        />
      )
    }
    return (
      <g data-testid="radar-chrome">
        {rings}
        {spokes}
        <circle cx={SCOPE_CX} cy={SCOPE_CY} r={3.2} stroke="var(--text-dim)" strokeWidth={0.6} fill="none" />
        <circle cx={SCOPE_CX} cy={SCOPE_CY} r={1.1} fill="var(--text)" />
        {/* CSS enlarges all four compass labels on narrow screens. */}
        <text className="radar-compass-label" x={SCOPE_CX} y={SCOPE_CY - SCOPE_MAX_R - 4} textAnchor="middle" fontFamily="var(--font-sans)" fontSize={7} fill="var(--accent)">N</text>
        <text className="radar-compass-label" x={SCOPE_CX + SCOPE_MAX_R + 8} y={SCOPE_CY + 3} textAnchor="middle" fontFamily="var(--font-sans)" fontSize={7} fill="var(--text-dim)">E</text>
        <text className="radar-compass-label" x={SCOPE_CX} y={SCOPE_CY + SCOPE_MAX_R + 11} textAnchor="middle" fontFamily="var(--font-sans)" fontSize={7} fill="var(--text-dim)">S</text>
        <text className="radar-compass-label" x={SCOPE_CX - SCOPE_MAX_R - 8} y={SCOPE_CY + 3} textAnchor="middle" fontFamily="var(--font-sans)" fontSize={7} fill="var(--text-dim)">W</text>
      </g>
    )
  }, [maxRangeNm])

  // Filter, project, and trail-track aircraft. Guard BEFORE projecting so
  // no NaN coordinate can reach the SVG.
  //
  // Trail update/prune runs in this same useMemo (not a separate
  // useEffect) so the trail mutation happens in the same tick as the
  // render it feeds. A useEffect would run one render behind, showing
  // stale trail points on the first render after adsbAircraft changes.
  // This is a deliberate departure from normal React purity conventions —
  // flagged explicitly so a code reviewer doesn't read it as an
  // accidental anti-pattern.
  /* eslint-disable react-hooks/refs -- Deliberate ref Maps: update shared trails and idempotent box placement before rendering. */
  // Prune on every render, including selection-only changes that skip the memo.
  for (const icao of boxSidesRef.current.keys()) {
    if (icao !== selectedIcao || !Object.hasOwn(adsbAircraft, icao)) {
      boxSidesRef.current.delete(icao)
    }
  }
  const contacts = useMemo(() => {
    const trails = trailsRef.current
    const liveIcaos = new Set(Object.keys(adsbAircraft))

    // Drop trail history for any ICAO no longer present at all.
    for (const icao of trails.keys()) {
      if (!liveIcaos.has(icao)) trails.delete(icao)
    }

    const result = []
    for (const ac of Object.values(adsbAircraft)) {
      if (!isValidContact(ac, maxRangeNm)) {
        // Raw or invalid-position records can reuse recent trail history.
        // Normal merged position-less frames retain valid bearing/range and
        // use the positionTimestamp guard below instead. Passthrough leaves
        // history untouched and supplies no ping timestamp. The newest stored
        // point is the latest position even when rapid fixes overwrite it.
        const history = trails.get(ac.icao)
        if (!history || history.length === 0) continue
        const last = history[history.length - 1]
        const ts = parseFrameTs(ac.timestamp)
        if (ts - last.ts > TRAIL_STALE_MS) continue
        const pos = projectToScope(
          last.bearing_deg, last.range_nm, maxRangeNm,
          SCOPE_CX, SCOPE_CY, SCOPE_MAX_R,
        )
        // Same trail projection as the valid path, over the existing
        // history, so the trail still renders behind the stale blip.
        const trailPoints = history
          .slice(0, -1)
          .filter((pt) => isWithinRange(pt.range_nm, maxRangeNm))
          .map((pt) => {
            const p = projectToScope(pt.bearing_deg, pt.range_nm, maxRangeNm, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
            return { x: r2(p.x), y: r2(p.y) }
          })
        result.push({
          ...ac,
          // Render from last-known position, not this frame's bad data.
          // Callsign still comes from the current frame (may fall back
          // to ICAO); the close/far blip radius uses the last-stored
          // range_nm — cosmetic only, both accepted by the Phase 50
          // fix-pass plan review.
          bearing_deg: last.bearing_deg,
          range_nm: last.range_nm,
          x: r2(pos.x),
          y: r2(pos.y),
          trailPoints,
        })
        continue
      }

      // Hide retained positions once too old for the latest frame, before
      // any trail mutation or ping. Raw records fall back to frame time.
      const ts = parseFrameTs(ac.positionTimestamp ?? ac.timestamp)
      if (parseFrameTs(ac.timestamp) - ts > TRAIL_STALE_MS) continue

      const pos = projectToScope(
        ac.bearing_deg, ac.range_nm, maxRangeNm,
        SCOPE_CX, SCOPE_CY, SCOPE_MAX_R,
      )

      // Trail bookkeeping uses position time so merged position-less frames
      // neither duplicate fixes nor restart pings. Rapid fixes replace the
      // newest point until spaced from the second-newest by the threshold.
      // A long gap resets history; invalid raw records pass through above.
      let history = trails.get(ac.icao)
      if (!history) {
        history = []
        trails.set(ac.icao, history)
      }
      const last = history[history.length - 1]
      if (last && ts - last.ts > TRAIL_STALE_MS) {
        // Gap too large to imply continuous motion — start fresh
        // rather than drawing a straight line across dead time.
        history.length = 0
      }
      if (!last || last.ts !== ts) {
        const point = { bearing_deg: ac.bearing_deg, range_nm: ac.range_nm, ts }
        if (history.length >= 2
          && ts - history[history.length - 2].ts < TRAIL_MIN_INTERVAL_MS) {
          history[history.length - 1] = point
        } else {
          history.push(point)
        }
        if (history.length > TRAIL_MAX_POINTS) history.shift()
      }

      // Trail points, projected, excluding the current position
      // (which renders separately as the main blip). Only render
      // points that are still within the currently displayed range —
      // storage above is not range-limited, only rendering is.
      // `history` above is guaranteed non-null at this point.
      const trailPoints = history
        .slice(0, -1)
        .filter((pt) => isWithinRange(pt.range_nm, maxRangeNm))
        .map((pt) => {
          const p = projectToScope(pt.bearing_deg, pt.range_nm, maxRangeNm, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
          return { x: r2(p.x), y: r2(p.y) }
        })

      result.push({
        ...ac, x: r2(pos.x), y: r2(pos.y), trailPoints,
        pingTs: history[history.length - 1].ts,
      })
    }
    return result
  }, [adsbAircraft, maxRangeNm, trailsRef])
  /* eslint-enable react-hooks/refs */

  return (
    <div className="radar-scope-panel">
      {!isAdsbFreq ? (
        <div className="radar-scope-not-tuned">
          Not tuned to ADS-B frequency
        </div>
      ) : (
        <div className="radar-scope-plot">
          <svg
            width="100%"
            height="100%"
            viewBox="0 0 380 325"
            preserveAspectRatio="xMidYMid meet"
          >
            <defs>
              <filter id="mimir-radar-glow" x="-80%" y="-80%" width="260%" height="260%">
                <feGaussianBlur stdDeviation="2.4" result="blur"/>
                <feMerge>
                  <feMergeNode in="blur"/>
                  <feMergeNode in="SourceGraphic"/>
                </feMerge>
              </filter>
            </defs>
            {chrome}
            {/* eslint-disable react-hooks/refs -- Deliberate ref Maps: read shared trails and remember idempotent box placement. */}
            {contacts.map((ac) => {
              const showTrail = ac.trailPoints.length > 0
              const n = ac.trailPoints.length
              // The group handles marker/label clicks and keyboard activation;
              // trails and selected decorations ignore pointer events to avoid toggles.
              return (
                <Fragment key={ac.icao}>
                  {/* Keep the ping behind the marker group; fresh fixes remount it. */}
                  {Number.isFinite(ac.pingTs) && (
                    <circle
                      key={`ping-${ac.icao}-${ac.pingTs}`}
                      data-testid="radar-blip-ping"
                      className="radar-blip-ping"
                      cx={r2(ac.x)}
                      cy={r2(ac.y)}
                      r={r2(4)}
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth={r2(1)}
                      pointerEvents="none"
                    />
                  )}
                <g
                  key={ac.icao}
                  data-testid="radar-blip"
                  data-icao={ac.icao}
                  role="button"
                  tabIndex={0}
                  aria-label={ac.callsign || ac.icao}
                  aria-pressed={ac.icao === selectedIcao}
                  onClick={() => onSelectAircraft?.(ac.icao)}
                  onKeyDown={(e) => {
                    // Ignore keys bubbling from descendants; Space must not scroll.
                    if (e.target !== e.currentTarget) return
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    if (e.key === ' ') e.preventDefault()
                    onSelectAircraft?.(ac.icao)
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  {showTrail && (
                    <>
                      {/* Historical positions ignore pointer events: they are not contacts. */}
                      <polyline
                        pointerEvents="none"
                        points={[...ac.trailPoints, { x: ac.x, y: ac.y }].map((p) => `${p.x},${p.y}`).join(' ')}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth={1.2}
                        opacity={0.4}
                      />
                      {ac.trailPoints.map((pt, i) => (
                        <circle
                          key={`trail-${ac.icao}-${i}`}
                          pointerEvents="none"
                          cx={pt.x}
                          cy={pt.y}
                          r={r2(1.4 + (i / n) * 1.2)}
                          fill="var(--accent)"
                          opacity={r2(0.15 + (i / n) * 0.55)}
                        />
                      ))}
                    </>
                  )}
                  {/* Projected ghost line for the selected aircraft only.
                      Uses aircraft track/groundspeed where available, otherwise
                      polar rates derived from oldest/newest trail points,
                      fading toward the projected end. No prediction renders if <2 trail
                      points exist yet (normal startup state, not an error). Rendered
                      before the main blip so the cyan blip and amber selection ring
                      still visually sit on top (consistent with existing z-order).
                      Prediction decorations ignore pointer events so clicking them
                      cannot bubble a selection toggle through the contact group. */}
                  {ac.icao === selectedIcao && (() => {
                    const history = trailsRef.current.get(ac.icao)
                    // ADV-02 (Phase 58-FIX): a trail can yield a truthy
                    // but non-finite vector (e.g. a NaN bearing_deg in an
                    // older fix produces thetaDegPerSec = NaN). Collapse
                    // any such vector to null so the box falls back to
                    // the ICAO-only path rather than rendering "θ NaN" on
                    // a live monitoring display.
                    const rawV = history && history.length >= 2
                      ? derivePredictionVector(history)
                      : null
                    const v = rawV
                      && Number.isFinite(rawV.thetaDegPerSec)
                      && Number.isFinite(rawV.deltaRNmPerSec)
                      ? rawV
                      : null
                    const proj = v
                      ? predictPosition(ac, v, PREDICTION_HORIZON_SEC)
                      : null
                    const label = ac.callsign || ac.icao
                    // Real direction vector, computed EARLY (moved up from
                    // its previous position after the box) because the box's
                    // side-placement now depends on it. `there` and `proj`
                    // are still needed for the dashed line's direction too —
                    // this is the SAME computation, just no longer
                    // duplicated or deferred.
                    //
                    // Clamp the projected range to the outer ring: an aircraft
                    // projecting beyond maxRangeNm still shows an indicator
                    // directed towards the ring edge. A fast-departing
                    // aircraft hitting the ring is genuinely informative, not
                    // noise (Phase 52 follow-up — originally this branch
                    // silently hid the line past maxRangeNm; the bearing is
                    // unaffected by the clamp, only the range component).
                    const clampedRangeNm = proj ? Math.min(proj.range_nm, maxRangeNm) : null
                    const here = projectToScope(ac.bearing_deg, ac.range_nm, maxRangeNm, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
                    const there = proj
                      ? projectToScope(proj.bearing_deg, clampedRangeNm, maxRangeNm, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
                      : null
                    const dx = there ? there.x - here.x : 0
                    const dy = there ? there.y - here.y : 0
                    // Place the box opposite the real horizontal screen direction,
                    // using track/groundspeed or the polar fallback. Remember its side
                    // through small sign changes near vertical motion; switch only
                    // beyond the threshold. Missing vectors retain the last side,
                    // defaulting left on a fresh selection. Repeated writes agree.
                    let boxOnLeft = boxSidesRef.current.get(ac.icao) ?? (!v || dx >= 0)
                    if (v && Math.abs(dx) > BOX_SIDE_SWITCH_THRESHOLD) boxOnLeft = dx >= 0
                    boxSidesRef.current.set(ac.icao, boxOnLeft)
                    // BOX_PAD_X: horizontal gap (px) between the rect's
                    // border and the text sitting inside it. Previously
                    // 0 — boxX (the text's own anchor coordinate) was
                    // reused as the rect's edge coordinate, so text sat
                    // flush against the border on the anchor side, with
                    // no inset (Phase 58-FIX-2, live-verified against
                    // Prin's screenshot).
                    const BOX_PAD_X = 6
                    const boxWidth = 86
                    // The rect's outer edge is unchanged from before —
                    // only the text is inset from it by BOX_PAD_X.
                    const rectEdgeX = r2(ac.x + (boxOnLeft ? -10 - boxWidth : 10))
                    const rectX = rectEdgeX
                    const boxX = r2(boxOnLeft ? rectEdgeX + boxWidth - BOX_PAD_X : rectEdgeX + BOX_PAD_X)
                    const textAnchor = boxOnLeft ? 'end' : 'start'
                    // Box top stays fixed relative to the blip. The per-line
                    // baselines are derived FROM rectY below so the box's
                    // vertical position is decoupled from the line spacing
                    // (the Phase 58-FIX padding correction increases the
                    // box height without shifting the box top).
                    const rectY = r2(ac.y - (v ? 25 : 13))
                    // Vector box is 43px tall (was 36) to give ~6px of
                    // internal padding top and bottom around the 3-line
                    // readout at 9px font. The extra 7px extends the box
                    // downward (the top stays at ac.y - 25); the box sits
                    // to the SIDE of the blip (>=10px gap), so the taller
                    // box does not collide with the blip or selection ring.
                    const boxHeight = v ? 43 : 14
                    const box = (
                      <g data-testid="radar-prediction-box" data-icao={ac.icao} pointerEvents="none">
                        <rect
                          x={rectX}
                          y={rectY}
                          width={boxWidth}
                          height={boxHeight}
                          fill="var(--surface-2)"
                          stroke="var(--warn)"
                          strokeWidth={0.6}
                          opacity={0.92}
                        />
                        <text
                          x={boxX}
                          y={r2(rectY + (v ? 15 : 10))}
                          textAnchor={textAnchor}
                          fontFamily="var(--font-sans)"
                          fontSize={9}
                          fill="var(--accent)"
                        >
                          {label}
                        </text>
                        {v && (
                          <>
                            <text
                              x={boxX}
                              y={r2(rectY + 26)}
                              textAnchor={textAnchor}
                              fontFamily="var(--font-mono)"
                              fontSize={9}
                              fill="var(--text)"
                            >
                              {`θ ${formatDeltaR(v.thetaDegPerSec)}`}
                            </text>
                            <text
                              x={boxX}
                              y={r2(rectY + 37)}
                              textAnchor={textAnchor}
                              fontFamily="var(--font-mono)"
                              fontSize={9}
                              fill="var(--text)"
                            >
                              {`Δr ${v.deltaRNmPerSec.toFixed(2)}nm/s`}
                            </text>
                          </>
                        )}
                      </g>
                    )
                    if (!proj) return box
                    // Direction indicator: a fixed-length on-screen line from a point
                    // offset 8 px from `here` (the blip centre) toward the same true
                    // projected direction (`here` -> `there`), from track/groundspeed
                    // when available or polar trail rates otherwise,
                    // with three evenly-spaced marker dots along it. The start offset keeps
                    // the near end of the line and dot1 clear of the blip's own selection
                    // ring (r=6). This is NOT a to-scale forecast of where the aircraft
                    // will physically be at any time horizon — it is a supplementary
                    // visual cue only, normalised to a constant on-screen length so
                    // the direction reads at a glance regardless of the true rate's
                    // magnitude. The dashed line shares the same start/end points as the
                    // dots (both end at dot3). The true 45 s clamped position (`there`)
                    // sets only the indicator's direction and is the line's end point
                    // only in the degenerate case described below; nothing draws a
                    // marker at it. The vector box shows the callsign or ICAO plus
                    // θ (bearing rate, °/s) and Δr (range rate, nm/s), not a position.
                    //
                    // Multiplier 0.22 (increased from the original 0.15 spec
                    // default): live-verified 2026-08-08 against real
                    // traffic (7C6DB4) that 0.15 with no ring offset put
                    // dot1 landing inside the blip's own selection ring
                    // (r=6, see radar-blip-highlight above), visually
                    // merging the near end of the indicator with the ring
                    // rather than reading as a separate directional cue.
                    // 33px on a 150px scope radius gives clearer separation
                    // between dot1/dot2/dot3 while still staying clear of
                    // the vector box (>= 10 px to the side of the blip), now
                    // that the box itself is placed using the real direction.
                    const trueLength = Math.sqrt(dx * dx + dy * dy)
                    const GHOST_LINE_LENGTH_PX = SCOPE_MAX_R * 0.22
                    // RING_CLEARANCE_PX: the indicator's start point is offset
                    // outward from `here` (the blip centre) by this distance,
                    // along the same direction, so the near end of the line
                    // and dot1 sit clear of the blip's own selection ring
                    // instead of overlapping it. 8px covers the ring's larger
                    // radius (6px, close-range case) plus a small margin so
                    // the line's dash pattern and dot1's own radius (1.8px)
                    // don't touch the ring either.
                    const RING_CLEARANCE_PX = 8
                    // Degenerate guard: a non-null vector can still produce a
                    // sub-pixel on-screen displacement (stationary/slow track or
                    // tiny fallback theta/deltaR). In that case render the line
                    // and box without dots, avoiding division by zero. The
                    // box's θ/Δr readouts remain trail-derived and may disagree
                    // with a stationary track projection. In the
                    // degenerate case the line falls back to `here` -> `there`
                    // (the clamped 45 s projection). The box shows the θ
                    // bearing and Δr range rates, not this projected point.
                    const indicator = trueLength >= 0.01 ? (() => {
                      const ux = dx / trueLength
                      const uy = dy / trueLength
                      // Indicator start: `here` pushed out past the selection
                      // ring, along the same projected direction, so
                      // the near end of the line and dot1 sit clear of the
                      // ring instead of overlapping it.
                      const startX = here.x + ux * RING_CLEARANCE_PX
                      const startY = here.y + uy * RING_CLEARANCE_PX
                      const fixedDx = ux * GHOST_LINE_LENGTH_PX
                      const fixedDy = uy * GHOST_LINE_LENGTH_PX
                      return {
                        start: { x: startX, y: startY },
                        dot1: { x: startX + fixedDx * (1 / 3), y: startY + fixedDy * (1 / 3) },
                        dot2: { x: startX + fixedDx * (2 / 3), y: startY + fixedDy * (2 / 3) },
                        dot3: { x: startX + fixedDx, y: startY + fixedDy },
                      }
                    })() : null
                    // Line endpoint: when the indicator renders
                    // (non-degenerate), the dashed line runs from the SAME
                    // ring-cleared start point to the SAME dot3 endpoint as
                    // the ghost dots — never a separate/different endpoint.
                    // Fixed 2026-08-08 (live traffic: 7C7772) after the line
                    // and dots previously used two different endpoints and
                    // visibly diverged. In the degenerate case (no
                    // indicator), the line falls back to `here` -> `there`,
                    // independently of the box's trail-derived θ/Δr readout.
                    const lineStart = indicator ? indicator.start : here
                    const lineEnd = indicator ? indicator.dot3 : there
                    const ghosts = indicator ? (
                      // Ghost dots render AFTER the line so they are not
                      // occluded by the dashed stroke. Size and opacity
                      // increase along the direction of travel (nearest
                      // dim/small, furthest bright/large). Colour matches
                      // the line (--warn). Every coordinate passes
                      // through r2() so no NaN or float noise can reach an
                      // SVG attribute.
                      <g data-testid="radar-prediction-ghosts" data-icao={ac.icao} pointerEvents="none">
                        <circle
                          data-testid="radar-prediction-ghost-dot"
                          data-position="1"
                          cx={r2(indicator.dot1.x)}
                          cy={r2(indicator.dot1.y)}
                          r={1.8}
                          fill="var(--warn)"
                          opacity={0.35}
                        />
                        <circle
                          data-testid="radar-prediction-ghost-dot"
                          data-position="2"
                          cx={r2(indicator.dot2.x)}
                          cy={r2(indicator.dot2.y)}
                          r={2.4}
                          fill="var(--warn)"
                          opacity={0.6}
                        />
                        <circle
                          data-testid="radar-prediction-ghost-dot"
                          data-position="3"
                          cx={r2(indicator.dot3.x)}
                          cy={r2(indicator.dot3.y)}
                          r={3.0}
                          fill="var(--warn)"
                          opacity={0.85}
                        />
                      </g>
                    ) : null
                    return (
                      <>
                        <g data-testid="radar-prediction-line" data-icao={ac.icao} pointerEvents="none">
                          <line
                            x1={r2(lineStart.x)}
                            y1={r2(lineStart.y)}
                            x2={r2(lineEnd.x)}
                            y2={r2(lineEnd.y)}
                            stroke="var(--warn)"
                            strokeWidth={1.2}
                            strokeDasharray="4 3"
                            opacity={0.7}
                          />
                        </g>
                        {ghosts}
                        {box}
                      </>
                    )
                  })()}

                  {/* SVG y increases downwards: an up-pointing arrow rotates
                      clockwise by track, matching the projected line's axes. */}
                  {Number.isFinite(ac.track) ? (
                    <polygon
                      data-testid="radar-contact-arrow"
                      points={`${ac.x},${r2(ac.y - 5)} ${r2(ac.x + 3)},${r2(ac.y + 4)} ${ac.x},${r2(ac.y + 2)} ${r2(ac.x - 3)},${r2(ac.y + 4)}`}
                      transform={`rotate(${ac.track} ${ac.x} ${ac.y})`}
                      fill="var(--accent)"
                    />
                  ) : (
                    <circle
                      data-testid="radar-contact-dot"
                      cx={ac.x}
                      cy={ac.y}
                      r={ac.range_nm < maxRangeNm * 0.25 ? 3.1 : 2.2}
                      fill="var(--accent)"
                      filter="url(#mimir-radar-glow)"
                    />
                  )}
                  {/* Draw the selection ring above the marker, ignoring pointer events. */}
                  {ac.icao === selectedIcao && (
                    <circle
                      data-testid="radar-blip-highlight"
                      pointerEvents="none"
                      cx={ac.x}
                      cy={ac.y}
                      r={ac.range_nm < maxRangeNm * 0.25 ? 6 : 5}
                      fill="none"
                      stroke="var(--warn)"
                      strokeWidth={1.2}
                    />
                  )}
                  {/* Contact labels: the font sizes below are viewBox units and
                      shrink with the scaled SVG, so RadarPage.css enlarges the
                      label and hides the readout line on narrow screens through
                      these class names to keep the callsign legible. */}
                  {ac.icao !== selectedIcao && (
                    <g>
                      <text
                        className="radar-contact-label"
                        x={r2(ac.x + 7)}
                        y={r2(ac.y - 1)}
                        fontFamily="var(--font-sans)"
                        fontSize={7.5}
                        fill="var(--text)"
                      >
                        {ac.callsign || ac.icao}
                      </text>
                      <text
                        className="radar-contact-readout"
                        data-testid="radar-contact-readout"
                        x={r2(ac.x + 7)}
                        y={r2(ac.y + 7)}
                        fontFamily="var(--font-mono)"
                        fontSize={7}
                        fill="var(--text-dim)"
                      >
                        {`${formatContactAltitude(ac.altitude_ft)}${Number.isFinite(ac.vertical_rate) && ac.vertical_rate !== 0 ? (ac.vertical_rate > 0 ? '↑' : '↓') : ''} ${Number.isFinite(ac.groundspeed) ? Math.round(ac.groundspeed) : '—'}`}
                      </text>
                    </g>
                  )}
                </g>
                </Fragment>
              )
            })}
            {/* eslint-enable react-hooks/refs */}
          </svg>
        </div>
      )}
    </div>
  )
}
