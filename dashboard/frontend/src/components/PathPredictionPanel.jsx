import { useMemo } from 'react'
import { isValidContact } from './radar/projection.js'
import {
  PREDICTION_HORIZON_SEC,
  derivePredictionVector,
  predictPosition,
} from '../utils/pathPrediction.js'
import LlmReasoningPanel from './LlmReasoningPanel.jsx'
import PredictionGlyph from './PredictionGlyph.jsx'

// Must mirror llm/path_reasoner.py's _EMERGENCY_SQUAWKS set.
const EMERGENCY_SQUAWKS = new Set(['7500', '7600', '7700'])

// Squawk is read from the per-frame aircraft object, not motion-derived.
const RAPID_ALTITUDE_CHANGE_FT_PER_MIN = 3000

// Must stay paired with llm/path_reasoner.py:_HIGH_TURN_RATE_DEG_PER_SEC.
// Contract test: tests/llm/test_path_reasoner_thresholds.py
const HIGH_TURN_RATE_DEG_PER_SEC = 3.0

/**
 * Render the selected aircraft's prediction summary and anomaly chips.
 * No selection shows a selection hint; a missing current position keeps
 * its message. Fewer than two fixes shows gathering text and vector-independent
 * flags. With a vector, a circular glyph and identity sit beside the manual
 * LLM reasoning column, stacking at narrow widths.
 *
 * Read-only consumer of RadarScopePanel's shared trail Map. Prediction maths,
 * anomaly thresholds and the LLM payload stay shared with their existing
 * contracts. thetaDegPerSec is BEARING rate in °/s; deltaRNmPerSec is RANGE
 * rate in nm/s. Only the bearing rate drives the high-turn-rate flag.
 * The projected point uses aircraft track/groundspeed where available,
 * with those trail-derived rates retained as the polar fallback.
 * Passive receive display only; requests belong to LlmReasoningPanel.
 *
 * @param {Object} adsbAircraft - Map of ICAO address to aircraft state
 * @param {string|null} selectedIcao - Currently selected ICAO
 * @param {Object} trailsRef - Read-only shared Map of trail fixes
 * @param {number} maxRangeNm - Range used by the valid-position guard
 * @param {Function} [onLlmResult] - Forward guarded analysis results to the page
 */
