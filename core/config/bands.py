"""Canonical receive-only band profiles and pure helpers for Mimir.

Band settings and device-specific overlays live here independently of dashboard
state. The dashboard re-exports these profiles and helpers for existing callers.
"""

import logging

from core.device.profiles import DEVICE_PROFILES

logger = logging.getLogger(__name__)


# Per-band gain and threshold profiles for the live waterfall dashboard.
# These are independent of the main scan pipeline gain set in
# config/mimir.yaml (lna=24, vga=26, amp=False) and are tuned for
# each band's typical signal strength in Adelaide.
# signal_threshold_db: per-band detection threshold (dB above noise floor).
#   Read live by the scan loop (Phase 11) so switching bands applies the
#   correct threshold without restart.
# trigger_min_bandwidth_hz: occupied bandwidth required for a rising-edge
#   auto-capture. Occupancy counts bins above noise floor +
#   signal_threshold_db, so each minimum only has meaning at the device's
#   fingerprinting threshold.
#   Pluto inherits this key through resolve_band_profile; it is not overlaid.
# All receive-only — AU-legal bands only.
# NOTE: fm_broadcast and adsb are calibrated for the telescopic whip antenna.
# Other bands (aviation, acars, ais, aprs, ism) need revalidation in future phases.
BAND_PROFILES: dict = {
    "fm_broadcast": {
        "center_freq_hz":      98_000_000,
        "lna_gain_db":         24,  # Telescopic whip has poor FM coupling — gain required
        "vga_gain_db":         26,
        "signal_threshold_db": 21.0,   # Calibrated live FM Adelaide, telescopic whip, lna=24/vga=26
        "crop_half_width_hz":  112_500,
        "burst_use_wide_window": True,
        # PROVISIONAL pending rf#72 field session: one station read about
        # 199-252 kHz at 27 dB; this profile uses 21.0 dB. Empty-FM bandwidth
        # is unknown. Occupancy is counted above noise floor + that threshold.
        "trigger_min_bandwidth_hz": 50_000,
        # PLACEHOLDER-VERIFIED: real house capture 2026-07-13 (whip antenna,
        # diagnose_threshold.py --band fm_broadcast) showed true single-station
        # bandwidth converging toward ~200-230 kHz at threshold=27 dB across 4
        # runs (199,219-251,953 Hz range); half-width chosen as midpoint of that
        # observed range. Matches ACMA-confirmed 200 kHz FM channel spacing
        # independently. Revisit if signal_threshold_db (currently 21.0) is ever
        # recalibrated toward 27 dB, since that changes what "true" bandwidth
        # looks like at the new operating threshold.
    },
    "aviation": {
        "center_freq_hz":      127_000_000,
        "lna_gain_db":         16,  # VHF aviation weaker than FM; moderate gain
        "vga_gain_db":         20,
        "signal_threshold_db": 6.0,    # VHF aviation weaker than FM
        "crop_half_width_hz":  12_500,
        # PLACEHOLDER — NOT field-verified. Estimated from 25 kHz VHF voice
        # channel spacing convention. Needs live air-traffic capture to confirm.
    },
    "acars": {
        "center_freq_hz":      129_125_000,
        "lna_gain_db":         16,
        "vga_gain_db":         20,
        "signal_threshold_db": 6.0,
        "crop_half_width_hz":  12_500,
        # PLACEHOLDER — NOT field-verified. Same reasoning as aviation.
    },
    "aprs": {
        "center_freq_hz":      145_175_000,
        "lna_gain_db":         24,
        "vga_gain_db":         26,
        "signal_threshold_db": 18.0,    # Calibrated: telescopic whip, 2026-06-24, diagnose_threshold.py x2 runs
        # PROVISIONAL pending rf#72 field session: no APRS signal measurement
        # exists. This is a guess of about 8 bins inside the 25 kHz crop
        # window,
        # counted above noise floor + the profile's 18.0 dB threshold.
        "trigger_min_bandwidth_hz": 8_000,
        "crop_half_width_hz":  12_500,
        # PLACEHOLDER-VERIFIED (band plan only, not a live-signal capture): WIA
        # Australian Amateur Band Plan confirms 25 kHz FM channel spacing on 2m.
        # Real house capture 2026-07-13 showed zero occupied bandwidth at the
        # current calibrated threshold (18.0 dB) — likely no APRS traffic was
        # on-air during capture, not a crop-relevant result. Revisit once a real
        # APRS packet is captured live.
    },
    "ais": {
        "center_freq_hz": 162_000_000,  # was 161_975_000 — demodulator centres at 162 MHz, channels at ±25 kHz
        "lna_gain_db":         16,  # VHF maritime — consistent with aviation/ACARS
        "vga_gain_db":         20,
        "signal_threshold_db": 5.0,    # Provisional — needs live calibration with telescopic whip
        "crop_half_width_hz": 50_000,
        # PLACEHOLDER-CORRECTED 2026-07-13 (Phase 30 HIGH-01 fix): center_freq_hz
        # (162.000 MHz) is the MIDPOINT between the two AIS channels, not a
        # channel centre — CH1 161.975 MHz and CH2 162.025 MHz each sit ±25 kHz
        # from it. A 12.5 kHz half-width cropped the dead gap between channels and
        # zeroed both signals. 50 kHz half-width covers 161.950–162.050 MHz,
        # capturing both channels with margin. Still NOT field-verified against a
        # live AIS capture — revisit once a real vessel packet is received.
    },
    "ism": {
        "center_freq_hz":      915_000_000,
        "lna_gain_db":         24,
        "vga_gain_db":         26,
        "signal_threshold_db": 3.0,   # Calibrated: telescopic whip, 2026-06-24, diagnose_threshold.py x2 runs
        # PROVISIONAL pending rf#72 field session: the only real LoRa reading
        # was 48,000-68,000 Hz on Pluto at 3.0 dB; no empty-ISM measurement
        # exists. Occupancy is counted above noise floor + that threshold.
        "trigger_min_bandwidth_hz": 20_000,
        "crop_half_width_hz":  250_000,
        # PLACEHOLDER — NOT field-verified, genuinely uncertain. AU915 uses a
        # mix of 125 kHz channels (64 of them) and 500 kHz channels (8 of them);
        # BAND_PROFILES center_freq_hz (915.000 MHz) does not land on a real
        # AU915 channel centre (they start at 915.2 MHz), so the current 2 MHz
        # capture window likely spans 4-5 real channels at once. Real house
        # capture 2026-07-13 showed only noise-level readings (no LoRa device
        # was transmitting nearby) — inconclusive, not a real-signal
        # measurement. Needs a capture during confirmed live LoRa traffic.
    },
    "adsb": {
        "center_freq_hz":      1_090_000_000,
        "lna_gain_db":         24,  # 1090 MHz ADS-B moderate strength
        "vga_gain_db":         24,
        # HackRF threshold is a placeholder, not calibrated: the 2026-08-17
        # HackRF field session was inconclusive. See docs/TECH_DEBT.md HIGH-01.
        # Pluto uses 10.0 dB.
        "signal_threshold_db": 3.0,
        # PROVISIONAL pending rf#72 field session: Pluto only, at its 10.0 dB
        # threshold, empty sky read 4,883 Hz (5 bins) and the best real
        # aircraft
        # run 901,367 Hz (docs/TECH_DEBT.md). Occupancy is counted above noise
        # floor + signal_threshold_db. HackRF uses the 3.0 dB placeholder;
        # its bandwidth is uncalibrated (HIGH-01: 96,000-540,000 Hz with no
        # clean burst shape), so this minimum may fire on noise on HackRF.
        "trigger_min_bandwidth_hz": 50_000,
        "crop_half_width_hz":  900_000,
        # ADS-B is the only burst-flagged band: squitters are ~120 us
        # pulses at roughly 1% duty cycle, so the averaged trace
        # (psd_db) averages the pulse energy away (measured ~+9.6 dB
        # average SNR delta on real hardware, Phase 65 Finding B). The
        # max-hold trace retains peak pulse energy, so fingerprinting
        # must run against psd_max_hold_db here. No other band gets
        # this key — the continuous-signal bands (FM, ACARS, AIS, APRS,
        # ISM) keep the default averaged trace.
        "fingerprint_trace_key": "psd_max_hold_db",
        # PLACEHOLDER — NOT field-verified, deliberately conservative/wide.
        # Sources disagree on ADS-B/Mode S occupied bandwidth (~1 MHz vs ~2 MHz)
        # and the full capture window is only 2 MHz — an aggressive crop risks
        # clipping real pulse energy. tools/diagnose_threshold.py's own
        # BAND_SWEEP already assumes target_bw_hz=1_000_000 for ADS-B (a prior
        # estimate, not a live measurement) — 900 kHz half-width stays inside
        # that with a small margin. Needs a live-aircraft capture with the
        # spiral discone to confirm or revise.
    },
    "noise_floor": {
        "center_freq_hz":      98_000_000,
        "lna_gain_db":         0,   # Reference measurement — zero gain baseline
        "vga_gain_db":         0,
        "signal_threshold_db": 10.0,   # noise floor baseline dB — not a signal threshold
        "crop_half_width_hz":  None,
        # Reference/baseline profile, not a real receivable band. Cropping does
        # not apply — fingerprint_spectrum() must treat None as "no crop"
        # (full-span behaviour), same as when crop_half_width_hz is absent.
    },
}


