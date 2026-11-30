import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const mockFocusFrequency = vi.fn()

vi.mock('../hooks/useSocket.js')

import { useSocket } from '../hooks/useSocket.js'
import App from '../App.jsx'

const defaultUseSocket = () => ({
  scanResults: [],
  spectrumUpdates: [],
  systemStats: null,
  device: null,
  unsupportedBands: {},
  focusedFreq: null,
  focusFrequency: mockFocusFrequency,
  isConnected: false,
  acarsMessages: [],
  aiReasoning: {
    freq_hz: null,
    signal_type: null,
    confidence: null,
    confidence_score: null,
    au_legal_status: null,
    reasoning: null,
    timestamp: null,
    source: null,
    novel: null,
  },
  aisVessels: [],
  adsbAircraft: {},
  adsbAircraftHistory: [],
  adsbRawLog: [],
  acarsRawLog: [],
  aisRawLog: [],
})

describe('App', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFocusFrequency.mockClear()
    useSocket.mockReturnValue(defaultUseSocket())
  })

  it('renders without crashing', () => {
    render(<App />)
  })

  it('renders MIMIR header', () => {
    render(<App />)
    expect(screen.getByText('MIMIR')).toBeInTheDocument()
  })

  it('renders the Receive only badge', () => {
    render(<App />)
    expect(screen.getByText('Receive only')).toBeInTheDocument()
  })

  it('renders the four dashboard group titles', () => {
    render(<App />)
    expect(screen.getByRole('heading', { name: 'Live signal' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Signal record' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Decoded messages' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'System', exact: true })).toBeInTheDocument()
  })

  it('renders waterfall with singleBand mode (2 canvases for one strip)', () => {
    render(<App />)
    const waterfallSlot = screen.getByTestId('waterfall')
    const canvases = waterfallSlot.querySelectorAll('canvas')
    expect(canvases.length).toBe(2)
  })

  it('renders Signal details panel', () => {
    render(<App />)
    expect(screen.getByText('Signal details')).toBeInTheDocument()
  })

  it('renders System status section', () => {
    render(<App />)
    expect(screen.getByText('System status')).toBeInTheDocument()
  })

  it('renders Signal history section', () => {
    render(<App />)
    expect(screen.getByText('Signal history')).toBeInTheDocument()
  })

  it('renders AI reasoning section', () => {
    render(<App />)
    expect(screen.getByText('AI reasoning')).toBeInTheDocument()
  })

  it('renders Signal intercept section', () => {
    render(<App />)
    expect(screen.getByText('Signal intercept')).toBeInTheDocument()
  })

  it('does not render ADS-B aircraft sub-panel when focusedFreq is null', () => {
    render(<App />)
    expect(screen.queryByText('ADS-B aircraft')).toBeNull()
  })

  it('does not render ACARS messages sub-panel when focusedFreq is null', () => {
    render(<App />)
    expect(screen.queryByText('ACARS messages')).toBeNull()
  })

  it('does not render AIS vessels sub-panel when focusedFreq is null', () => {
    render(<App />)
    expect(screen.queryByText('AIS vessels')).toBeNull()
  })

  it('renders OPERATOR indicator', () => {
    render(<App />)
    expect(screen.getByText('OPERATOR — MONITORING')).toBeInTheDocument()
  })

  it('renders 7 band buttons', () => {
    render(<App />)
    const buttons = screen.getAllByRole('button')
    const labels = buttons.map((b) => b.textContent)
    // UI-OVERHAUL (Change 3): band buttons are now two-line — the label
    // line followed by the frequency line — so match on the label prefix
    // rather than the full textContent.
    expect(labels.some((l) => l.startsWith('FM'))).toBe(true)
    expect(labels.some((l) => l.startsWith('Aviation'))).toBe(true)
    expect(labels.some((l) => l.startsWith('ACARS'))).toBe(true)
    expect(labels.some((l) => l.startsWith('APRS'))).toBe(true)
    expect(labels.some((l) => l.startsWith('ISM'))).toBe(true)
    expect(labels.some((l) => l.startsWith('ADS-B'))).toBe(true)
    expect(labels.some((l) => l.startsWith('AIS'))).toBe(true)
  })

  it('clicking FM band button calls focusFrequency with 98000000', () => {
    render(<App />)
    const buttons = screen.getAllByRole('button')
    const fmButton = buttons.find((b) => b.textContent.startsWith('FM'))
    fireEvent.click(fmButton)
    expect(mockFocusFrequency).toHaveBeenCalledWith(98000000)
  })

  it('clicking ADS-B band button calls focusFrequency with 1090000000', () => {
    render(<App />)
    const buttons = screen.getAllByRole('button')
    const adsbButton = buttons.find((b) => b.textContent.startsWith('ADS-B'))
    fireEvent.click(adsbButton)
    expect(mockFocusFrequency).toHaveBeenCalledWith(1090000000)
  })

  it('clicking AIS band button calls focusFrequency with 162000000', () => {
    render(<App />)
    const buttons = screen.getAllByRole('button')
    const aisButton = buttons.find((b) => b.textContent.startsWith('AIS'))
    fireEvent.click(aisButton)
    expect(mockFocusFrequency).toHaveBeenCalledWith(162000000)
  })

  it('custom frequency Tune button calls focusFrequency with parseFloat*1e6', () => {
    render(<App />)
    const input = document.querySelector('input[type="text"]')
    fireEvent.change(input, { target: { value: '162.025' } })
    const tuneButton = screen.getByText('Tune')
    fireEvent.click(tuneButton)
    expect(mockFocusFrequency).toHaveBeenCalledWith(162025000)
  })

  it('custom frequency Enter key calls focusFrequency', () => {
    render(<App />)
    const input = document.querySelector('input[type="text"]')
    fireEvent.change(input, { target: { value: '145.175' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockFocusFrequency).toHaveBeenCalledWith(145175000)
  })

  it('renders band nav buttons with their frequencies (UI-OVERHAUL Change 3)', () => {
    render(<App />)
    // The mini band overview strip was removed in Change 2; the per-band
    // frequency readout now lives on the second line of each band nav
    // button in the top bar.
    expect(screen.getByText('98.000 MHz')).toBeInTheDocument()
    expect(screen.getByText('145.175 MHz')).toBeInTheDocument()
    expect(screen.getByText('162.000 MHz')).toBeInTheDocument()
    expect(screen.getByText('915.000 MHz')).toBeInTheDocument()
    expect(screen.getByText('1090.000 MHz')).toBeInTheDocument()
  })

  it('does not render the removed mini band overview strip (UI-OVERHAUL Change 2)', () => {
    render(<App />)
    // 'FM BROADCAST' and 'ISM / LoRa' only ever appeared in the removed
    // OVERVIEW_BANDS strip — BAND_GROUPS buttons use short labels.
    expect(screen.queryByText('FM BROADCAST')).toBeNull()
    expect(screen.queryByText('ISM / LoRa')).toBeNull()
  })

  it('renders SDR STATUS disconnected when systemStats is null', () => {
    render(<App />)
    const disconnected = screen.getAllByText('DISCONNECTED')
    expect(disconnected.length).toBeGreaterThanOrEqual(1)
  })

  it('renders 0 ENTRIES when scanResults is empty', () => {
    render(<App />)
    expect(screen.getByText('0 ENTRIES')).toBeInTheDocument()
  })

  it('renders Backlog and In queue labels', () => {
    render(<App />)
    expect(screen.getByText('Backlog')).toBeInTheDocument()
    expect(screen.getByText('In queue')).toBeInTheDocument()
  })

  it('renders Classified label', () => {
    render(<App />)
    expect(screen.getByText('Classified')).toBeInTheDocument()
  })

  function makeAiReasoning(overrides) {
    return {
      freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Signal matches FM broadcast characteristics',
      timestamp: '2026-07-14T12:00:00.000Z',
      peak_power_db: -72.0,
      peak_bin_power_db: -70.0,
      snr_db: 8.0,
      bandwidth_hz: 200000,
      spectral_flatness: 0.45,
      chroma_distance: 0.123,
      signal_threshold_db: 10.0,
      snr_margin_db: -2.0,
      novel: false,
      source: null,
      ...overrides,
    }
  }

  function findRowValue(container, label) {
    const allSpans = [...container.querySelectorAll('span')]
    const labelSpan = allSpans.find((s) => s.textContent === label)
    if (!labelSpan) return null
    const rowDiv = labelSpan.parentElement
    return rowDiv.querySelectorAll('span')[1]
  }

  describe('App confidence provenance gate (Phase 32)', () => {
    it('dims Confidence value when source=fingerprint and no measurement', () => {
      useSocket.mockReturnValueOnce({
        ...defaultUseSocket(),
        focusedFreq: 98000000,
        aiReasoning: makeAiReasoning({
          source: 'fingerprint',
          snr_db: null,
          bandwidth_hz: null,
          reasoning: 'Frequency match only — no real signal',
        }),
      })
      const { container } = render(<App />)
      const confidenceValue = findRowValue(container, 'Confidence')
      expect(confidenceValue).toBeTruthy()
      expect(confidenceValue.textContent).toBe('95%')
      expect(confidenceValue.style.color).toBe('var(--text-dim)')
    })

    it('keeps Confidence value bright when source=decode even without measurement', () => {
      useSocket.mockReturnValueOnce({
        ...defaultUseSocket(),
        focusedFreq: 1090000000,
        aiReasoning: makeAiReasoning({
          source: 'decode',
          signal_type: 'adsb',
          snr_db: null,
          bandwidth_hz: null,
          confidence_score: 1.0,
          reasoning: 'Confirmed ADS-B decode',
        }),
      })
      const { container } = render(<App />)
      const confidenceValue = findRowValue(container, 'Confidence')
      expect(confidenceValue.style.color).toBe('var(--neon-green)')
    })

    it('keeps Confidence value bright when source=fingerprint and measurement present', () => {
      useSocket.mockReturnValueOnce({
        ...defaultUseSocket(),
        focusedFreq: 98000000,
        aiReasoning: makeAiReasoning({
          source: 'fingerprint',
          snr_db: 12.0,
          bandwidth_hz: 200000,
        }),
      })
      const { container } = render(<App />)
      const confidenceValue = findRowValue(container, 'Confidence')
      expect(confidenceValue.style.color).toBe('var(--neon-green)')
    })
  })

  describe('App unsupported-band tooltip (Phase 38-Hotfix-1)', () => {
    // Phase 38-Hotfix-1 regression lock: an unsupported band button
    // must render with a title attribute (so the native tooltip fires
    // on hover) AND must NOT carry the HTML disabled attribute (which
    // removes the element from hit-testing and suppresses the tooltip).
    // aria-disabled exposes the status; the onClick omission blocks activation.

    const plutoReason = {
      fm_broadcast: "Below Pluto's 325 MHz tuning floor (98 MHz)",
      aviation: "Below Pluto's 325 MHz tuning floor (127 MHz)",
      acars: "Below Pluto's 325 MHz tuning floor (129.125 MHz)",
      aprs: "Below Pluto's 325 MHz tuning floor (145.175 MHz)",
      ais: "Below Pluto's 325 MHz tuning floor (162 MHz)",
    }

    it('BAND_GROUPS unsupported button has title and is not disabled (Pluto)', () => {
      useSocket.mockReturnValueOnce({
        ...defaultUseSocket(),
        device: 'plutosdr',
        unsupportedBands: plutoReason,
      })
      const { container } = render(<App />)
      // FM is the BAND_GROUPS "BROADCAST" band
      const buttons = [...container.querySelectorAll('button')]
      const fmButton = buttons.find((b) => b.textContent.startsWith('FM'))
      expect(fmButton).toBeDefined()
      // Title must be the reason string
      expect(fmButton.getAttribute('title')).toBe(plutoReason.fm_broadcast)
      expect(fmButton).toHaveAttribute('aria-disabled', 'true')
      const adsbButton = buttons.find((b) => b.textContent.startsWith('ADS-B'))
      expect(adsbButton).not.toHaveAttribute('aria-disabled')
      // CRITICAL: the disabled attribute must NOT be present.
      // Both attribute-presence and JS-property-presence must fail
      // to catch every way the regression could re-appear.
      expect(fmButton.hasAttribute('disabled')).toBe(false)
      expect(fmButton.disabled).toBe(false)
    })

    it('clicking an unsupported BAND_GROUPS button does not call focusFrequency', () => {
      useSocket.mockReturnValueOnce({
        ...defaultUseSocket(),
        device: 'plutosdr',
        unsupportedBands: plutoReason,
      })
      render(<App />)
      const buttons = [...document.querySelectorAll('button')]
      const fmButton = buttons.find((b) => b.textContent.startsWith('FM'))
      fireEvent.click(fmButton)
      expect(mockFocusFrequency).not.toHaveBeenCalled()
    })
  })
})
