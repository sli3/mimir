import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

import { projectToScope, isWithinRange, isValidContact, isAdsbFrequency, hasPosition } from '../components/radar/projection.js'
import RadarScopePanel from '../components/RadarScopePanel.jsx'
import { derivePredictionVector, projectPosition } from '../utils/pathPrediction.js'
import { mergeAircraftRecord } from '../utils/mergeAircraftRecord.js'

// Scope geometry constants mirrored from RadarScopePanel.jsx so position
// assertions do not hardcode magic numbers in every test.
const SCOPE_CX = 190
const SCOPE_CY = 162.5
const SCOPE_MAX_R = 150

// Same 2-decimal rounding the component applies before writing SVG
// attributes, so projected expectations compare exactly.
const r2 = (n) => Number(n.toFixed(2))

const TUNED_FREQ = 1_090_000_000

describe('projection', () => {
  it.each([
    { bearing_deg: 0, range_nm: 0 },
    { bearing_deg: 45, range_nm: 10 },
    { bearing_deg: 90, range_nm: 50 },
  ])('recognises finite numeric position fields regardless of scope range %j', (ac) => {
    expect(hasPosition(ac)).toBe(true)
  })

  it.each([
    { bearing_deg: null, range_nm: 10 },
    { bearing_deg: undefined, range_nm: 10 },
    { bearing_deg: NaN, range_nm: 10 },
    { bearing_deg: Infinity, range_nm: 10 },
    { bearing_deg: -Infinity, range_nm: 10 },
    { bearing_deg: '45', range_nm: 10 },
    { bearing_deg: 45, range_nm: null },
    { bearing_deg: 45, range_nm: undefined },
    { bearing_deg: 45, range_nm: NaN },
    { bearing_deg: 45, range_nm: Infinity },
    { bearing_deg: 45, range_nm: -Infinity },
    { bearing_deg: 45, range_nm: '10' },
  ])('rejects missing, non-finite or non-numeric position fields %j', (ac) => {
    expect(hasPosition(ac)).toBe(false)
  })

  it.each([null, undefined, 0, NaN, 98_000_000, 1_087_999_999, 1_092_000_001])(
    'rejects non-ADS-B frequency %s with a boolean result', (freqHz) => {
      expect(isAdsbFrequency(freqHz)).toBe(false)
    }
  )

  it.each([1_088_000_000, 1_090_000_000, 1_092_000_000])(
    'accepts ADS-B frequency %s including the tolerance boundaries', (freqHz) => {
      expect(isAdsbFrequency(freqHz)).toBe(true)
    }
  )

  it('projects north bearing to top of scope', () => {
    const { x, y } = projectToScope(0, 40, 40, 100, 100, 90)
    expect(y).toBeLessThan(100)
    expect(x).toBeCloseTo(100, 5)
  })

  it('projects east bearing to right of scope', () => {
    const { x, y } = projectToScope(90, 40, 40, 100, 100, 90)
    expect(x).toBeGreaterThan(100)
    expect(y).toBeCloseTo(100, 5)
  })

  it('clamps range beyond max to the outer ring', () => {
    // Range 80 NM on a 40 NM scope must still land on the ring (rel = 1).
    const clamped = projectToScope(90, 80, 40, 100, 100, 90)
    const onRing = projectToScope(90, 40, 40, 100, 100, 90)
    expect(clamped.x).toBeCloseTo(onRing.x, 5)
    expect(clamped.y).toBeCloseTo(onRing.y, 5)
  })

  it('isWithinRange rejects null, undefined, NaN, negative and out-of-range values', () => {
    expect(isWithinRange(null, 40)).toBe(false)
    expect(isWithinRange(undefined, 40)).toBe(false)
    expect(isWithinRange(NaN, 40)).toBe(false)
    expect(isWithinRange(-1, 40)).toBe(false)
    expect(isWithinRange(41, 40)).toBe(false)
    expect(isWithinRange(40, 40)).toBe(true)
    expect(isWithinRange(0, 40)).toBe(true)
  })

  it('isValidContact rejects missing/NaN bearing_deg regardless of range_nm', () => {
    // Phase 50: single source of truth for the "valid contact" rule,
    // shared by RadarScopePanel and RadarPage — see TD-49-6.
    expect(isValidContact({ bearing_deg: null, range_nm: 10 }, 40)).toBe(false)
    expect(isValidContact({ bearing_deg: undefined, range_nm: 10 }, 40)).toBe(false)
    expect(isValidContact({ bearing_deg: NaN, range_nm: 10 }, 40)).toBe(false)
    expect(isValidContact({ bearing_deg: 45, range_nm: null }, 40)).toBe(false)
    expect(isValidContact({ bearing_deg: 45, range_nm: 10 }, 40)).toBe(true)
  })
})

