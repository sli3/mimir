import { useEffect, useState, useRef, useCallback } from 'react'
import { io } from 'socket.io-client'
import { mergeAircraftRecord } from '../utils/mergeAircraftRecord.js'
import { freqMatches } from '../utils/frequency.js'
import { BAND_GROUPS } from '../constants/bands.js'

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || 'http://localhost:5000'

export const ADSB_AIRCRAFT_CUTOFF_MS = 90000
export const ADSB_PRUNE_INTERVAL_MS = 5000

/** Accept plain snapshot objects, ignoring missing or malformed server values. */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Prune stale live aircraft, preserving the map reference when none expire. */
function pruneAdsbAircraft(aircraft, now) {
  const entries = Object.entries(aircraft)
  const retained = entries.filter(([, record]) => record.receivedAt > now - ADSB_AIRCRAFT_CUTOFF_MS)
  return retained.length === entries.length ? aircraft : Object.fromEntries(retained)
}

/** Initial state for the AI reasoning slot. Every field is null at startup
 *  and is populated from `scan_result` events by the LLM pipeline or the
 *  decoder-driven path (Phase 32). The new ``source`` field indicates which
 *  path produced the entry: ``"fingerprint"`` for LLM-classified scans or
 *  ``"decode"`` for confirmed ADS-B decodes.
 *  TODO(tech-debt TD-45-5): Burst-detection fields (burst_ratio_db,
 *  expected_noise_ratio_db, burst_excess_db, is_burst) are omitted here.
 *  This is benign because the AI Reasoning panel does not render the [PEAK]
 *  tag — only SignalHistoryLog does, and it reads directly from scanResults.
 *  @type {{ [key: string]: null }} */
const INITIAL_AI_REASONING = {
  freq_hz: null,
  signal_type: null,
  confidence: null,
  confidence_score: null,
  au_legal_status: null,
  reasoning: null,
  timestamp: null,
  source: null,
  peak_power_db: null,
  peak_bin_power_db: null,
  snr_db: null,
  bandwidth_hz: null,
  spectral_flatness: null,
  chroma_distance: null,
  signal_threshold_db: null,
  snr_margin_db: null,
  novel: null,
}

/**
 * Subscribe to the Mimir SocketIO event stream once per mount.
 * Prune stale live aircraft on messages and a timer, retaining aircraft history.
 * Adopt the scanner's active frequency locally when stats report that the
 * focused band is unsupported, without emitting another retune request.
 * Track global trigger armed flags from stats and capture-trigger acknowledgements.
 *
 * @param {Object} [options] - Hook options.
 * @param {boolean} [options.skipInitialRetune=false] - If true, do not emit
 *   `set_focus_frequency` on socket connect or adopt focus from stats.
 *   Used by read-only display pages
 *   (e.g. /radar) that should observe the stream without controlling the SDR.
 *   Fixed per caller for the lifetime of the mounted subscription.
 * @returns {Object} Socket state plus focus and capture-trigger controls;
 *   triggerArmed stays null until a valid server snapshot arrives.
 */
