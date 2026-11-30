import { useState, useEffect } from 'react'

function formatTimestamp(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return d.toLocaleTimeString('en-GB', { hour12: false })
}

function confidenceColour(confidence) {
  if (confidence === 'high') return 'var(--neon-cyan)'
  if (confidence === 'medium') return 'var(--neon-amber)'
  return 'var(--neon-magenta)'
}

/** Display current or pinned AI reasoning with sans labels and numeric readouts.
 *  Show frequency, signal type, confidence, AU legal status, timestamp and reasoning.
 *  When `isPinned` is true and a valid signal_type is present, renders a
 *  rounded ◆ PINNED badge with an amber border beside the timestamp at the
 *  top of the panel. A "Classification log" heading sits above the reasoning body.
 *
 *  Shows "AWAITING SIGNAL..." when no reasoning data is available (placeholder).
 *
 *  The first entry displays immediately. A new timestamp fades the old entry
 *  out, waits 200 ms, then replaces it and fades back in (opacity 0 to 1).
 *  Equal timestamps leave the display and any pending fade unchanged.
 *
 *  @param {{ aiReasoning: object, isPinned?: boolean }} props
 *  @param {object} props.aiReasoning — the reasoning data object (keys:
 *    freq_hz, signal_type, confidence, confidence_score, au_legal_status,
 *    reasoning, timestamp, source, plus fingerprint fields such as snr_db,
 *    bandwidth_hz, spectral_flatness, chroma_distance, and per-band thresholds)
 *  @param {boolean} [props.isPinned=false] — if true and signal_type is set,
 *    renders a rounded ◆ PINNED badge with timestamp in amber.
 *    pages/DashboardPage.jsx renders the panel without a key, so a pin toggle
 *    updates the same instance. */
export default function AIReasoningPanel({ aiReasoning, isPinned = false, onUnpin }) {
  const [opacity, setOpacity] = useState(1)
  const [displayData, setDisplayData] = useState(null)
  const [prevReasoning, setPrevReasoning] = useState(null)
  const reasoning = !aiReasoning || aiReasoning.signal_type === null ? null : aiReasoning

  // Adjust this component's state before committing a changed entry. Keeping
  // the previous reasoning in state avoids reading or writing refs in render.
  if (reasoning === null && prevReasoning !== null) {
    setPrevReasoning(null)
    setDisplayData(null)
    setOpacity(1)
  } else if (reasoning !== null && (
    prevReasoning === null || reasoning.timestamp !== prevReasoning.timestamp
  )) {
    setPrevReasoning(reasoning)
    if (prevReasoning === null) {
      setDisplayData(reasoning)
      setOpacity(1)
    } else {
      setOpacity(0)
    }
  }

  // Only the timeout callback updates state here. Stable previous reasoning
  // keeps equal-timestamp prop objects from cancelling or restarting a fade.
  useEffect(() => {
    if (opacity !== 0 || prevReasoning === null) return
    const timer = setTimeout(() => {
      setDisplayData(prevReasoning)
      setOpacity(1)
    }, 200)

    return () => clearTimeout(timer)
  }, [prevReasoning, opacity])

  const placeholder = !displayData || !displayData.signal_type
  const isConfirmedDecode = displayData?.source === 'decode'
  const hasRealMeasurement =
    displayData?.snr_db != null &&
    displayData?.bandwidth_hz != null &&
    displayData?.bandwidth_hz > 0
  const dimConfidence = !isConfirmedDecode && !hasRealMeasurement

  return (
    <div className="gc-ai-body">
      {placeholder ? (
        <div className="gc-ai-placeholder">
          AWAITING SIGNAL...
        </div>
      ) : (
        <div className="gc-ai-entry" style={{ opacity }}>
          {/* Line 1 — Status / timestamp row */}
          {isPinned && displayData.signal_type ? (
            <div className="gc-ai-status-row">
              <div
                onClick={onUnpin}
                className="gc-badge gc-badge-warn gc-pin-badge">
                ◆ PINNED — CLICK TO UNPIN
              </div>
              <span className="gc-ai-pinned-time num">
                {formatTimestamp(displayData.timestamp)}
              </span>
            </div>
          ) : (
            <div className="gc-ai-status-row">
              <span className="gc-ai-time num">
                {formatTimestamp(displayData.timestamp)}
              </span>
            </div>
          )}

          {/* Line 2 — Identity row */}
          <div className="gc-ai-identity">
            <span className="gc-accent">
              {displayData.signal_type === 'llm_offline'
                ? 'LLM OFFLINE'
                : displayData.signal_type === 'unavailable'
                  ? 'TIMEOUT'
                  : (displayData.signal_type || '').toUpperCase()}
            </span>
            <span className="gc-dim">: </span>
            <span className="gc-accent num">
              {displayData.freq_hz
                ? `${(displayData.freq_hz / 1e6).toFixed(3)} MHz`
                : '—'}
            </span>
            {displayData.au_legal_status && (
              <>
                <span className="gc-dim"> | </span>
                <span className="gc-badge gc-badge-ok">
                  {displayData.au_legal_status}
                </span>
              </>
            )}
          </div>

          {/* Line 3 — Confidence row (conditional) */}
          {displayData.confidence && (
            <div className="gc-ai-confidence">
              <span className="gc-label">Confidence: </span>
              <span className="num" style={{ color: dimConfidence ? 'var(--text-dim)' : confidenceColour(displayData.confidence) }}>
                {displayData.confidence.toUpperCase()}{' '}
                {displayData.confidence_score != null
                  ? displayData.confidence_score.toFixed(2)
                  : ''}
              </span>
            </div>
          )}

          {/* Sans heading separates the reasoning from its measurements. */}
          <div className="gc-ai-log-title">
            Classification log:
          </div>

          {/* Reasoning body */}
          <div className="gc-ai-reasoning" style={{ color: (displayData.signal_type === 'unavailable' || displayData.signal_type === 'llm_offline') ? 'var(--neon-amber)' : 'var(--text-dim)' }}>
            {displayData.signal_type === 'unavailable'
              ? 'LLM TIMEOUT — ChromaDB match only'
              : (displayData.reasoning || '')}
          </div>
        </div>
      )}
    </div>
  )
}
