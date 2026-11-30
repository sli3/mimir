import AcarsMessagePanel from './AcarsMessagePanel.jsx'
import AisVesselPanel from './AisVesselPanel.jsx'
import AdsbAircraftPanel from './AdsbAircraftPanel.jsx'
import RawDecodePanel from './RawDecodePanel.jsx'
import FrameInspectorPanel from './FrameInspectorPanel.jsx'
import PanelHeader from './PanelHeader.jsx'
import { isAcarsTuned, isAisTuned, isAdsbTuned } from '../utils/tuning.js'

/** Render the sans fallback notice inside a decoder card. */
function NoDecoderNotice() {
  return (
    <div className="gc-notice">
      NO DECODER FOR THIS BAND
    </div>
  )
}

/**
 * Render three glass cockpit decoder cards with tuned panels and fallback notices.
 * Props: focusedFreq, anyDecoderTuned, adsbAircraft, adsbAircraftHistory,
 * acarsMessages, acarsRawLog, aisVessels, aisRawLog, adsbRawLog, rawView, setRawView,
 * pinnedFrame, setPinnedFrame, frameData.
 */
export default function DecodedSignalsRow({
  focusedFreq,
  anyDecoderTuned,
  adsbAircraft,
  adsbAircraftHistory,
  acarsMessages,
  acarsRawLog,
  aisVessels,
  aisRawLog,
  adsbRawLog,
  rawView,
  setRawView,
  pinnedFrame,
  setPinnedFrame,
  frameData,
}) {
  return (
    <div className="gc-decoded-grid">
      {/* Signal intercept card mounts only the tuned decoder. */}
      <div className="gc-card gc-decoded-card">
        <PanelHeader title="Signal intercept" colour={'var(--neon-amber)'} />
        <div className="gc-decoder-scroll">
          {isAdsbTuned(focusedFreq) && (
            <div className="gc-decoder-section gc-decoder-section-grow">
              {/* SUB-PANEL 1 — ADS-B aircraft */}
              <div className="gc-decoder-header">
                <span className="gc-card-title">
                  ADS-B aircraft
                </span>
                <div className="gc-badge gc-badge-ok">
                  ◆ <span>TUNED</span>
                </div>
              </div>
              <div className="gc-decoder-body gc-decoder-section-grow">
                <div className="gc-decoder-fill">
                  <AdsbAircraftPanel
                    adsbAircraft={adsbAircraft}
                    adsbAircraftHistory={adsbAircraftHistory}
                    focusedFreq={focusedFreq}
                  />
                </div>
              </div>
            </div>
          )}

          {isAcarsTuned(focusedFreq) && (
            <div className="gc-decoder-section">
              {/* SUB-PANEL 2 — ACARS messages
                  FIX (Phase 18b-hotfix): removed acarsMessages.length > 0 inner gate.
                  AcarsMessagePanel always mounts when tuned — component handles its own
                  empty state ("Listening..." / "Awaiting decodes...") internally. */}
              <div className="gc-decoder-header">
                <span className="gc-card-title">
                  ACARS messages
                </span>
                <div className="gc-badge gc-badge-ok">
                  ◆ <span>TUNED</span>
                </div>
              </div>
              <div className="gc-decoder-body">
                <div className="gc-message-scroll">
                  <AcarsMessagePanel
                    acarsMessages={acarsMessages}
                    focusedFreq={focusedFreq}
                    acarsRawLog={acarsRawLog}
                  />
                </div>
              </div>
            </div>
          )}

          {isAisTuned(focusedFreq) && (
            <div className="gc-decoder-section">
              {/* SUB-PANEL 3 — AIS vessels
                  162.000 MHz = dual-channel centre (matches backend BAND_PROFILES).
                  100 kHz tolerance covers both CH1 (161.975 MHz) and CH2 (162.025 MHz).
                  FIX (Phase 18b-hotfix): removed aisVessels.length > 0 inner gate.
                  AisVesselPanel always mounts when tuned — component handles its own
                  empty state ("Listening..." / "Awaiting decodes...") internally. */}
              <div className="gc-decoder-header">
                <span className="gc-card-title">
                  AIS vessels
                </span>
                <div className="gc-badge gc-badge-ok">
                  ◆ <span>TUNED</span>
                </div>
              </div>
              <div className="gc-decoder-body">
                <div className="gc-message-scroll">
                  <AisVesselPanel
                    aisMessages={aisVessels}
                    focusedFreq={focusedFreq}
                    aisRawLog={aisRawLog}
                  />
                </div>
              </div>
            </div>
          )}

          {!anyDecoderTuned && (
            <NoDecoderNotice />
          )}
        </div>
      </div>

      {/* Raw decode card is gated on ADS-B tuning. */}
      <div className="gc-card gc-decoded-card">
        {isAdsbTuned(focusedFreq) ? (
          <RawDecodePanel
            adsbRawLog={adsbRawLog}
            rawView={rawView}
            setRawView={setRawView}
            pinnedFrame={pinnedFrame}
            setPinnedFrame={setPinnedFrame}
          />
        ) : (
          <>
            <PanelHeader title="Raw decode" colour={'var(--neon-cyan)'} />
            <NoDecoderNotice />
          </>
        )}
      </div>

      {/* Frame inspector card is gated on ADS-B tuning. */}
      <div className="gc-card gc-decoded-card">
        {isAdsbTuned(focusedFreq) ? (
          <FrameInspectorPanel
            pinnedFrame={pinnedFrame}
            frameData={frameData}
            adsbRawLog={adsbRawLog}
          />
        ) : (
          <>
            <PanelHeader title="Frame inspector" colour={'var(--neon-cyan)'} />
            <NoDecoderNotice />
          </>
        )}
      </div>
    </div>
  )
}