# =============================================================================
# PLUTO BAND SUPPORT — Phase 36 additive override layer
# =============================================================================

# PLUTO_BAND_PROFILES
# -------------------
# ADDITIVE OVERRIDE on top of BAND_PROFILES.
#
# This dict declares which of the eight Mimir bands the ADALM-PLUTO can
# physically receive. Each entry carries ONLY the keys that differ for
# Pluto (supported / gain_db / signal_threshold_db for receivable bands,
# supported / reason for the rest). center_freq_hz and crop_half_width_hz
# are inherited from BAND_PROFILES and must never be restated here.
#
# gain_db (ism, adsb): 30.0 — SWEEP-EVIDENCED, not calibrated against a
#   real signal. Phase 39 gain sweeps (tools/diagnose_pluto_gain.py, run
#   live on both --band ism and --band adsb) measured Pluto's own noise
#   behaviour: flat noise floor 0–40 dB, an AD9363 non-monotonic dip at
#   32 dB, and a spur "picket-fence" wall from ~65 dB. 30.0 sits in the
#   28–40 dB sweet spot, clear of both the 32 dB dip and the 65 dB spur
#   wall, on both bands. This validates gain/noise/spurs ONLY.
#
# signal_threshold_db (ism): 3.0 — PROVISIONAL, still uncalibrated for
#   Pluto. Neither Phase 39 sweep caught a real in-band target (no LoRa
#   burst), so SNR-above-noise was never measured on Pluto. This value
#   is inherited from the HackRF BAND_PROFILES entry and kept as a
#   placeholder until a live capture with a real signal is available.
#   Do not treat as calibrated.
#
# signal_threshold_db (adsb): 10.0 — CALIBRATED live 2026-08-17, real
#   aircraft traffic over Adelaide, PlutoSDR, tools/diagnose_threshold.py
#   --band adsb --device pluto. Superseded the 2026-08-14 8.0 dB value
#   because that figure was calibrated on the AVERAGED (psd_db) trace,
#   before Phase 65 Fix B switched the live trigger to the max-hold
#   trace (psd_max_hold_db) — see HIGH-01 in AGENTS.md. This 10.0 dB
#   figure is the first calibration run against the correct trace.
#   Session included ~12 total sweep runs across two aircraft passes;
#   most early runs showed weak/inconsistent bandwidth (a Pluto cold
#   USB-enumeration settle-time artefact, confirmed via journalctl
#   correlation — sweeps run within ~1-2 minutes of a fresh USB
#   enumeration under-read badly). After allowing proper settle time,
#   the strongest, cleanest run (closest aircraft pass, smooth
#   monotonic decay from 1,594,727 Hz at 3 dB down to 0 Hz at 27 dB)
#   put the closest-to-1,000,000 Hz-target bandwidth at 10 dB
#   (901,367 Hz) — chosen over weaker/more-distant-pass runs in the
#   same session, which skewed toward lower thresholds only because
#   they were catching partial/marginal signal, not because 10 dB is
#   too conservative. NOTE: as of the 2026-08-14 session, current_band
#   (the dict the live scan loop and trigger logic actually read
#   signal_threshold_db from) was found to only ever be populated from
#   BAND_PROFILES, never PLUTO_BAND_PROFILES — see
#   finding-pluto-threshold-mismatch.md. That code-path bug was fixed
#   in Phase 65 Fix A (resolve_band_profile()), so this 10.0 dB value
#   IS now correctly read by the live trigger on Pluto sessions.
#
# The six unsupported bands are all below Pluto's 325 MHz tuning floor
# (stock AD9363 firmware); the reason string on each entry states the
# specific cause.
PLUTO_BAND_PROFILES: dict = {
    "fm_broadcast": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (98 MHz)",
    },
    "aviation": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (127 MHz)",
    },
    "acars": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (129.125 MHz)",
    },
    "aprs": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (145.175 MHz)",
    },
    "ais": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (162 MHz)",
    },
    "ism": {
        "supported": True,
        "gain_db": 30.0,
        "signal_threshold_db": 3.0,
    },
    "adsb": {
        "supported": True,
        "gain_db": 30.0,
        "signal_threshold_db": 10.0,
    },
    "noise_floor": {
        "supported": False,
        "reason": "Below Pluto's 325 MHz tuning floor (98 MHz)",
    },
}


