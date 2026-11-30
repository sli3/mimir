import {
  buildCaptureVerdict,
  VERDICT_WIDE,
  VERDICT_NARROW,
  VERDICT_BURST,
  VERDICT_FALLBACK,
} from './ManualCaptureButton.jsx'

export { VERDICT_WIDE, VERDICT_NARROW, VERDICT_BURST, VERDICT_FALLBACK }

/**
 * Render capture results as a glass cockpit card using parent-owned state.
 * Idle shows "NO CAPTURE YET"; pending shows "Capturing…". A saved verdict,
 * measurements and path use role="status" with polite announcements, while
 * failures use role="alert". The controls hook owns the state machine so the
 * capture button can stay in the band bar and this card in Signal record.
 *
 * @param {object} props
 * @param {object} props.state - Idle, pending, saved or failed capture state.
 */
export default function CaptureResultPanel({ state }) {
  const status = state?.status ?? 'idle'
  const okState = status === 'ok'
  const pendingState = status === 'pending'
  const failureState = status === 'error'
    || status === 'timeout'
    || status === 'scanner_unavailable'
    || status === 'transport_error'
    || status === 'unexpected'

  const captureResult = okState
    ? {
        fingerprint: state.fingerprint ?? null,
        is_burst: state.is_burst ?? false,
      }
    : null
  const verdict = okState ? buildCaptureVerdict(captureResult) : null
  const fp = okState && state.fingerprint ? state.fingerprint : null

  return (
    <div className="gc-card gc-capture-card">
      <div className="gc-card-header">
        <span className="gc-card-title">
          Capture result
        </span>
      </div>
      <div className="gc-card-body gc-capture-body">
        {status === 'idle' && (
          <div
            className="gc-notice gc-notice-compact"
          >
            NO CAPTURE YET
          </div>
        )}
        {pendingState && (
          <div
            className="gc-notice gc-notice-compact gc-warn"
          >
            Capturing…
          </div>
        )}
        {okState && (
          <div
            className="manual-capture-result gc-capture-result"
            data-testid="manual-capture-result"
            role="status"
            aria-live="polite"
          >
            <div className={`manual-capture-verdict manual-capture-verdict-${verdict.category}`}>
              {verdict.verdict}
            </div>
            <div className="manual-capture-numbers">
              {typeof fp?.occupied_bins === 'number' && (
                <span className="gc-capture-number num">
                  occupied bins: {fp.occupied_bins}
                </span>
              )}
              {typeof fp?.snr_db === 'number' && (
                <span className="gc-capture-number num">
                  {' '}SNR: {fp.snr_db.toFixed(1)} dB
                </span>
              )}
              {typeof fp?.peak_freq_hz === 'number' && (
                <span className="gc-capture-number num">
                  {' '}peak: {(fp.peak_freq_hz / 1e6).toFixed(3)} MHz
                </span>
              )}
            </div>
            {state.file && (
              <div
                className="manual-capture-file num"
              >
                {state.file}
              </div>
            )}
          </div>
        )}
        {failureState && (
          <div
            className="manual-capture-result manual-capture-result-error"
            data-testid="manual-capture-result"
            role="alert"
          >
            {state.message}
          </div>
        )}
      </div>
    </div>
  )
}
