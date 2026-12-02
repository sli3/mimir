import { describe, expect, it } from 'vitest'
import { smoothSpectrum, SPECTRUM_RISE_TAU_SEC, SPECTRUM_FALL_TAU_SEC } from '../utils/spectrumSmoothing.js'

describe('smoothSpectrum', () => {
  it('uses about 0.05 s for rising bins and about 0.5 s for falling bins', () => {
    expect(SPECTRUM_RISE_TAU_SEC).toBe(0.05)
    expect(SPECTRUM_FALL_TAU_SEC).toBe(0.5)
    expect(smoothSpectrum([-100], [-60], 0.2)[0]).toBeCloseTo(-100 + (1 - Math.exp(-4)) * 40)
    expect(smoothSpectrum([-60], [-100], 0.2)[0]).toBeCloseTo(-60 - (1 - Math.exp(-0.4)) * 40)
  })

  it('moves about 98 percent towards a rising step and 33 percent towards a falling step after 0.2 s', () => {
    expect(smoothSpectrum([0], [100], 0.2)[0]).toBeCloseTo(98.1684, 4)
    expect(100 - smoothSpectrum([100], [0], 0.2)[0]).toBeCloseTo(32.9680, 4)
  })

  it('chooses the rise or fall weight independently for each bin', () => {
    const result = smoothSpectrum([-100, -60], [-60, -100], 0.2)
    expect(result[0]).toBeCloseTo(-100 + (1 - Math.exp(-4)) * 40)
    expect(result[1]).toBeCloseTo(-60 - (1 - Math.exp(-0.4)) * 40)
  })

  it('leaves equal bin values unchanged', () => {
    expect(smoothSpectrum([-100, -60, 0], [-100, -60, 0], 0.2)).toEqual([-100, -60, 0])
  })

  it('honours custom rise and fall time constants', () => {
    const result = smoothSpectrum([-100, -60], [-60, -100], 0.2, 0.1, 0.4)
    expect(result[0]).toBeCloseTo(-100 + (1 - Math.exp(-2)) * 40)
    expect(result[1]).toBeCloseTo(-60 - (1 - Math.exp(-0.5)) * 40)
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

  it.each([[-100, -40], [-40, -100]])('gives the same result at different update rates for a constant target from %s to %s', (previous, target) => {
    const once = smoothSpectrum([previous], [target], 0.4)
    const twice = smoothSpectrum(smoothSpectrum([previous], [target], 0.2), [target], 0.2)
    expect(twice[0]).toBeCloseTo(once[0], 12)
  })

  it('accepts typed arrays for both averaging and copying', () => {
    const next = new Float32Array([-60, -40])
    expect(smoothSpectrum(new Float32Array([-100, -80]), next, 0.2)[0])
      .toBeCloseTo(-100 + (1 - Math.exp(-4)) * 40)
    const copied = smoothSpectrum(null, next, 0.2)
    expect(Array.isArray(copied)).toBe(true)
    expect(copied).toEqual([-60, -40])
  })
})