export function useSocket({ skipInitialRetune = false } = {}) {
  const [scanResults, setScanResults] = useState([])
  const [spectrumUpdates, setSpectrumUpdates] = useState([])
  const [systemStats, setSystemStats] = useState(null)
  const [triggerArmed, setTriggerArmed] = useState(null)
  const [focusedFreq, setFocusedFreq] = useState(98000000)
  const [isConnected, setIsConnected] = useState(false)
  const [aiReasoning, setAiReasoning] = useState(INITIAL_AI_REASONING)
  const [acarsMessages, setAcarsMessages] = useState([])
  const [aisMessages, setAisMessages] = useState([])
  const [adsbAircraft, setAdsbAircraft] = useState({})
  const [adsbAircraftHistory, setAdsbAircraftHistory] = useState([])
  const [adsbRawLog, setAdsbRawLog] = useState([])
  // acarsRawLog — ring buffer (max 50 entries) of ACARS raw decode text.
  // Each entry: { registration, raw, timestamp }. Populated from the
  // acars_message event's "raw" field. Rendered by AcarsMessagePanel's
  // RAW DECODE section. Wraps via slice(0, 50).
  const [acarsRawLog, setAcarsRawLog] = useState([])
  // aisRawLog — ring buffer (max 50 entries) of AIS raw NMEA sentences.
  // Each entry: { mmsi, raw, timestamp }. Populated from the ais_message
  // event's "raw" field. Rendered by AisVesselPanel's RAW DECODE section.
  // Wraps via slice(0, 50).
  const [aisRawLog, setAisRawLog] = useState([])
  const socketRef = useRef(null)
  const psdMapRef = useRef({})
  const focusedFreqRef = useRef(98000000)

  useEffect(() => {
    const socket = io(SOCKET_URL)
    socketRef.current = socket

    socket.on('connect', () => {
      setIsConnected(true)
      if (!skipInitialRetune && focusedFreqRef.current !== null) {
        socket.emit('set_focus_frequency', { freq_hz: focusedFreqRef.current })
      }
    })
    socket.on('disconnect', () => setIsConnected(false))

    socket.on('scan_result', (data) => {
      setScanResults((prev) => {
        const next = [{ ...data }, ...prev]
        return next.slice(0, 200)
      })
      if (freqMatches(data.center_freq_hz, focusedFreqRef.current)) {
        // TODO(tech-debt TD-45-5): Burst-detection fields are omitted from this
        // mapper. Benign because the AI Reasoning panel does not render [PEAK] —
        // SignalHistoryLog reads is_burst directly from scanResults instead.
        setAiReasoning({
          freq_hz: data.center_freq_hz,
          signal_type: data.signal_type || null,
          confidence: data.confidence || null,
          confidence_score: data.confidence_score ?? null,   // ?? not || — 0 is a valid confidence score
          au_legal_status: data.au_legal_status || null,
          reasoning: data.reasoning || null,
          timestamp: data.timestamp || null,
          source: data.source ?? null,
          peak_power_db: data.peak_power_db ?? null,
          peak_bin_power_db: data.peak_bin_power_db ?? null,
          snr_db: data.snr_db ?? null,
          bandwidth_hz: data.bandwidth_hz ?? null,
          spectral_flatness: data.spectral_flatness ?? null,
          chroma_distance: data.chroma_distance ?? null,
          signal_threshold_db: data.signal_threshold_db ?? null,
          snr_margin_db: data.snr_margin_db ?? null,
          novel: data.novel ?? null,
        })
      }
    })

    socket.on('spectrum_update', (data) => {
      const entry = {
        center_freq_hz: data.center_freq_hz,
        psd_db: data.psd_db,
        ts: Date.now(),
      }
      psdMapRef.current[data.center_freq_hz] = data.psd_db
      setSpectrumUpdates((prev) => {
        const next = [entry, ...prev]
        return next.slice(0, 50)
      })
    })

    socket.on('system_stats', (data) => {
      setSystemStats(data)
      if (isPlainObject(data.trigger_armed)) {
        setTriggerArmed(data.trigger_armed)
      }
      const activeFrequency = data.active_frequency_hz
      if (skipInitialRetune || typeof activeFrequency !== 'number'
        || !(activeFrequency > 0) || freqMatches(activeFrequency, focusedFreqRef.current)) return

      const unsupportedBands = data.unsupported_bands
        && typeof data.unsupported_bands === 'object' ? data.unsupported_bands : {}
      const focusedBand = BAND_GROUPS.flatMap((group) => group.bands)
        .find((band) => freqMatches(band.freq_hz, focusedFreqRef.current))
      // Correct an unsupported focus locally; the scanner is already tuned.
      if (focusedBand && Object.prototype.hasOwnProperty.call(unsupportedBands, focusedBand.band_key)) {
        setFocusedFreq(activeFrequency)
        focusedFreqRef.current = activeFrequency
      }
    })

    socket.on('acars_message', (data) => {
      setAcarsMessages((prev) => {
        const next = [data, ...prev]
        return next.slice(0, 20)
      })
      setAcarsRawLog((prev) => {
        if (!data.raw) return prev
        const entry = {
          registration: data.registration || '---',
          raw: data.raw,
          timestamp: data.timestamp,
        }
        return [entry, ...prev].slice(0, 50)
      })
    })

    socket.on('ais_message', (data) => {
      setAisMessages((prev) => {
        const next = [data, ...prev]
        return next.slice(0, 20)
      })
      setAisRawLog((prev) => {
        if (!data.raw) return prev
        const entry = {
          mmsi: data.mmsi || '---',
          raw: data.raw,
          timestamp: data.timestamp,
        }
        return [entry, ...prev].slice(0, 50)
      })
    })

    socket.on('adsb_aircraft', (data) => {
      const now = Date.now()
      setAdsbAircraft((prev) => {
        // BUG-06: merge field-by-field instead of wholesale replace.
        // Mode S typecodes carry disjoint field sets (callsign-only,
        // velocity-only, position-only), so a partial frame must not
        // clobber previously-known fields with nulls. receivedAt always
        // updates so ADSB_AIRCRAFT_CUTOFF_MS still tracks liveness.
        const merged = mergeAircraftRecord(prev[data.icao] || null, data, now)
        const updated = { ...prev, [data.icao]: merged }
        return pruneAdsbAircraft(updated, now)
      })
      setAdsbAircraftHistory((prev) => {
        // BUG-06: the history is a most-recent-per-ICAO snapshot ring
        // buffer (consumed as previouslySeenList in AdsbAircraftPanel),
        // so its entries need the same field-preserving merge — the user
        // wants the best-known snapshot of a dropped aircraft, not the
        // partial last frame it happened to send.
        const existing = prev.find((ac) => ac.icao === data.icao) || null
        const merged = mergeAircraftRecord(existing, data, now)
        const filtered = prev.filter((ac) => ac.icao !== data.icao)
        return [merged, ...filtered].slice(0, 50)
      })
      setAdsbRawLog((prev) => {
        if (!data.raw_hex) return prev
        const entry = { icao: data.icao, raw_hex: data.raw_hex, timestamp: data.timestamp }
        return [entry, ...prev].slice(0, 50)
      })
    })

    // Expire silent aircraft even when no further messages arrive.
    const pruneTimer = setInterval(() => {
      setAdsbAircraft((prev) => pruneAdsbAircraft(prev, Date.now()))
    }, ADSB_PRUNE_INTERVAL_MS)

    return () => {
      clearInterval(pruneTimer)
      socket.off('connect')
      socket.off('disconnect')
      socket.off('scan_result')
      socket.off('spectrum_update')
      socket.off('system_stats')
      socket.off('acars_message')
      socket.off('ais_message')
      socket.off('adsb_aircraft')
      socket.disconnect()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Open once per mount; skipInitialRetune is a fixed per-caller option read by handlers.
  }, [])

  const focusFrequency = useCallback((freqHz) => {
    setFocusedFreq(freqHz)
    focusedFreqRef.current = freqHz
    setAiReasoning(INITIAL_AI_REASONING)
    const socket = socketRef.current
    if (socket) {
      socket.emit('set_focus_frequency', { freq_hz: freqHz })
    }
  }, [])

  /** Request a global armed-state change and apply the server's acknowledgement. */
  const setCaptureTrigger = useCallback((bandKey, armed) => {
    const socket = socketRef.current
    if (socket) {
      socket.emit('set_capture_trigger', { band: bandKey, armed: Boolean(armed) }, (snapshot) => {
        if (isPlainObject(snapshot)) {
          setTriggerArmed(snapshot)
        }
      })
    }
  }, [])

  const getPsdDb = useCallback((freqHz) => {
    return psdMapRef.current[freqHz] || null
  }, [])

  // Phase 38 — device-aware band UI. Both come from the same system_stats
  // event that already populates systemStats. Defaults are chosen so
  // consumers can read these before the first system_stats event arrives
  // without a null-check on the structure itself.
  // - device: string|null — null until first system_stats arrives. The
  //   dashboard currently uses the side panel for status, not this hook
  //   value, so this is mostly for the band greying logic.
  // - unsupportedBands: object — empty {} for HackRF and pre-first-stats
  //   (this empty case is the "zero visual change" guarantee documented
  //   in Phase 38). Keys are band_key strings (e.g. "fm_broadcast"),
  //   values are reason strings (e.g. "Below Pluto's 325 MHz tuning
  //   floor (98 MHz)").
  const device = systemStats?.device ?? null
  const unsupportedBands = systemStats?.unsupported_bands ?? {}

  // triggerArmed is the server-confirmed global snapshot, null while unknown.
  // setCaptureTrigger requests a change; only stats or an acknowledgement update it.
  return {
    scanResults,
    spectrumUpdates,
    systemStats,
    triggerArmed,
    setCaptureTrigger,
    device,
    unsupportedBands,
    focusedFreq,
    focusFrequency,
    getPsdDb,
    isConnected,
    aiReasoning,
    acarsMessages,
    aisMessages,
    aisVessels: aisMessages,
    adsbAircraft,
    adsbAircraftHistory,
    adsbRawLog,
    acarsRawLog,
    aisRawLog,
  }
}
