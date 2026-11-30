
/** Format a non-negative elapsed duration as mm:ss. */
function formatElapsed(totalSec) {
  const safe = Number.isFinite(totalSec) && totalSec >= 0 ? totalSec : 0
  const mm = String(Math.floor(safe / 60)).padStart(2, '0')
  const ss = String(Math.floor(safe % 60)).padStart(2, '0')
  return `${mm}:${ss}`
}

/**
 * Render the glass cockpit Record control with inline state colours and border.
 * Recording adds a pulsing dot and numeric mm:ss readout. The warning colour
 * changes at 60 seconds; the parent owns start and stop requests and timing.
 * This display does not stop a recording automatically.
 */
export default function RecordButton({ recording, onClick, elapsedSec, warning }) {
  return (
    <button
      type="button"
      data-testid="record-button"
      onClick={onClick}
      className={`gc-button gc-record-button${recording ? ' gc-record-button-active' : ''}`}
      style={{
        color: recording ? 'var(--neon-red)' : 'var(--neon-cyan)',
        border: recording ? '1px solid var(--neon-red)' : '1px solid var(--neon-cyan)',
      }}
    >
      {recording && (
        <span
          data-testid="record-dot"
          className="gc-record-dot"
        />
      )}
      Record
      {recording && (
        <span
          data-testid="record-elapsed"
          className="gc-record-elapsed num"
          style={{
            color: warning ? 'var(--neon-amber)' : 'var(--neon-red)',
          }}
        >
          {formatElapsed(elapsedSec)}
        </span>
      )}
    </button>
  )
}
