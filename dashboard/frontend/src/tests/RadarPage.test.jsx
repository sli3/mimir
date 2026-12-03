import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'

vi.mock('../hooks/useSocket.js')

import { useSocket } from '../hooks/useSocket.js'
import RadarPage from '../pages/RadarPage.jsx'

/** Build socket state for count gating and shared selection checks. */
const makeMock = (overrides = {}) => ({
  adsbAircraft: {},
  focusedFreq: null,
  systemStats: null,
  ...overrides,
})

describe('RadarPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('renders radar navigation and an empty state with zero contacts and no aircraft', () => {
    useSocket.mockReturnValue(makeMock())
    render(<RadarPage />)
    expect(screen.getByRole('link', { name: 'Radar' })).toHaveAttribute('aria-current', 'page')
    // Page heading is distinct from the navigation link.
    expect(screen.getByRole('heading', { level: 1, name: 'Radar' })).toBeInTheDocument()
    expect(screen.getByText('ADS-B at 1090 MHz, north up')).toBeInTheDocument()
    expect(screen.getByText('Contacts within 40 NM')).toBeInTheDocument()
    expect(screen.getByText('Heard, no position')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Scope' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'In range' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Selected aircraft' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Prediction' })).toBeInTheDocument()
    expect(screen.getByText('Rings every 10 NM · Trail 8 fixes')).toBeInTheDocument()
    expect(screen.getByText('Next 45 s')).toBeInTheDocument()
    expect(screen.getAllByText('0', { selector: '.gc-stat-value' })).toHaveLength(2)
    // Not tuned to 1090 MHz, so the scope body shows its placeholder.
    expect(screen.getByText('Not tuned to ADS-B frequency')).toBeInTheDocument()
    expect(screen.queryByTestId('radar-blip')).toBeNull()
  })

  it('renders contacts when tuned and aircraft data is present', () => {
    useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1090000000 },
      adsbAircraft: {
        ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
      },
    }))
    render(<RadarPage />)
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('1')).toBeInTheDocument()
    // RadarScopePanel received the aircraft and projected a blip.
    expect(screen.getByTestId('radar-blip')).toBeInTheDocument()
    // Phase 51: callsign now renders in two places, the RadarScopePanel blip
    // label AND the new AircraftDetailPanel list row, so assert exactly 2.
    expect(screen.getAllByText('TEST1').length).toBe(2)
  })

  it('stacks Prediction after Selected aircraft in the side column beside the scope', () => {
    useSocket.mockReturnValue(makeMock())
    render(<RadarPage />)
    const sideColumn = screen.getByTestId('radar-side-column')
    const predictionCard = screen.getByRole('heading', { name: 'Prediction' }).closest('section')
    const selectedCard = screen.getByTestId('radar-detail-pinned').closest('section')
    const scopeCard = screen.getByRole('heading', { name: 'Scope' }).closest('section')

    // The detail panel groups its two cards; Prediction follows that group.
    expect(within(sideColumn).getByRole('heading', { name: 'In range' })).toBeInTheDocument()
    expect(sideColumn).toContainElement(selectedCard)
    expect(predictionCard.parentElement).toBe(sideColumn)
    expect(selectedCard.compareDocumentPosition(predictionCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(scopeCard.parentElement).toBe(sideColumn.parentElement)
    expect(sideColumn).not.toContainElement(scopeCard)
  })

  it('updates the header count on tuning changes while retaining the same aircraft data', () => {
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
    }
    useSocket.mockReturnValue(makeMock({
      adsbAircraft,
      systemStats: { active_frequency_hz: 98_000_000 },
    }))
    const { rerender } = render(<RadarPage />)
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('0')).toBeInTheDocument()
    expect(screen.queryByTestId('radar-blip')).toBeNull()

    useSocket.mockReturnValue(makeMock({
      adsbAircraft,
      systemStats: { active_frequency_hz: 1_090_000_000 },
    }))
    rerender(<RadarPage />)
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('1')).toBeInTheDocument()
    expect(screen.getByTestId('radar-blip')).toBeInTheDocument()

    useSocket.mockReturnValue(makeMock({
      adsbAircraft,
      systemStats: { active_frequency_hz: 98_000_000 },
    }))
    rerender(<RadarPage />)
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('0')).toBeInTheDocument()
  })

  it('always shows both stat tiles and gates their counts by tuning', () => {
    const adsbAircraft = {
      ABC123: { icao: 'ABC123', bearing_deg: 45, range_nm: 10 },
      DEF456: { icao: 'DEF456', bearing_deg: null, range_nm: null },
    }
    useSocket.mockReturnValue(makeMock({
      adsbAircraft,
      systemStats: { active_frequency_hz: 1_090_000_000 },
    }))
    const { rerender } = render(<RadarPage />)
    expect(within(screen.getByText('Heard, no position').parentElement).getByText('1')).toBeInTheDocument()
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('1')).toBeInTheDocument()

    useSocket.mockReturnValue(makeMock({
      adsbAircraft,
      systemStats: { active_frequency_hz: 98_000_000 },
    }))
    rerender(<RadarPage />)
    expect(within(screen.getByText('Heard, no position').parentElement).getByText('0')).toBeInTheDocument()
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('0')).toBeInTheDocument()
    // The detail panel receives no frequency prop, so its empty list still
    // reports heard aircraft while the header is gated by tuning.
    useSocket.mockReturnValue(makeMock({
      adsbAircraft: { DEF456: adsbAircraft.DEF456 },
      systemStats: { active_frequency_hz: 98_000_000 },
    }))
    rerender(<RadarPage />)
    expect(screen.getByText('1 heard, no position yet')).toBeInTheDocument()
    expect(within(screen.getByText('Heard, no position').parentElement).getByText('0')).toBeInTheDocument()
  })

  it('shows zero heard count when all aircraft have positions, including out-of-range aircraft', () => {
    useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1_090_000_000 },
      adsbAircraft: {
        ABC123: { icao: 'ABC123', bearing_deg: 45, range_nm: 10 },
        DEF456: { icao: 'DEF456', bearing_deg: 90, range_nm: 50 },
      },
    }))
    render(<RadarPage />)
    expect(within(screen.getByText('Heard, no position').parentElement).getByText('0')).toBeInTheDocument()
    expect(within(screen.getByText('Contacts within 40 NM').parentElement).getByText('1')).toBeInTheDocument()
  })

  it('passes maxRangeNm down to RadarScopePanel explicitly', () => {
    // Phase 50 regression guard: RadarPage must pass its MAX_RANGE_NM
    // constant to RadarScopePanel rather than relying on the two
    // components' default values happening to agree (was a silent gap —
    // RadarPage previously never passed maxRangeNm at all).
    useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1090000000 },
      adsbAircraft: {
        ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 35 },
      },
    }))
    render(<RadarPage />)
    expect(screen.getByTestId('radar-blip')).toBeInTheDocument()
    expect(screen.getByText('Contacts within 40 NM')).toBeInTheDocument()
  })

  it('reads focused frequency from systemStats.active_frequency_hz, not from the 98 MHz default (HIGH-01)', () => {
    // Regression guard: RadarPage must pass systemStats.active_frequency_hz
    // to RadarScopePanel, NOT the useSocket default of 98 MHz. Otherwise
    // every /radar page load would either (a) show "Not tuned to ADS-B
    // frequency" despite the SDR being on 1090 MHz, or (b) trigger an
    // unwanted retune of the SDR back to 98 MHz on connect (guarded
    // separately by the skipInitialRetune option on useSocket).
    useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1090000000 },
    }))
    render(<RadarPage />)
    // With systemStats reporting 1090 MHz, the scope should NOT show the
    // "not tuned" placeholder — the bug was that RadarPage passed the
    // hook's default of 98 MHz through to RadarScopePanel, which made
    // isAdsbFreq false and rendered this placeholder.
    expect(screen.queryByText('Not tuned to ADS-B frequency')).toBeNull()
  })

  it('keeps page styling on its shell without adding a body class', () => {
    useSocket.mockReturnValue(makeMock())
    document.body.className = 'existing-theme'
    const { unmount } = render(<RadarPage />)
    expect(document.body.className).toBe('existing-theme')
    unmount()
    expect(document.body.className).toBe('existing-theme')
  })

  it('deselects the aircraft when the currently selected row is clicked again (Phase 54)', () => {
    useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1090000000 },
      adsbAircraft: {
        ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: 45, range_nm: 10 },
      },
    }))
    render(<RadarPage />)

    // The pin badge follows the same shared selection as scope and list.
    expect(screen.queryByText('Pinned')).toBeNull()
    const pinned = screen.getByTestId('radar-detail-pinned')
    expect(within(pinned).getByText('Select an aircraft on the scope or in the list')).toBeInTheDocument()

    // Selecting the row updates both the pinned card and scope ring.
    fireEvent.click(screen.getByTestId('radar-detail-row'))
    expect(within(pinned).getByText('ABC123')).toBeInTheDocument()
    expect(screen.getByText('Pinned')).toBeInTheDocument()
    expect(screen.getByTestId('radar-blip')).toHaveAttribute('aria-pressed', 'true')
    expect(within(pinned).queryByText('Select an aircraft on the scope or in the list')).toBeNull()

    // Click the SAME row again: deselected, placeholder returns.
    fireEvent.click(screen.getByTestId('radar-detail-row'))
    expect(within(pinned).getByText('Select an aircraft on the scope or in the list')).toBeInTheDocument()
    expect(within(pinned).queryByText('ICAO')).toBeNull()
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.getByTestId('radar-blip')).toHaveAttribute('aria-pressed', 'false')
  })
})