def band_key_for_freq(freq_hz: float | None) -> str | None:
    """Return the BAND_PROFILES KEY (not the profile dict) for freq_hz.

    Returns the key of the profile whose center_freq_hz matches freq_hz
    exactly, or — if there is no exact match — the key of the nearest
    profile, or None if freq_hz is None.

    Key facts:

    - Returns the KEY string (e.g. "fm_broadcast"), not a profile dict.
      This is the lookup band_supported_by_device() needs, since that
      function is keyed by band name.
    - Exact-match iteration order mirrors get_band_for_freq: both
      ``fm_broadcast`` and ``noise_floor`` sit at 98 MHz, and the first
      match in definition order wins, so 98 MHz returns "fm_broadcast",
      never "noise_floor".
    - The nearest-match fallback EXCLUDES ``noise_floor``, mirroring
      get_nearest_band_for_freq: it is a zero-gain reference measurement,
      not a real receivable band, and must never be selected for live
      scanning.
    - This is a pure, read-only helper. It takes no locks and mutates
      nothing.

    Args:
        freq_hz: Centre frequency in Hz, or None.

    Returns:
        A BAND_PROFILES key string, or None if freq_hz is None.
    """
    if freq_hz is None:
        return None
    for key, profile in BAND_PROFILES.items():
        if profile["center_freq_hz"] == int(freq_hz):
            return key
    candidates = {
        k: v for k, v in BAND_PROFILES.items()
        if k != "noise_floor"
    }
    return min(
        candidates,
        key=lambda k: abs(candidates[k]["center_freq_hz"] - freq_hz)
    )


