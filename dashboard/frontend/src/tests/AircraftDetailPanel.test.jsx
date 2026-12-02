import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

import AircraftDetailPanel from '../components/AircraftDetailPanel.jsx'
import { formatVerticalRate } from '../utils/aircraftFormat.js'

// Every fixture is a valid in-range contact by default (isValidContact
// checks bearing_deg and range_nm only). Altitudes are kept under 1000
// so locale grouping never enters the assertions.
const makeAircraft = (overrides = {}) => ({
  icao: 'ABC123',
  callsign: 'QFA1',
  altitude_ft: 500,
  groundspeed: 450,
  track: 270,
  squawk: '2000',
  vertical_rate: 0,
  bearing_deg: 45,
  range_nm: 10,
  receivedAt: Date.now(),
  ...overrides,
})

describe('AircraftDetailPanel', () => {
  it('exposes named, focusable row buttons and selected state', () => {
    render(<AircraftDetailPanel selectedIcao="ABC123" adsbAircraft={{
      ABC123: makeAircraft(),
      DEF456: makeAircraft({ icao: 'DEF456', callsign: null }),
    }} />)
    const selected = screen.getByRole('button', { name: 'QFA1' })
    expect(selected).toHaveAttribute('tabindex', '0')
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'DEF456' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('selects rows only for direct Enter or Space keys and prevents Space scrolling', () => {
    const onSelectAircraft = vi.fn()
    render(<AircraftDetailPanel adsbAircraft={{ ABC123: makeAircraft() }} onSelectAircraft={onSelectAircraft} />)
    const row = screen.getByRole('button', { name: 'QFA1' })
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onSelectAircraft).toHaveBeenLastCalledWith('ABC123')
    expect(fireEvent.keyDown(row, { key: ' ', cancelable: true })).toBe(false)
    expect(onSelectAircraft).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(row, { key: 'ArrowDown' })
    fireEvent.keyDown(row.querySelector('span'), { key: 'Enter' })
    fireEvent.keyDown(row.querySelector('span'), { key: ' ' })
    expect(onSelectAircraft).toHaveBeenCalledTimes(2)
  })

  it('wraps a bearing of 360 degrees to 000 in the combined readout', () => {
    render(<AircraftDetailPanel selectedIcao="ABC123" adsbAircraft={{
      ABC123: makeAircraft({ bearing_deg: 360, range_nm: 12.3 }),
    }} />)
    expect(within(screen.getByTestId('radar-detail-pinned')).getByText('000° 12.3')).toBeInTheDocument()
  })

  it.each([
    { bearing_deg: null }, { bearing_deg: undefined },
    { range_nm: null }, { range_nm: undefined },
  ])('keeps the whole bearing/range placeholder for missing input %j', (missing) => {
    render(<AircraftDetailPanel selectedIcao="ABC123" adsbAircraft={{
      ABC123: makeAircraft(missing),
    }} />)
    const label = within(screen.getByTestId('radar-detail-pinned')).getByText('Bearing and range')
    expect(label.parentElement.querySelector('.radar-detail-value')).toHaveTextContent(/^—$/)
  })

  it('renders the empty list state and the no-selection placeholder', () => {
    render(
      <AircraftDetailPanel adsbAircraft={{}} maxRangeNm={40} />
    )
    expect(screen.getByText('No in-range contacts')).toBeInTheDocument()
    expect(screen.getByText('Select an aircraft on the scope or in the list')).toBeInTheDocument()
  })

  it('renders one row per in-range contact and skips invalid contacts', () => {
    const adsbAircraft = {
      ABC123: makeAircraft(),
      DEF456: makeAircraft({ icao: 'DEF456', callsign: 'VOZ2' }),
      // Null bearing: not a valid contact, must not appear in the list.
      GHI789: makeAircraft({ icao: 'GHI789', callsign: 'QLK3', bearing_deg: null }),
      // Out of range on a 40 NM scope: excluded.
      JKL012: makeAircraft({ icao: 'JKL012', callsign: 'JST4', range_nm: 45 }),
    }
    const { container } = render(
      <AircraftDetailPanel adsbAircraft={adsbAircraft} maxRangeNm={40} />
    )
    expect(container.querySelectorAll('[data-testid="radar-detail-row"]').length).toBe(2)
    expect(screen.getByText('QFA1')).toBeInTheDocument()
    expect(screen.getByText('VOZ2')).toBeInTheDocument()
    expect(screen.queryByText('QLK3')).toBeNull()
    expect(screen.queryByText('JST4')).toBeNull()
  })

  it('reports aircraft heard without a position without requiring a tuning prop', () => {
    render(<AircraftDetailPanel adsbAircraft={{
      ABC123: makeAircraft({ bearing_deg: null }),
      DEF456: makeAircraft({ icao: 'DEF456', range_nm: undefined }),
    }} />)
    // Like its contacts list, the panel has no frequency gate.
    expect(screen.getByText('2 heard, no position yet')).toBeInTheDocument()
    expect(screen.queryByText('No in-range contacts')).toBeNull()
    expect(screen.queryByTestId('radar-detail-row')).toBeNull()
  })

  it('shows no in-range contacts for a positioned aircraft outside the displayed range', () => {
    render(<AircraftDetailPanel adsbAircraft={{
      ABC123: makeAircraft({ range_nm: 45 }),
    }} maxRangeNm={40} />)
    expect(screen.getByText('No in-range contacts')).toBeInTheDocument()
    expect(screen.queryByText(/heard, no position yet/)).toBeNull()
  })

  it('prioritises heard aircraft over positioned aircraft outside the displayed range', () => {
    render(<AircraftDetailPanel adsbAircraft={{
      ABC123: makeAircraft({ range_nm: 45 }),
      DEF456: makeAircraft({ icao: 'DEF456', bearing_deg: null }),
    }} maxRangeNm={40} />)
    expect(screen.getByText('1 heard, no position yet')).toBeInTheDocument()
    expect(screen.queryByText('No in-range contacts')).toBeNull()
  })

  it('renders the em-dash placeholder for every missing field without skipping the row', () => {
    const adsbAircraft = {
      ABC123: makeAircraft({
        callsign: null,
        altitude_ft: null,
        track: null,
        groundspeed: null,
      }),
    }
    const { container } = render(
      <AircraftDetailPanel adsbAircraft={adsbAircraft} maxRangeNm={40} />
    )
    const rows = container.querySelectorAll('[data-testid="radar-detail-row"]')
    expect(rows.length).toBe(1)
    const cells = rows[0].querySelectorAll('span')
    expect(cells.length).toBe(4)
    for (const cell of cells) {
      expect(cell.textContent).toBe('—')
    }
    // A missing groundspeed must not gain a bare "kt" suffix.
    expect(rows[0].textContent).not.toContain('kt')
  })

  it('renders populated row numbers with units in the headers', () => {
    const adsbAircraft = { ABC123: makeAircraft() }
    const { container } = render(
      <AircraftDetailPanel adsbAircraft={adsbAircraft} maxRangeNm={40} />
    )
    const row = container.querySelector('[data-testid="radar-detail-row"]')
    expect(row.textContent).toContain('QFA1')
    expect(row.textContent).toContain('500')
    expect(row.textContent).toContain('270°')
    expect(within(row).getByText('450')).toBeInTheDocument()
    expect(row.textContent).not.toContain('kt')
    for (const header of ['Callsign', 'Altitude ft', 'Track', 'Speed kt']) {
      expect(screen.getByText(header)).toBeInTheDocument()
    }
  })

  it('fires onSelectAircraft with the correct icao when a row is clicked', () => {
    const onSelectAircraft = vi.fn()
    const adsbAircraft = {
      ABC123: makeAircraft(),
      DEF456: makeAircraft({ icao: 'DEF456', callsign: 'VOZ2' }),
    }
    const { container } = render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        onSelectAircraft={onSelectAircraft}
      />
    )
    fireEvent.click(container.querySelector('[data-icao="DEF456"]'))
    expect(onSelectAircraft).toHaveBeenCalledTimes(1)
    expect(onSelectAircraft).toHaveBeenCalledWith('DEF456')
  })

  it('applies the selected-row highlight class only to the selected row', () => {
    const adsbAircraft = {
      ABC123: makeAircraft(),
      DEF456: makeAircraft({ icao: 'DEF456', callsign: 'VOZ2' }),
    }
    const { container } = render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    expect(container.querySelector('[data-icao="ABC123"]').className)
      .toContain('radar-detail-row-selected')
    expect(container.querySelector('[data-icao="DEF456"]').className)
      .not.toContain('radar-detail-row-selected')
  })

  it('shows the pinned placeholder without a badge when there is no selection', () => {
    render(
      <AircraftDetailPanel
        adsbAircraft={{ ABC123: makeAircraft() }}
        maxRangeNm={40}
        selectedIcao={null}
      />
    )
    const pinned = screen.getByTestId('radar-detail-pinned')
    expect(pinned).toBeInTheDocument()
    expect(screen.getByText('Select an aircraft on the scope or in the list')).toBeInTheDocument()
    // Identity and pin badge appear only for a selected aircraft.
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.queryByText('Squawk')).toBeNull()
  })

  it('shows the placeholder when the selected icao is no longer present', () => {
    render(
      <AircraftDetailPanel
        adsbAircraft={{ ABC123: makeAircraft() }}
        maxRangeNm={40}
        selectedIcao="ZZZ999"
      />
    )
    expect(screen.getByText('Select an aircraft on the scope or in the list')).toBeInTheDocument()
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('shows the full detail grid when a matching aircraft is selected', () => {
    const adsbAircraft = {
      ABC123: makeAircraft({ vertical_rate: 1200 }),
    }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    // Identity and numeric tiles belong to the pinned card; scope values
    // that also appear in the contact list.
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    expect(screen.getByText('Pinned')).toBeInTheDocument()
    expect(pinned.getByText('ICAO')).toBeInTheDocument()
    expect(pinned.getByText('Squawk')).toBeInTheDocument()
    expect(pinned.getByText('QFA1')).toBeInTheDocument()
    expect(pinned.getByText('ABC123')).toBeInTheDocument()
    expect(pinned.getByText('2000')).toBeInTheDocument()
    // Measurement labels carry separate dim units.
    expect(pinned.getByText('Altitude')).toBeInTheDocument()
    expect(pinned.getByText('Track')).toBeInTheDocument()
    expect(pinned.getByText('Groundspeed')).toBeInTheDocument()
    expect(pinned.getByText('Vertical rate')).toBeInTheDocument()
    expect(pinned.getByText('500')).toBeInTheDocument()
    expect(pinned.getByText('270°')).toBeInTheDocument()
    expect(pinned.getByText('450')).toBeInTheDocument()
    expect(pinned.getByText((text) => text === (1200).toLocaleString())).toBeInTheDocument()
    expect(pinned.getByText('ft/min')).toBeInTheDocument()
    expect(screen.queryByText('Select an aircraft on the scope or in the list')).toBeNull()
  })

  it('renders the em-dash for missing fields inside the pinned detail grid', () => {
    const adsbAircraft = {
      ABC123: makeAircraft({
        callsign: null,
        squawk: null,
        altitude_ft: null,
        track: null,
        groundspeed: null,
        vertical_rate: null,
      }),
    }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    // Callsign, squawk, altitude, track, groundspeed, vertical rate are
    // all missing: six em-dash placeholders in the pinned grid (the
    // list row has its own placeholders, so scope the count to the
    // pinned section), ICAO still present.
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    expect(pinned.getAllByText('—').length).toBe(6)
    expect(pinned.getByText('ABC123')).toBeInTheDocument()
  })

  it('renders the squawk value in the pinned detail when present (Phase 54)', () => {
    const adsbAircraft = {
      ABC123: makeAircraft({ squawk: '2000' }),
    }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    expect(pinned.getByText('Squawk')).toBeInTheDocument()
    expect(pinned.getByText('2000')).toBeInTheDocument()
  })

  it('renders the em-dash for squawk when null (Phase 54)', () => {
    const adsbAircraft = {
      ABC123: makeAircraft({ squawk: null }),
    }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    // The squawk field specifically: label present, value is the em-dash.
    const squawkField = pinned.getByText('Squawk').closest('.radar-detail-field')
    expect(within(squawkField).getByText('—')).toBeInTheDocument()
  })

  it('renders the combined bearing/range field in the pinned detail grid (Phase 55)', () => {
    // Default fixture: bearing_deg 45, range_nm 10.
    const adsbAircraft = { ABC123: makeAircraft() }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    expect(pinned.getByText('Bearing and range')).toBeInTheDocument()
    expect(pinned.getByText('045° 10.0')).toBeInTheDocument()
  })

  it('zero-pads a single-digit bearing to three characters (Phase 55)', () => {
    const adsbAircraft = { ABC123: makeAircraft({ bearing_deg: 5 }) }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    expect(pinned.getByText('005° 10.0')).toBeInTheDocument()
  })

  it('renders the em-dash for bearing/range when bearing_deg is null (Phase 55)', () => {
    const adsbAircraft = { ABC123: makeAircraft({ bearing_deg: null }) }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    const field = pinned.getByText('Bearing and range').closest('.radar-detail-field')
    expect(within(field).getByText('—')).toBeInTheDocument()
    // The whole field is the placeholder with no partial bearing or NM unit.
    expect(field.textContent).not.toContain('NM')
  })

  it('renders the em-dash for bearing/range when range_nm is null (Phase 55)', () => {
    const adsbAircraft = { ABC123: makeAircraft({ range_nm: null }) }
    render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
      />
    )
    const pinned = within(screen.getByTestId('radar-detail-pinned'))
    const field = pinned.getByText('Bearing and range').closest('.radar-detail-field')
    expect(within(field).getByText('—')).toBeInTheDocument()
    expect(field.textContent).not.toContain('°')
  })
})

