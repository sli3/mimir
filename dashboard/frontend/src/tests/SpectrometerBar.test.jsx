import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, fireEvent } from '@testing-library/react'
import SpectrometerBar from '../components/SpectrometerBar.jsx'
import WaterfallPanel, { WATERFALL_LABEL_WIDTH, WATERFALL_BORDER_WIDTH } from '../components/WaterfallPanel.jsx'

const mockFocusFrequency = vi.fn()
const mockCanvasSize = vi.hoisted(() => ({ width: 300, height: 180, dpr: 1, pixelWidth: 300, pixelHeight: 180 }))

vi.mock('../hooks/useCanvasSize.js', () => ({
  useCanvasSize: () => mockCanvasSize,
}))

vi.mock('../hooks/useSocket.js', () => ({
  useSocket: () => ({ spectrumUpdates: [], device: null }),
}))

vi.mock('../hooks/useWaterfall.js', () => ({
  useWaterfall: vi.fn(),
}))

describe('SpectrometerBar', () => {
  beforeEach(() => {
    Object.assign(mockCanvasSize, { width: 300, height: 180, dpr: 1, pixelWidth: 300, pixelHeight: 180 })
  })
  afterEach(() => vi.restoreAllMocks())

  it('smooths each new frame once across StrictMode and crosshair redraws', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    // Fixed end bins keep the axis at -100..-20 while the middle bin changes.
    const first = { center_freq_hz: 98_000_000, psd_db: [-100, -80, -20], ts: 1000 }
    const second = { ...first, psd_db: [-100, -40, -20], ts: 1200 }
    const { container, rerender } = render(<StrictMode>
      <SpectrometerBar spectrumUpdates={[first]} focusedFreq={98_000_000} />
    </StrictMode>)
    ctx.quadraticCurveTo.mockClear()
    rerender(<StrictMode>
      <SpectrometerBar spectrumUpdates={[second, first]} focusedFreq={98_000_000} />
    </StrictMode>)
    const points = ctx.quadraticCurveTo.mock.calls.map((args) => [...args])
    const expectedDb = -80 + (1 - Math.exp(-0.2 / 0.05)) * 40
    expect(points[150][1]).toBeCloseTo(162 - (expectedDb + 100) / 80 * 154)
    expect(points[150][1]).toBeGreaterThan(162 - 60 / 80 * 154)
    expect(points[150][1]).toBeLessThan(162 - 20 / 80 * 154)
    const canvas = container.querySelector('canvas')
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 180 })
    ctx.quadraticCurveTo.mockClear()
    fireEvent.click(canvas, { clientX: 150, clientY: 50 })
    expect(ctx.quadraticCurveTo.mock.calls).toEqual(points)
  })

  it('keeps the line near the previous high value 200 ms after a falling step', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    // Fixed end bins keep the axis at -100..-20 while the middle bin falls.
    const first = { center_freq_hz: 98_000_000, psd_db: [-100, -40, -20], ts: 1000 }
    const second = { ...first, psd_db: [-100, -80, -20], ts: 1200 }
    const { rerender } = render(<SpectrometerBar spectrumUpdates={[first]} focusedFreq={98_000_000} />)
    ctx.quadraticCurveTo.mockClear()
    rerender(<SpectrometerBar spectrumUpdates={[second, first]} focusedFreq={98_000_000} />)
    const expectedDb = -40 - (1 - Math.exp(-0.2 / 0.5)) * 40
    const y = ctx.quadraticCurveTo.mock.calls[150][1]
    expect(y).toBeCloseTo(162 - (expectedDb + 100) / 80 * 154)
    expect(y).toBeGreaterThan(162 - 60 / 80 * 154)
    expect(y).toBeLessThan(162 - 40 / 80 * 154)
  })

  it.each(['band', 'missing timestamp', 'non-finite timestamp', 'gap', 'length', 'non-positive time'])(
    'draws raw data after a reset caused by %s', (reason) => {
      const ctx = document.createElement('canvas').getContext('2d')
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
      const first = { center_freq_hz: 98_000_000, psd_db: [-100, -80, -20], ts: 1000 }
      const second = { ...first, psd_db: [-100, -40, -20], ts: 1200 }
      const { rerender } = render(<SpectrometerBar spectrumUpdates={[first]} focusedFreq={98_000_000} />)
      if (reason === 'band') second.center_freq_hz = 100_000_000
      if (reason === 'missing timestamp') delete second.ts
      if (reason === 'non-finite timestamp') second.ts = NaN
      if (reason === 'non-positive time') second.ts = 1000
      if (reason === 'length') second.psd_db.push(-20)
      if (reason === 'gap') rerender(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
      ctx.quadraticCurveTo.mockClear()
      rerender(<SpectrometerBar spectrumUpdates={[second]} focusedFreq={second.center_freq_hz} />)
      const middleColumn = reason === 'length' ? 75 : 100
      expect(ctx.quadraticCurveTo.mock.calls[middleColumn][1]).toBeCloseTo(162 - 60 / 80 * 154)
    }
  )

  it('estimates the threshold from the raw new frame while smoothing the curve', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    // End bins anchor the axis; the raw 10th percentile moves from -80 to -40.
    const first = { center_freq_hz: 98_000_000, psd_db: [-100, ...Array(18).fill(-80), -20], ts: 1000 }
    const second = { ...first, psd_db: [-100, ...Array(18).fill(-40), -20], ts: 1200 }
    const { rerender } = render(<SpectrometerBar spectrumUpdates={[first]} focusedFreq={98_000_000} thresholdDb={5} />)
    ctx.moveTo.mockClear()
    ctx.setLineDash.mockClear()
    rerender(<SpectrometerBar spectrumUpdates={[second]} focusedFreq={98_000_000} thresholdDb={5} />)
    const dashIndex = ctx.setLineDash.mock.calls.findIndex(([dash]) => dash[0] === 6)
    const dashOrder = ctx.setLineDash.mock.invocationCallOrder[dashIndex]
    const thresholdMove = ctx.moveTo.mock.calls.find((_, i) => ctx.moveTo.mock.invocationCallOrder[i] > dashOrder)
    expect(thresholdMove[0]).toBe(0)
    expect(thresholdMove[1]).toBeCloseTo(162 - 65 / 80 * 154)
  })

  it('uses a 180px container and scales CSS drawing at DPR 2', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 360 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
    expect(container.firstChild.style.height).toBe('180px')
    expect(ctx.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0)
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 300, 180)
    expect(ctx.fillText).toHaveBeenCalledWith('98.0 MHz', expect.any(Number), 177)
  })

  it('maps clicks across the full CSS canvas width at DPR 2', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 360 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
    const canvas = container.querySelector('canvas')
    canvas.width = 600
    canvas.height = 360
    canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 180 })
    fireEvent.click(canvas, { clientX: 235, clientY: 52 })
    expect(ctx.fillText).toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)
    expect(ctx.moveTo).toHaveBeenCalledWith(225, 8)
  })

  it.each([[-1, 50], [301, 50], [170, -1], [170, 170], [170, 181]])('ignores a click outside the canvas or in the MHz gutter at (%s, %s)', (x, y) => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
    const canvas = container.querySelector('canvas')
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 180 })
    ctx.setLineDash.mockClear()
    fireEvent.click(canvas, { clientX: x, clientY: y })
    expect(ctx.setLineDash).not.toHaveBeenCalledWith([3, 3])
  })

  it.each([0, 20, 150, 225, 300])('matches the waterfall frequency label at CSS x=%s at DPR 2', (x) => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 360 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<>
      <SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />
      <WaterfallPanel focusedFreq={98_000_000} focusFrequency={mockFocusFrequency} singleBand />
    </>)
    const [spectrum, waterfall] = container.querySelectorAll('canvas')
    for (const canvas of [spectrum, waterfall]) {
      canvas.width = 600
      canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 180 })
    }
    ctx.fillText.mockClear()
    fireEvent.click(waterfall, { clientX: x + 10, clientY: 52 })
    const waterfallLabel = ctx.fillText.mock.calls.find(([text]) => text.endsWith(' MHz'))[0]
    expect(waterfallLabel).toBe(`${((98_000_000 + (x / 300 - 0.5) * 2_000_000) / 1e6).toFixed(3)} MHz`)

    ctx.fillText.mockClear()
    fireEvent.click(spectrum, { clientX: x + 10, clientY: 52 })
    expect(ctx.fillText).toHaveBeenCalledWith(waterfallLabel, expect.any(Number), 24)
    const label = ctx.fillText.mock.calls.find(([text]) => text === waterfallLabel)
    expect(label[1]).toBeGreaterThanOrEqual(4)
    expect(ctx.moveTo).toHaveBeenCalledWith(x, 8)
  })

  it('draws the PSD curve and threshold from the left edge to the full canvas width', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(8).fill(-50) }]}
      focusedFreq={98_000_000}
      thresholdDb={5}
    />)
    // Locate the curve's initial move before its first quadratic segment.
    const firstCurveOrder = ctx.quadraticCurveTo.mock.invocationCallOrder[0]
    const curveMoves = ctx.moveTo.mock.calls.filter((_, i) => ctx.moveTo.mock.invocationCallOrder[i] < firstCurveOrder)
    expect(curveMoves.at(-1)).toEqual([0, 162])
    expect(ctx.quadraticCurveTo.mock.calls.at(-1)).toEqual([299, 162, 300, 162])
    expect(ctx.lineTo).toHaveBeenCalledWith(0, 162)

    // The threshold spans both canvas edges at 5 dB above the -50..-20 axis floor.
    const dashIndex = ctx.setLineDash.mock.calls.findIndex(([dash]) => dash[0] === 6)
    const dashOrder = ctx.setLineDash.mock.invocationCallOrder[dashIndex]
    const thresholdMove = ctx.moveTo.mock.calls.find((_, i) => ctx.moveTo.mock.invocationCallOrder[i] > dashOrder)
    const thresholdEnd = ctx.lineTo.mock.calls.find((_, i) => ctx.lineTo.mock.invocationCallOrder[i] > dashOrder)
    expect(thresholdMove[0]).toBe(0)
    expect(thresholdMove[1]).toBeCloseTo(162 - 5 / 30 * 154)
    expect(thresholdEnd[0]).toBe(300)
    expect(thresholdEnd[1]).toBeCloseTo(162 - 5 / 30 * 154)
  })

  it('draws a 30 dB axis for a quiet row without a threshold', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(8).fill(-75) }]}
      focusedFreq={98_000_000}
    />)

    // A quiet -75 dB row rounds down to -80 and extends upwards to -50 dB.
    const labels = ctx.fillText.mock.calls.filter(([text]) => /^-?\d+$/.test(text))
    expect(labels.map(([text]) => text)).toEqual(['-80', '-70', '-60', '-50'])
    expect(ctx.setLineDash).not.toHaveBeenCalledWith([6, 4])
  })

  it('backs dB labels inside the plot and keeps them clear of the MHz row', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    ctx.measureText.mockImplementation((text) => ({ width: text.length * 6 }))
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: [-100, -20] }]}
      focusedFreq={98_000_000}
    />)
    const labels = ctx.fillText.mock.calls.filter(([text]) => /^-?\d+$/.test(text))
    expect(labels.length).toBeGreaterThan(0)
    for (const [text, x, y] of labels) {
      expect(x).toBe(4)
      expect(y - 11).toBeGreaterThanOrEqual(8)
      expect(y + 2).toBeLessThanOrEqual(162)
      expect(ctx.fillRect).toHaveBeenCalledWith(2, y - 11, text.length * 6 + 4, 13)
    }
    const firstMhzLabel = ctx.fillText.mock.calls.find(([text]) => text === '97.0 MHz')
    expect(firstMhzLabel).toEqual(['97.0 MHz', 0, 177])
    for (const [text, x] of ctx.fillText.mock.calls.filter(([text]) => text.endsWith(' MHz'))) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x + text.length * 6).toBeLessThanOrEqual(300)
    }
  })

  it.each([null, undefined, NaN, Infinity, -Infinity, '10'])(
    'omits the threshold for non-finite thresholdDb %s', (thresholdDb) => {
      const ctx = document.createElement('canvas').getContext('2d')
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
      render(<SpectrometerBar
        spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(2048).fill(-50) }]}
        focusedFreq={98_000_000}
        thresholdDb={thresholdDb}
      />)
      expect(ctx.setLineDash).not.toHaveBeenCalledWith([6, 4])
      expect(ctx.fillText.mock.calls.some(([text]) => text === 'Threshold')).toBe(false)
    }
  )

  it('adds a finite threshold to the interpolated 10th percentile of finite bins', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const psd = [NaN, Infinity, ...Array.from({ length: 10 }, (_, i) => i * 10)]
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: psd }]}
      focusedFreq={98_000_000}
      thresholdDb={10}
    />)
    // The 10th percentile is 9 dB; the estimate is 19 dB on the 0..90 axis.
    const y = 162 - (19 / 90) * 154
    expect(ctx.setLineDash).toHaveBeenCalledWith([6, 4])
    expect(ctx.moveTo).toHaveBeenCalledWith(0, y)
    expect(ctx.lineTo).toHaveBeenCalledWith(300, y)
    expect(ctx.fillText).toHaveBeenCalledWith('Threshold', 300 - ctx.measureText('Threshold').width - 4, y - 4)
    expect(ctx.quadraticCurveTo).toHaveBeenCalled()
    expect(ctx.createLinearGradient).toHaveBeenCalledWith(0, 8, 0, 162)
  })

  it.each([0, -5, 100])('shows the threshold at finite offset %s and includes it in the axis range', (thresholdDb) => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(8).fill(-50) }]}
      focusedFreq={98_000_000}
      thresholdDb={thresholdDb}
    />)
    const label = ctx.fillText.mock.calls.find(([text]) => text === 'Threshold')
    expect(label).toBeDefined()
    expect(label[2]).toBeGreaterThanOrEqual(11)
    expect(label[2]).toBeLessThanOrEqual(162)
  })

  it('omits the threshold with fewer than eight finite bins', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    render(<SpectrometerBar
      spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: [...new Array(7).fill(-50), NaN] }]}
      focusedFreq={98_000_000}
      thresholdDb={10}
    />)
    expect(ctx.setLineDash).not.toHaveBeenCalledWith([6, 4])
  })

  it('passes resolved colours and fonts to canvas without CSS var strings', () => {
    const ctx = document.createElement('canvas').getContext('2d')
    const assignments = []
    for (const key of ['strokeStyle', 'fillStyle', 'font']) {
      Object.defineProperty(ctx, key, { configurable: true, set: (value) => { assignments.push([key, value]) } })
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    document.documentElement.style.setProperty('--accent', '#123456')
    document.documentElement.style.setProperty('--font-mono', 'Test Mono, monospace')
    document.documentElement.style.setProperty('--bg-deep', '#102030')
    try {
      render(<SpectrometerBar
        spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(2048).fill(-50) }]}
        focusedFreq={98_000_000}
        thresholdDb={10}
      />)
      expect(assignments).toContainEqual(['strokeStyle', '#123456'])
      expect(assignments).toContainEqual(['font', '11px Test Mono, monospace'])
      expect(assignments).toContainEqual(['fillStyle', 'rgba(16, 32, 48, 0.75)'])
      for (const [, value] of assignments) {
        if (typeof value === 'string') expect(value).not.toContain('var(')
      }
      const gradient = ctx.createLinearGradient.mock.results[0].value
      expect(gradient.addColorStop).toHaveBeenCalledWith(0, 'rgba(18, 52, 86, 0.35)')
      expect(gradient.addColorStop).toHaveBeenCalledWith(1, 'rgba(18, 52, 86, 0)')
    } finally {
      document.documentElement.style.removeProperty('--accent')
      document.documentElement.style.removeProperty('--font-mono')
      document.documentElement.style.removeProperty('--bg-deep')
    }
  })

  it('renders a canvas element without crashing', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const canvas = container.querySelector('canvas')
    expect(canvas).toBeInTheDocument()
  })

  it('renders canvas when spectrum updates are provided', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[
          { center_freq_hz: 98000000, psd_db: new Array(2048).fill(-50), ts: Date.now() },
        ]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const canvas = container.querySelector('canvas')
    expect(canvas).toBeInTheDocument()
  })

  it('renders canvas when focusedFreq is null', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={null}
        focusFrequency={mockFocusFrequency}
      />
    )
    const canvas = container.querySelector('canvas')
    expect(canvas).toBeInTheDocument()
  })

  it('renders left spacer div with correct width', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const wrapper = container.firstChild
    expect(wrapper).toBeInTheDocument()
    const children = wrapper.querySelectorAll('div')
    // First child should be the spacer div
    const spacer = children[0]
    expect(spacer).toBeInTheDocument()
    expect(spacer.style.width).toBe(`${WATERFALL_LABEL_WIDTH + WATERFALL_BORDER_WIDTH}px`)
    expect(spacer.style.flexShrink).toBe('0')
  })

  it('canvas fills the remaining width after the waterfall spacer', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const wrapper = container.firstChild
    const canvas = wrapper.querySelector('canvas')
    expect(canvas).toBeInTheDocument()
    // The canvas fills the width remaining after the label and border spacer.
    expect(canvas.style.flex).toBe('1 1 0%')
  })

  it('click handler does NOT call focusFrequency (cursor is display-only)', () => {
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[
          { center_freq_hz: 98000000, psd_db: new Array(2048).fill(-50), ts: Date.now() },
        ]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const wrapper = container.firstChild
    const canvas = wrapper.querySelector('canvas')
    expect(canvas).toBeInTheDocument()

    // Mock canvas dimensions
    canvas.width = 1000
    canvas.height = 64
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 64 })

    // Click at the center of the canvas — cursor should draw but frequency should NOT change
    mockFocusFrequency.mockClear()
    fireEvent.click(canvas, {
      clientX: 500,
      bubbles: true,
    })
    expect(mockFocusFrequency).not.toHaveBeenCalled()
  })

  it('clicking SpectrometerBar does NOT call focusFrequency', () => {
    mockFocusFrequency.mockClear()
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const wrapper = container.firstChild
    const canvas = wrapper.querySelector('canvas')
    expect(canvas).toBeInTheDocument()

    canvas.width = 300
    canvas.height = 64
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 64 })

    fireEvent.click(canvas, { clientX: 75, clientY: 32, bubbles: true })
    expect(mockFocusFrequency).not.toHaveBeenCalled()
  })

  it('renders PSD stroke when spectrum update is within tolerance of focusedFreq (Phase 76 demo-mode offset)', () => {
    const mockCtx = {
      setTransform: vi.fn(),
      quadraticCurveTo: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: '',
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      stroke: vi.fn(),
      fill: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      font: '',
      measureText: vi.fn(() => ({ width: 50 })),
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx)

    render(
      <SpectrometerBar
        spectrumUpdates={[
          { center_freq_hz: 1_090_030_000, psd_db: new Array(2048).fill(-50), ts: Date.now() },
        ]}
        focusedFreq={1_090_000_000}
        focusFrequency={mockFocusFrequency}
      />
    )

    expect(mockCtx.beginPath).toHaveBeenCalled()
    expect(mockCtx.stroke).toHaveBeenCalled()
  })

  it('clicking SpectrometerBar at different positions never calls focusFrequency', () => {
    mockFocusFrequency.mockClear()
    const { container } = render(
      <SpectrometerBar
        spectrumUpdates={[]}
        focusedFreq={98000000}
        focusFrequency={mockFocusFrequency}
      />
    )
    const wrapper = container.firstChild
    const canvas = wrapper.querySelector('canvas')
    expect(canvas).toBeInTheDocument()

    canvas.width = 300
    canvas.height = 64
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 64 })

    fireEvent.click(canvas, { clientX: 10, clientY: 32, bubbles: true })
    fireEvent.click(canvas, { clientX: 150, clientY: 32, bubbles: true })
    fireEvent.click(canvas, { clientX: 290, clientY: 32, bubbles: true })
    expect(mockFocusFrequency).not.toHaveBeenCalled()
  })

  it('clears a placed crosshair on a band change and keeps it cleared on return', () => {
    const mockCtx = {
      setTransform: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 50 })),
    }
    const contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx)
    try {
      const { container, rerender } = render(
        <SpectrometerBar spectrumUpdates={[]} focusedFreq={98000000} />
      )
      const canvas = container.querySelector('canvas')
      canvas.width = 300
      canvas.height = 64
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 64 })

      fireEvent.click(canvas, { clientX: 225, clientY: 32 })
      expect(mockCtx.setLineDash).toHaveBeenCalledWith([3, 3])
      expect(mockCtx.fillText).toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)

      // Inspect only the redraw after each change, including returning to FM.
      for (const focusedFreq of [1090000000, 98000000]) {
        mockCtx.setLineDash.mockClear()
        mockCtx.fillText.mockClear()
        rerender(<SpectrometerBar spectrumUpdates={[]} focusedFreq={focusedFreq} />)
        expect(mockCtx.setLineDash).not.toHaveBeenCalledWith([3, 3])
        expect(mockCtx.fillText).not.toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)
      }
    } finally {
      contextSpy.mockRestore()
    }
  })
})
