import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import SpectrometerBar from '../components/SpectrometerBar.jsx'
import { WATERFALL_LABEL_WIDTH } from '../components/WaterfallPanel.jsx'

const mockFocusFrequency = vi.fn()
const mockCanvasSize = vi.hoisted(() => ({ width: 300, height: 180, dpr: 1, pixelWidth: 300, pixelHeight: 180 }))

vi.mock('../hooks/useCanvasSize.js', () => ({
  useCanvasSize: () => mockCanvasSize,
}))

describe('SpectrometerBar', () => {
  beforeEach(() => {
    Object.assign(mockCanvasSize, { width: 300, height: 180, dpr: 1, pixelWidth: 300, pixelHeight: 180 })
  })
  afterEach(() => vi.restoreAllMocks())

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

  it('maps clicks across the CSS plot width excluding the dB gutter', () => {
    Object.assign(mockCanvasSize, { dpr: 2, pixelWidth: 600, pixelHeight: 360 })
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
    const canvas = container.querySelector('canvas')
    canvas.width = 600
    canvas.height = 360
    canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 180 })
    fireEvent.click(canvas, { clientX: 245, clientY: 52 })
    expect(ctx.fillText).toHaveBeenCalledWith('98.500 MHz', expect.any(Number), 24)
    expect(ctx.moveTo).toHaveBeenCalledWith(235, 8)
  })

  it.each([[20, 50], [170, 170]])('ignores a click in a gutter at (%s, %s)', (x, y) => {
    const ctx = document.createElement('canvas').getContext('2d')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    const { container } = render(<SpectrometerBar spectrumUpdates={[]} focusedFreq={98_000_000} />)
    const canvas = container.querySelector('canvas')
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 180 })
    ctx.setLineDash.mockClear()
    fireEvent.click(canvas, { clientX: x, clientY: y })
    expect(ctx.setLineDash).not.toHaveBeenCalledWith([3, 3])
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
    expect(ctx.moveTo).toHaveBeenCalledWith(40, y)
    expect(ctx.fillText).toHaveBeenCalledWith('Threshold', 44, y - 4)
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
      Object.defineProperty(ctx, key, { configurable: true, set: (value) => assignments.push([key, value]) })
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    document.documentElement.style.setProperty('--accent', '#123456')
    document.documentElement.style.setProperty('--font-mono', 'Test Mono, monospace')
    try {
      render(<SpectrometerBar
        spectrumUpdates={[{ center_freq_hz: 98_000_000, psd_db: new Array(2048).fill(-50) }]}
        focusedFreq={98_000_000}
        thresholdDb={10}
      />)
      expect(assignments).toContainEqual(['strokeStyle', '#123456'])
      expect(assignments).toContainEqual(['font', '11px Test Mono, monospace'])
      for (const [, value] of assignments) {
        if (typeof value === 'string') expect(value).not.toContain('var(')
      }
      const gradient = ctx.createLinearGradient.mock.results[0].value
      expect(gradient.addColorStop).toHaveBeenCalledWith(0, 'rgba(18, 52, 86, 0.35)')
      expect(gradient.addColorStop).toHaveBeenCalledWith(1, 'rgba(18, 52, 86, 0)')
    } finally {
      document.documentElement.style.removeProperty('--accent')
      document.documentElement.style.removeProperty('--font-mono')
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
    expect(spacer.style.width).toBe(`${WATERFALL_LABEL_WIDTH}px`)
    expect(spacer.style.flexShrink).toBe('0')
  })

  it('canvas spans full width when label width is 0', () => {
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
    // When WATERFALL_LABEL_WIDTH is 0, the canvas fills the container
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

      fireEvent.click(canvas, { clientX: 235, clientY: 32 })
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
