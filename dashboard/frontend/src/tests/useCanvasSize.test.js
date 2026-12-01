import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useCanvasSize } from '../hooks/useCanvasSize.js'

let resize
let disconnect
let queries
let canvas
let canvasRef

/** Report a CSS content-box size through the observer. */
function reportSize(width = 300, height = 180) {
  act(() => resize([{ contentRect: { width, height } }]))
}

beforeEach(() => {
  disconnect = vi.fn()
  queries = []
  canvas = document.createElement('canvas')
  canvasRef = { current: canvas }
  canvas.getBoundingClientRect = () => ({ width: 300, height: 180 })
  vi.stubGlobal('devicePixelRatio', 2)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resize = callback }
    observe() {}
    disconnect() { disconnect() }
  })
  vi.stubGlobal('matchMedia', vi.fn((media) => {
    const query = { media, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    queries.push(query)
    return query
  }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useCanvasSize', () => {
  it('returns CSS dimensions while sizing the bitmap at DPR 2', () => {
    const { result } = renderHook(() => useCanvasSize(canvasRef))
    reportSize()
    expect(result.current).toEqual({ width: 300, height: 180, dpr: 2, pixelWidth: 600, pixelHeight: 360 })
    expect(canvas.width).toBe(600)
    expect(canvas.height).toBe(360)
    expect(queries[0].media).toBe('(resolution: 2dppx)')
  })

  it.each([undefined, 0])('falls back to DPR 1 when devicePixelRatio is %s', (dpr) => {
    vi.stubGlobal('devicePixelRatio', dpr)
    const { result } = renderHook(() => useCanvasSize(canvasRef))
    reportSize()
    expect(result.current).toEqual({ width: 300, height: 180, dpr: 1, pixelWidth: 300, pixelHeight: 180 })
  })

  it('rounds device dimensions after measuring integer CSS dimensions', () => {
    vi.stubGlobal('devicePixelRatio', 1.25)
    const { result } = renderHook(() => useCanvasSize(canvasRef))
    reportSize(301.8, 181.8)
    expect(result.current).toEqual({ width: 301, height: 181, dpr: 1.25, pixelWidth: 376, pixelHeight: 226 })
  })

  it('does not reassign unchanged backing dimensions or clear the bitmap', () => {
    const ref = { current: canvas }
    renderHook(() => useCanvasSize(ref))
    reportSize()
    const setWidth = vi.spyOn(canvas, 'width', 'set')
    const setHeight = vi.spyOn(canvas, 'height', 'set')
    reportSize()
    expect(setWidth).not.toHaveBeenCalled()
    expect(setHeight).not.toHaveBeenCalled()
    reportSize(301, 180)
    expect(setWidth).toHaveBeenCalledWith(602)
    expect(setHeight).not.toHaveBeenCalled()
  })

  it('re-measures and re-arms the resolution listener when DPR changes', () => {
    const ref = { current: canvas }
    const { result, unmount } = renderHook(() => useCanvasSize(ref))
    reportSize()
    const first = queries[0]
    const listener = first.addEventListener.mock.calls[0][1]
    vi.stubGlobal('devicePixelRatio', 1.5)
    act(() => listener())
    expect(result.current).toEqual({ width: 300, height: 180, dpr: 1.5, pixelWidth: 450, pixelHeight: 270 })
    expect(canvas.width).toBe(450)
    expect(canvas.height).toBe(270)
    expect(first.removeEventListener).toHaveBeenCalledWith('change', listener)
    expect(queries[1].media).toBe('(resolution: 1.5dppx)')
    unmount()
    expect(queries[1].removeEventListener).toHaveBeenCalledWith('change', listener)
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('removes its initial listener on unmount', () => {
    const { unmount } = renderHook(() => useCanvasSize(canvasRef))
    const listener = queries[0].addEventListener.mock.calls[0][1]
    unmount()
    expect(queries[0].removeEventListener).toHaveBeenCalledWith('change', listener)
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('measures and cleans up without matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined)
    const { result, unmount } = renderHook(() => useCanvasSize(canvasRef))
    reportSize()
    expect(result.current.pixelWidth).toBe(600)
    expect(() => unmount()).not.toThrow()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})
