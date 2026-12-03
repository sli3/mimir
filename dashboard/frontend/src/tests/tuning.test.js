import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { ADSB_CENTRE_HZ, ADSB_TUNED_MARGIN_HZ, isAdsbTuned } from '../utils/tuning.js'
import { isAdsbFrequency } from '../components/radar/projection.js'

describe('ADS-B tuned constants', () => {
  /** Keep the dashboard's ADS-B tuned rule paired with the decoder declarations. */
  it('matches the backend ADS-B centre and tuned margin', () => {
    const pythonPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../modules/adsb/constants.py',
    )
    const source = readFileSync(pythonPath, 'utf8')
    const adsbCentreMatch = source.match(/^AU_ADSB_FREQUENCY_HZ\s*:\s*int\s*=\s*([\d_]+)/m)
    const adsbTunedMarginMatch = source.match(/^FREQ_TOLERANCE_HZ\s*:\s*int\s*=\s*([\d_]+)/m)
    expect(adsbCentreMatch).not.toBeNull()
    expect(adsbTunedMarginMatch).not.toBeNull()
    const backendAdsbCentreHz = Number(adsbCentreMatch[1].replaceAll('_', ''))
    const backendAdsbTunedMarginHz = Number(adsbTunedMarginMatch[1].replaceAll('_', ''))
    expect(backendAdsbCentreHz).toBe(ADSB_CENTRE_HZ)
    expect(backendAdsbTunedMarginHz).toBe(ADSB_TUNED_MARGIN_HZ)
  })
})

describe('isAdsbFrequency', () => {
  /** Radar and dashboard checks must return identical booleans for each input. */
  it.each([
    null,
    undefined,
    0,
    NaN,
    98_000_000,
    1_087_999_999,
    1_088_000_000,
    1_090_000_000,
    1_092_000_000,
    1_092_000_001,
  ])('matches isAdsbTuned for %s', (freqHz) => {
    const radarTuned = isAdsbFrequency(freqHz)
    const dashboardTuned = isAdsbTuned(freqHz)
    expect(typeof radarTuned).toBe('boolean')
    expect(typeof dashboardTuned).toBe('boolean')
    expect(radarTuned).toBe(dashboardTuned)
  })
})

describe('isAdsbTuned', () => {
  /** The 2 MHz tuned margin includes both endpoints. */
  it.each([1_088_000_000, 1_092_000_000])('includes the boundary at %s Hz', (freqHz) => {
    expect(isAdsbTuned(freqHz)).toBe(true)
  })

  /** One hertz beyond either endpoint falls outside the tuned margin. */
  it.each([1_087_999_999, 1_092_000_001])('excludes just outside at %s Hz', (freqHz) => {
    expect(isAdsbTuned(freqHz)).toBe(false)
  })
})
