/**
 * Physics-only path prediction helpers for the /radar page (Phase 52).
 *
 * Project an aircraft's position using its own track and groundspeed when
 * available. Trail history (bearing/range fixes, oldest first) supplies
 * bearing/range-rate readouts and the fallback polar projection. These
 * dead-reckoning estimates assume constant motion over a short horizon.
 *
 * TIMESTAMP UNITS (load-bearing): every history[].ts value in this
 * module is epoch MILLISECONDS, as produced by utils/parseFrameTs.js
 * at the trail-buffer boundary. The milliseconds-to-seconds conversion
 * for the derived rates happens at the single point documented in
 * derivePredictionVector's JSDoc below. Do not re-derive rates from
 * ts values anywhere else without applying the same conversion.
 *
 * No LLM, no network, no I/O — pure functions over numbers. Passive
 * receive display only.
 */

/**
 * How far ahead the projection extends, in seconds. Fixed (not
 * configurable) in Phase 52 so the panel copy, the ghost line, and the
 * tests all refer to the same horizon.
 */
export const PREDICTION_HORIZON_SEC = 45

/**
 * Derive a constant-rate motion vector from a trail history.
 * Supplies the rate readouts, glyph and anomaly flags, plus the fallback
 * projection when the aircraft's own track or groundspeed is unavailable.
 *
 * Uses the OLDEST and NEWEST stored fixes (not the last two): a longer
 * trail averages out per-fix jitter instead of tracking only the most
 * recent, possibly noisy, segment.
 *
 * The bearing delta is wrapped into [-180, 180] so an aircraft crossing
 * the 360/0 axis is treated as taking the shortest angular path (e.g.
 * 350 deg -> 10 deg is +20 deg, not -340 deg). Positive theta is
 * clockwise (the radar/projection convention).
 *
 * Returns null when no trustworthy rate can be derived: fewer than two
 * fixes, missing fixes, or non-positive elapsed time between them
 * (duplicate, reversed, or NaN timestamps).
 *
 * TIMESTAMP UNITS: ts values are epoch MILLISECONDS (see the module
 * docstring). The ms->s conversion happens INSIDE this function:
 * elapsedSec = elapsedMs / 1000, applied immediately after the
 * validity guard, so the returned rates are in genuine per-SECOND
 * units (deg/s and nm/s), not per-millisecond.
 *
 * @param {Array<{bearing_deg: number, range_nm: number, ts: number}>} history
 *   Trail points, oldest first, as stored by RadarScopePanel's trailsRef.
 *   ts is epoch milliseconds (as produced by utils/parseFrameTs.js).
 * @returns {{thetaDegPerSec: number, deltaRNmPerSec: number}|null}
 *   Signed bearing rate (deg/s, positive clockwise) and range rate
 *   (nm/s, negative = closing), or null if underivable.
 */
export function derivePredictionVector(history) {
  if (!Array.isArray(history)) return null
  if (history.length < 2) return null
  const oldest = history[0]
  const newest = history[history.length - 1]
  if (oldest === null || oldest === undefined) return null
  if (newest === null || newest === undefined) return null
  const elapsedMs = newest.ts - oldest.ts
  // <= 0 also rejects NaN (NaN comparisons are always false, so a NaN
  // elapsed fails the > 0 test below rather than this one — guard both).
  // This guard operates on the raw millisecond diff; the semantics are
  // unchanged from the pre-ms->s-fix code since the sign of the diff is
  // identical in either unit.
  if (!(elapsedMs > 0)) return null
  // ts values are epoch MILLISECONDS (see module docstring); convert to
  // seconds BEFORE deriving per-second rates.
  const elapsedSec = elapsedMs / 1000

  let delta = newest.bearing_deg - oldest.bearing_deg
  while (delta > 180) delta -= 360
  while (delta <= -180) delta += 360

  return {
    thetaDegPerSec: delta / elapsedSec,
    deltaRNmPerSec: (newest.range_nm - oldest.range_nm) / elapsedSec,
  }
}