export default function PathPredictionPanel({
  adsbAircraft = {},
  selectedIcao = null,
  trailsRef = { current: new Map() },
  maxRangeNm = 40,
  onLlmResult,
}) {
  // Same defensive pattern as AircraftDetailPanel.jsx: a selected ICAO
  // that has dropped out of the aircraft map is treated as no selection.
  // `?? {}` covers an explicit null adsbAircraft, which the prop default
  // (undefined only) does not.
  const acMap = adsbAircraft ?? {}
  const selected = selectedIcao ? (acMap[selectedIcao] ?? null) : null

  const prediction = useMemo(() => {
    // Guard invalid (passthrough) frames before predicting. The render path
    // below also checks isValidContact, but the memo needs a valid origin too.
    if (!selected || !isValidContact(selected, maxRangeNm)) return null
    // PathPredictionPanel MUST NOT mutate trailsRef; RadarScopePanel is
    // the sole writer. This component only ever reads the Map, so no
    // cross-component write race can exist. Optional chaining covers an
    // explicit null trailsRef, which the prop default does not.
    // eslint-disable-next-line react-hooks/refs -- Deliberate shared trail Map design: read the history maintained by RadarScopePanel.
    const history = trailsRef?.current?.get(selectedIcao)
    const vector = derivePredictionVector(history)
    if (!vector) return { history, vector: null, projected: null }
    // Project from the current position using track/groundspeed when present.
    // Trail rates remain the fallback and still feed the reasoning payload,
    // glyph and high-turn-rate flag, even for a stationary track projection.
    const projected = predictPosition(selected, vector, PREDICTION_HORIZON_SEC)
    return { history, vector, projected }
  }, [selectedIcao, adsbAircraft]) // eslint-disable-line react-hooks/exhaustive-deps
  // trailsRef is a stable ref; including it would not change memo hits.

  // No selection or a missing selected aircraft shows a selection hint.
  // A selected aircraft failing
  // isValidContact (missing position or outside the displayed range) keeps the
  // current-position message, since prediction requires a valid contact.
  if (!selected) {
    return (
      <div className="radar-prediction-panel">
        <div
          className="radar-prediction-placeholder radar-prediction-placeholder-empty"
          data-testid="radar-prediction-placeholder"
        >
          Select an aircraft to see its predicted path
        </div>
      </div>
    )
  }
  if (!isValidContact(selected, maxRangeNm)) {
    return (
      <div className="radar-prediction-panel">
        <div
          className="radar-prediction-placeholder"
          data-testid="radar-prediction-placeholder"
        >
          No current position for selected aircraft
        </div>
      </div>
    )
  }

  const isEmergencySquawk = EMERGENCY_SQUAWKS.has(selected.squawk)
  const isRapidAltitude = Number.isFinite(selected.vertical_rate)
    && Math.abs(selected.vertical_rate) > RAPID_ALTITUDE_CHANGE_FT_PER_MIN
  const isHighTurnRate = Boolean(
    prediction?.vector
    && Math.abs(prediction.vector.thetaDegPerSec) > HIGH_TURN_RATE_DEG_PER_SEC,
  )
  // Neutral chips name inactive rules without changing the active flag logic.
  const anomalyStrip = (
    <div className="radar-anomaly-strip" data-testid="radar-anomaly-strip">
      {isEmergencySquawk && (
        <div data-testid="anomaly-flag-squawk" className="anomaly-flag anomaly-flag-emergency">
          Emergency squawk {selected.squawk}
        </div>
      )}
      {isRapidAltitude && (
        <div data-testid="anomaly-flag-altitude" className="anomaly-flag anomaly-flag-warn">
          Rapid {selected.vertical_rate > 0 ? 'climb' : 'descent'} {Math.abs(selected.vertical_rate)} ft/min
        </div>
      )}
      {isHighTurnRate && (
        <div data-testid="anomaly-flag-turn" className="anomaly-flag anomaly-flag-warn">
          High turn rate {Math.abs(prediction.vector.thetaDegPerSec).toFixed(1)}°/s
        </div>
      )}
      {!isEmergencySquawk && <span className="anomaly-flag">Emergency squawk</span>}
      {(!isRapidAltitude || selected.vertical_rate < 0) && <span className="anomaly-flag">Rapid climb</span>}
      {(!isRapidAltitude || selected.vertical_rate > 0) && <span className="anomaly-flag">Rapid descent</span>}
      {!isHighTurnRate && <span className="anomaly-flag">High turn rate</span>}
      {!isEmergencySquawk && !isRapidAltitude && !isHighTurnRate && (
        <div data-testid="anomaly-strip-clear" className="anomaly-strip-clear">No anomalies</div>
      )}
    </div>
  )

  // State 2: selected, but not enough history to derive a rate yet.
  // Normal startup state, not an error. The anomaly strip still
  // renders (squawk / rapid-altitude flags are vector-independent);
  // only the high-turn-rate flag is gated on a vector, so it cannot
  // fire in this state.
  if (!prediction || !prediction.vector) {
    const fixCount = prediction?.history?.length ?? 0
    return (
      <div className="radar-prediction-panel">
        <div className="radar-prediction-main">
          <div
            className="radar-prediction-gathering"
            data-testid="radar-prediction-gathering"
          >
            {`${selected.callsign || selected.icao} — gathering position history (${fixCount} fix)`}
          </div>
        </div>
        {anomalyStrip}
      </div>
    )
  }

  // State 3: glyph, callsign and chips form the summary; reasoning sits
  // beside it on wide screens and below it on narrow screens.
  return (
    <div className="radar-prediction-panel">
      <div className="radar-prediction-main">
        <div className="radar-prediction-glyph-row">
          <div className="radar-prediction-glyph-holder">
            <PredictionGlyph vector={prediction.vector} />
          </div>
          <div className="radar-prediction-summary">
            <h3 className="radar-prediction-callsign">{selected.callsign || selected.icao}</h3>
            {anomalyStrip}
          </div>
        </div>
        <div className="radar-prediction-reasoning">
          <h3 className="radar-detail-label">Reasoning</h3>
          <LlmReasoningPanel
            icao={selectedIcao}
            callsign={selected.callsign ?? null}
            squawk={selected.squawk ?? null}
            altitude_ft={selected.altitude_ft ?? null}
            track={selected.track ?? null}
            groundspeed={selected.groundspeed ?? null}
            vertical_rate={selected.vertical_rate ?? null}
            bearing_deg={selected.bearing_deg}
            range_nm={selected.range_nm}
            vector={prediction.vector}
            projected={prediction.projected}
            trailLength={prediction.history?.length ?? 0}
            onResult={onLlmResult}
          />
        </div>
      </div>
    </div>
  )
}
