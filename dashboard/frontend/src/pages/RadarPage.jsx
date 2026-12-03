import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSocket } from '../hooks/useSocket.js'
import HeaderBar from '../components/HeaderBar.jsx'
import RadarScopePanel, { TRAIL_MAX_POINTS } from '../components/RadarScopePanel.jsx'
import AircraftDetailPanel from '../components/AircraftDetailPanel.jsx'
import PathPredictionPanel from '../components/PathPredictionPanel.jsx'
import { hasPosition, isValidContact, isAdsbFrequency } from '../components/radar/projection.js'
import { PREDICTION_HORIZON_SEC } from '../utils/pathPrediction.js'
import './RadarPage.css'

// Sole source of truth for max displayed range. Passed down to
// RadarScopePanel explicitly (Phase 50) rather than relying on the two
// components' defaults happening to agree.
const MAX_RANGE_NM = 40

/**
 * Render a viewport-filling scope beside stacked contact and prediction cards.
 * Narrow or short windows retain a scrolling layout.
 * Owns selection, shared trail history and expiring LLM-approved paths.
 * Both stat tiles use the scope's frequency gate; contact filtering stays
 * shared through isValidContact().
 * Card metadata reads the actual trail limit and prediction horizon.
 * Passive receive display only.
 */
export default function RadarPage() {
  const socket = useSocket({ skipInitialRetune: true })
  const { adsbAircraft, systemStats } = socket

  // Selected aircraft (Phase 51): clicking a scope blip or a row in
  // the detail panel list sets this; both children receive it so the
  // amber scope ring, the highlighted list row, and the pinned detail
  // card always refer to the same aircraft.
  const [selectedIcao, setSelectedIcao] = useState(null)

  const selectedIcaoRef = useRef(selectedIcao)
  const [llmPrediction, setLlmPrediction] = useState(null)

  // Keep the live selection available to the stable result callback.
  useEffect(() => {
    selectedIcaoRef.current = selectedIcao
  }, [selectedIcao])

  // A selection toggle invalidates the analysed path immediately, including
  // responses that resolve before the selection's next effect has run.
  const handleSelectAircraft = (icao) => {
    const nextIcao = selectedIcaoRef.current === icao ? null : icao
    selectedIcaoRef.current = nextIcao
    setSelectedIcao(nextIcao)
    setLlmPrediction(null)
  }

  /** Accept only medium/high analysis for the live selection. */
  const handleLlmResult = useCallback((result) => {
    setLlmPrediction(result
      && result.icao === selectedIcaoRef.current
      && ['high', 'medium'].includes(result.confidence) ? result : null)
  }, [])

  // Analysis retains its own 45 s horizon if the reasoning panel unmounts
  // when history drops back to gathering. Renders do not restart that horizon.
  useEffect(() => {
    if (!llmPrediction) return undefined
    const remainingMs = Math.max(0, PREDICTION_HORIZON_SEC * 1000
      - (Date.now() - llmPrediction.receivedAt))
    const timer = setTimeout(() => setLlmPrediction(null), remainingMs)
    return () => clearTimeout(timer)
  }, [llmPrediction])

  // Phase 52: trailsRef lifted out of RadarScopePanel so the new
  // PathPredictionPanel can read the same history. Single writer
  // (RadarScopePanel's contacts useMemo), read-only consumer here
  // and in PathPredictionPanel. The Map itself is intentionally
  // mutable in place — radar history is a stream, not React state.
  const trailsRef = useRef(new Map())

  // Read the actual SDR focused frequency from system_stats (not from the
  // useSocket default of 98 MHz, which is only correct for the main dashboard).
  const effectiveFocusedFreq = systemStats?.active_frequency_hz ?? null

  // Header contact count uses the scope's shared contact rule. Both header
  // counts use its frequency gate so retained data is not counted off frequency.
  const contactCount = useMemo(() => (
    !isAdsbFrequency(effectiveFocusedFreq) ? 0 : Object.values(adsbAircraft || {})
      .filter((ac) => isValidContact(ac, MAX_RANGE_NM))
      .length
  ), [adsbAircraft, effectiveFocusedFreq])

  // Position availability is independent of whether an aircraft is in range.
  const heardNoPosition = useMemo(() => (
    !isAdsbFrequency(effectiveFocusedFreq) ? 0 : Object.values(adsbAircraft || {})
      .filter((ac) => !hasPosition(ac))
      .length
  ), [adsbAircraft, effectiveFocusedFreq])

  return (
    <div className="radar-shell">
      <HeaderBar current="radar" />
      <header className="radar-header">
        <div className="radar-header-title">
          <h1>Radar</h1>
          <span className="radar-header-subtitle">
            ADS-B at 1090 MHz, north up
          </span>
        </div>
        <div className="radar-header-stats">
          <div className="gc-stat-tile radar-header-stat">
            <span className="gc-stat-value num">{contactCount}</span>
            <span className="gc-label">Contacts within {MAX_RANGE_NM} NM</span>
          </div>
          <div className="gc-stat-tile radar-header-stat radar-header-stat-secondary">
            <span className="gc-stat-value num">{heardNoPosition}</span>
            <span className="gc-label">Heard, no position</span>
          </div>
        </div>
      </header>
      <div className="radar-scope-container">
        <section className="gc-card radar-scope-card">
          <div className="gc-card-header">
            <h2 className="gc-card-title">Scope</h2>
            <span className="gc-meta">Rings every {MAX_RANGE_NM / 4} NM · Trail {TRAIL_MAX_POINTS} fixes</span>
          </div>
          <RadarScopePanel
            adsbAircraft={adsbAircraft}
            focusedFreq={effectiveFocusedFreq}
            maxRangeNm={MAX_RANGE_NM}
            selectedIcao={selectedIcao}
            onSelectAircraft={handleSelectAircraft}
            trailsRef={trailsRef}
            llmPrediction={llmPrediction}
          />
        </section>
        <div className="radar-side-column" data-testid="radar-side-column">
          <AircraftDetailPanel
            adsbAircraft={adsbAircraft}
            maxRangeNm={MAX_RANGE_NM}
            selectedIcao={selectedIcao}
            onSelectAircraft={handleSelectAircraft}
          />
          <section className="gc-card radar-prediction-card">
            <div className="gc-card-header">
              <h2 className="gc-card-title">Prediction</h2>
              <span className="gc-meta">Next {PREDICTION_HORIZON_SEC} s</span>
            </div>
            <PathPredictionPanel
              adsbAircraft={adsbAircraft}
              selectedIcao={selectedIcao}
              trailsRef={trailsRef}
              maxRangeNm={MAX_RANGE_NM}
              onLlmResult={handleLlmResult}
            />
          </section>
        </div>
      </div>
    </div>
  )
}