/**
 * Linearly extrapolate a (bearing, range) position by a constant-rate
 * motion vector over a horizon. This polar fallback is used when the
 * aircraft's own track or groundspeed is unavailable.
 *
 * The projected bearing is normalised into [0, 360) so wraparound at
 * the 360/0 axis produces a valid bearing (e.g. 350 + 20 = 370 -> 10,
 * and 10 - 20 = -10 -> 350). The projected range is clamped at 0: an
 * aircraft on a closing vector never projects to a negative range.
 *
 * @param {number} currentBearingDeg  Current bearing in degrees (0 = north, clockwise)
 * @param {number} currentRangeNm     Current range in nautical miles
 * @param {number} thetaDegPerSec     Bearing rate in deg/s (positive clockwise)
 * @param {number} deltaRNmPerSec     Range rate in nm/s (negative = closing)
 * @param {number} horizonSec         Extrapolation horizon in seconds
 * @returns {{bearing_deg: number, range_nm: number}}  Projected position
 */
export function projectPosition(
  currentBearingDeg,
  currentRangeNm,
  thetaDegPerSec,
  deltaRNmPerSec,
  horizonSec,
) {
  const bearing = currentBearingDeg + thetaDegPerSec * horizonSec
  // % can return a negative result for negative operands; the double-mod
  // maps into [0, 360) regardless of sign.
  const bearingDeg = ((bearing % 360) + 360) % 360
  const rangeNm = Math.max(0, currentRangeNm + deltaRNmPerSec * horizonSec)
  return { bearing_deg: bearingDeg, range_nm: rangeNm }
}

/**
 * Project constant track/groundspeed in receiver-relative east/north NM.
 * The flat-earth approximation is adequate within the 40 NM display range.
 * At the receiver itself, keep the input bearing because direction is undefined.
 *
 * @param {number} bearingDeg Current bearing, clockwise from north
 * @param {number} rangeNm Current range in nautical miles
 * @param {number} trackDeg Aircraft track, clockwise from north
 * @param {number} groundspeedKt Aircraft groundspeed in knots (NM/hour)
 * @param {number} horizonSec Projection horizon in seconds
 * @returns {{bearing_deg: number, range_nm: number}|null} Projected position,
 *   or null for non-finite inputs or negative groundspeed
 */
export function projectFromTrack(bearingDeg, rangeNm, trackDeg, groundspeedKt, horizonSec) {
  if (![bearingDeg, rangeNm, trackDeg, groundspeedKt, horizonSec].every(Number.isFinite)
    || groundspeedKt < 0) return null

  const bearingRad = bearingDeg * Math.PI / 180
  const trackRad = trackDeg * Math.PI / 180
  const distanceNm = groundspeedKt * horizonSec / 3600
  const x = rangeNm * Math.sin(bearingRad) + distanceNm * Math.sin(trackRad)
  const y = rangeNm * Math.cos(bearingRad) + distanceNm * Math.cos(trackRad)
  const range = Math.hypot(x, y)
  const bearing = range === 0
    ? bearingDeg
    : ((Math.atan2(x, y) * 180 / Math.PI) % 360 + 360) % 360
  return { bearing_deg: bearing, range_nm: range }
}

/**
 * Prefer aircraft track/groundspeed, falling back to a trail-derived vector.
 * Zero groundspeed intentionally projects a stationary aircraft, so the
 * trail-derived θ/Δr readouts can disagree with the direction indicator.
 * Callers retain their two-fix gate even when track/groundspeed are available.
 *
 * @param {Object} ac Aircraft record with bearing_deg, range_nm, track, groundspeed
 * @param {{thetaDegPerSec: number, deltaRNmPerSec: number}|null} vector Trail rates
 * @param {number} horizonSec Projection horizon in seconds
 * @returns {{bearing_deg: number, range_nm: number}|null} Projected position,
 *   or null when neither projection applies
 */
export function predictPosition(ac, vector, horizonSec) {
  if (!ac) return null
  if (Number.isFinite(ac.track) && Number.isFinite(ac.groundspeed)) {
    return projectFromTrack(ac.bearing_deg, ac.range_nm, ac.track, ac.groundspeed, horizonSec)
  }
  if (!vector || ![
    ac.bearing_deg, ac.range_nm, vector.thetaDegPerSec, vector.deltaRNmPerSec, horizonSec,
  ].every(Number.isFinite)) return null
  return projectPosition(
    ac.bearing_deg, ac.range_nm, vector.thetaDegPerSec, vector.deltaRNmPerSec, horizonSec,
  )
}
