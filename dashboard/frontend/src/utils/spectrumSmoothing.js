export const SPECTRUM_SMOOTHING_TAU_SEC = 0.2

/** Average dB bins over elapsed time, copying new data when history is invalid. */
export function smoothSpectrum(previous, next, dtSec, tauSec = SPECTRUM_SMOOTHING_TAU_SEC) {
  const values = Array.from(next)
  if (previous == null || previous.length !== next.length || !Number.isFinite(dtSec) || dtSec <= 0) {
    return values
  }
  const alpha = 1 - Math.exp(-dtSec / tauSec)
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(previous[i]) && Number.isFinite(next[i])) {
      values[i] = previous[i] + alpha * (next[i] - previous[i])
    }
  }
  return values
}
