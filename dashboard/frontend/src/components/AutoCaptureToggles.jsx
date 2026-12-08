import { BAND_GROUPS } from '../constants/bands.js'
import PanelHeader from './PanelHeader.jsx'

const ARMABLE_BAND_KEYS = ['fm_broadcast', 'aprs', 'ism', 'adsb']
const BANDS = BAND_GROUPS.flatMap((group) => group.bands)

/** Render global auto-capture controls, dimming unknown or unsupported bands. */
export default function AutoCaptureToggles({ triggerArmed, onToggle, unsupportedBands = {} }) {
  return (
    <div className="gc-card">
      <PanelHeader title="Auto-capture" />
      <div className="gc-card-body">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {ARMABLE_BAND_KEYS.map((bandKey) => {
            const label = BANDS.find((band) => band.band_key === bandKey).label
            const known = triggerArmed != null && Object.prototype.hasOwnProperty.call(triggerArmed, bandKey)
            const armed = known && triggerArmed[bandKey] === true
            const unsupported = Object.prototype.hasOwnProperty.call(unsupportedBands, bandKey)
            // Unknown and unsupported bands share the same disabled treatment.
            const disabled = !known || unsupported
            return (
              <button
                key={bandKey}
                type="button"
                data-testid={`trigger-toggle-${bandKey}`}
                aria-pressed={armed}
                disabled={disabled}
                title={unsupported ? unsupportedBands[bandKey] : undefined}
                onClick={() => onToggle(bandKey, !armed)}
                className="gc-button"
                style={{
                  color: armed ? 'var(--neon-red)' : 'var(--neon-cyan)',
                  border: armed ? '1px solid var(--neon-red)' : '1px solid var(--neon-cyan)',
                  opacity: disabled ? 0.4 : 1,
                  cursor: disabled ? 'not-allowed' : 'pointer',
                }}
              >
                {label} {known ? (armed ? 'ARMED' : 'OFF') : '---'}
              </button>
            )
          })}
        </div>
        <p className="gc-meta">
          Armed bands save a capture when the signal widens past the band minimum
          {' '}(provisional), at most one per band every 30 s. Applies to every open dashboard.
        </p>
      </div>
    </div>
  )
}