describe('RadarScopePanel', () => {
  it.each([0, 90])('rotates an up-pointing arrow clockwise for track %s', (track) => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} adsbAircraft={{
      ABC123: { icao: 'ABC123', bearing_deg: 90, range_nm: 10, track },
    }} />)
    const arrow = screen.getByTestId('radar-contact-arrow')
    const position = projectToScope(90, 10, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
    expect(arrow).toHaveAttribute('transform', `rotate(${track} ${r2(position.x)} ${r2(position.y)})`)
    // The unrotated tip is above the contact; positive SVG rotation
    // sends north to east for a track of 90 degrees, with no sign flip.
    const tip = arrow.getAttribute('points').split(' ')[0].split(',').map(Number)
    expect(tip).toEqual([r2(position.x), r2(position.y - 5)])
    expect(screen.queryByTestId('radar-contact-dot')).toBeNull()
    expect(arrow).toHaveAttribute('fill', 'var(--accent)')
  })

  it.each([null, undefined, NaN, Infinity, -Infinity])('keeps a dot for non-finite track %s', (track) => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} adsbAircraft={{
      ABC123: { icao: 'ABC123', bearing_deg: 0, range_nm: 10, track },
    }} />)
    expect(screen.getByTestId('radar-contact-dot')).toHaveAttribute('cx', String(SCOPE_CX))
    expect(screen.queryByTestId('radar-contact-arrow')).toBeNull()
  })

  it.each([
    [2500, 800, 105.4, '025↑ 105'],
    [8353, -1280, 283.8, '084↓ 284'],
    [0, 0, 0, '000 0'],
    [-490, 0, 100, '-005 100'],
    [-40, 0, 100, '000 100'],
    [null, null, undefined, '— —'],
    [NaN, undefined, Infinity, '— —'],
  ])('formats the second contact line for altitude %s, vertical rate %s and speed %s', (altitude_ft, vertical_rate, groundspeed, expected) => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} adsbAircraft={{
      ABC123: { icao: 'ABC123', callsign: 'QFA1', bearing_deg: 45, range_nm: 10, altitude_ft, vertical_rate, groundspeed },
    }} />)
    const blip = screen.getByTestId('radar-blip')
    expect(within(blip).getByText('QFA1')).toHaveAttribute('font-family', 'var(--font-sans)')
    expect(within(blip).getByTestId('radar-contact-readout')).toHaveTextContent(expected)
    expect(within(blip).getByTestId('radar-contact-readout')).toHaveAttribute('font-family', 'var(--font-mono)')
  })

  it('tags contact labels with the classes RadarPage.css resizes on narrow screens', () => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} adsbAircraft={{
      ABC123: { icao: 'ABC123', callsign: 'QFA1', bearing_deg: 45, range_nm: 10, track: 90 },
    }} />)
    const blip = screen.getByTestId('radar-blip')
    const label = within(blip).getByText('QFA1')
    const readout = within(blip).getByTestId('radar-contact-readout')
    expect(label).toHaveClass('radar-contact-label')
    expect(label).toHaveAttribute('font-size', '7.5')
    expect(readout).toHaveClass('radar-contact-readout')
    expect(readout).toHaveAttribute('font-size', '7')
  })

  it('tags all ring and compass labels with the classes RadarPage.css resizes on narrow screens', () => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} />)
    const chrome = screen.getByTestId('radar-chrome')
    for (const distance of [10, 20, 30, 40]) {
      expect(within(chrome).getByText(`${distance} NM`)).toHaveClass('radar-ring-label')
    }
    for (const direction of ['N', 'E', 'S', 'W']) {
      expect(within(chrome).getByText(direction)).toHaveClass('radar-compass-label')
    }
  })

  it('shows labelled range rings and an accent north without a crosshair', () => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} />)
    const chrome = screen.getByTestId('radar-chrome')
    for (const distance of [10, 20, 30, 40]) {
      expect(within(chrome).getByText(`${distance} NM`)).toBeInTheDocument()
    }
    expect(within(chrome).getByText('N')).toHaveAttribute('fill', 'var(--accent)')
    expect(chrome.querySelector('path')).toBeNull()
  })

  it('uses only the prediction box label for the selected aircraft', () => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} selectedIcao="ABC123" adsbAircraft={{
      ABC123: { icao: 'ABC123', callsign: 'QFA1', bearing_deg: 45, range_nm: 10, track: 90 },
    }} />)
    expect(screen.getAllByText('QFA1')).toHaveLength(1)
    expect(within(screen.getByTestId('radar-prediction-box')).getByText('QFA1')).toBeInTheDocument()
    expect(screen.queryByTestId('radar-contact-readout')).toBeNull()
    expect(screen.getByTestId('radar-blip-highlight')).toBeInTheDocument()
  })

  it('exposes named, focusable blip buttons and selected state', () => {
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} selectedIcao="ABC123" adsbAircraft={{
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
      DEF456: { icao: 'DEF456', bearing_deg: 90, range_nm: 20 },
    }} />)
    const selected = screen.getByRole('button', { name: 'TEST1' })
    expect(selected).toHaveAttribute('tabindex', '0')
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'DEF456' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('selects blips only for direct Enter or Space keys and prevents Space scrolling', () => {
    const onSelectAircraft = vi.fn()
    render(<RadarScopePanel focusedFreq={TUNED_FREQ} onSelectAircraft={onSelectAircraft} adsbAircraft={{
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
    }} />)
    const blip = screen.getByRole('button', { name: 'TEST1' })
    fireEvent.keyDown(blip, { key: 'Enter' })
    expect(onSelectAircraft).toHaveBeenLastCalledWith('ABC123')
    expect(fireEvent.keyDown(blip, { key: ' ', cancelable: true })).toBe(false)
    expect(onSelectAircraft).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(blip, { key: 'Escape' })
    fireEvent.keyDown(blip.querySelector('circle'), { key: 'Enter' })
    fireEvent.keyDown(blip.querySelector('circle'), { key: ' ' })
    expect(onSelectAircraft).toHaveBeenCalledTimes(2)
  })

  it('test_skips_aircraft_with_null_range_nm', () => {
    const adsbAircraft = {
      ABC123: {
        icao: 'ABC123',
        callsign: 'TEST1',
        bearing_deg: 45,
        range_nm: null,
      },
      DEF456: {
        icao: 'DEF456',
        callsign: 'TEST2',
        bearing_deg: null,
        range_nm: 20,
      },
    }
    let container
    expect(() => {
      container = render(
        <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
      ).container
    }).not.toThrow()
    // Skipped aircraft must not produce labels (and no NaN anywhere).
    expect(container.textContent).not.toContain('TEST1')
    expect(container.textContent).not.toContain('TEST2')
    expect(container.textContent).not.toContain('NaN')
    // Neither aircraft is valid, so no blips render. Contact count is no
    // longer asserted here — RadarScopePanel no longer renders a header;
    // that readout now lives exclusively in RadarPage (Phase 50 dedup,
    // was TD-49-6). See RadarPage.test.jsx for count assertions.
    expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(0)
  })

  it('renders the not-tuned message when off frequency', () => {
    render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={98_000_000} />
    )
    expect(screen.getByText('Not tuned to ADS-B frequency')).toBeInTheDocument()
  })

  it('renders the not-tuned message when focusedFreq is null', () => {
    render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={null} />
    )
    expect(screen.getByText('Not tuned to ADS-B frequency')).toBeInTheDocument()
  })

  it('renders the scope (not the not-tuned message) when tuned', () => {
    // Phase 50: RadarScopePanel no longer renders its own header text
    // ("RADAR SCOPE ... CONTACTS") — that moved to RadarPage exclusively
    // (dedup fix, was TD-49-6). This asserts the scope body itself
    // (SVG + chrome) renders instead of the placeholder message.
    const { container } = render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={TUNED_FREQ} />
    )
    expect(screen.queryByText('Not tuned to ADS-B frequency')).toBeNull()
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.querySelector('[data-testid="radar-chrome"]')).not.toBeNull()
  })

  it('test_radar_renders_scope_after_tuning_to_adsb', () => {
    // First-use flow: the dashboard boots on 98 MHz (not tuned), then the
    // operator clicks the ADS-B band. The mount-lifecycle behaviour must
    // re-evaluate when isAdsbFreq flips true, or the scope stays blank.
    const { container, rerender } = render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={98_000_000} />
    )
    expect(screen.getByText('Not tuned to ADS-B frequency')).toBeInTheDocument()
    rerender(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={TUNED_FREQ} />
    )
    expect(screen.queryByText('Not tuned to ADS-B frequency')).toBeNull()
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it('test_renders_svg_element_when_tuned', () => {
    const { container } = render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={TUNED_FREQ} />
    )
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it('test_renders_four_range_rings', () => {
    // The receiver adds a centre ring and dot; count the four labelled
    // range rings independently from that centre marker.
    const { container } = render(
      <RadarScopePanel adsbAircraft={{}} focusedFreq={TUNED_FREQ} />
    )
    const rings = container.querySelectorAll('[data-testid="radar-range-ring"]')
    expect(rings.length).toBe(4)
  })

  it('test_renders_one_blip_per_visible_aircraft', () => {
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
      DEF456: { icao: 'DEF456', callsign: 'TEST2', bearing_deg: 270, range_nm: 30 },
    }
    const { container } = render(
      <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
    )
    expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(2)
  })

  it('test_blip_positioned_north_for_zero_bearing', () => {
    // Max range, due north: must land on the outer ring at the TOP of
    // the scope (y < centre), horizontally centred.
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 0, range_nm: 40 },
    }
    const { container } = render(
      <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
    )
    const blip = container.querySelector('[data-testid="radar-blip"] circle')
    const cx = Number(blip.getAttribute('cx'))
    const cy = Number(blip.getAttribute('cy'))
    expect(cy).toBeLessThan(SCOPE_CY)
    expect(cx).toBeCloseTo(SCOPE_CX, 1)
  })

  it('test_blip_positioned_east_for_ninety_bearing', () => {
    // Max range, due east: must land on the outer ring at the RIGHT of
    // the scope (x > centre), vertically centred.
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 90, range_nm: 40 },
    }
    const { container } = render(
      <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
    )
    const blip = container.querySelector('[data-testid="radar-blip"] circle')
    const cx = Number(blip.getAttribute('cx'))
    const cy = Number(blip.getAttribute('cy'))
    expect(cx).toBeGreaterThan(SCOPE_CX)
    expect(cy).toBeCloseTo(SCOPE_CY, 1)
  })

  it('test_renders_callsign_label_for_each_blip', () => {
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'VOZ123', bearing_deg: 45, range_nm: 10 },
      DEF456: { icao: 'DEF456', callsign: 'QLK456', bearing_deg: 200, range_nm: 25 },
    }
    render(
      <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
    )
    expect(screen.getByText('VOZ123')).toBeInTheDocument()
    expect(screen.getByText('QLK456')).toBeInTheDocument()
  })

  it('test_no_nan_in_rendered_svg_attributes', () => {
    // A malformed aircraft mix must be filtered before projection, so
    // no 'NaN' string can appear anywhere in the serialised SVG markup.
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: NaN },
      DEF456: { icao: 'DEF456', callsign: 'TEST2', bearing_deg: null, range_nm: 20 },
      GHI789: { icao: 'GHI789', callsign: 'TEST3', bearing_deg: NaN, range_nm: 15 },
      JKL012: { icao: 'JKL012', callsign: 'VALID', bearing_deg: 90, range_nm: 15 },
    }
    const { container } = render(
      <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
    )
    expect(container.innerHTML).not.toContain('NaN')
    // The one valid aircraft still renders.
    expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(1)
  })

  describe('breadcrumb trail (Phase 50)', () => {
    it('keeps merged position-less frames out of trails and only restarts pings for fresh fixes', () => {
      // Use the same pure merge as useSocket, including its retained position.
      const firstTs = '2026-12-03T00:00:00.000Z'
      const trailsRef = { current: new Map() }
      let ac = mergeAircraftRecord(null, {
        icao: 'ABC123', bearing_deg: 45, range_nm: 10, timestamp: firstTs,
      }, Date.parse(firstTs))
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      const firstPing = screen.getByTestId('radar-blip-ping')
      expect(firstPing).toHaveAttribute('pointer-events', 'none')
      expect(firstPing).toHaveAttribute('fill', 'none')
      expect(firstPing).toHaveAttribute('stroke', 'var(--accent)')
      expect(firstPing).toHaveClass('radar-blip-ping')
      expect(container.querySelector('polyline')).toBeNull()

      for (const frame of [
        { timestamp: '2026-12-03T00:00:01.000Z', callsign: 'TEST1' },
        { timestamp: '2026-12-03T00:00:02.000Z', bearing_deg: null, range_nm: null },
      ]) {
        ac = mergeAircraftRecord(ac, { icao: 'ABC123', ...frame }, Date.parse(frame.timestamp))
        rerender(
          <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
        )
        expect(container.querySelector('polyline')).toBeNull()
        // DOM identity verifies that React kept the same keyed ping element.
        expect(screen.getByTestId('radar-blip-ping')).toBe(firstPing)
        expect(trailsRef.current.get('ABC123')).toHaveLength(1)
      }

      const nextTs = '2026-12-03T00:00:03.000Z'
      ac = mergeAircraftRecord(ac, {
        icao: 'ABC123', bearing_deg: 50, range_nm: 10, timestamp: nextTs,
      }, Date.parse(nextTs))
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      const nextPing = screen.getByTestId('radar-blip-ping')
      expect(nextPing).not.toBe(firstPing)
      expect(firstPing.isConnected).toBe(false)
      expect(container.querySelector('polyline')).not.toBeNull()
      expect(trailsRef.current.get('ABC123')).toEqual([
        { bearing_deg: 45, range_nm: 10, ts: Date.parse(firstTs) },
        { bearing_deg: 50, range_nm: 10, ts: Date.parse(nextTs) },
      ])
      const pos = projectToScope(50, 10, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      expect(nextPing).toHaveAttribute('cx', String(r2(pos.x)))
      expect(nextPing).toHaveAttribute('cy', String(r2(pos.y)))
      expect(container.innerHTML).not.toContain('NaN')
    })

    it('hides stale merged positions without clearing or extending stored history', () => {
      const timestamp = '2026-12-03T00:00:00.000Z'
      const trailsRef = { current: new Map() }
      let ac = mergeAircraftRecord(null, {
        icao: 'ABC123', bearing_deg: 45, range_nm: 10, timestamp,
      }, Date.parse(timestamp))
      const { rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      const history = [...trailsRef.current.get('ABC123')]
      // Exactly 90 seconds remains visible; only a larger gap expires it.
      for (const frameTs of ['2026-12-03T00:01:30.000Z', '2026-12-03T00:01:30.001Z']) {
        ac = mergeAircraftRecord(ac, { icao: 'ABC123', timestamp: frameTs }, Date.parse(frameTs))
        rerender(
          <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
        )
        if (frameTs === '2026-12-03T00:01:30.000Z') {
          expect(screen.getByTestId('radar-blip')).toBeInTheDocument()
          expect(screen.getByTestId('radar-blip-ping')).toBeInTheDocument()
        } else {
          expect(screen.queryByTestId('radar-blip')).toBeNull()
          expect(screen.queryByTestId('radar-blip-ping')).toBeNull()
        }
        expect(trailsRef.current.get('ABC123')).toEqual(history)
      }
    })

    it('draws no ping for a raw invalid-position record passing through stored history', () => {
      const ac = { icao: 'ABC123', bearing_deg: 45, range_nm: 10, timestamp: '2026-12-03T00:00:00.000Z' }
      const { rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} />
      )
      expect(screen.getByTestId('radar-blip-ping')).toBeInTheDocument()
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...ac, bearing_deg: null, timestamp: '2026-12-03T00:00:01.000Z' } }}
          focusedFreq={TUNED_FREQ}
        />
      )
      expect(screen.getByTestId('radar-blip')).toBeInTheDocument()
      expect(screen.queryByTestId('radar-blip-ping')).toBeNull()
    })

    it('renders no trail on first sighting (only the current blip)', () => {
      const adsbAircraft = {
        ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10, timestamp: '1970-01-01T00:00:01.000Z' },
      }
      const { container } = render(
        <RadarScopePanel adsbAircraft={adsbAircraft} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelector('polyline')).toBeNull()
    })

    it('accumulates trail points across successive renders', () => {
      const base = { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, timestamp: '1970-01-01T00:00:01.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 50, timestamp: '1970-01-01T00:00:02.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      // One prior point stored -> one trail point rendered (excludes
      // the current position, which renders as the main blip).
      expect(container.querySelector('polyline')).not.toBeNull()
      expect(container.querySelectorAll('[data-testid="radar-blip"] circle[r]').length).toBeGreaterThanOrEqual(1)
    })

    it('caps spaced trail history at TRAIL_MAX_POINTS (8), evicting oldest first', () => {
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const trailsRef = { current: new Map() }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 0, timestamp: '1970-01-01T00:00:00.000Z' } }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      // Spaced updates settle new points. Ten stored candidates leave the
      // newest eight, of which seven render behind the current position.
      for (let i = 1; i <= 9; i++) {
        rerender(
          <RadarScopePanel
            adsbAircraft={{ ABC123: { ...base, bearing_deg: i * 5, timestamp: new Date(i * 6000).toISOString() } }}
            focusedFreq={TUNED_FREQ}
            trailsRef={trailsRef}
          />
        )
      }
      expect(trailsRef.current.get('ABC123').map((point) => point.ts))
        .toEqual(Array.from({ length: 8 }, (_, i) => (i + 2) * 6000))
      const allCircles = container.querySelectorAll('[data-testid="radar-blip"] circle')
      // One blip circle plus seven historical trail circles.
      expect(allCircles.length).toBe(8)
    })

    it('overwrites rapid fixes while keeping the latest position and one ping per fresh fix', () => {
      const base = { icao: 'ABC123', bearing_deg: 45, range_nm: 10 }
      const trailsRef = { current: new Map() }
      const { rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, timestamp: new Date(0).toISOString() } }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      let previousPing = screen.getByTestId('radar-blip-ping')
      for (let seconds = 1; seconds <= 4; seconds++) {
        const ac = { ...base, bearing_deg: 45 + seconds, range_nm: 10 - seconds / 10, timestamp: new Date(seconds * 1000).toISOString() }
        const props = { adsbAircraft: { ABC123: ac }, focusedFreq: TUNED_FREQ, trailsRef }
        rerender(<RadarScopePanel {...props} />)
        const history = trailsRef.current.get('ABC123')
        expect(history).toEqual([
          { bearing_deg: 45, range_nm: 10, ts: 0 },
          { bearing_deg: ac.bearing_deg, range_nm: ac.range_nm, ts: seconds * 1000 },
        ])
        const ping = screen.getByTestId('radar-blip-ping')
        expect(screen.getAllByTestId('radar-blip-ping')).toHaveLength(1)
        expect(ping).not.toBe(previousPing)
        expect(previousPing.isConnected).toBe(false)
        const pos = projectToScope(ac.bearing_deg, ac.range_nm, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
        expect(ping).toHaveAttribute('cx', String(r2(pos.x)))
        expect(ping).toHaveAttribute('cy', String(r2(pos.y)))
        // Reprocessing the same position time neither replaces the point nor pings.
        const newest = history[history.length - 1]
        rerender(<RadarScopePanel {...props} adsbAircraft={{ ABC123: { ...ac } }} />)
        expect(screen.getByTestId('radar-blip-ping')).toBe(ping)
        expect(history[history.length - 1]).toBe(newest)
        previousPing = ping
      }
      // Passthrough uses the latest overwritten point, without a ping.
      rerender(<RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: null, timestamp: new Date(4500).toISOString() } }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />)
      const marker = screen.getByTestId('radar-contact-dot')
      const latest = projectToScope(49, 9.6, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      expect(marker).toHaveAttribute('cx', String(r2(latest.x)))
      expect(marker).toHaveAttribute('cy', String(r2(latest.y)))
      expect(screen.queryByTestId('radar-blip-ping')).toBeNull()
    })

    it('spreads settled trail points over a longer history with one-second updates', () => {
      const trailsRef = { current: new Map() }
      const base = { icao: 'ABC123', bearing_deg: 0, range_nm: 10 }
      const { rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, timestamp: new Date(0).toISOString() } }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />
      )
      for (let seconds = 1; seconds <= 40; seconds++) {
        rerender(<RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: seconds, timestamp: new Date(seconds * 1000).toISOString() } }} focusedFreq={TUNED_FREQ} trailsRef={trailsRef} />)
      }
      const history = trailsRef.current.get('ABC123')
      expect(history).toHaveLength(8)
      expect(history[history.length - 1]).toEqual({ bearing_deg: 40, range_nm: 10, ts: 40000 })
      // Settled points retain the last fix before the threshold. Their spacing
      // is roughly 4 to 5 s at this cadence, rather than an exact 5 s promise.
      for (let i = 1; i < history.length - 1; i++) {
        const gap = history[i].ts - history[i - 1].ts
        expect(gap).toBeGreaterThanOrEqual(4000)
        expect(gap).toBeLessThanOrEqual(5000)
      }
      const span = history[history.length - 1].ts - history[0].ts
      expect(span).toBeGreaterThanOrEqual(28000)
      expect(span).toBeLessThanOrEqual(35000)
      const vector = derivePredictionVector(history)
      expect(vector.thetaDegPerSec).toBeCloseTo(1, 10)
      expect(vector.deltaRNmPerSec).toBe(0)
    })

    it('clears the trail after a gap exceeding the staleness cutoff', () => {
      const base = { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, timestamp: '1970-01-01T00:00:00.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 50, timestamp: '1970-01-01T00:00:05.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelector('polyline')).not.toBeNull()
      // Gap > TRAIL_STALE_MS (90000ms) -> trail clears, fresh start.
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 55, timestamp: '1970-01-01T00:03:20.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelector('polyline')).toBeNull()
    })

    it('keeps the existing trail when a frame has null bearing_deg (gap-skip, not reset)', () => {
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 45, timestamp: '1970-01-01T00:00:01.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 50, timestamp: '1970-01-01T00:00:02.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelector('polyline')).not.toBeNull()
      // Bad frame: null bearing_deg. With the Phase 50 passthrough fix,
      // the aircraft still renders from its last-known position, so this
      // frame produces a blip. Stored history is untouched for next time.
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: null, timestamp: '1970-01-01T00:00:03.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 60, timestamp: '1970-01-01T00:00:04.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      // History survived the gap frame instead of resetting.
      expect(container.querySelector('polyline')).not.toBeNull()
    })

    it('does not render trail points that fall outside the current maxRangeNm', () => {
      const base = { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45 }
      // Frame 1: aircraft at range 30 on a 40 NM scope (in range, trail
      // point stored at 30). Frame 2: aircraft at range 35 (in range,
      // trail point stored at 35). Frame 3: aircraft at range 3, scope
      // shrunk to 5 NM — the aircraft is still a valid contact (3 < 5),
      // but BOTH stored trail points (30 and 35) fall outside 5 NM, so
      // the per-point isWithinRange() filter at the render boundary is
      // the only thing that removes them. The blip at range 3 must
      // still render. (Earlier points must ALL be out of the shrunken
      // range: slice(0, -1) keeps every stored point except the current
      // one, so a surviving in-range earlier point would still draw a
      // polyline and the test could not isolate the per-point filter.)
      const { container, rerender } = render(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, range_nm: 30, timestamp: '1970-01-01T00:00:01.000Z' } }}
          focusedFreq={TUNED_FREQ}
          maxRangeNm={40}
        />
      )
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, range_nm: 35, timestamp: '1970-01-01T00:00:07.000Z' } }}
          focusedFreq={TUNED_FREQ}
          maxRangeNm={40}
        />
      )
      // One stored prior point at range 30, in range on the 40 NM
      // scope -> trail renders.
      expect(container.querySelector('polyline')).not.toBeNull()
      // Shrink the scope. Aircraft at range 3 is still a valid contact
      // (3 <= 5), so it reaches the render path; the stored points at
      // 30 and 35 are not, and are dropped by the per-point filter.
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, range_nm: 3, timestamp: '1970-01-01T00:00:13.000Z' } }}
          focusedFreq={TUNED_FREQ}
          maxRangeNm={5}
        />
      )
      expect(container.querySelector('polyline')).toBeNull()
      // Blip still renders (range 3 <= 5 NM).
      expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(1)
    })

    it('renders a blip during a bad-bearing frame using last-stored position', () => {
      // Phase 50 false-flicker fix-pass: many ADS-B message types (callsign,
      // altitude, velocity-only frames) carry no position at all. One
      // position-less frame must NOT blank an aircraft that has a
      // recent last-known position.
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 45, timestamp: '1970-01-01T00:00:01.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      // Bad frame: null bearing_deg, gap well under TRAIL_STALE_MS.
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: null, timestamp: '1970-01-01T00:00:02.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      const blips = container.querySelectorAll('[data-testid="radar-blip"]')
      expect(blips.length).toBe(1)
      // The main blip circle (the one carrying the glow filter) must sit
      // at the last valid frame's projected coordinates, not be absent
      // or NaN.
      const expected = projectToScope(45, 10, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const main = container.querySelector('[data-testid="radar-blip"] circle[filter="url(#mimir-radar-glow)"]')
      expect(main).not.toBeNull()
      expect(Number(main.getAttribute('cx'))).toBe(r2(expected.x))
      expect(Number(main.getAttribute('cy'))).toBe(r2(expected.y))
      expect(container.innerHTML).not.toContain('NaN')
    })

    it('aircraft disappears once gap exceeds TRAIL_STALE_MS despite bad frames', () => {
      // The passthrough is bounded: the last-known position is only
      // trusted for TRAIL_STALE_MS (90s) past the last VALID frame.
      // Because a bad frame never pushes to history, the staleness
      // clock keeps running from the last good timestamp.
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: 45, timestamp: '1970-01-01T00:00:00.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      // Gap 60s < 90s from the last good frame -> still passes through.
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: null, timestamp: '1970-01-01T00:01:00.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(1)
      // Gap 95s > 90s from the last good frame (timestamp 0) -> excluded.
      rerender(
        <RadarScopePanel adsbAircraft={{ ABC123: { ...base, bearing_deg: null, timestamp: '1970-01-01T00:01:35.000Z' } }} focusedFreq={TUNED_FREQ} />
      )
      expect(container.querySelectorAll('[data-testid="radar-blip"]').length).toBe(0)
    })
  })

  describe('selection (Phase 51)', () => {
    const twoAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
      DEF456: { icao: 'DEF456', callsign: 'TEST2', bearing_deg: 270, range_nm: 30 },
    }

    it('calls onSelectAircraft with the correct icao when a blip is clicked', () => {
      const onSelectAircraft = vi.fn()
      const { container } = render(
        <RadarScopePanel
          adsbAircraft={twoAircraft}
          focusedFreq={TUNED_FREQ}
          onSelectAircraft={onSelectAircraft}
        />
      )
      fireEvent.click(container.querySelector('[data-testid="radar-blip"][data-icao="DEF456"]'))
      expect(onSelectAircraft).toHaveBeenCalledTimes(1)
      expect(onSelectAircraft).toHaveBeenCalledWith('DEF456')
    })

    it('does not throw when a blip is clicked with no onSelectAircraft prop', () => {
      // Existing callers (and older tests) render without the callback;
      // the click handler must be a safe no-op in that case.
      const { container } = render(
        <RadarScopePanel adsbAircraft={twoAircraft} focusedFreq={TUNED_FREQ} />
      )
      expect(() => {
        fireEvent.click(container.querySelector('[data-testid="radar-blip"][data-icao="ABC123"]'))
      }).not.toThrow()
    })

    it('renders the warning-colour highlight ring on the selected blip only', () => {
      const { container } = render(
        <RadarScopePanel
          adsbAircraft={twoAircraft}
          focusedFreq={TUNED_FREQ}
          selectedIcao="ABC123"
        />
      )
      const rings = container.querySelectorAll('[data-testid="radar-blip-highlight"]')
      expect(rings.length).toBe(1)
      // The ring sits inside the selected aircraft's blip group, not
      // the other one.
      const selectedGroup = container.querySelector('[data-testid="radar-blip"][data-icao="ABC123"]')
      const otherGroup = container.querySelector('[data-testid="radar-blip"][data-icao="DEF456"]')
      expect(selectedGroup.querySelector('[data-testid="radar-blip-highlight"]')).not.toBeNull()
      expect(otherGroup.querySelector('[data-testid="radar-blip-highlight"]')).toBeNull()
      // The warning token distinguishes the ring from the accent contact.
      const ring = rings[0]
      expect(ring.getAttribute('stroke')).toBe('var(--warn)')
      expect(ring.getAttribute('fill')).toBe('none')
      const mainBlip = selectedGroup.querySelector('circle[filter="url(#mimir-radar-glow)"]')
      expect(Number(ring.getAttribute('r'))).toBeGreaterThan(Number(mainBlip.getAttribute('r')))
    })

    it('renders no highlight ring when nothing is selected', () => {
      const { container } = render(
        <RadarScopePanel
          adsbAircraft={twoAircraft}
          focusedFreq={TUNED_FREQ}
          selectedIcao={null}
        />
      )
      expect(container.querySelectorAll('[data-testid="radar-blip-highlight"]').length).toBe(0)
    })

    it('renders the highlight ring after the main blip circle inside the group', () => {
      // Placement guard: existing position tests select the FIRST
      // circle inside a blip group and expect the main blip, so the
      // ring must never precede it in document order.
      const { container } = render(
        <RadarScopePanel
          adsbAircraft={twoAircraft}
          focusedFreq={TUNED_FREQ}
          selectedIcao="ABC123"
        />
      )
      const selectedGroup = container.querySelector('[data-testid="radar-blip"][data-icao="ABC123"]')
      const circles = selectedGroup.querySelectorAll('circle')
      expect(circles[0].getAttribute('filter')).toBe('url(#mimir-radar-glow)')
      expect(circles[1].getAttribute('data-testid')).toBe('radar-blip-highlight')
    })
  })

  describe('Phase 53-HOTFIX — ISO timestamp coercion', () => {
    // Regression seam for the ISO-string wire timestamp bug: the backend
    // emits `timestamp` as an ISO 8601 string (dashboard/server.py:666,
    // `msg.timestamp.isoformat()`), and the trail buffer subtracts stored
    // ts values. String arithmetic yields NaN, so with the raw string the
    // staleness clear never fired and derivePredictionVector always
    // returned null against live data. parseFrameTs() now coerces to
    // epoch ms at the boundary; these tests prove it end to end.

    it('derives a non-null prediction vector from ISO-string frame timestamps', () => {
      // With the unfixed code the trail stores raw ISO strings, so
      // derivePredictionVector's `newest.ts - oldest.ts` is NaN and it
      // returns null. With parseFrameTs coercion the stored ts values
      // are epoch ms and a vector is derived.
      //
      // NOTE on units (updated by Phase 52-HOTFIX): the trail stores
      // epoch MILLISECONDS, and derivePredictionVector now applies the
      // ms->s conversion internally, so the rates are genuine
      // per-second values: 10 deg over 10000 ms (10 s) = 1.0 deg/s.
      // The load-bearing assertion below is that per-second value
      // (1.0 deg/s), not the pre-fix per-millisecond value (0.001).
      const trailsRef = { current: new Map() }
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const { rerender } = render(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 0, timestamp: '2026-01-15T10:30:00.000Z' } }}
          focusedFreq={TUNED_FREQ}
          trailsRef={trailsRef}
        />
      )
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 5, timestamp: '2026-01-15T10:30:05.000Z' } }}
          focusedFreq={TUNED_FREQ}
          trailsRef={trailsRef}
        />
      )
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 10, timestamp: '2026-01-15T10:30:10.000Z' } }}
          focusedFreq={TUNED_FREQ}
          trailsRef={trailsRef}
        />
      )
      const history = trailsRef.current.get('ABC123')
      expect(history.length).toBeGreaterThanOrEqual(2)
      const v = derivePredictionVector(history)
      expect(v).not.toBeNull()
      expect(v.thetaDegPerSec).toBeCloseTo(1.0, 10)
      expect(v.deltaRNmPerSec).toBeCloseTo(0, 10)
    })

    it('clears the trail when an ISO-timestamped gap exceeds TRAIL_STALE_MS', () => {
      // Explicit regression companion to the existing staleness test:
      // with ISO string timestamps the > 90000 ms gap must actually
      // clear the trail rather than bridge it. (The +95 s fix below is
      // measured from the LAST STORED timestamp, 10:30:05, since the
      // staleness check compares against the newest trail entry.)
      const base = { icao: 'ABC123', callsign: 'TEST1', range_nm: 10 }
      const { container, rerender } = render(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 45, timestamp: '2026-01-15T10:30:00.000Z' } }}
          focusedFreq={TUNED_FREQ}
        />
      )
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 50, timestamp: '2026-01-15T10:30:05.000Z' } }}
          focusedFreq={TUNED_FREQ}
        />
      )
      expect(container.querySelector('polyline')).not.toBeNull()
      rerender(
        <RadarScopePanel
          adsbAircraft={{ ABC123: { ...base, bearing_deg: 55, timestamp: '2026-01-15T10:31:40.000Z' } }}
          focusedFreq={TUNED_FREQ}
        />
      )
      expect(container.querySelector('polyline')).toBeNull()
    })
  })

  describe('selected prediction box (Phase 58)', () => {
    const aircraft = {
      ABC123: { icao: 'ABC123', callsign: 'VOZ123', bearing_deg: 45, range_nm: 10, timestamp: '1970-01-01T00:00:11.000Z' },
      DEF456: { icao: 'DEF456', callsign: 'QLK456', bearing_deg: 200, range_nm: 25, timestamp: '1970-01-01T00:00:11.000Z' },
    }
    const history = (bearing) => [
      { bearing_deg: bearing, range_nm: 12, ts: 1000 },
      { bearing_deg: bearing + 20, range_nm: 10, ts: 11000 },
    ]

    it.each([90, null])('keeps decorations out of pointer selection while track %s markers select', (track) => {
      // jsdom does not hit-test pointer-events; assert attributes rather than
      // synthesising clicks on decorations that a browser would ignore.
      const onSelectAircraft = vi.fn()
      const trailsRef = { current: new Map([['ABC123', history(45)]]) }
      render(<RadarScopePanel adsbAircraft={{ ABC123: { ...aircraft.ABC123, track } }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={trailsRef} onSelectAircraft={onSelectAircraft} />)
      for (const id of ['radar-prediction-box', 'radar-blip-highlight']) {
        expect(screen.getByTestId(id)).toHaveAttribute('pointer-events', 'none')
      }
      expect(screen.queryByTestId('radar-prediction-line')).toBeNull()
      expect(screen.queryByTestId('radar-prediction-ghosts')).toBeNull()
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
      const blip = screen.getByTestId('radar-blip')
      expect(blip.querySelector('polyline')).toHaveAttribute('pointer-events', 'none')
      // Inspect direct children without :scope, which jsdom mishandles on SVG
      // groups. Circles without a test ID are trails, excluding the marker/ring.
      const trailDots = Array.from(blip.children).filter(
        (child) => child.localName === 'circle' && !child.hasAttribute('data-testid'),
      )
      expect(trailDots.length).toBeGreaterThan(0)
      for (const dot of trailDots) expect(dot).toHaveAttribute('pointer-events', 'none')
      fireEvent.click(screen.getByTestId(track === null ? 'radar-contact-dot' : 'radar-contact-arrow'))
      expect(onSelectAircraft).toHaveBeenCalledTimes(1)
      expect(onSelectAircraft).toHaveBeenCalledWith('ABC123')
    })

    describe('remembered box side', () => {
      const ac = { ...aircraft.ABC123, bearing_deg: 0, range_nm: 10 }

      /** Seed a bearing-only vector without adding a new timestamp on render. */
      const sideProps = (bearingChange) => ({
        adsbAircraft: { ABC123: ac },
        focusedFreq: TUNED_FREQ,
        selectedIcao: 'ABC123',
        trailsRef: { current: new Map([['ABC123', bearingChange === null
          ? [{ bearing_deg: 0, range_nm: 10, ts: 11000 }]
          : [
            { bearing_deg: 0, range_nm: 10, ts: 1000 },
            { bearing_deg: bearingChange, range_nm: 10, ts: 11000 },
          ]]]) },
      })

      /** Read the visible box side from its text anchor, independent of padding. */
      const boxAnchor = () => screen.getByTestId('radar-prediction-box').querySelector('text').getAttribute('text-anchor')

      it('holds its side across small sign changes and switches for clear direction changes', () => {
        // At north, +/-0.1 degrees over 10 s projects to dx about +/-0.29
        // viewBox units; +/-20 degrees projects to +/-37.5, beyond the 3-unit gate.
        const { rerender } = render(<RadarScopePanel {...sideProps(-20)} />)
        expect(boxAnchor()).toBe('start')
        for (const bearing of [-0.1, 0.1]) {
          rerender(<RadarScopePanel {...sideProps(bearing)} />)
          expect(boxAnchor()).toBe('start')
        }
        rerender(<RadarScopePanel {...sideProps(20)} />)
        expect(boxAnchor()).toBe('end')
        rerender(<RadarScopePanel {...sideProps(-0.1)} />)
        expect(boxAnchor()).toBe('end')
        rerender(<RadarScopePanel {...sideProps(-20)} />)
        expect(boxAnchor()).toBe('start')
      })

      it('retains the remembered right side when the vector becomes unavailable', () => {
        // A right-side fixture distinguishes memory from the default left side.
        const { rerender } = render(<RadarScopePanel {...sideProps(-20)} />)
        expect(boxAnchor()).toBe('start')
        rerender(<RadarScopePanel {...sideProps(null)} />)
        expect(boxAnchor()).toBe('start')
        expect(screen.getByTestId('radar-prediction-box')).not.toHaveTextContent('θ')
      })

      it.each(['deselected', 'removed'])('forgets the previous side when the aircraft is %s', (change) => {
        // Reselecting without a vector must use the fresh-selection left default.
        const { rerender } = render(<RadarScopePanel {...sideProps(-20)} />)
        expect(boxAnchor()).toBe('start')
        const props = sideProps(null)
        rerender(<RadarScopePanel {...props} {...(change === 'deselected' ? { selectedIcao: null } : { adsbAircraft: {} })} />)
        rerender(<RadarScopePanel {...sideProps(null)} />)
        expect(boxAnchor()).toBe('end')
      })
    })

    it('test_selected_aircraft_renders_box_not_plain_label', () => {
      const trailsRef = { current: new Map([['ABC123', history(45)]]) }
      const { container } = render(<RadarScopePanel adsbAircraft={aircraft} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={trailsRef} />)
      const box = container.querySelector('[data-testid="radar-prediction-box"]')
      expect(box).toHaveTextContent('VOZ123')
      expect(box).toHaveTextContent('θ')
      expect(box).toHaveTextContent('Δr')
      // The non-selected callsign is nested in the two-line label group.
      const unselected = screen.getByRole('button', { name: 'QLK456' })
      expect(within(unselected).getByText('QLK456', { selector: 'text' })).toBeVisible()
      expect(within(unselected).queryByTestId('radar-prediction-box')).toBeNull()
    })

    it('test_box_uses_2dp_for_delta_r', () => {
      const trailsRef = { current: new Map([['ABC123', history(45)]]) }
      const { container } = render(<RadarScopePanel adsbAircraft={{ ABC123: { ...aircraft.ABC123, timestamp: '1970-01-01T00:00:11.000Z' } }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={trailsRef} />)
      expect(container.querySelector('[data-testid="radar-prediction-box"]').textContent).toMatch(/Δr -?0\.20nm\/s/)
    })

    it('test_box_falls_back_to_icao_only_when_vector_unavailable', () => {
      const trailsRef = { current: new Map([['ABC123', [{ bearing_deg: 45, range_nm: 10, ts: 1000 }]]]) }
      const { container } = render(<RadarScopePanel adsbAircraft={{ ABC123: { ...aircraft.ABC123, timestamp: '1970-01-01T00:00:01.000Z' } }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={trailsRef} />)
      expect(container.querySelector('[data-testid="radar-prediction-box"]').textContent).toBe('VOZ123')
    })

    it('flips the box side based on the REAL screen direction, not theta sign alone', () => {
      // RENAMED and REWRITTEN 2026-08-09 (live traffic: 7C389F, 7C2EB8).
      // The box's side is now driven by the real (dx, dy) direction —
      // derived from the live physics projection, not by
      // v.thetaDegPerSec's sign in isolation. The OLD fixtures for this
      // test (bearing=45, deltaR=-0.2) are NOT usable under the new rule:
      // deltaR's contribution to dx was strong enough that BOTH the old
      // "positive theta" and "negative theta" fixtures produced dx < 0,
      // meaning boxOnLeft was the SAME for both — which is exactly the
      // bug this fix addresses. This test uses deltaR=0 fixtures instead,
      // isolating theta's effect on the real direction cleanly, so the
      // test verifies the intended behaviour without being confounded by
      // range-rate. See the companion test below for the deltaR-dominant
      // case that was actually broken on live traffic.
      const positiveRef = { current: new Map([['ABC123', [{ bearing_deg: 0, range_nm: 10, ts: 1000 }, { bearing_deg: 20, range_nm: 10, ts: 11000 }]]]) }
      const negativeRef = { current: new Map([['ABC123', [{ bearing_deg: 20, range_nm: 10, ts: 1000 }, { bearing_deg: 0, range_nm: 10, ts: 11000 }]]]) }
      const acAtNorth = { ...aircraft.ABC123, bearing_deg: 0, range_nm: 10 }
      const positive = render(<RadarScopePanel adsbAircraft={{ ABC123: acAtNorth }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={positiveRef} />)
      // Positive theta (clockwise sweep) at bearing 0 -> real direction
      // points RIGHT (dx > 0) -> box must sit LEFT of the blip.
      expect(Number(positive.container.querySelector('[data-testid="radar-prediction-box"] text').getAttribute('x'))).toBeLessThan(Number(positive.container.querySelector('[data-testid="radar-blip"] circle[filter]').getAttribute('cx')))
      positive.unmount()
      const negative = render(<RadarScopePanel adsbAircraft={{ ABC123: acAtNorth }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={negativeRef} />)
      // Negative theta at bearing 0 -> real direction points LEFT
      // (dx < 0) -> box must sit RIGHT of the blip.
      expect(Number(negative.container.querySelector('[data-testid="radar-prediction-box"] text').getAttribute('x'))).toBeGreaterThan(Number(negative.container.querySelector('[data-testid="radar-blip"] circle[filter]').getAttribute('cx')))
    })

    it('flips the box side by the real direction even when deltaR dominates and disagrees with theta sign', () => {
      // The actual regression this fix targets. A trail where theta is
      // POSITIVE but a strong closing deltaR pulls the real (dx, dy)
      // direction to the OTHER side than theta's sign alone would
      // suggest. Under the OLD (theta-only) rule this box would have
      // landed on the SAME side as the line, overlapping it — which is
      // exactly what was seen on live traffic (7C389F, 7C2EB8, where
      // theta and deltaR jointly determine the true direction).
      // Fixture: aircraft at bearing 45, range 20. theta=+2 deg/s
      // (positive -> old rule says box LEFT), but deltaR=-0.6 nm/s
      // (strongly closing) is enough to swing the true direction so
      // dx < 0 -> the box must sit on the RIGHT, opposite the old rule.
      const trail = [
        { bearing_deg: 45, range_nm: 20, ts: 1000 },
        { bearing_deg: 65, range_nm: 14, ts: 11000 },
      ]
      const trailsRef = { current: new Map([['ABC123', trail]]) }
      const v = derivePredictionVector(trail)
      expect(v.thetaDegPerSec).toBeGreaterThan(0)
      const ac = { ...aircraft.ABC123, bearing_deg: 45, range_nm: 20 }
      const { container } = render(<RadarScopePanel adsbAircraft={{ ABC123: ac }} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" trailsRef={trailsRef} />)
      const here = projectToScope(ac.bearing_deg, ac.range_nm, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const proj = projectPosition(ac.bearing_deg, ac.range_nm, v.thetaDegPerSec, v.deltaRNmPerSec, 45)
      const there = projectToScope(proj.bearing_deg, Math.min(proj.range_nm, 40), 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const dx = there.x - here.x
      // Confirm the fixture actually produces the disagreement being
      // tested — if this fails, the fixture itself needs adjusting, not
      // the assertion below.
      expect(dx).toBeLessThan(0)
      const boxTextX = Number(container.querySelector('[data-testid="radar-prediction-box"] text').getAttribute('x'))
      const blipX = Number(container.querySelector('[data-testid="radar-blip"] circle[filter]').getAttribute('cx'))
      // dx < 0 (real direction points left) -> box must sit on the RIGHT
      // (boxTextX > blipX), regardless of theta's positive sign.
      expect(boxTextX).toBeGreaterThan(blipX)
    })

    it('test_non_selected_aircraft_unchanged', () => {
      const { container } = render(<RadarScopePanel adsbAircraft={aircraft} focusedFreq={TUNED_FREQ} selectedIcao="ABC123" />)
      // Assert the visible callsign independently of its label-group nesting.
      const unselected = screen.getByRole('button', { name: 'QLK456' })
      expect(within(unselected).getByText('QLK456', { selector: 'text' })).toBeVisible()
      expect(container.querySelector('[data-testid="radar-blip"][data-icao="DEF456"] [data-testid="radar-prediction-box"]')).toBeNull()
    })

    it('test_box_falls_back_to_icao_only_when_vector_non_finite', () => {
      // ADV-02 (Phase 58-FIX): a trail whose newest fix carries a NaN
      // bearing makes derivePredictionVector return a truthy but
      // non-finite vector ({ thetaDegPerSec: NaN, ... }). The
      // Number.isFinite guard in RadarScopePanel must collapse that to
      // null so the box falls back to ICAO-only, rather than rendering
      // "θ NaN" on a live monitoring display.
      //
      // The NaN is placed in the NEWEST fix deliberately: the trail
      // polyline renderer projects history.slice(0, -1) (all stored
      // points EXCEPT the newest), so only the finite oldest fix is
      // drawn and no NaN leaks into the rendered SVG. The blip itself
      // uses the aircraft's own bearing_deg (45, valid), so it projects
      // normally; only the derived vector is poisoned. (Putting the NaN
      // in the oldest fix would also poison the trail polyline, which
      // is a separate pre-existing rendering concern, not what this
      // guard test is about.)
      const trails = [
        { bearing_deg: 45, range_nm: 12, ts: 1000 },
        { bearing_deg: NaN, range_nm: 10, ts: 11000 },
      ]
      const tref = { current: new Map([['ABC123', trails]]) }
      const { container } = render(
        <RadarScopePanel
          adsbAircraft={aircraft}
          focusedFreq={TUNED_FREQ}
          selectedIcao="ABC123"
          trailsRef={tref}
        />
      )
      const box = container.querySelector('[data-testid="radar-prediction-box"]')
      expect(box.textContent).toBe('VOZ123')
      expect(box.textContent).not.toContain('θ')
      expect(box.textContent).not.toContain('Δr')
      // No NaN/Infinity may leak into the serialised SVG markup.
      expect(container.innerHTML).not.toContain('NaN')
      expect(container.innerHTML).not.toContain('Infinity')
      // Invalid history still leaves a safe box without an unanalysed path.
      expect(container.querySelectorAll('[data-testid="radar-prediction-ghost-dot"]').length).toBe(0)
    })
  })

  describe('analysed prediction path', () => {
    const ac = { icao: 'ABC123', bearing_deg: 0, range_nm: 10, track: 50, groundspeed: 158, timestamp: '1970-01-01T00:00:11.000Z' }
    const prediction = {
      icao: 'ABC123', confidence: 'high',
      origin: { bearing_deg: 45, range_nm: 12 },
      projected: { bearing_deg: 90, range_nm: 20 },
      receivedAt: 11000,
    }
    /** Mount the analysed path without requiring current motion history. */
    const pathProps = (llmPrediction = prediction) => ({
      adsbAircraft: { ABC123: ac }, focusedFreq: TUNED_FREQ,
      selectedIcao: 'ABC123', llmPrediction,
    })

    it.each([['high', 'var(--ok)'], ['medium', 'var(--warn)']])('renders a %s dash-dot path anchored to its analysed endpoints', (confidence, colour) => {
      const props = pathProps({ ...prediction, confidence })
      const { rerender } = render(<RadarScopePanel {...props} />)
      const group = screen.getByTestId('radar-llm-prediction')
      expect(group).toHaveAttribute('data-icao', 'ABC123')
      expect(group).toHaveAttribute('data-confidence', confidence)
      expect(group).toHaveAttribute('pointer-events', 'none')
      expect(group).toHaveAttribute('opacity', '0.85')
      const line = screen.getByTestId('radar-llm-prediction-line')
      expect(line).toHaveAttribute('stroke', colour)
      expect(line).toHaveAttribute('stroke-dasharray', '10 4 1 4')
      expect(line).toHaveAttribute('stroke-linecap', 'round')
      const start = projectToScope(45, 12, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const end = projectToScope(90, 20, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      expect(line).toHaveAttribute('x1', String(r2(start.x)))
      expect(line).toHaveAttribute('y1', String(r2(start.y)))
      expect(line).toHaveAttribute('x2', String(r2(end.x)))
      expect(line).toHaveAttribute('y2', String(r2(end.y)))
      const dot = screen.getByTestId('radar-llm-prediction-end')
      expect(dot).toHaveAttribute('cx', String(r2(end.x)))
      expect(dot).toHaveAttribute('cy', String(r2(end.y)))
      expect(dot).toHaveAttribute('fill', colour)
      // A new live position must leave both click-time endpoints fixed.
      rerender(<RadarScopePanel {...props} adsbAircraft={{ ABC123: { ...ac, bearing_deg: 60, range_nm: 15 } }} />)
      expect(screen.getByTestId('radar-llm-prediction-line')).toHaveAttribute('x1', String(r2(start.x)))
      expect(screen.getByTestId('radar-llm-prediction-line')).toHaveAttribute('y1', String(r2(start.y)))
      expect(screen.getByTestId('radar-llm-prediction-line')).toHaveAttribute('x2', String(r2(end.x)))
      expect(screen.getByTestId('radar-llm-prediction-line')).toHaveAttribute('y2', String(r2(end.y)))
      expect(screen.queryByTestId('radar-prediction-ghosts')).toBeNull()
      expect(screen.queryByTestId('radar-prediction-line')).toBeNull()
    })

    it('clamps both analysed ranges to the displayed outer ring', () => {
      render(<RadarScopePanel {...pathProps({ ...prediction,
        origin: { bearing_deg: 45, range_nm: 80 },
        projected: { bearing_deg: 90, range_nm: 120 },
      })} />)
      const start = projectToScope(45, 40, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const end = projectToScope(90, 40, 40, SCOPE_CX, SCOPE_CY, SCOPE_MAX_R)
      const line = screen.getByTestId('radar-llm-prediction-line')
      expect(line).toHaveAttribute('x1', String(r2(start.x)))
      expect(line).toHaveAttribute('y1', String(r2(start.y)))
      expect(line).toHaveAttribute('x2', String(r2(end.x)))
      expect(line).toHaveAttribute('y2', String(r2(end.y)))
    })

    it.each([['high', 'var(--ok)'], ['medium', 'var(--warn)']])('extends a short %s path with a fainter heading ray', (confidence, colour) => {
      // At 181 kt, 30 seconds adds about 1.51 NM: only 5.66 scope pixels.
      const shortPrediction = { ...prediction, confidence,
        origin: { bearing_deg: 45, range_nm: 1.5 },
        projected: { bearing_deg: 45, range_nm: 1.5 + 181 * 30 / 3600 },
      }
      render(<RadarScopePanel {...pathProps(shortPrediction)} />)
      const line = screen.getByTestId('radar-llm-prediction-line')
      const dot = screen.getByTestId('radar-llm-prediction-end')
      const ray = screen.getByTestId('radar-llm-prediction-ray')
      expect(ray).toHaveAttribute('x1', dot.getAttribute('cx'))
      expect(ray).toHaveAttribute('y1', dot.getAttribute('cy'))
      expect(ray).toHaveAttribute('stroke', colour)
      expect(ray).toHaveAttribute('stroke-dasharray', '10 4 1 4')
      expect(ray).toHaveAttribute('stroke-linecap', 'round')
      expect(ray).toHaveAttribute('stroke-width', '1')
      expect(ray).toHaveAttribute('opacity', '0.45')
      const dx = Number(line.getAttribute('x2')) - Number(line.getAttribute('x1'))
      const dy = Number(line.getAttribute('y2')) - Number(line.getAttribute('y1'))
      const rx = Number(ray.getAttribute('x2')) - Number(ray.getAttribute('x1'))
      const ry = Number(ray.getAttribute('y2')) - Number(ray.getAttribute('y1'))
      expect(dx * rx + dy * ry).toBeGreaterThan(0)
      expect(Math.abs(dx * ry - dy * rx)).toBeLessThan(0.1)
      const totalLength = Math.hypot(
        Number(ray.getAttribute('x2')) - Number(line.getAttribute('x1')),
        Number(ray.getAttribute('y2')) - Number(line.getAttribute('y1')),
      )
      expect(Math.abs(totalLength - 33)).toBeLessThan(0.1)
      expect(ray.parentElement).toBe(screen.getByTestId('radar-llm-prediction'))
      expect(ray.nextElementSibling).toBe(dot)
    })

    it('leaves paths longer than 33 pixels without a heading ray', () => {
      render(<RadarScopePanel {...pathProps({ ...prediction,
        origin: { bearing_deg: 90, range_nm: 10 },
        projected: { bearing_deg: 90, range_nm: 20 },
      })} />)
      const line = screen.getByTestId('radar-llm-prediction-line')
      expect(Number(line.getAttribute('x2')) - Number(line.getAttribute('x1'))).toBeGreaterThan(33)
      expect(screen.queryByTestId('radar-llm-prediction-ray')).toBeNull()
    })

    it.each([1.5, 1.6])('omits a direction ray for zero or sub-pixel displacement ending at %s NM', (rangeNm) => {
      const { container } = render(<RadarScopePanel {...pathProps({ ...prediction,
        origin: { bearing_deg: 45, range_nm: 1.5 },
        projected: { bearing_deg: 45, range_nm: rangeNm },
      })} />)
      expect(screen.getByTestId('radar-llm-prediction-line')).toBeInTheDocument()
      expect(screen.getByTestId('radar-llm-prediction-end')).toBeInTheDocument()
      expect(screen.queryByTestId('radar-llm-prediction-ray')).toBeNull()
      expect(container.innerHTML).not.toMatch(/NaN|Infinity/)
    })

    it.each([39, 39.9, 40])('clips or omits a short heading ray ending near the ring at %s NM', (rangeNm) => {
      // An oblique outward heading exercises clipping, rather than the
      // minimum-length extension used near the receiver.
      const { container } = render(<RadarScopePanel {...pathProps({ ...prediction,
        origin: { bearing_deg: 45, range_nm: rangeNm - 1 },
        projected: { bearing_deg: 45, range_nm: rangeNm },
      })} />)
      const ray = screen.queryByTestId('radar-llm-prediction-ray')
      if (rangeNm === 39) {
        expect(ray).toBeInTheDocument()
        const radius = Math.hypot(
          Number(ray.getAttribute('x2')) - SCOPE_CX,
          Number(ray.getAttribute('y2')) - SCOPE_CY,
        )
        expect(radius).toBeLessThanOrEqual(SCOPE_MAX_R + 0.5)
        expect(radius).toBeGreaterThan(SCOPE_MAX_R - 0.1)
      } else {
        expect(ray).toBeNull()
      }
      expect(container.innerHTML).not.toMatch(/NaN|Infinity/)
    })

    it.each(['low', 'absolute', '', null, undefined])('rejects confidence %s', (confidence) => {
      render(<RadarScopePanel {...pathProps({ ...prediction, confidence })} />)
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
    })

    it.each([
      { icao: 'DEF456' },
      { origin: null },
      { projected: null },
      { origin: { bearing_deg: NaN, range_nm: 12 } },
      { origin: { bearing_deg: 45, range_nm: Infinity } },
      { projected: { bearing_deg: Infinity, range_nm: 20 } },
      { projected: { bearing_deg: 90, range_nm: '20' } },
    ])('rejects mismatched or non-finite analysis %j', (invalid) => {
      const { container } = render(<RadarScopePanel {...pathProps({ ...prediction, ...invalid })} />)
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
      expect(container.innerHTML).not.toMatch(/NaN|Infinity/)
    })

    it('renders no path when its aircraft is not selected', () => {
      render(<RadarScopePanel {...pathProps()} selectedIcao={null} />)
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
      expect(screen.queryAllByTestId('radar-prediction-ghost-dot')).toHaveLength(0)
    })

    it.each([null, 0, 0.0001])('keeps safe readouts without unanalysed dots for range rate %s', (rate) => {
      // Cover gathering, stationary and tiny-displacement histories without
      // restoring the old automatic direction indicator.
      const trail = rate === null ? [] : [
        { bearing_deg: 0, range_nm: 10, ts: 1000 },
        { bearing_deg: 0, range_nm: 10 + rate * 10, ts: 11000 },
      ]
      const { container } = render(<RadarScopePanel {...pathProps(null)}
        trailsRef={{ current: new Map([['ABC123', trail]]) }} />)
      expect(screen.getByTestId('radar-prediction-box')).toBeInTheDocument()
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
      expect(screen.queryByTestId('radar-prediction-line')).toBeNull()
      expect(screen.queryByTestId('radar-prediction-ghosts')).toBeNull()
      expect(screen.queryAllByTestId('radar-prediction-ghost-dot')).toHaveLength(0)
      expect(container.innerHTML).not.toMatch(/NaN|Infinity/)
    })
  })
})
