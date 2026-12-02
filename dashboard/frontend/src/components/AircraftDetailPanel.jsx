import { useMemo } from 'react'
import { hasPosition, isValidContact } from './radar/projection.js'
import {
  formatAltitude,
  formatSpeed,
  formatTrack,
  formatVerticalRate,
  formatBearing,
} from '../utils/aircraftFormat.js'

/**
 * Render glass cockpit cards for in-range contacts and the selected aircraft.
 * The list shares the scope's valid-contact rule but stays independent of
 * tuning. Rows retain click and Enter/Space selection. The pinned card reads
 * the full aircraft map, preserving identity through position-less frames.
 * Missing fields keep their placeholders without units. Vertical rate is
 * numeric in ft/min, retaining the shared formatter's missing/zero rule.
 * Passive receive display only; no additional data is requested.
 *
 * @param {Object} adsbAircraft - Map of ICAO address to aircraft state
 * @param {number} maxRangeNm - Maximum displayed range in nautical miles
 * @param {string|null} selectedIcao - Currently selected ICAO address
 * @param {Function} onSelectAircraft - Select or toggle the given ICAO
 */
export default function AircraftDetailPanel({
  adsbAircraft = {},
  maxRangeNm = 40,
  selectedIcao = null,
  onSelectAircraft,
}) {
  // Neither list nor heard count is frequency-gated. Sort by callsign or ICAO.
  const contacts = useMemo(() => (
    Object.values(adsbAircraft)
      .filter((ac) => isValidContact(ac, maxRangeNm))
      .sort((a, b) => (a.callsign || a.icao).localeCompare(b.callsign || b.icao))
  ), [adsbAircraft, maxRangeNm])

  // Heard aircraft take priority over positioned aircraft outside the range.
  const heardNoPosition = contacts.length === 0
    ? Object.values(adsbAircraft).filter((ac) => !hasPosition(ac)).length
    : 0

  // Keep selected identity through invalid frames; a missing ICAO is unselected.
  const selected = selectedIcao ? (adsbAircraft[selectedIcao] ?? null) : null

  /** Combine padded bearing and one-decimal range, or one whole placeholder. */
  const formatBearingRange = (bearing, range) => {
    if (bearing === null || bearing === undefined) return '—'
    if (range === null || range === undefined) return '—'
    return `${formatBearing(bearing)} ${range.toFixed(1)}`
  }

  /** Render a numeric value and a separate dim unit only when it is known. */
  const measurement = (value, unit = null) => (
    <span className="radar-detail-value">
      <span className="num">{value}</span>
      {value !== '—' && unit && <small className="radar-detail-unit"> {unit}</small>}
    </span>
  )

  return (
    <div className="radar-detail-panel">
      <section className="gc-card radar-detail-list-card">
        <div className="gc-card-header">
          <h2 className="gc-card-title">In range</h2>
          <span className="gc-meta">Select to pin</span>
        </div>
        <div className="radar-detail-list-header">
          <span>Callsign</span>
          <span>Altitude ft</span>
          <span>Track</span>
          <span>Speed kt</span>
        </div>
        <div className="radar-detail-list gc-scroll">
          {contacts.length === 0 ? (
            <div className="radar-detail-list-empty">
              {heardNoPosition > 0 ? `${heardNoPosition} heard, no position yet` : 'No in-range contacts'}
            </div>
          ) : (
            contacts.map((ac) => (
              <div
                key={ac.icao}
                data-testid="radar-detail-row"
                data-icao={ac.icao}
                role="button"
                tabIndex={0}
                aria-label={ac.callsign || ac.icao}
                aria-pressed={ac.icao === selectedIcao}
                className={
                  ac.icao === selectedIcao
                    ? 'radar-detail-row radar-detail-row-selected'
                    : 'radar-detail-row'
                }
                onClick={() => onSelectAircraft?.(ac.icao)}
                onKeyDown={(e) => {
                  // Ignore keys bubbling from descendants; Space must not scroll.
                  if (e.target !== e.currentTarget) return
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  if (e.key === ' ') e.preventDefault()
                  onSelectAircraft?.(ac.icao)
                }}
              >
                <span>{ac.callsign || '—'}</span>
                <span className="num">{formatAltitude(ac.altitude_ft)}</span>
                <span className="num">{formatTrack(ac.track)}</span>
                <span className="num">{formatSpeed(ac.groundspeed)}</span>
              </div>
            ))
          )}
        </div>
      </section>
      <section className="gc-card radar-detail-pinned-card">
        <div className="gc-card-header">
          <h2 className="gc-card-title">Selected aircraft</h2>
          {selected && <span className="gc-badge gc-badge-accent">Pinned</span>}
        </div>
        <div className="radar-detail-pinned" data-testid="radar-detail-pinned">
          {!selected ? (
            <div className="radar-detail-pinned-placeholder">
              Select an aircraft on the scope or in the list
            </div>
          ) : (
            <>
              <div className="radar-detail-identity">
                <div>
                  <h3 className="radar-detail-callsign">{selected.callsign || '—'}</h3>
                  <div className="radar-detail-icao">
                    <span>ICAO</span> <span className="num">{selected.icao ?? '—'}</span>
                  </div>
                </div>
                <div className="radar-detail-field radar-detail-squawk">
                  <span className="radar-detail-label">Squawk</span>
                  {measurement(selected.squawk ?? '—')}
                </div>
              </div>
              <div className="radar-detail-grid">
                <div className="radar-detail-field">
                  <span className="radar-detail-label">Bearing and range</span>
                  {measurement(formatBearingRange(selected.bearing_deg, selected.range_nm), 'NM')}
                </div>
                <div className="radar-detail-field">
                  <span className="radar-detail-label">Altitude</span>
                  {measurement(formatAltitude(selected.altitude_ft), 'ft')}
                </div>
                <div className="radar-detail-field">
                  <span className="radar-detail-label">Track</span>
                  {measurement(formatTrack(selected.track))}
                </div>
                <div className="radar-detail-field">
                  <span className="radar-detail-label">Groundspeed</span>
                  {measurement(formatSpeed(selected.groundspeed), 'kt')}
                </div>
                <div className="radar-detail-field radar-detail-field-wide">
                  <span className="radar-detail-label">Vertical rate</span>
                  {measurement(
                    formatVerticalRate(selected.vertical_rate) === '—'
                      ? '—'
                      : formatAltitude(selected.vertical_rate),
                    'ft/min',
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  )
}