// Exercise the real scope, prediction panel and request lifecycle together.
describe('RadarPage analysed path lifecycle', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  /** Supply two spaced position updates so both aircraft can be analysed. */
  const renderWithHistory = () => {
    const aircraftAt = (timestamp, bearing) => ({
      ABC123: { icao: 'ABC123', callsign: 'TEST1', bearing_deg: bearing, range_nm: 10, timestamp },
      DEF456: { icao: 'DEF456', callsign: 'TEST2', bearing_deg: 200, range_nm: 20, timestamp },
    })
    const updateSocket = (timestamp, bearing) => useSocket.mockReturnValue(makeMock({
      systemStats: { active_frequency_hz: 1090000000 },
      adsbAircraft: aircraftAt(timestamp, bearing),
    }))
    updateSocket('2026-12-03T00:00:01.000Z', 30)
    const view = render(<RadarPage />)
    updateSocket('2026-12-03T00:00:11.000Z', 40)
    view.rerender(<RadarPage />)
    fireEvent.click(screen.getAllByRole('button', { name: 'TEST1' })[0])
    return {
      ...view,
      // A gap in position time resets history without advancing the analysis timer.
      gatherAgain: () => {
        updateSocket('2026-12-03T00:02:00.000Z', 50)
        view.rerender(<RadarPage />)
      },
    }
  }

  /** Resolve a real manual analysis without depending on timer-based polling. */
  const analyse = async (confidence = 'high') => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok', verdict: 'Stable path', confidence, notes: '' }),
    }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Analyse path with LLM' }))
    })
  }

  it.each(['high', 'medium', 'low', 'absolute'])('draws only accepted analysis for confidence %s', async (confidence) => {
    renderWithHistory()
    expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
    await analyse(confidence)
    if (confidence === 'high' || confidence === 'medium') {
      expect(screen.getByTestId('radar-llm-prediction')).toHaveAttribute('data-confidence', confidence)
    } else {
      expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
    }
  })

  it.each(['TEST1', 'TEST2'])('clears the analysed path when selecting %s', async (callsign) => {
    renderWithHistory()
    await analyse()
    expect(screen.getByTestId('radar-llm-prediction')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: callsign })[0])
    expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
    // Reselect A after switching or deselecting: the old result stays cleared.
    fireEvent.click(screen.getAllByRole('button', { name: 'TEST1' })[0])
    expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
  })

  it('ignores a late response for A after B is selected', async () => {
    renderWithHistory()
    let resolveRequest
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveRequest = resolve })))
    fireEvent.click(screen.getByRole('button', { name: 'Analyse path with LLM' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'TEST2' })[0])
    await act(async () => {
      resolveRequest({ ok: true, json: async () => ({ status: 'ok', confidence: 'high' }) })
    })
    expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
    expect(screen.getByRole('button', { name: 'Analyse path with LLM' })).not.toBeDisabled()
  })

  it('expires 45 s after receipt even when history returns to gathering', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-03T00:00:11.000Z'))
    const view = renderWithHistory()
    await analyse()
    expect(screen.getByTestId('radar-llm-prediction')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(20000) })
    view.gatherAgain()
    expect(screen.getByTestId('radar-prediction-gathering')).toBeInTheDocument()
    expect(screen.queryByTestId('radar-prediction-llm')).toBeNull()
    expect(screen.getByTestId('radar-llm-prediction')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(24999) })
    expect(screen.getByTestId('radar-llm-prediction')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByTestId('radar-llm-prediction')).toBeNull()
  })
})
