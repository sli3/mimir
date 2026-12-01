import { afterEach, describe, it, expect } from 'vitest'
import { psdToRgb, normalisePsd, getWaterfallStops, DEFAULT_WATERFALL_STOPS } from '../utils/colourmap.js'

afterEach(() => {
  for (const token of ['--wf-noise', '--wf-weak', '--wf-low']) document.documentElement.style.removeProperty(token)
})

describe('psdToRgb', () => {
  it('returns [12, 18, 24] for input 0', () => {
    const result = psdToRgb(0)
    expect(result).toEqual([12, 18, 24])
  })

  it('returns [255, 255, 255] for input 1', () => {
    const result = psdToRgb(1)
    expect(result).toEqual([255, 255, 255])
  })

  it('returns the glass cockpit accent at 0.5 (signal range)', () => {
    const result = psdToRgb(0.5)
    expect(result).toEqual([73, 211, 232])
  })

  it('returns integers between 0 and 255', () => {
    for (let i = 0; i <= 10; i++) {
      const result = psdToRgb(i / 10)
      expect(Number.isInteger(result[0])).toBe(true)
      expect(Number.isInteger(result[1])).toBe(true)
      expect(Number.isInteger(result[2])).toBe(true)
      expect(result[0]).toBeGreaterThanOrEqual(0)
      expect(result[0]).toBeLessThanOrEqual(255)
      expect(result[1]).toBeGreaterThanOrEqual(0)
      expect(result[1]).toBeLessThanOrEqual(255)
      expect(result[2]).toBeGreaterThanOrEqual(0)
      expect(result[2]).toBeLessThanOrEqual(255)
    }
  })

  it('clamps input below 0 to valid range', () => {
    const result = psdToRgb(-0.5)
    expect(result).toEqual([12, 18, 24])
  })

  it('clamps input above 1 to valid range', () => {
    const result = psdToRgb(1.5)
    expect(result).toEqual([255, 255, 255])
  })

  it('returns pale cyan at strong signal threshold (0.65)', () => {
    const result = psdToRgb(0.65)
    expect(result).toEqual([155, 233, 244])
  })

  it('returns dark blue at weak threshold (0.1)', () => {
    const result = psdToRgb(0.1)
    expect(result).toEqual([14, 39, 52])
  })

  it('interpolates a custom stops table when supplied', () => {
    const stops = [{ t: 0, r: 10, g: 20, b: 30 }, { t: 1, r: 110, g: 220, b: 130 }]
    expect(psdToRgb(0.5, stops)).toEqual([60, 120, 80])
  })
})

describe('getWaterfallStops', () => {
  it('resolves valid tokens and falls back per stop for empty or invalid values', () => {
    document.documentElement.style.setProperty('--wf-noise', '#123')
    document.documentElement.style.setProperty('--wf-weak', ' ')
    document.documentElement.style.setProperty('--wf-low', 'invalid')
    const stops = getWaterfallStops()
    expect(stops[0]).toEqual({ t: 0, r: 17, g: 34, b: 51 })
    expect(stops.slice(1)).toEqual(DEFAULT_WATERFALL_STOPS.slice(1))
  })
})

describe('normalisePsd', () => {
  it('returns 1.0 for maxDb value', () => {
    expect(normalisePsd(0, -80, 0)).toBe(1.0)
  })

  it('returns 0.0 for minDb value', () => {
    expect(normalisePsd(-80, -80, 0)).toBe(0.0)
  })

  it('clamps below minDb to 0.0', () => {
    expect(normalisePsd(-100, -80, 0)).toBe(0.0)
  })

  it('returns 0.5 for midpoint value', () => {
    expect(normalisePsd(-40, -80, 0)).toBe(0.5)
  })
})
