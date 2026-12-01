import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const mockFocusFrequency = vi.fn()
const mockCanvasSize = vi.hoisted(() => ({ width: 300, height: 200, dpr: 1, pixelWidth: 300, pixelHeight: 200 }))

vi.mock('../hooks/useSocket.js', () => ({
  useSocket: vi.fn(() => ({
    spectrumUpdates: [],
    acarsRawLog: [],
    aisRawLog: [],
  })),
}))

vi.mock('../hooks/useCanvasSize.js', () => ({
  useCanvasSize: () => mockCanvasSize,
}))

vi.mock('../hooks/useWaterfall.js', () => ({
  useWaterfall: vi.fn(),
}))

import WaterfallPanel, { WATERFALL_BORDER_WIDTH } from '../components/WaterfallPanel.jsx'
import { useSocket } from '../hooks/useSocket.js'
import { useWaterfall } from '../hooks/useWaterfall.js'

describe('WaterfallPanel', () => {
  beforeEach(() => {
    Object.assign(mockCanvasSize, { width: 300, height: 200, dpr: 1, pixelWidth: 300, pixelHeight: 200 })
    mockFocusFrequency.mockClear()
    useSocket.mockClear()
    useWaterfall.mockClear()
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([98_000_000, null])('uses the shared strip border width when focusedFreq is %s', (focusedFreq) => {
    const { container } = render(<WaterfallPanel focusedFreq={focusedFreq} focusFrequency={mockFocusFrequency} />)
    const strips = Array.from(container.firstChild.children)
    expect(strips).toHaveLength(7)
    // Check explicit width and style for active and transparent strips without
    // requiring jsdom to resolve the active colour's CSS variable.
    for (const strip of strips) {
      expect(strip.style.borderLeftWidth).toBe(`${WATERFALL_BORDER_WIDTH}px`)
      expect(strip.style.borderLeftStyle).toBe('solid')
    }
  })

  it('ticks markers against device-pixel height at DPR 2', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 400 })
    useSocket.mockReturnValueOnce({
      spectrumUpdates: [{ center_freq_hz: 98_000_000, psd_db: new Array(2048).fill(-50) }],
      device: 'hackrf',
    })
    const onStripScroll = vi.fn()
    render(<WaterfallPanel focusedFreq={98_000_000} focusFrequency={mockFocusFrequency} singleBand onStripScroll={onStripScroll} />)
    expect(onStripScroll).toHaveBeenCalledWith(98_000_000, 400)
  })

  it('maps overview clicks and crosshair labels using CSS width at DPR 2', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 400 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<WaterfallPanel focusedFreq={98_000_000} focusFrequency={mockFocusFrequency} />)
    const [canvas, overlay] = container.querySelectorAll('canvas')
    canvas.width = 600
    canvas.height = 400
    canvas.getBoundingClientRect = () => ({ left: 10, top: 0, width: 300, height: 200 })
    fireEvent.click(canvas, { clientX: 235, clientY: 50 })
    expect(mockFocusFrequency).toHaveBeenCalledWith(98_500_000)
    expect(overlay.width).toBe(600)
    expect(overlay.height).toBe(400)
    expect(ctx.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0)
    expect(ctx.moveTo).toHaveBeenCalledWith(225, 0)
    expect(ctx.lineTo).toHaveBeenCalledWith(225, 200)
    expect(ctx.fillText).toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)
  })

  it('draws a single-band crosshair without tuning at DPR 2', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 400 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<WaterfallPanel focusedFreq={98_000_000} focusFrequency={mockFocusFrequency} singleBand />)
    const canvas = container.querySelector('canvas')
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200 })
    fireEvent.click(canvas, { clientX: 225, clientY: 50 })
    expect(mockFocusFrequency).not.toHaveBeenCalled()
    expect(ctx.fillText).toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)
  })

  it('converts marker rows to CSS positions, keeps visible rows and prunes off-canvas drawing', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 400 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const markers = [100, 300, 400, -1].map((rowOffset) => ({
      freqHz: 98_000_000, type: 'capture', rowOffset, createdAt: 0,
    }))
    render(<WaterfallPanel focusedFreq={98_000_000} focusFrequency={mockFocusFrequency} singleBand markers={markers} />)
    expect(ctx.moveTo).toHaveBeenCalledWith(0, 50.5)
    expect(ctx.moveTo).toHaveBeenCalledWith(0, 150.5)
    expect(ctx.moveTo).toHaveBeenCalledTimes(2)
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 300, 200)
    expect(ctx.strokeStyle).toBe('rgba(73, 211, 232, 0.85)')
    expect(ctx.font).toBe('11px monospace')
  })

  it('ticks markers for PSD and device changes, but not unrelated rerenders', () => {
    const onStripScroll = vi.fn()
    const psd = new Array(2048).fill(-55)
    const socketState = {
      spectrumUpdates: [{ center_freq_hz: 98_000_000, psd_db: psd }],
      device: 'hackrf',
      acarsRawLog: [],
      aisRawLog: [],
    }
    useSocket.mockReturnValueOnce(socketState)
    const props = {
      focusedFreq: 98_000_000,
      focusFrequency: mockFocusFrequency,
      singleBand: true,
      markers: [],
      onStripScroll,
    }
    const { rerender } = render(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(1)
    expect(onStripScroll).toHaveBeenLastCalledWith(98_000_000, 200)

    useSocket.mockReturnValueOnce(socketState)
    rerender(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(1)

    useSocket.mockReturnValueOnce({ ...socketState, device: 'plutosdr' })
    rerender(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(2)

    useSocket.mockReturnValueOnce({
      ...socketState,
      device: 'plutosdr',
      spectrumUpdates: [{ center_freq_hz: 98_000_000, psd_db: [...psd] }],
    })
    rerender(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(3)
  })

  it.each([null, undefined])('waits for device information before ticking markers when device is %s', (device) => {
    const onStripScroll = vi.fn()
    const psd = new Array(2048).fill(-55)
    const socketState = {
      spectrumUpdates: [{ center_freq_hz: 98_000_000, psd_db: psd }],
      device,
      acarsRawLog: [],
      aisRawLog: [],
    }
    const props = {
      focusedFreq: 98_000_000,
      focusFrequency: mockFocusFrequency,
      singleBand: true,
      markers: [],
      onStripScroll,
    }
    useSocket.mockReturnValueOnce(socketState)
    const { rerender } = render(<WaterfallPanel {...props} />)
    expect(onStripScroll).not.toHaveBeenCalled()

    useSocket.mockReturnValueOnce({ ...socketState, device: 'hackrf' })
    rerender(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(1)
    expect(onStripScroll).toHaveBeenLastCalledWith(98_000_000, 200)

    useSocket.mockReturnValueOnce({ ...socketState, device: 'hackrf' })
    rerender(<WaterfallPanel {...props} />)
    expect(onStripScroll).toHaveBeenCalledTimes(1)
  })

  it('renders 14 canvas elements (main + crosshair per band strip) in default mode', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    const canvases = document.querySelectorAll('canvas')
    expect(canvases.length).toBe(14)
  })

  it('renders 7 band labels with correct frequency text in default mode', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    expect(screen.getByText('98.0 MHz')).toBeTruthy()
    expect(screen.getByText('145.175 MHz')).toBeTruthy()
    expect(screen.getByText('127.0 MHz')).toBeTruthy()
    expect(screen.getByText('129.125 MHz')).toBeTruthy()
    expect(screen.getByText('915.0 MHz')).toBeTruthy()
    expect(screen.getByText('162.000 MHz')).toBeTruthy()
    expect(screen.getByText('1090.0 MHz')).toBeTruthy()
  })

  it('renders 7 band names in default mode', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    expect(screen.getByText('FM BROADCAST')).toBeTruthy()
    expect(screen.getByText('APRS')).toBeTruthy()
    expect(screen.getByText('AVIATION VHF')).toBeTruthy()
    expect(screen.getByText('ACARS')).toBeTruthy()
    expect(screen.getByText('ISM / LoRa')).toBeTruthy()
    expect(screen.getByText('AIS')).toBeTruthy()
    expect(screen.getByText('ADS-B')).toBeTruthy()
  })

  it('clicking a label calls focusFrequency with correct freq_hz', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    const label = screen.getByText('98.0 MHz')
    fireEvent.click(label)
    expect(mockFocusFrequency).toHaveBeenCalledWith(98000000)
  })

  it('clicking on APRS label calls focusFrequency with 145175000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('145.175 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(145175000)
  })

  it('clicking Aviation label calls focusFrequency with 127000000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('127.0 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(127000000)
  })

  it('clicking ACARS label calls focusFrequency with 129125000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('129.125 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(129125000)
  })

  it('clicking ISM/LoRa label calls focusFrequency with 915000000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('915.0 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(915000000)
  })

  it('clicking AIS label calls focusFrequency with 162000000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('162.000 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(162000000)
  })

  it('clicking ADS-B label calls focusFrequency with 1090000000', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    fireEvent.click(screen.getByText('1090.0 MHz'))
    expect(mockFocusFrequency).toHaveBeenCalledWith(1090000000)
  })

  it('renders without crashing when focusedFreq is set', () => {
    render(<WaterfallPanel focusedFreq={98000000} focusFrequency={mockFocusFrequency} />)
    expect(screen.getByText('98.0 MHz')).toBeTruthy()
    expect(screen.getByText('APRS')).toBeTruthy()
  })

  it('singleBand=true renders 2 canvases (main + crosshair, one strip only)', () => {
    render(<WaterfallPanel focusedFreq={98000000} focusFrequency={mockFocusFrequency} singleBand={true} />)
    const canvases = document.querySelectorAll('canvas')
    expect(canvases.length).toBe(2)
  })

  it('singleBand=true hides sidebar and shows only one band', () => {
    render(<WaterfallPanel focusedFreq={98000000} focusFrequency={mockFocusFrequency} singleBand={true} />)
    // hideSidebar=true: label text should NOT be present
    expect(screen.queryByText('98.0 MHz')).toBeNull()
    expect(screen.queryByText('145.175 MHz')).toBeNull()
    // Only one band's canvas area should remain
    const canvases = document.querySelectorAll('canvas')
    expect(canvases.length).toBe(2)
  })

  it('singleBand=true with no matching freq falls back to first band and hides sidebar', () => {
    render(<WaterfallPanel focusedFreq={123456789} focusFrequency={mockFocusFrequency} singleBand={true} />)
    // hideSidebar=true: label text should NOT be present even on fallback
    expect(screen.queryByText('98.0 MHz')).toBeNull()
  })

  it('singleBand=false shows label and uses default font size', () => {
    render(<WaterfallPanel focusedFreq={98000000} focusFrequency={mockFocusFrequency} singleBand={false} />)
    const label = screen.getByText('98.0 MHz')
    expect(label.style.fontSize).toBe('9px')
    // Other bands should also be visible
    expect(screen.getByText('145.175 MHz')).toBeTruthy()
  })

  it('singleBand=true does not render label sidebar (hideSidebar)', () => {
    render(<WaterfallPanel focusedFreq={98000000} focusFrequency={mockFocusFrequency} singleBand={true} />)
    // In singleBand mode, hideSidebar=true, so the label div should not be rendered
    // Only the canvas area should remain
    const canvases = document.querySelectorAll('canvas')
    expect(canvases.length).toBe(2)
    // The label text should NOT be present because hideSidebar=true
    expect(screen.queryByText('98.0 MHz')).toBeNull()
  })

  it('singleBand=true: clicking the canvas does NOT call focusFrequency', () => {
    render(
      <WaterfallPanel
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
        singleBand={true}
      />
    )
    const canvases = document.querySelectorAll('canvas')
    // First canvas is the waterfall canvas (not the crosshair overlay)
    fireEvent.click(canvases[0], { clientX: 123, clientY: 50 })
    expect(mockFocusFrequency).not.toHaveBeenCalled()
  })

  it('singleBand=false: clicking the canvas calls focusFrequency with a computed frequency', () => {
    render(
      <WaterfallPanel
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
        singleBand={false}
      />
    )
    const canvases = document.querySelectorAll('canvas')
    // jsdom has no layout; provide the CSS rectangle used by click mapping.
    canvases[0].getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200 })
    fireEvent.click(canvases[0], { clientX: 0, clientY: 50 })
    // The left edge is 1 MHz below the 98 MHz centre of the 2 MHz span.
    expect(mockFocusFrequency).toHaveBeenCalledTimes(1)
    expect(mockFocusFrequency).toHaveBeenCalledWith(97_000_000)
  })

  it('finds a spectrumUpdate whose center_freq_hz is within tolerance of the focused band (Phase 76 demo-mode offset)', () => {
    const psd = new Array(2048).fill(-55)
    useSocket.mockReturnValueOnce({
      spectrumUpdates: [{ center_freq_hz: 1_090_030_000, psd_db: psd, ts: Date.now() }],
      acarsRawLog: [],
      aisRawLog: [],
    })

    render(
      <WaterfallPanel
        focusedFreq={1_090_000_000}
        focusFrequency={mockFocusFrequency}
        singleBand={true}
      />
    )

    const calls = useWaterfall.mock.calls
    expect(calls.length).toBe(1)
    expect(calls[0][0].psdDb).toBe(psd)
  })

  it('calls useSocket with { skipInitialRetune: true } (Phase 76 fix — read-only consumer opt-out)', () => {
    render(<WaterfallPanel focusedFreq={null} focusFrequency={mockFocusFrequency} />)
    expect(useSocket).toHaveBeenCalledWith({ skipInitialRetune: true })
  })
})
