import React from 'react'
import { BAND_GROUPS } from '../constants/bands.js'
import CaptureButton from './CaptureButton.jsx'
import RecordButton from './RecordButton.jsx'

const GROUP_LABELS = {
  BROADCAST: 'Broadcast',
  'AVIATION BAND': 'Aviation band',
  MARITIME: 'Maritime',
  'DATA / IoT': 'Data / IoT',
}

/**
 * Render grouped glass cockpit band chips and capture controls with accessible tooltips.
 * Use the shared label size and keep unsupported bands greyed at 0.6 opacity.
 * Props: focusedFreq, focusFrequency, unsupportedBands, adsbAircraftList,
 * adsbAircraftHistory, customInput, setCustomInput, handleKeyDown, handleTune,
 * handleCaptureClick, capturePending, recording, handleRecordClick, recordElapsedSec,
 * recordWarning, recordResult (successful saves include a cap_reached flag).
 */
export default function BandNavBar({
  focusedFreq,
  focusFrequency,
  unsupportedBands,
  adsbAircraftList,
  adsbAircraftHistory,
  customInput,
  setCustomInput,
  handleKeyDown,
  handleTune,
  handleCaptureClick,
  capturePending,
  recording,
  handleRecordClick,
  recordElapsedSec,
  recordWarning,
  recordResult,
}) {
  return (
    <div className="gc-card gc-band-bar">
      {BAND_GROUPS.map((group, groupIdx) => (
        <React.Fragment key={group.label}>
          {groupIdx > 0 && (
            <div className="gc-band-divider" />
          )}
          <div className="gc-band-group">
            <span className="gc-band-label">
              {GROUP_LABELS[group.label]}
            </span>
            <div className="gc-band-chips">
              {group.bands.map((band) => {
                // Exact match only — custom frequencies must not highlight named band buttons.
                // isTuned() with its 2 MHz default margin causes adjacent bands (e.g. AVIATION
                // at 127 MHz and ACARS at 129.125 MHz) to both light up for a custom input.
                const active = focusedFreq === band.freq_hz
                const hasAdsb = band.label === 'ADS-B' && (adsbAircraftList.length > 0 || (adsbAircraftHistory && adsbAircraftHistory.length > 0))
                // Phase 38 — grey out bands the active device cannot
                // physically receive. Empty map (HackRF / pre-first-stats)
                // means everything renders exactly as before.
                const unsupportedReason = unsupportedBands[band.band_key]
                const isUnsupported = unsupportedReason != null
                // Phase 38-Hotfix-1: no `disabled` attribute here on
                // purpose. Native `title` tooltips do not fire on
                // HTML disabled controls (the browser removes them
                // from hit-testing, so mouseover never fires). The
                // tooltip IS the reason this row is greyed, so it
                // must be visible on hover. aria-disabled exposes the
                // status; click is blocked by the onClick omission below.
                // Do not re-add `disabled` here.
                return (
                  <button
                    key={band.freq_hz}
                    onClick={isUnsupported ? undefined : () => focusFrequency(band.freq_hz)}
                    title={isUnsupported ? unsupportedReason : undefined}
                    data-unsupported={isUnsupported ? 'true' : undefined}
                    aria-disabled={isUnsupported ? 'true' : undefined}
                    className={`gc-band-chip${active && !isUnsupported ? ' gc-band-chip-active' : ''}`}
                    style={{ opacity: isUnsupported ? 0.6 : 1 }}
                  >
                    <span>{band.label === 'AVIATION' ? 'Aviation' : band.label}{hasAdsb ? ' ●' : ''}</span>
                    <span className="gc-band-frequency num">
                      {(band.freq_hz / 1e6).toFixed(3) + ' MHz'}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </React.Fragment>
      ))}
      <div className="gc-band-controls">
        <span className="gc-label">
          Custom MHz
        </span>
        <input
          type="text"
          placeholder="e.g. 162.025"
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          onKeyDown={handleKeyDown}
          className="gc-input num"
        />
        <button
          onClick={handleTune}
          className="gc-button gc-button-primary"
        >
          Tune
        </button>
        <CaptureButton onClick={handleCaptureClick} pending={capturePending} />
        <RecordButton
          recording={recording}
          onClick={handleRecordClick}
          elapsedSec={recordElapsedSec}
          warning={recordWarning}
        />
        {recordResult && !recording && (
          <span
            data-testid="record-result"
            className="gc-record-result num" style={{ color: recordResult.status === 'ok' ? 'var(--neon-cyan)' : 'var(--neon-red)' }}
          >
            {recordResult.status === 'ok'
              ? `Recorded ${recordResult.duration_sec.toFixed(1)}s / ${recordResult.cycle_count} cycles${recordResult.cap_reached ? ' (stopped at memory cap)' : ''}`
              : `Recording failed: ${recordResult.cause}`}
          </span>
        )}
      </div>
    </div>
  )
}
