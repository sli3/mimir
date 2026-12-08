import { useState, useCallback } from 'react'
import { useSocket } from '../hooks/useSocket.js'
import useFrameInspector from '../hooks/useFrameInspector.js'
import useCaptureControls from '../hooks/useCaptureControls.js'
import WaterfallPanel from '../components/WaterfallPanel.jsx'
import SpectrometerBar from '../components/SpectrometerBar.jsx'
import SignalHistoryLog from '../components/SignalHistoryLog.jsx'
import AIReasoningPanel from '../components/AIReasoningPanel.jsx'
import CaptureResultPanel from '../components/CaptureResultPanel.jsx'
import AutoCaptureToggles from '../components/AutoCaptureToggles.jsx'
import { INITIAL_AI_REASONING } from '../constants/aiReasoning.js'
import { isAcarsTuned, isAisTuned, isAdsbTuned } from '../utils/tuning.js'
import { freqMatches } from '../utils/frequency.js'
import { OPERATOR_STATE_CONFIG, getOperatorState } from '../utils/operatorState.js'
import useFrozenDisplay from '../hooks/useFrozenDisplay.js'
import HeaderBar from '../components/HeaderBar.jsx'
import BandNavBar from '../components/BandNavBar.jsx'
import DecodedSignalsRow from '../components/DecodedSignalsRow.jsx'
import SignalDetailsPanel from '../components/SignalDetailsPanel.jsx'
import SystemStatusPanel from '../components/SystemStatusPanel.jsx'
import PanelHeader from '../components/PanelHeader.jsx'

