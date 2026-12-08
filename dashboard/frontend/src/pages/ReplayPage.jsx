// Glass cockpit replay page for comparing saved capture fingerprints.
import { useEffect, useMemo, useState } from 'react'
import useCaptures from '../hooks/useCaptures.js'
import useReplay from '../hooks/useReplay.js'
import HeaderBar from '../components/HeaderBar.jsx'
import { BAND_GROUPS } from '../constants/bands.js'
import { freqMatches } from '../utils/frequency.js'
import './ReplayPage.css'

// Recorded captures can sit off the canonical frequency: ISM at 915.825 MHz
// is 825 kHz from 915 MHz, beyond the shared 100 kHz FREQ_TOLERANCE_HZ.
// This 1 MHz window around each band's single canonical centre is not the
// whole band: FM at 100.1 MHz and aviation at 119 MHz fall into OTHER.
// 1 MHz stays below half the smallest canonical gap (AVIATION at 127 MHz
// to ACARS at 129.125 MHz, 2.125 MHz), so captures cannot match two bands.
const REPLAY_BAND_TOLERANCE_HZ = 1_000_000

/** Return the canonical band label near a finite frequency, or OTHER. */
function bandLabelFor(freqHz) {
  if (!Number.isFinite(freqHz)) return 'OTHER'
  return BAND_GROUPS.flatMap((group) => group.bands)
    .find((band) => freqMatches(freqHz, band.freq_hz, REPLAY_BAND_TOLERANCE_HZ))
    ?.label ?? 'OTHER'
}

/**
 * Format a centre frequency in Hz as "<MHz> MHz" with one decimal place.
 * Missing and non-finite values render as '--- MHz'.
 */
function formatFreqMHz(freqHz) {
  if (!Number.isFinite(freqHz)) return '--- MHz'
  return `${(freqHz / 1e6).toFixed(1)} MHz`
}

/**
 * Format an ISO timestamp string into a short human-readable form.
 */
