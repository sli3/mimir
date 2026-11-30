import StatCell from './StatCell.jsx'

/** Return cyan for DEMO and the connection colour for live SDR status. */
function getSdrColour(status) {
  if (status === 'DEMO') return 'var(--neon-cyan)'
  if (status === 'CONNECTED') return 'var(--neon-green)'
  if (status === 'NOT_RESPONDING') return 'var(--neon-amber)'
  return 'var(--neon-red)'
}

/**
 * Render system statistics in a glass cockpit card with three rows of stat tiles.
 * Show DEMO in cyan, with live SDR status using its connection colour.
 * Props: systemStats.
 */
export default function SystemStatusPanel({ systemStats }) {
  return (
    <div className="gc-card gc-status-card">
      <div className="gc-card-header">
        <span className="gc-card-title">
          System status
        </span>
      </div>
      <div className="gc-card-body">
        <div className="gc-stats">
          {/* Connection status and active frequency. */}
          <div className="gc-stat-row gc-stat-row-two">
            <StatCell
              label="SDR status"
              value={systemStats?.hackrf_status?.replace(/_/g, ' ') || 'DISCONNECTED'}
              colour={getSdrColour(systemStats?.hackrf_status)}
            />
            <StatCell
              label="Active frequency"
              value={systemStats?.active_frequency_hz
                  ? (systemStats.active_frequency_hz / 1e6).toFixed(3) + ' MHz'
                  : '---'}
              colour={'var(--neon-cyan)'}
            />
          </div>

          {/* Scan, backlog and queue counters. */}
          <div className="gc-stat-row gc-stat-row-three">
            <StatCell
              label="Scan count"
              value={String(systemStats?.scan_count ?? 0).padStart(5, '0')}
              colour={'var(--neon-amber)'}
            />
            <StatCell
              label="Backlog"
              value={String(systemStats?.last_backlog ?? 0).padStart(3, '0')}
              colour={'var(--neon-amber)'}
            />
            <StatCell
              label="In queue"
              value={String(systemStats?.queue_depth ?? 0).padStart(3, '0')}
              colour={'var(--neon-amber)'}
            />
          </div>

          {/* Model inference timing and classification count. */}
          <div className="gc-stat-row gc-stat-row-two">
            <StatCell
              label="LLM inference"
              value={systemStats?.llm_last_inference_ms != null
                  ? Math.round(systemStats.llm_last_inference_ms) + ' ms'
                  : '--- ms'}
              colour={'var(--neon-magenta)'}
            />
            <StatCell
              label="Classified"
              value={String(systemStats?.llm_call_count ?? 0).padStart(5, '0')}
              colour={'var(--neon-magenta)'}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