/** Render the glass cockpit with focused-band thresholds and global auto-capture controls. */
export default function DashboardPage() {
  const socket = useSocket()
  const {
    scanResults,
    spectrumUpdates,
    systemStats,
    unsupportedBands,           // Phase 38 — device-aware band UI
    triggerArmed,
    setCaptureTrigger,
    focusedFreq,
    focusFrequency,
    aiReasoning,
    acarsMessages,
    aisVessels,
    adsbAircraft,
    adsbAircraftHistory,
    adsbRawLog,
    acarsRawLog,
    aisRawLog,
  } = socket

  const displayed = useFrozenDisplay(aiReasoning)
  const [customInput, setCustomInput] = useState('')
  const [pinnedReasoning, setPinnedReasoning] = useState(null)
  const [operatorTooltipVisible, setOperatorTooltipVisible] = useState(false)
  const [operatorFocused, setOperatorFocused] = useState(false)
  const operatorState = getOperatorState(aiReasoning)
  const operatorConfig = OPERATOR_STATE_CONFIG[operatorState]
  const pinnedTimestamp = pinnedReasoning ? pinnedReasoning.timestamp : null

  const { rawView, setRawView, pinnedFrame, setPinnedFrame, frameData } = useFrameInspector(adsbRawLog)

  const handlePinReasoning = useCallback((entry) => {
    setPinnedReasoning((prev) => {
      if (prev && prev.timestamp === entry.timestamp && prev.freq_hz === entry.center_freq_hz) {
        return null
      }
      return {
        ...INITIAL_AI_REASONING,
        freq_hz: entry.center_freq_hz,
        signal_type: entry.signal_type || null,
        confidence: entry.confidence || null,
        confidence_score: entry.confidence_score ?? null,
        au_legal_status: entry.au_legal_status || null,
        reasoning: entry.reasoning || null,
        timestamp: entry.timestamp || null,
        source: entry.source ?? null,
        snr_db: entry.snr_db ?? null,
        bandwidth_hz: entry.bandwidth_hz ?? null,
      }
    })
  }, [])

  const handleTune = useCallback(() => {
    const val = parseFloat(customInput)
    if (Number.isFinite(val) && val > 0) {
      focusFrequency(val * 1e6)
    }
  }, [customInput, focusFrequency])

  const handleKeyDown = useCallback((e) => {
    if (e.key === 'Enter') {
      handleTune()
    }
  }, [handleTune])

  const {
    captureState,
    capturePending,
    handleCaptureClick,
    recording,
    recordElapsedSec,
    recordWarning,
    recordResult,
    handleRecordClick,
    markers,
    tickAndPrune,
  } = useCaptureControls(focusedFreq)

  const adsbAircraftList = Object.values(adsbAircraft || {})
  const anyDecoderTuned = isAdsbTuned(focusedFreq)
    || isAcarsTuned(focusedFreq)
    || isAisTuned(focusedFreq)

  return (
    <div className="gc-page">
      <HeaderBar current="dashboard" />
      <main className="gc-dashboard">
        {/* Band controls remain independent of the live canvas height. */}
        <BandNavBar
          focusedFreq={focusedFreq}
          focusFrequency={focusFrequency}
          unsupportedBands={unsupportedBands}
          adsbAircraftList={adsbAircraftList}
          adsbAircraftHistory={adsbAircraftHistory}
          customInput={customInput}
          setCustomInput={setCustomInput}
          handleKeyDown={handleKeyDown}
          handleTune={handleTune}
          handleCaptureClick={handleCaptureClick}
          capturePending={capturePending}
          recording={recording}
          handleRecordClick={handleRecordClick}
          recordElapsedSec={recordElapsedSec}
          recordWarning={recordWarning}
          recordResult={recordResult}
        />

        <div className="gc-primary-grid">
          <section className="gc-group" aria-labelledby="gc-live-title">
            <h2 className="gc-group-title" id="gc-live-title">Live signal</h2>
            <div className="gc-card">
              <PanelHeader title="Waterfall" />
              {/* A definite height keeps the canvas ResizeObserver measurable. */}
              <div data-testid="waterfall" className="gc-waterfall">
                <WaterfallPanel
                  focusedFreq={focusedFreq}
                  focusFrequency={focusFrequency}
                  singleBand={true}
                  markers={markers}
                  onStripScroll={tickAndPrune}
                />
              </div>
            </div>
            <div className="gc-card gc-spectrometer">
              <PanelHeader title="Spectrometer" />
              <SpectrometerBar
                spectrumUpdates={spectrumUpdates}
                focusedFreq={focusedFreq}
                focusFrequency={focusFrequency}
                thresholdDb={freqMatches(aiReasoning?.freq_hz, focusedFreq) ? aiReasoning?.signal_threshold_db ?? null : null}
              />
            </div>
            <div className="gc-card gc-reasoning-card">
              <div className="gc-card-header">
                <span className="gc-card-title">AI reasoning</span>
                <span className="gc-meta">Holds 8s · Updates on new signal</span>
              </div>
              <div className="gc-card-body gc-scroll">
                <AIReasoningPanel
                  aiReasoning={pinnedReasoning || aiReasoning}
                  isPinned={!!pinnedReasoning}
                  onUnpin={() => setPinnedReasoning(null)}
                />
              </div>
            </div>
          </section>

          <section className="gc-group" aria-labelledby="gc-record-title">
            <h2 className="gc-group-title" id="gc-record-title">Signal record</h2>
            <SignalDetailsPanel
              displayed={displayed}
              systemStats={systemStats}
              scanResults={scanResults}
              operatorState={operatorState}
              operatorConfig={operatorConfig}
              aiReasoning={aiReasoning}
              operatorTooltipVisible={operatorTooltipVisible}
              setOperatorTooltipVisible={setOperatorTooltipVisible}
              operatorFocused={operatorFocused}
              setOperatorFocused={setOperatorFocused}
            />
            {/* Capture state and announcements remain owned by the controls hook. */}
            <CaptureResultPanel state={captureState} />
            <AutoCaptureToggles
              triggerArmed={triggerArmed}
              onToggle={setCaptureTrigger}
              unsupportedBands={unsupportedBands}
            />
          </section>
        </div>

        <section className="gc-group" aria-labelledby="gc-decoded-title">
          <h2 className="gc-group-title" id="gc-decoded-title">Decoded messages</h2>
          <DecodedSignalsRow
            focusedFreq={focusedFreq}
            anyDecoderTuned={anyDecoderTuned}
            adsbAircraft={adsbAircraft}
            adsbAircraftHistory={adsbAircraftHistory}
            acarsMessages={acarsMessages}
            acarsRawLog={acarsRawLog}
            aisVessels={aisVessels}
            aisRawLog={aisRawLog}
            adsbRawLog={adsbRawLog}
            rawView={rawView}
            setRawView={setRawView}
            pinnedFrame={pinnedFrame}
            setPinnedFrame={setPinnedFrame}
            frameData={frameData}
          />
        </section>

        <section className="gc-group" aria-labelledby="gc-system-title">
          <h2 className="gc-group-title" id="gc-system-title">System</h2>
          <div className="gc-system-grid">
            <SystemStatusPanel systemStats={systemStats} />
            <div className="gc-card gc-history-card">
              <div className="gc-card-header">
                <span className="gc-card-title">Signal history</span>
                <span className="gc-meta num">{scanResults.length} ENTRIES</span>
              </div>
              <div className="gc-card-body gc-scroll">
                <SignalHistoryLog
                  scanResults={scanResults}
                  onPinReasoning={handlePinReasoning}
                  pinnedTimestamp={pinnedTimestamp}
                />
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  )
}
