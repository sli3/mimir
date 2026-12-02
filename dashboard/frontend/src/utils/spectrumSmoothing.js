export const SPECTRUM_RISE_TAU_SEC = 0.05
export const SPECTRUM_FALL_TAU_SEC = 0.5

/** Smooth dB bins with fast rise (about 0.05 s) and slow fall (about 0.5 s), so bursts
 *  appear at once and fade smoothly. Copy new data when history is invalid. */
export function smoothSpectrum(previous, next, dtSec, riseTauSec = SPECTRUM_RISE_TAU_SEC, fallTauSec = SPECTRUM_FALL_TAU_SEC) {
  const values = Array.from(next)
  if (previous == null || previous.length !== next.length || !Number.isFinite(dtSec) || dtSec <= 0) {
    return values
  }
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(previous[i]) && Number.isFinite(next[i])) {
      const tau = next[i] > previous[i] ? riseTauSec : fallTauSec
      const alpha = 1 - Math.exp(-dtSec / tau)
      values[i] = previous[i] + alpha * (next[i] - previous[i])
    }
  }
  return values
}
