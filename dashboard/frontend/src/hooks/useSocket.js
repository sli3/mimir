import { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react'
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

/** Map live and restored scan results to the same AI reasoning fields. */
function mapAiReasoning(data) {
  // TODO(tech-debt TD-45-5): The reasoning panel omits burst fields;
  // SignalHistoryLog reads is_burst directly from scanResults.
  return {
    freq_hz: data.center_freq_hz,
    signal_type: data.signal_type || null,
    confidence: data.confidence || null,
    confidence_score: data.confidence_score ?? null, // Zero is valid.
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
  }
}

/** Build the same raw-log entry for a live message or a restored message. */
function rawLogEntry(data, kind) {
  if (kind === 'adsb') {
    if (!data.raw_hex) return null
    return { icao: data.icao, raw_hex: data.raw_hex, timestamp: data.timestamp }
  }
  if (!data.raw) return null
  const identity = kind === 'acars' ? 'registration' : 'mmsi'
  return { [identity]: data[identity] || '---', raw: data.raw, timestamp: data.timestamp }
}

// Placeholder dashboard/emitters.py sends for a missing AIS position or motion value.
const AIS_MISSING = '---'

// Accepted wire types from the scan broadcast and decoded-message emitters.
// 'missing' accepts only the exact string AIS_MISSING, never any other string,
// so AIS lat/lon/speed/course are a finite number or '---'.
const SNAPSHOT_FIELD_TYPES = {
  scan: {
    timestamp: ['string'], center_freq_hz: ['number'],
    signal_type: ['string', 'null'], confidence: ['string', 'null'],
    au_legal_status: ['string', 'null'], reasoning: ['string', 'null'],
    confidence_score: ['number', 'null'], novel: ['boolean', 'null'],
    source: ['string', 'null'], peak_power_db: ['number', 'null'],
    peak_bin_power_db: ['number', 'null'], snr_db: ['number', 'null'],
    bandwidth_hz: ['number', 'null'], spectral_flatness: ['number', 'null'],
    chroma_distance: ['number', 'null'], signal_threshold_db: ['number', 'null'],
    snr_margin_db: ['number', 'null'], burst_ratio_db: ['number', 'null'],
    expected_noise_ratio_db: ['number', 'null'], burst_excess_db: ['number', 'null'],
    is_burst: ['boolean', 'null'],
  },
  acars: {
    timestamp: ['string'], freq_hz: ['number'], crc_ok: ['boolean'],
    registration: ['string', 'null'], label: ['string', 'null'],
    block_id: ['string', 'null'], text: ['string', 'null'], raw: ['string', 'null'],
  },
  ais: {
    timestamp: ['string'], mmsi: ['string'], vessel_name: ['string'],
    lat: ['number', 'missing'], lon: ['number', 'missing'],
    speed: ['number', 'missing'], course: ['number', 'missing'],
    channel: ['string', 'null'], raw: ['string', 'null'],
  },
  adsb: {
    icao: ['string'], timestamp: ['string'], callsign: ['string', 'null'],
    squawk: ['string', 'null'], raw_hex: ['string', 'null'],
    altitude_ft: ['number', 'null'], latitude: ['number', 'null'],
    longitude: ['number', 'null'], groundspeed: ['number', 'null'],
    track: ['number', 'null'], vertical_rate: ['number', 'null'],
    bearing_deg: ['number', 'null'], range_nm: ['number', 'null'],
    // BEARING rate in degrees/s, never the frontend RANGE rate deltaRNmPerSec.
    delta_r_deg_per_sec: ['number', 'null'],
    position_timestamp: ['string', 'null'],
  },
  adsbRaw: {
    icao: ['string'], timestamp: ['string'], raw_hex: ['string'],
  },
}

/** Validate required identities and each known field's wire type and finite numbers.
 * Fields typed 'missing' (AIS lat, lon, speed, course) accept only the exact
 * string '---'; any other string, NaN or Infinity drops the record.
 * Unknown keys are ignored here and removed from the restored copy before keying.
 */
function isSnapshotRecord(record, kind) {
  if (!isPlainObject(record) || typeof record.timestamp !== 'string') return false
  // Optional fields may be absent; present fields must match their emitter type.
  const fields = SNAPSHOT_FIELD_TYPES[kind]
  if (!Object.entries(record).every(([key, value]) => {
    if (!Object.hasOwn(fields, key)) return true
    if (value === AIS_MISSING && fields[key].includes('missing')) return true
    const type = value === null ? 'null' : typeof value
    return fields[key].includes(type) && (type !== 'number' || Number.isFinite(value))
  })) return false
  if (kind === 'scan') return Number.isFinite(record.center_freq_hz)
  if (kind === 'adsb' || kind === 'adsbRaw') {
    return typeof record.icao === 'string' && record.icao.length > 0
      && (kind !== 'adsbRaw' || typeof record.raw_hex === 'string')
  }
  return true
}

/** Copy only known wire fields, dropping extra keys before storage or keying. */
function cleanSnapshotRecord(record, kind) {
  return Object.fromEntries(Object.entries(record)
    .filter(([key]) => Object.hasOwn(SNAPSHOT_FIELD_TYPES[kind], key)))
}

/** Identify identical payloads using exact timestamp strings and scalar fields. */
function snapshotRecordKey(record) {
  return JSON.stringify(Object.keys(record).sort().map((key) => [key, record[key]]))
}

/** Prepend current-connection live entries, deduplicate, then cap restored history.
 * Both lists are newest first. Overlapping events keep their snapshot order.
 * Aircraft history supplies merged live records and snapshot-only ICAOs.
 */
function mergeSnapshotList(live, snapshot, cap, keyForRecord = snapshotRecordKey) {
  const snapshotKeys = new Set(snapshot.map(keyForRecord))
  const pending = live.filter((record) => !snapshotKeys.has(keyForRecord(record)))
  const seen = new Set()
  return [...pending, ...snapshot].filter((record) => {
    const key = keyForRecord(record)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, cap)
}

/** Create empty live buffers for effect setup, disconnect or an applied snapshot. */
function emptyCatchUpLive() {
  return {
    scanResults: [], acarsMessages: [], acarsRawLog: [], aisMessages: [], aisRawLog: [],
    adsbAircraft: {}, adsbAircraftHistory: [], adsbRawLog: [],
  }
}

/** Overlay non-null live aircraft fields while assigning position time directly. */
function overlayLiveAircraft(snapshot, live) {
  const merged = { ...snapshot }
  for (const [key, value] of Object.entries(live)) {
    if (key === 'positionTimestamp' || key === 'receivedAt') continue
    if ((value !== null && value !== undefined) || !Object.hasOwn(merged, key)) merged[key] = value
  }
  merged.receivedAt = live.receivedAt
  if (Object.hasOwn(live, 'positionTimestamp')) merged.positionTimestamp = live.positionTimestamp
  return merged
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
 * The app-wide shared connection value, provided by `SocketProvider`.
 * Null when no provider is mounted, in which case `useSocket` opens its own.
 */
export const SocketContext = createContext(null)

/**
 * Open and own one Mimir SocketIO connection, unless `enabled` is false.
 * Used once by `SocketProvider` for the shared app connection, and by
 * `useSocket` when no provider is mounted.
 * Restore validated catch_up_snapshot history, prepending live events received
 * for this connection and deduplicating by exact payload/timestamp strings.
 * Drop unknown snapshot keys before storing or keying validated records.
 * Clear pending live history on effect setup, disconnect and after each snapshot.
 * Snapshots and current-connection live events may arrive before connect fires.
 * Restore partial aircraft over snapshot fields with position times assigned
 * directly; timestamp parsing only supplies restored aircraft receivedAt.
 * Prune stale live aircraft on messages and a timer, retaining aircraft history.
 * Adopt the scanner's active frequency locally when stats report that the
 * focused band is unsupported, without emitting another retune request.
 * Track global trigger armed flags from stats and capture-trigger acknowledgements.
 *
 * @param {Object} [options] - Hook options.
 * @param {boolean} [options.skipInitialRetune=false] - If true, do not emit
 *   `set_focus_frequency` on socket connect or adopt focus from stats.
 *   Used for read-only display pages
 *   (e.g. /radar) that should observe the stream without controlling the SDR.
 *   May change while mounted: handlers read it through a ref, and a change
 *   from true to false while connected re-sends the current focus once.
 * @param {boolean} [options.enabled=true] - If false, open no socket,
 *   register no listener and start no prune timer, so nothing is sent to or
 *   received from the server. The instance is then only a hook-order
 *   placeholder behind a `SocketProvider`, and `useSocket` discards its
 *   return value. Its controls emit nothing, but `focusFrequency` still
 *   updates its local focus and resets its local AI reasoning.
 * @returns {Object} Socket state plus focus and capture-trigger controls;
 *   triggerArmed stays null until a valid server snapshot arrives.
 */
export function useSocketConnection({ skipInitialRetune = false, enabled = true } = {}) {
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
  // acars_message event's "raw" field or catch-up. Rendered in
  // AcarsMessagePanel's RAW DECODE section. Wraps via slice(0, 50).
  const [acarsRawLog, setAcarsRawLog] = useState([])
  // aisRawLog — ring buffer (max 50 entries) of AIS raw NMEA sentences.
  // Each entry: { mmsi, raw, timestamp }. Populated from the ais_message
  // event's "raw" field or catch-up. Rendered in AisVesselPanel's
  // RAW DECODE section. Wraps via slice(0, 50).
  const [aisRawLog, setAisRawLog] = useState([])
  const socketRef = useRef(null)
  const psdMapRef = useRef({})
  const focusedFreqRef = useRef(98000000)
  const catchUpLiveRef = useRef(emptyCatchUpLive())
  // Whether this connection currently leaves focus control to others. The
  // socket handlers read this ref, so the flag can change without reopening.
  const skipFocusRef = useRef(skipInitialRetune)
  // The flag value seen by the previous run of the focus-flag effect, so a
  // strict change from skip to control can be detected (never on mount).
  const prevSkipFocusRef = useRef(skipInitialRetune)

  useEffect(() => {
    // Update the flag ref FIRST, so any handler that runs after this effect
    // sees the new value; the return-to-control emit below comes after it.
    skipFocusRef.current = skipInitialRetune
    const wasSkipping = prevSkipFocusRef.current
    prevSkipFocusRef.current = skipInitialRetune
    // Returning to the dashboard re-sends the shared current focus, not the
    // 98 MHz default a full page reload would send. If the socket is not
    // connected yet, the connect handler sends it instead, so never both.
    const socket = socketRef.current
    if (enabled && wasSkipping && !skipInitialRetune && socket && socket.connected
      && focusedFreqRef.current !== null) {
      socket.emit('set_focus_frequency', { freq_hz: focusedFreqRef.current })
    }
  }, [skipInitialRetune, enabled])

  useEffect(() => {
    // A disabled connection defers to a shared provider: no socket at all.
    if (!enabled) return undefined
    // A new socket starts fresh even when cleanup removed the disconnect handler.
    catchUpLiveRef.current = emptyCatchUpLive()
    const socket = io(SOCKET_URL)
    socketRef.current = socket

    socket.on('connect', () => {
      // Buffered snapshots and live events may already have arrived for this socket.
      // Every (re)connect re-sends the focus only while this connection controls it.
      setIsConnected(true)
      if (!skipFocusRef.current && focusedFreqRef.current !== null) {
        socket.emit('set_focus_frequency', { freq_hz: focusedFreqRef.current })
      }
    })
    socket.on('disconnect', () => {
      catchUpLiveRef.current = emptyCatchUpLive()
      setIsConnected(false)
    })

    socket.on('catch_up_snapshot', (data) => {
      if (!isPlainObject(data)) return
      // Buffer order is oldest first. Only this connection's pending live
      // entries join the snapshot, regardless of connect timing or clocks.
      const live = catchUpLiveRef.current
      if (Array.isArray(data.scan_results)) {
        const results = data.scan_results.filter((record) => isSnapshotRecord(record, 'scan'))
          .map((record) => cleanSnapshotRecord(record, 'scan')).reverse()
        setScanResults(mergeSnapshotList(live.scanResults, results, 200))
        const focused = focusedFreqRef.current
        const matching = results.find((record) => freqMatches(record.center_freq_hz, focused))
        const matchingLive = live.scanResults.some((record) => freqMatches(record.center_freq_hz, focused))
        if (matching && !matchingLive) setAiReasoning(mapAiReasoning(matching))
      }
      if (Array.isArray(data.acars_messages)) {
        const messages = data.acars_messages.filter((record) => isSnapshotRecord(record, 'acars'))
          .map((record) => cleanSnapshotRecord(record, 'acars')).reverse()
        const raw = messages.map((record) => rawLogEntry(record, 'acars')).filter(Boolean)
        setAcarsMessages(mergeSnapshotList(live.acarsMessages, messages, 20))
        setAcarsRawLog(mergeSnapshotList(live.acarsRawLog, raw, 50))
      }
      if (Array.isArray(data.ais_messages)) {
        const messages = data.ais_messages.filter((record) => isSnapshotRecord(record, 'ais'))
          .map((record) => cleanSnapshotRecord(record, 'ais')).reverse()
        const raw = messages.map((record) => rawLogEntry(record, 'ais')).filter(Boolean)
        setAisMessages(mergeSnapshotList(live.aisMessages, messages, 20))
        setAisRawLog(mergeSnapshotList(live.aisRawLog, raw, 50))
      }
      if (Array.isArray(data.adsb_aircraft)) {
        const now = Date.now()
        const records = data.adsb_aircraft.filter((record) => isSnapshotRecord(record, 'adsb'))
          .map((record) => cleanSnapshotRecord(record, 'adsb'))
          .map((record) => {
            // Restore position time directly: merged bearing/range fields
            // do not mean the latest frame supplied a fresh position fix.
            const restored = { ...record }
            delete restored.position_timestamp
            if (Object.hasOwn(record, 'position_timestamp')) {
              restored.positionTimestamp = record.position_timestamp
            }
            const receivedAt = Date.parse(record.timestamp)
            restored.receivedAt = Number.isFinite(receivedAt) ? receivedAt : now
            return restored
          })
        const aircraft = Object.fromEntries(records.map((record) => [record.icao, record]))
        const liveRecords = live.adsbAircraftHistory.map((record) => (
          overlayLiveAircraft(aircraft[record.icao], record)
        ))
        for (const record of liveRecords) aircraft[record.icao] = record
        setAdsbAircraft(pruneAdsbAircraft(aircraft, now))
        setAdsbAircraftHistory(mergeSnapshotList(
          liveRecords, records.slice().reverse()
            .filter((record) => !Object.hasOwn(live.adsbAircraft, record.icao)),
          50, (record) => record.icao,
        ))
      }
      if (Array.isArray(data.adsb_raw)) {
        const raw = data.adsb_raw.filter((record) => isSnapshotRecord(record, 'adsbRaw'))
          .map((record) => cleanSnapshotRecord(record, 'adsbRaw')).reverse()
          .map((record) => rawLogEntry(record, 'adsb')).filter(Boolean)
        setAdsbRawLog(mergeSnapshotList(live.adsbRawLog, raw, 50))
      }
      if (isPlainObject(data.trigger_armed)) setTriggerArmed(data.trigger_armed)
      catchUpLiveRef.current = emptyCatchUpLive()
    })

    socket.on('scan_result', (data) => {
      // Keep a separate bounded copy for the pending connection snapshot.
      const live = catchUpLiveRef.current
      live.scanResults = [{ ...data }, ...live.scanResults].slice(0, 200)
      setScanResults((prev) => {
        const next = [{ ...data }, ...prev]
        return next.slice(0, 200)
      })
      if (freqMatches(data.center_freq_hz, focusedFreqRef.current)) {
        setAiReasoning(mapAiReasoning(data))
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
      // Read the ref, not the option, so a focus-control change applies at once.
      if (skipFocusRef.current || typeof activeFrequency !== 'number'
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
      // Track messages and raw entries independently, matching their state caps.
      const live = catchUpLiveRef.current
      live.acarsMessages = [data, ...live.acarsMessages].slice(0, 20)
      const raw = rawLogEntry(data, 'acars')
      if (raw) live.acarsRawLog = [raw, ...live.acarsRawLog].slice(0, 50)
      setAcarsMessages((prev) => {
        const next = [data, ...prev]
        return next.slice(0, 20)
      })
      setAcarsRawLog((prev) => {
        const entry = rawLogEntry(data, 'acars')
        if (!entry) return prev
        return [entry, ...prev].slice(0, 50)
      })
    })

    socket.on('ais_message', (data) => {
      // Track messages and raw entries independently, matching their state caps.
      const live = catchUpLiveRef.current
      live.aisMessages = [data, ...live.aisMessages].slice(0, 20)
      const raw = rawLogEntry(data, 'ais')
      if (raw) live.aisRawLog = [raw, ...live.aisRawLog].slice(0, 50)
      setAisMessages((prev) => {
        const next = [data, ...prev]
        return next.slice(0, 20)
      })
      setAisRawLog((prev) => {
        const entry = rawLogEntry(data, 'ais')
        if (!entry) return prev
        return [entry, ...prev].slice(0, 50)
      })
    })

    socket.on('adsb_aircraft', (data) => {
      const now = Date.now()
      // Merge only frames from this connection, so stale state cannot
      // overwrite the snapshot. Position time follows actual live fixes.
      const live = catchUpLiveRef.current
      const merged = mergeAircraftRecord(live.adsbAircraft[data.icao] || null, data, now)
      live.adsbAircraftHistory = [merged, ...live.adsbAircraftHistory
        .filter((record) => record.icao !== data.icao)].slice(0, 50)
      live.adsbAircraft = Object.fromEntries(live.adsbAircraftHistory.map((record) => [record.icao, record]))
      const raw = rawLogEntry(data, 'adsb')
      if (raw) live.adsbRawLog = [raw, ...live.adsbRawLog].slice(0, 50)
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
        const entry = rawLogEntry(data, 'adsb')
        if (!entry) return prev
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
      socket.off('catch_up_snapshot')
      socket.off('scan_result')
      socket.off('spectrum_update')
      socket.off('system_stats')
      socket.off('acars_message')
      socket.off('ais_message')
      socket.off('adsb_aircraft')
      socket.disconnect()
    }
  // Open once per mount (or when enabled changes); handlers read skipInitialRetune through skipFocusRef.
  }, [enabled])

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
  // setCaptureTrigger requests a change; catch-up, stats or acknowledgements update it.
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

/**
 * Return Mimir socket state and controls: the shared `SocketProvider` value
 * when one is mounted, otherwise a connection owned by this caller.
 * Both hooks are always called, so hook order stays stable; the caller's own
 * connection is disabled (opens no socket) whenever a provider is present,
 * and its options are then ignored in favour of the provider's.
 *
 * @param {Object} [options] - Options for the caller's own connection; see
 *   `useSocketConnection`. `skipInitialRetune` marks a read-only consumer.
 * @returns {Object} Socket state plus focus and capture-trigger controls.
 */
export function useSocket(options = {}) {
  const shared = useContext(SocketContext)
  const own = useSocketConnection({ ...options, enabled: shared === null })
  return shared ?? own
}
