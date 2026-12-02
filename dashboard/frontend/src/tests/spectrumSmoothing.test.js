import { describe, expect, it } from 'vitest'
import { smoothSpectrum, SPECTRUM_SMOOTHING_TAU_SEC } from '../utils/spectrumSmoothing.js'

describe('smoothSpectrum', () => {
  it('uses the elapsed-time exponential weight', () => {
    expect(SPECTRUM_SMOOTHING_TAU_SEC).toBe(0.2)
    expect(smoothSpectrum([-100], [-60], 0.2)[0]).toBeCloseTo(-100 + (1 - Math.exp(-1)) * 40)
  })

  it('settles about 92 percent towards a step after half a second', () => {
    expect(smoothSpectrum([0], [100], 0.5)[0]).toBeCloseTo(91.7915, 4)
  })

  it('returns a plain array without mutating either input', () => {
    const previous = Object.freeze([-100, -80])
    const next = Object.freeze([-60, -40])
    const result = smoothSpectrum(previous, next, 0.2)
    expect(Array.isArray(result)).toBe(true)
    expect(result).not.toBe(next)
    expect(previous).toEqual([-100, -80])
    expect(next).toEqual([-60, -40])
  })

  it.each([NaN, Infinity, -Infinity, undefined, 0, -0.2])('copies the new frame for invalid elapsed time %s', (dtSec) => {
    const next = [-60, -40]
    const result = smoothSpectrum([-100, -80], next, dtSec)
    expect(result).toEqual(next)
    expect(result).not.toBe(next)
  })

  it.each([null, [-100]])('copies the new frame for absent or mismatched history %s', (previous) => {
    const next = [-60, -40]
    const result = smoothSpectrum(previous, next, 0.2)
    expect(result).toEqual(next)
    expect(result).not.toBe(next)
  })

  it('takes the new value when either bin is non-finite', () => {
    expect(smoothSpectrum([NaN, Infinity, -Infinity, -80, -80], [-60, -50, -40, NaN, Infinity], 0.2))
      .toEqual([-60, -50, -40, NaN, Infinity])
  })

  it('gives the same result at different update rates for a constant target', () => {
    const once = smoothSpectrum([-100], [-40], 0.4)
    const twice = smoothSpectrum(smoothSpectrum([-100], [-40], 0.2), [-40], 0.2)
    expect(twice[0]).toBeCloseTo(once[0], 12)
  })

  it('accepts typed arrays for both averaging and copying', () => {
    const next = new Float32Array([-60, -40])
    expect(smoothSpectrum(new Float32Array([-100, -80]), next, 0.2)[0])
      .toBeCloseTo(-100 + (1 - Math.exp(-1)) * 40)
    const copied = smoothSpectrum(null, next, 0.2)
    expect(Array.isArray(copied)).toBe(true)
    expect(copied).toEqual([-60, -40])
  })
})