describe('AircraftDetailPanel deselect toggle contract (Phase 54)', () => {
  // The toggle itself lives in RadarPage (the state owner). The panel's
  // contract is simply: always call onSelectAircraft with the icao of the
  // clicked row, even when that row is the currently selected one. The
  // panel never decides to deselect itself.
  it('calls onSelectAircraft with the icao even for the currently selected row', () => {
    const onSelectAircraft = vi.fn()
    const adsbAircraft = { ABC123: makeAircraft() }
    const { container } = render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
        onSelectAircraft={onSelectAircraft}
      />
    )
    fireEvent.click(container.querySelector('[data-icao="ABC123"]'))
    expect(onSelectAircraft).toHaveBeenCalledTimes(1)
    expect(onSelectAircraft).toHaveBeenCalledWith('ABC123')
  })

  it('calls onSelectAircraft with the icao for a non-selected row', () => {
    const onSelectAircraft = vi.fn()
    const adsbAircraft = {
      ABC123: makeAircraft(),
      DEF456: makeAircraft({ icao: 'DEF456', callsign: 'VOZ2' }),
    }
    const { container } = render(
      <AircraftDetailPanel
        adsbAircraft={adsbAircraft}
        maxRangeNm={40}
        selectedIcao="ABC123"
        onSelectAircraft={onSelectAircraft}
      />
    )
    fireEvent.click(container.querySelector('[data-icao="DEF456"]'))
    expect(onSelectAircraft).toHaveBeenCalledWith('DEF456')
  })
})

describe('formatVerticalRate', () => {
  it('classifies a genuine climb above the 200 ft/min dead-zone', () => {
    expect(formatVerticalRate(201)).toBe('Climbing')
    expect(formatVerticalRate(1200)).toBe('Climbing')
  })

  it('classifies a genuine descent below the 200 ft/min dead-zone', () => {
    expect(formatVerticalRate(-201)).toBe('Descending')
    expect(formatVerticalRate(-900)).toBe('Descending')
  })

  it('classifies rates inside the dead-zone as Level, boundaries included', () => {
    expect(formatVerticalRate(200)).toBe('Level')
    expect(formatVerticalRate(-200)).toBe('Level')
    expect(formatVerticalRate(150)).toBe('Level')
    expect(formatVerticalRate(-150)).toBe('Level')
    expect(formatVerticalRate(1)).toBe('Level')
  })

  it('renders the em-dash placeholder for zero, null, undefined and NaN', () => {
    expect(formatVerticalRate(0)).toBe('—')
    expect(formatVerticalRate(null)).toBe('—')
    expect(formatVerticalRate(undefined)).toBe('—')
    expect(formatVerticalRate(NaN)).toBe('—')
  })
})