def resolve_band_profile(band_key: str, device: str) -> dict:
    """Resolve the effective live band profile for a band on a device.

    Merges BAND_PROFILES (the canonical, device-independent profile) with
    the PLUTO_BAND_PROFILES additive override when the active device is
    Pluto, producing the dict the live scan loop and trigger logic
    actually read from ``current_band``.

    Why this exists (Phase 65, Finding A): the three sites that assign
    ``current_band`` previously read BAND_PROFILES only, regardless of
    the active device, so Pluto's calibrated per-band values (e.g. the
    8.0 dB ADS-B threshold committed 2026-08-14) never reached the live
    scan loop. This helper is the single resolution point all three
    sites now call.

    Merge semantics:

    - The base is a copy of ``BAND_PROFILES[band_key]``, which supplies
      center_freq_hz, crop_half_width_hz, burst_use_wide_window,
      trigger_min_bandwidth_hz,
      lna_gain_db, vga_gain_db and any other band keys Pluto's dict
      deliberately lacks.
    - For ``device == "plutosdr"`` on a Pluto-supported band, ONLY
      ``gain_db`` and ``signal_threshold_db`` are overlaid from
      PLUTO_BAND_PROFILES. ``supported`` and ``reason`` are never
      copied across (they are not current_band fields). The
      BAND_PROFILES split-gain keys lna_gain_db/vga_gain_db are left
      untouched: Pluto uses a combined gain_db, which the live path
      does not currently consume, and existing readers of the split
      keys must keep working.
    - For ``device == "hackrf"`` (or any other/unknown device), the
      BAND_PROFILES copy is returned unchanged — byte-identical to the
      behaviour before this helper existed.
    - For a band Pluto does not support, the base is returned
      unchanged: the scan loop's own device guard prevents tuning
      there, so the threshold is never consulted and warning about
      legitimately absent overlay keys would be noise.

    Fail-loud decision (hot path): a Pluto-supported band missing
    ``gain_db`` or ``signal_threshold_db`` is a configuration error,
    but this function runs on the live scan path where raising would
    kill capture. It therefore logs a warning (naming the band and the
    missing key) and falls back to the BAND_PROFILES value for that
    key — or to absence for gain_db, which has no BAND_PROFILES
    counterpart. The alternative — raise / SystemExit, as the offline
    tools do — is recorded here for future maintainers; revisit if the
    hot path ever gains a supervised restart mechanism.

    Returns a dict copy so callers cannot mutate the canonical profile.

    Args:
        band_key: A BAND_PROFILES key (e.g. "adsb").
        device: A device driver key ("hackrf" / "plutosdr").

    Returns:
        The merged band profile dict.

    Raises:
        KeyError: If band_key is not a known BAND_PROFILES key.
    """
    base = dict(BAND_PROFILES[band_key])
    if device != "plutosdr":
        return base
    pluto_entry = PLUTO_BAND_PROFILES.get(band_key, {})
    if not pluto_entry.get("supported", False):
        return base
    for key in ("gain_db", "signal_threshold_db"):
        if key in pluto_entry:
            base[key] = pluto_entry[key]
        else:
            logger.warning(
                "PLUTO_BAND_PROFILES[%r] is missing %r on a supported "
                "band — falling back to the BAND_PROFILES value",
                band_key,
                key,
            )
    return base


def band_supported_by_device(band: str, device: str) -> bool:
    """Return True if the named device can physically receive the named band.

    The "supported" flag in PLUTO_BAND_PROFILES is the source of truth for
    Pluto, by explicit design — this function deliberately does NOT
    re-derive support from DEVICE_PROFILES frequency limits. DEVICE_PROFILES
    is used only to validate that the device key is one Mimir knows about.

    HackRF returns True for all eight bands: its 1 MHz–6 GHz tuning range
    covers every band in the current plan.

    Args:
        band: A BAND_PROFILES key (e.g. "fm_broadcast").
        device: A DEVICE_PROFILES driver key ("hackrf" / "plutosdr").

    Returns:
        True if the device supports the band, False otherwise.

    Raises:
        KeyError: If band is not a known BAND_PROFILES key, or device is
            not a known DEVICE_PROFILES driver key.
    """
    if band not in BAND_PROFILES:
        raise KeyError(f"Unknown band {band!r} — not a BAND_PROFILES key")
    if device not in DEVICE_PROFILES:
        raise KeyError(f"Unknown device {device!r} — not a DEVICE_PROFILES key")
    if device == "hackrf":
        return True
    return bool(PLUTO_BAND_PROFILES[band]["supported"])
