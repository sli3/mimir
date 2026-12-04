/** Return the earliest matching signal time from scanResults for signalType. */
function getFirstSeen(signalType, scanResults) {
  if (!signalType || !scanResults) return '---'
  for (let i = scanResults.length - 1; i >= 0; i--) {
    if (scanResults[i].signal_type === signalType) {
      const ts = scanResults[i].timestamp
      if (ts) {
        return new Date(ts).toLocaleTimeString('en-AU', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
      }
    }
  }
  return '---'
}

/** Return whether the status starts with legal, regardless of case. */
function isLegalStatus(status) {
  return /^legal/i.test(status || '')
}

/**
 * Render signal details as a glass cockpit card with legal statuses coloured green.
 * Use the shared label size for row labels, status badges and operator markers.
 * Show SDR LOST for explicit NOT_RESPONDING or DISCONNECTED receiver statuses.
 * Keep ACTIVE/IDLE when status is missing to avoid a lost badge on fresh loads.
 * Props: displayed, systemStats, scanResults, operatorState, operatorConfig,
 * aiReasoning, operatorTooltipVisible, setOperatorTooltipVisible, operatorFocused,
 * setOperatorFocused.
 */
export default function SignalDetailsPanel({
  displayed,
  systemStats,
  scanResults,
  operatorState,
  operatorConfig,
  aiReasoning,
  operatorTooltipVisible,
  setOperatorTooltipVisible,
  operatorFocused,
  setOperatorFocused,
}) {
  return (
    <div className="gc-card gc-details-card">
      {/* Explicit receiver loss takes priority over the current signal status. */}
      <div className="gc-card-header">
        <span className="gc-card-title" style={{ color: 'var(--text-dim)' }}>
          Signal details
        </span>
          {systemStats?.hackrf_status === 'NOT_RESPONDING' || systemStats?.hackrf_status === 'DISCONNECTED' ? (
            <div className="gc-badge" style={{ border: '1px solid var(--neon-amber)', color: 'var(--neon-amber)' }}>
              ◆ <span>SDR LOST</span>
            </div>
          ) : displayed.signal_type != null ? (
            <div className="gc-badge gc-badge-alert gc-active-badge" style={{ border: '1px solid #ff4444', color: '#ff4444' }}>
              ◆ <span>ACTIVE</span>
            </div>
          ) : (
            <div className="gc-badge" style={{ border: '1px solid var(--text-dim)', color: 'var(--text-dim)' }}>
              ◆ <span>IDLE</span>
            </div>
          )}
      </div>

      {/* Frozen measurements retain their state-dependent colours. */}
      <div className="gc-card-body gc-details-body">
        {(() => {
          const isConfirmedDecode = displayed.source === 'decode'
          const hasRealMeasurement =
            displayed.snr_db != null &&
            displayed.bandwidth_hz != null &&
            displayed.bandwidth_hz > 0
          const dimConfidence = !isConfirmedDecode && !hasRealMeasurement
          return [
          { label: 'Device', value: systemStats?.current_device_display || '---', color: 'var(--neon-cyan)' },
          { label: 'Frequency', value: displayed.freq_hz != null ? (displayed.freq_hz / 1e6).toFixed(3) + ' MHz' : (systemStats?.active_frequency_hz ? (systemStats.active_frequency_hz / 1e6).toFixed(3) + ' MHz' : '---'), color: 'var(--neon-cyan)' },
          { label: 'Classification', value: displayed.signal_type ? displayed.signal_type.toUpperCase() : '---', color: 'var(--neon-cyan)' },
          { label: 'Confidence', value: displayed.confidence_score != null ? (displayed.confidence_score * 100).toFixed(0) + '%' : '---', color: dimConfidence ? 'var(--text-dim)' : 'var(--neon-green)' },
          { label: 'Power', value: displayed.peak_power_db != null ? displayed.peak_power_db.toFixed(1) + ' dBFS' : '---', color: 'var(--neon-amber)' },
          { label: 'SNR', value: displayed.snr_db != null ? displayed.snr_db.toFixed(1) + ' dB' : '---', color: 'var(--neon-green)' },
          { label: 'Threshold', value: displayed.signal_threshold_db != null ? displayed.signal_threshold_db.toFixed(1) + ' dB' : '---', color: 'var(--text-dim)' },
          { label: 'SNR margin', value: displayed.snr_margin_db != null ? `${displayed.snr_margin_db >= 0 ? '+' : ''}${displayed.snr_margin_db.toFixed(1)} dB` : '---', color: displayed.snr_margin_db != null && displayed.snr_margin_db >= 0 ? 'var(--neon-green)' : 'var(--neon-amber)' },
          { label: 'Bandwidth', value: displayed.bandwidth_hz != null && displayed.bandwidth_hz > 0 ? (displayed.bandwidth_hz / 1e6).toFixed(3) + ' MHz' : '---', color: 'var(--text-primary)' },
          { label: 'Spectral flatness', value: displayed.spectral_flatness != null ? displayed.spectral_flatness.toFixed(3) : '---', color: 'var(--text-primary)' },
          { label: 'Chroma distance', value: displayed.chroma_distance != null ? displayed.chroma_distance.toFixed(3) : '---', color: 'var(--neon-magenta)' },
          { label: 'AU legal', value: displayed.au_legal_status || '---', color: isLegalStatus(displayed.au_legal_status) ? 'var(--neon-green)' : 'var(--neon-red)' },
          { label: 'First seen', value: getFirstSeen(displayed.signal_type, scanResults), color: 'var(--text-dim)' },
          { label: 'Last seen', value: displayed.timestamp ? new Date(displayed.timestamp).toLocaleTimeString('en-AU', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '---', color: 'var(--neon-green)' },
        ].map((row, i) => (
          <div key={i}>
            <div className="gc-kv-row">
              <span className="gc-label" style={{ color: 'var(--text-dim)' }}>
                {row.label}
              </span>
              <span className="gc-kv-value num" style={{ color: row.color }}>
                {row.value}
              </span>
            </div>
            {row.label === 'Confidence' && displayed.confidence_score != null && (
              <div className="gc-confidence-track">
                <div className="gc-confidence-fill" style={{ width: (displayed.confidence_score * 100) + '%', background: dimConfidence ? 'var(--text-dim)' : 'var(--neon-green)' }} />
              </div>
            )}
          </div>
        ))
        })()}
        <div className="gc-operator-row">
          <div
            tabIndex={0}
            aria-label={`OPERATOR status: ${operatorState.toLowerCase()}${aiReasoning?.reasoning ? `. ${aiReasoning.reasoning}` : ''}`}
            onMouseEnter={() => setOperatorTooltipVisible(true)}
            onMouseLeave={() => setOperatorTooltipVisible(false)}
            onFocus={() => {
              setOperatorFocused(true)
              setOperatorTooltipVisible(true)
            }}
            onBlur={() => {
              setOperatorFocused(false)
              setOperatorTooltipVisible(false)
            }}
            className="gc-operator-status" style={{ outline: operatorFocused ? '1px solid var(--neon-cyan)' : 'none', cursor: operatorState !== 'MONITORING' ? 'help' : 'default' }}
          >
            <div className="gc-operator-marker" style={{ border: `1px solid ${operatorConfig.opColor}`, color: operatorConfig.opColor }}>
              OP
            </div>
            <span className="gc-operator-label" style={{ color: operatorConfig.color }}>
              {operatorConfig.label}
            </span>
            {operatorTooltipVisible && operatorState !== 'MONITORING' && aiReasoning?.reasoning && (
              <div className="gc-operator-tooltip" style={{ color: 'var(--text-primary)' }}>
                {aiReasoning.reasoning}
              </div>
            )}
          </div>
          <span className="gc-anomaly" style={{ color: 'var(--neon-red)', visibility: operatorState === 'ANOMALY' ? 'visible' : 'hidden' }}>
            ⚠ ANOMALY
          </span>
        </div>
      </div>
    </div>
  )
}