function formatTimestamp(isoString) {
  if (typeof isoString !== 'string' || !isoString) return '---'
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return '---'
  return date.toLocaleString('en-AU', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * Format a signed numeric delta. Returns "+X" or "-X" without changing
 * the magnitude formatting. Null, undefined and non-finite values render
 * as "---".
 */
function formatSignedDelta(value, decimals = 2) {
  if (value === null || value === undefined) return '---'
  const num = Number(value)
  if (!Number.isFinite(num)) return '---'
  const sign = num >= 0 ? '+' : '-'
  return `${sign}${Math.abs(num).toFixed(decimals)}`
}

// BURST_MARGIN_DB mirrors core/pipeline/features.py:BURST_MARGIN_DB
// (paired via tests/dashboard/test_replay_burst_thresholds.py).
// MAX_OBSERVED_EXCESS_DB is empirical — observed 11.27 dB ceiling across
// two independent ADS-B captures in Phase 72 (-2.6 to 11.3 dB range).
// Recalibrate after field sessions that move the ceiling.
const BURST_MARGIN_DB = 6.0
const MAX_OBSERVED_EXCESS_DB = 11.27

// RGB tuples mirror --ok / --warn in theme/glass-cockpit.css.
// Used for sRGB interpolation between t=0 and t=1.
const OK_RGB = [61, 220, 151]
const WARN_RGB = [242, 181, 68]

/**
 * Map a burst_excess_db value to a 0-1 intensity for the visual overlay.
 *
 * 0 means "at or below the backend burst threshold" (no visual change).
 * 1 means "at the empirical ceiling observed across ADS-B captures".
 * Null, undefined, non-finite or negative values use the empty overlay.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function burstIntensity(burstExcessDb) {
  if (!Number.isFinite(burstExcessDb) || burstExcessDb < 0) return 0
  const t = (burstExcessDb - BURST_MARGIN_DB) / (MAX_OBSERVED_EXCESS_DB - BURST_MARGIN_DB)
  return Math.max(0, Math.min(1, t))
}

/**
 * Interpolate between the glass cockpit ok and warn colours for intensity t.
 * Endpoints return semantic CSS tokens; intermediate values use sRGB tuples.
 */
function interpolateBurstColour(t) {
  if (t <= 0) return 'var(--ok)'
  if (t >= 1) return 'var(--warn)'
  const r = Math.round(OK_RGB[0] * (1 - t) + WARN_RGB[0] * t)
  const g = Math.round(OK_RGB[1] * (1 - t) + WARN_RGB[1] * t)
  const b = Math.round(OK_RGB[2] * (1 - t) + WARN_RGB[2] * t)
  return `rgb(${r}, ${g}, ${b})`
}

/**
 * Build a box-shadow ring for mismatched cells that intensifies with t.
 * At t=0 no shadow is emitted; positive intensity adds a warn-coloured ring.
 */
function burstRingStyle(t) {
  if (t <= 0) return {}
  return {
    boxShadow: `0 0 0 ${2 + 3 * t}px var(--warn), 0 0 ${6 + 8 * t}px ${1 + 2 * t}px var(--warn)`,
  }
}

/**
 * Render a glass cockpit row of the seven-field comparison. Does NOT hardcode the
 * field names - it iterates the per-chunk field_results dict supplied by
 * /api/replay. deltaFormat chooses exponential deltas; missing numeric
 * values render as '---' without coercing null to zero.
 */
function FieldRow({ name, saved, replayed, match, deltaDb, delta, deltaFormat }) {
  // Only the three dB-scale fields carry a delta_db value.
  const isDbField = deltaDb !== undefined
  let deltaText = ''
  if (isDbField) {
    deltaText = `${formatSignedDelta(deltaDb, 2)} dB`
  } else if (deltaFormat === 'exponential') {
    // Follow the API format hint and preserve missing deltas as empty values.
    const num = delta === null || delta === undefined ? NaN : Number(delta)
    deltaText = Number.isFinite(num) ? num.toExponential(2) : '---'
  }

  const mismatchStyle = match === false ? { color: 'var(--alert)' } : {}

  return (
    <div
      className="replay-field-row"
      data-testid={`replay-field-row-${name}`}
      style={mismatchStyle}
    >
      <span className="replay-field-name">{name}</span>
      <span className="replay-field-values num">
        <span className="replay-field-label">Saved</span> {String(saved ?? '---')}
        {' → '}
        <span className="replay-field-label">Replayed</span> {String(replayed ?? '---')}
        {deltaText ? ` (${deltaText})` : ''}
      </span>
    </div>
  )
}

/**
 * Title-case heading and replay subtitle below the shared navigation.
 */
function Header() {
  return (
    <header className="replay-header">
      <h1 className="replay-header-title">Replay</h1>
      <span className="replay-header-subtitle">Recompute saved captures, no radio used</span>
    </header>
  )
}

/**
 * Saved-capture card body with replay help, columns and grouped captures.
 * Groups follow canonical band order; captures retain API order within groups.
 */
function PickerView({ capturesState, onSelect }) {
  if (capturesState.status === 'loading') {
    return (
      <div
        className="replay-state-message"
        data-testid="captures-loading"
        role="status"
        aria-live="polite"
        style={{ color: 'var(--warn)' }}
      >
        Loading captures…
      </div>
    )
  }

  if (capturesState.status === 'failure') {
    return (
      <div
        className="replay-state-message"
        data-testid="captures-failure"
        role="alert"
        style={{ color: 'var(--alert)' }}
      >
        {capturesState.message}
      </div>
    )
  }

  if (capturesState.status === 'ok') {
    if (!capturesState.captures || capturesState.captures.length === 0) {
      return (
        <div
          className="replay-state-message"
          data-testid="captures-empty"
          style={{ color: 'var(--text-dim)' }}
        >
          No captures recorded yet
        </div>
      )
    }

    const groupedCaptures = new Map(
      [...BAND_GROUPS.flatMap((group) => group.bands.map((band) => band.label)), 'OTHER']
        .map((label) => [label, []])
    )
    capturesState.captures.forEach((entry) => {
      groupedCaptures.get(bandLabelFor(entry.core_frequency_hz)).push(entry)
    })

    return (
      <div className="replay-picker" data-testid="captures-list">
        <div className="replay-picker-help" data-testid="replay-picker-help">
          Select a capture to recompute its fingerprint from the saved samples under today&apos;s thresholds and compare it, field by field, with the values saved when it was recorded. No radio is used.
        </div>
        <div className="replay-picker-columns" data-testid="replay-picker-columns" aria-hidden="true">
          <span className="replay-row-freq">Frequency</span>
          <span className="replay-row-device">Device</span>
          <span className="replay-row-time">Captured</span>
          <span className="replay-row-chunks">Chunks</span>
          <span className="replay-row-mode">Mode</span>
        </div>
        {[...groupedCaptures].filter(([, entries]) => entries.length > 0).map(([label, entries]) => (
          <section className="replay-group" data-testid={`replay-group-${label}`} key={label}>
            <div className="replay-group-heading">{label} · {entries.length}</div>
            {entries.map((entry) => {
              const unknown = entry.mode === 'unknown'
              const modeBadge = `[${entry.mode}]`
              return (
                <button
                  type="button"
                  key={entry.filename}
                  className={`replay-row ${unknown ? 'replay-row-unknown' : ''}`}
                  data-testid={`capture-row-${entry.filename}`}
                  disabled={unknown}
                  onClick={() => onSelect(entry.filename)}
                  title={unknown ? `Unrecognised file${entry.error ? `: ${entry.error}` : ''}` : 'Replay this capture'}
                >
                  <span className="replay-row-freq num">
                    {formatFreqMHz(entry.core_frequency_hz)}
                  </span>
                  <span className="replay-row-device">{entry.device ?? '---'}</span>
                  <span className="replay-row-time num">
                    {formatTimestamp(entry.timestamp)}
                  </span>
                  <span className="replay-row-chunks num">{entry.chunk_count} chunk{entry.chunk_count === 1 ? '' : 's'}</span>
                  <span className={`replay-row-mode gc-badge ${unknown ? 'gc-badge-warn' : 'gc-badge-accent'}`}>{modeBadge}</span>
                </button>
              )
            })}
          </section>
        ))}
      </div>
    )
  }

  return null
}

/**
 * Glass cockpit one-shot summary and fields with API delta formatting hints.
 */
function OneShotResult({ result }) {
  const chunk = result.per_chunk_results[0]
  const { comparison } = chunk
  const allMatch = comparison.all_match
  const fp = chunk.replayed_fingerprint ?? {}
  const isBurst = fp.is_burst === true
  const burstExcessDb = fp.burst_excess_db
  const burstText = Number.isFinite(burstExcessDb) && burstExcessDb >= 0
    ? `${Number(burstExcessDb).toFixed(1)}dB`
    : '---dB'

  return (
    <div className="replay-result-body" data-testid="replay-oneshot-result">
      <div className="replay-summary-card gc-card">
        <span
          className="replay-status-dot"
          style={{ backgroundColor: allMatch ? 'var(--ok)' : 'var(--alert)' }}
        />
        <span className="replay-status-label">
          {allMatch ? 'Exact match' : 'Mismatch'}
        </span>
        {isBurst && (
          <span className="replay-burst-badge gc-badge gc-badge-warn" data-testid="replay-burst-badge">
            Burst {burstText}
          </span>
        )}
      </div>
      <div className="replay-fields gc-card">
        {Object.entries(comparison.field_results).map(([name, field]) => (
          <FieldRow
            key={name}
            name={name}
            saved={field.saved}
            replayed={field.replayed}
            match={field.match}
            deltaDb={field.delta_db}
            delta={field.delta}
            deltaFormat={field.delta_format}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * Glass cockpit record summary, burst analysis, grid and chunk detail cards.
 */
function RecordResult({ result }) {
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [analysisOpen, setAnalysisOpen] = useState(true)
  const { summary, per_chunk_results: chunks } = result
  const selectedChunk = chunks[selectedIndex]

  // burstStats: compute once from chunks array. Returns stats object with:
  // - total: chunk count, burstCount: chunks where is_burst=true, burstRate: burstCount/total
  // - burstMin/burstMax: range among bursty chunks only (null if none)
  // - strongestIdx/strongestVal: chunk index with max burst_excess_db among bursty
  // - fullMin/fullMax: range across ALL chunks with finite burst_excess_db (null if none)
  // - hasAnyFiniteBurst: true if any chunk has a finite burst_excess_db value
  // Empty state semantics: burstMin/burstMax/strongestVal are null when burstCount=0;
  // fullMin/fullMax are null when no finite values exist. Guarded against division-by-zero.
  const burstStats = useMemo(() => {
    const total = chunks.length
    let burstCount = 0
    let burstMin = Infinity
    let burstMax = -Infinity
    let fullMin = Infinity
    let fullMax = -Infinity
    let strongestIdx = -1
    let strongestVal = -Infinity
    for (let i = 0; i < total; i += 1) {
      const fp = chunks[i].replayed_fingerprint ?? {}
      const v = fp.burst_excess_db
      if (Number.isFinite(v)) {
        if (v < fullMin) fullMin = v
        if (v > fullMax) fullMax = v
        if (fp.is_burst === true) {
          burstCount += 1
          if (v < burstMin) burstMin = v
          if (v > burstMax) burstMax = v
          if (v > strongestVal) {
            strongestVal = v
            strongestIdx = i
          }
        }
      }
    }
    return {
      total,
      burstCount,
      burstRate: total > 0 ? burstCount / total : 0,
      burstMin: burstCount > 0 ? burstMin : null,
      burstMax: burstCount > 0 ? burstMax : null,
      strongestIdx,
      strongestVal: burstCount > 0 ? strongestVal : null,
      fullMin: Number.isFinite(fullMin) ? fullMin : null,
      fullMax: Number.isFinite(fullMax) ? fullMax : null,
      hasAnyFiniteBurst: Number.isFinite(fullMin) && Number.isFinite(fullMax),
    }
  }, [chunks])

  return (
    <div className="replay-result-body" data-testid="replay-record-result">
      <div className="replay-summary-line gc-card">
        {summary.matched_chunks}/{summary.total_chunks} chunks matched · {summary.mismatched_chunks} mismatched
      </div>
      {/* Collapsible burst analysis panel - positioned after summary line, before chunk grid.
          Shares selectedIndex state with the chunk grid (not a duplicate state). */}
      <div className="replay-burst-panel gc-card" data-testid="replay-burst-panel">
        <button
          type="button"
          className="replay-burst-panel-header gc-card-header gc-card-title"
          data-testid="replay-burst-panel-toggle"
          onClick={() => setAnalysisOpen((prev) => !prev)}
          aria-expanded={analysisOpen}
        >
          <span className="replay-burst-panel-chevron">{analysisOpen ? '▾' : '▸'}</span>
          <span>Burst analysis</span>
        </button>
        {analysisOpen && (
          <div className="replay-burst-panel-body" data-testid="replay-burst-panel-body">
            {/* 4-column desktop stat grid: burst count, burst range, strongest burst, full range (secondary) */}
            <div className="replay-burst-stat-grid" data-testid="replay-burst-stat-grid">
              {/* bursting count card */}
              <div className="gc-stat-tile replay-burst-stat-card" data-testid="burst-stat-count">
                <div className="replay-burst-stat-label gc-label">Bursts detected</div>
                <div className="replay-burst-stat-value num">
                  <strong>{burstStats.burstCount}</strong>
                  <span className="replay-burst-stat-rate"> / {burstStats.total} ({burstStats.total > 0 ? (burstStats.burstRate * 100).toFixed(1) : '0.0'}%)</span>
                </div>
              </div>

              {/* burst range card */}
              <div className="gc-stat-tile replay-burst-stat-card" data-testid="burst-stat-burst-range">
                <div className="replay-burst-stat-label gc-label">Burst excess range</div>
                <div className="replay-burst-stat-value num">
                  {burstStats.burstCount > 0 && Number.isFinite(burstStats.burstMin) && Number.isFinite(burstStats.burstMax)
                    ? `${burstStats.burstMin.toFixed(1)} – ${burstStats.burstMax.toFixed(1)} dB`
                    : <span style={{ color: 'var(--text-dim)' }}>no bursts detected in this capture</span>}
                </div>
              </div>

              {/* strongest burst card */}
              <div className="gc-stat-tile replay-burst-stat-card" data-testid="burst-stat-strongest">
                <div className="replay-burst-stat-label gc-label">Strongest burst</div>
                <div className="replay-burst-stat-value num">
                  {burstStats.burstCount > 0
                    ? `chunk ${burstStats.strongestIdx + 1} @ ${burstStats.strongestVal.toFixed(1)} dB`
                    : <span style={{ color: 'var(--text-dim)' }}>—</span>}
                </div>
              </div>

              {/* full range card — label is dimmed (see .replay-burst-stat-card-secondary
                  .replay-burst-stat-label in ReplayPage.css); value colour matches the
                  other three cards, per live-review: a value fade with no attached
                  meaning read as an unexplained inconsistency rather than a signal. */}
              <div className="gc-stat-tile replay-burst-stat-card replay-burst-stat-card-secondary" data-testid="burst-stat-full-range">
                <div className="replay-burst-stat-label gc-label">Full range</div>
                <div className="replay-burst-stat-value num">
                  {burstStats.hasAnyFiniteBurst
                    ? `${burstStats.fullMin.toFixed(1)} – ${burstStats.fullMax.toFixed(1)} dB`
                    : '—'}
                </div>
              </div>
            </div>
            {/* Legend swatches - colours mirror the grid colour logic:
                green (matched, no burst), amber (matched, burst), red (mismatch),
                red+amber ring (mismatch, burst). Uses same helpers as Phase 73. */}
            <div className="replay-burst-legend" data-testid="replay-burst-legend">
              <div className="replay-burst-legend-item">
                <span className="replay-burst-legend-swatch" style={{ backgroundColor: 'var(--ok)' }} />
                <span>matched, no burst</span>
              </div>
              <div className="replay-burst-legend-item">
                <span className="replay-burst-legend-swatch" style={{ backgroundColor: 'var(--warn)' }} />
                <span>matched, burst</span>
              </div>
              <div className="replay-burst-legend-item">
                <span className="replay-burst-legend-swatch" style={{ backgroundColor: 'var(--alert)' }} />
                <span>mismatch</span>
              </div>
              <div className="replay-burst-legend-item">
                <span
                  className="replay-burst-legend-swatch"
                  style={{
                    backgroundColor: 'var(--alert)',
                    boxShadow: '0 0 0 2px var(--warn)',
                  }}
                />
                <span>mismatch, burst</span>
              </div>
            </div>
          </div>
        )}
      </div>
      <div className="replay-chunk-grid gc-card">
        {chunks.map((chunk, idx) => {
          const matched = chunk.comparison.all_match
          const fp = chunk.replayed_fingerprint ?? {}
          const t = burstIntensity(fp.burst_excess_db)
          const cellStyle = {
            backgroundColor: matched ? interpolateBurstColour(t) : 'var(--alert)',
          }
          const ringStyle = !matched ? burstRingStyle(t) : {}
          return (
            <button
              type="button"
              key={idx}
              className={`replay-chunk-cell num ${selectedIndex === idx ? 'replay-chunk-cell-selected' : ''}`}
              data-testid={`replay-chunk-cell-${idx}`}
              onClick={() => setSelectedIndex(idx)}
              title={`Chunk ${idx + 1}: ${matched ? 'matched' : 'mismatched'}${t > 0 ? ` · burst ${t.toFixed(2)}` : ''}`}
              style={{ ...cellStyle, ...ringStyle }}
            >
              {idx + 1}
            </button>
          )
        })}
      </div>
      {selectedChunk && (
        <div className="replay-chunk-detail gc-card" data-testid="replay-chunk-detail">
          <div className="replay-chunk-detail-title gc-card-header gc-card-title">
            Chunk {selectedIndex + 1} detail
          </div>
          <div className="replay-fields gc-card">
            {Object.entries(selectedChunk.comparison.field_results).map(([name, field]) => (
              <FieldRow
                key={name}
                name={name}
                saved={field.saved}
                replayed={field.replayed}
                match={field.match}
                deltaDb={field.delta_db}
                delta={field.delta}
                deltaFormat={field.delta_format}
              />
            ))}
          </div>
          {/* Burst-excess row - shown after the seven compared fields in chunk detail.
              Has Replayed label but no Saved because BURST_EXCESS_DB was never in
              the seven saved/compared fingerprint keys (it's replay-only). */}
          <div
            className="replay-field-row replay-burst-row"
            data-testid={`replay-burst-row-${selectedIndex}`}
          >
            <span className="replay-field-name">BURST_EXCESS_DB</span>
            <span className="replay-burst-row-value num">
              {Number.isFinite(selectedChunk.replayed_fingerprint?.burst_excess_db) && selectedChunk.replayed_fingerprint?.burst_excess_db >= 0 ? (
                <>
                  <span className="replay-field-label">Replayed</span>{' '}
                  {Number(selectedChunk.replayed_fingerprint.burst_excess_db).toFixed(1)} dB
                  {selectedChunk.replayed_fingerprint?.is_burst === true ? (
                    <span
                      className="replay-burst-badge gc-badge gc-badge-warn"
                      data-testid={`replay-burst-row-badge-${selectedIndex}`}
                      style={{ marginLeft: '8px' }}
                    >
                      Burst
                    </span>
                  ) : (
                    <span
                      className="replay-burst-row-note"
                      data-testid={`replay-burst-row-note-${selectedIndex}`}
                      style={{ marginLeft: '8px', color: 'var(--text-dim)' }}
                    >
                      below {BURST_MARGIN_DB.toFixed(1)} dB threshold
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="replay-field-label">Replayed</span>{' '}
                  <span style={{ color: 'var(--text-dim)' }}>--- dB</span>
                </>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Glass cockpit results cards with replay loading, failure and success states.
 */
function ResultsView({ replayState, onBack }) {
  return (
    <div className="replay-results">
      <button
        type="button"
        className="replay-back-link gc-button"
        data-testid="replay-back-link"
        onClick={onBack}
      >
        ← Back
      </button>

      {replayState.status === 'loading' && (
        <div
          className="replay-state-message"
          data-testid="replay-loading"
          role="status"
          aria-live="polite"
          style={{ color: 'var(--warn)' }}
        >
          Replaying…
        </div>
      )}

      {replayState.status === 'failure' && (
        <div
          className="replay-state-message"
          data-testid="replay-failure"
          role="alert"
          style={{ color: 'var(--alert)' }}
        >
          {replayState.message}
        </div>
      )}

      {replayState.status === 'ok' && (
        <>
          <div className="replay-info-line gc-card" data-testid="replay-info-line">
            {replayState.result?.band_resolution?.band_key ?? '---'} · {' '}
            {formatFreqMHz(replayState.result?.file_metadata?.core_frequency_hz)} · {' '}
            {replayState.result?.band_resolution?.match ?? '---'} · {' '}
            {replayState.result?.band_resolution?.profile_source ?? '---'}
          </div>
          {replayState.result?.file_metadata?.fingerprint_field === 'mimir:fingerprint' ? (
            <OneShotResult result={replayState.result} />
          ) : (
            <RecordResult result={replayState.result} />
          )}
        </>
      )}
    </div>
  )
}

/**
 * Standalone glass cockpit /replay page.
 *
 * Lets the operator pick a saved SigMF capture and replay it through
 * the fingerprint pipeline under today's band thresholds. Consists of a
 * picker (driven by useCaptures) and a results view (driven by useReplay),
 * switched locally by selectedFilename without a page reload.
 * Returning to the picker cancels any pending replay request first.
 * Shared navigation and the page title remain above both views; page styling
 * is contained by the replay shell.
 *
 * Passive receive display only - no TX capability.
 */
export default function ReplayPage() {
  const { state: capturesState, refetch: refetchCaptures } = useCaptures()
  const { state: replayState, replay, cancel } = useReplay()
  const [selectedFilename, setSelectedFilename] = useState(null)

  useEffect(() => {
    if (selectedFilename) {
      replay(selectedFilename)
    }
  }, [selectedFilename, replay])

  const handleSelect = (filename) => {
    setSelectedFilename(filename)
  }

  const handleBack = () => {
    // Abort before showing the picker so late results cannot repopulate state.
    cancel()
    setSelectedFilename(null)
    refetchCaptures()
  }

  return (
    <div className="replay-shell">
      <HeaderBar current="replay" />
      <Header />
      <main className="replay-body">
        {selectedFilename === null ? (
          <section className="gc-card">
            <div className="gc-card-header">
              <h2 className="gc-card-title">Saved captures</h2>
            </div>
            <div className="gc-card-body">
              <PickerView capturesState={capturesState} onSelect={handleSelect} />
            </div>
          </section>
        ) : (
          <ResultsView replayState={replayState} onBack={handleBack} />
        )}
      </main>
    </div>
  )
}
