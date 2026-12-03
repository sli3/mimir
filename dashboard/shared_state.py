"""
Shared settings and state for the Mimir dashboard and scan pipeline.

Band profiles and their pure helpers live in core/config/bands.py and are
re-exported here. This module holds the selected band settings, the active
device and per-band auto-capture trigger state. Helper functions look up band
settings, check which bands a device supports, provide device display names,
and safely read or update trigger state. Locks protect shared data, including
the active device, by allowing one thread at a time to access it.

Settings and shared state are kept at module level for use by the dashboard
and scan pipeline.
"""

import logging
import math
import threading

from core.config.bands import (
    BAND_PROFILES,
    PLUTO_BAND_PROFILES,
    band_key_for_freq,
    band_supported_by_device,
    resolve_band_profile,
)
from core.device.profiles import DEVICE_PROFILES

logger = logging.getLogger(__name__)


# =============================================================================
# SHARED STATE VARIABLES
# =============================================================================

# Currently active band. Initialise to FM broadcast.
# Protected by current_band_lock.
current_band: dict = dict(BAND_PROFILES["fm_broadcast"])
current_band_lock = threading.Lock()

# -----------------------------------------------------------------------------
# current_device / current_device_lock
# -----------------------------------------------------------------------------
# Type: str / threading.Lock
# Purpose: Records which SDR driver is currently open so the dashboard can
#          tell the frontend which device is live, and the frontend can use
#          that to grey out bands that device cannot physically receive.
#          The frontend band list is keyed by freq_hz, but the backend
#          support logic (band_supported_by_device, PLUTO_BAND_PROFILES) is
#          keyed by band_key — sharing the device name closes that loop.
## How it works: scan.py writes this once at startup from the resolved driver
#               returned by core.device.detect.detect_device() (auto-selected,
#               Pluto preferred when both present, or forced via --device).
#               dashboard/server.py reads it under this lock in emit_stats
#               so the system_stats payload carries the live device name.
# Why we need it: Without this, the frontend cannot know which device is
#                 active and would have to re-derive Pluto's 325 MHz tuning
#                 floor client-side — duplicating hardware-specific logic
#                 in two places and risking drift.
# Default: "hackrf" — a pre-scan fallback so the dashboard reports a sensible
#          value before scan.py resolves and overwrites it. This is NOT the
#          device-selection default: scan.py's --device default is None
#          (auto-select), and detect_device() prefers Pluto when both are
#          present. This literal only shows if system_stats is read before
#          scan.py's startup write completes.
current_device: str = "hackrf"
current_device_lock = threading.Lock()


def get_band_for_freq(freq_hz: float | None) -> dict | None:
    """Return a copy of the BAND_PROFILES entry whose center_freq_hz matches
    freq_hz exactly, or None if no profile matches.

    Used by handle_set_focus (dashboard/socket_handlers.py) to update current_band
    when the user switches to a known band frequency. Returns a dict copy
    so callers cannot mutate the canonical profile.

    **Ordering dependency:** Both ``fm_broadcast`` and ``noise_floor`` have
    ``center_freq_hz == 98_000_000``. The function iterates ``BAND_PROFILES``
    in definition order and returns the *first* match, so ``fm_broadcast``
    always wins for 98 MHz. This is correct — the dashboard must never switch
    to the ``noise_floor`` profile from a frequency change. If entries are
    reordered or new duplicates are added, this function's behaviour changes
    silently.

    Args:
        freq_hz: Centre frequency in Hz, or None.

    Returns:
        dict copy of the matching BAND_PROFILES entry, or None.
    """
    if freq_hz is None:
        return None
    for profile in BAND_PROFILES.values():
        if profile["center_freq_hz"] == int(freq_hz):
            return dict(profile)
    return None


def get_nearest_band_for_freq(freq_hz: float | None) -> dict | None:
    """Return a copy of the BAND_PROFILES entry whose center_freq_hz is
    closest to freq_hz, excluding the noise_floor profile.

    Used as a fallback by handle_set_focus (dashboard/socket_handlers.py) when
    get_band_for_freq() returns None — i.e. when the user tunes to a custom
    frequency that is not a canonical band centre. Returns the nearest band
    so the correct signal_threshold_db is applied to the waterfall.

    Example: typing 129 MHz in Custom MHz returns None from get_band_for_freq
    (no exact match), then this function returns the ACARS profile at
    129.125 MHz as the nearest entry — applying the 6.0 dB ACARS threshold
    instead of letting the FM threshold (21.0 dB) bleed through.

    noise_floor is excluded because it is a zero-gain reference measurement,
    not a real receivable band, and should never be applied to live scanning.

    Args:
        freq_hz: Centre frequency in Hz, or None.

    Returns:
        dict copy of the nearest BAND_PROFILES entry, or None if freq_hz is None.
    """
    if freq_hz is None:
        return None
    candidates = {
        k: v for k, v in BAND_PROFILES.items()
        if k != "noise_floor"
    }
    nearest_key = min(
        candidates,
        key=lambda k: abs(candidates[k]["center_freq_hz"] - freq_hz)
    )
    return dict(candidates[nearest_key])


def bands_outside_demo(freq_hz: float) -> dict[str, str]:
    """Return reasons for bands outside a valid, resolved demo frequency.

    Until a positive finite frequency resolves to a band, return an empty map.
    """
    if not math.isfinite(freq_hz) or freq_hz <= 0:
        return {}
    demo_band = band_key_for_freq(freq_hz)
    if demo_band is None:
        return {}
    return {
        key: "Not in the demo capture"
        for key in BAND_PROFILES if key != demo_band
    }


# =============================================================================
# SNR-EDGE AUTO-CAPTURE TRIGGER STATE (Phase 63)
# =============================================================================

# -----------------------------------------------------------------------------
# TRIGGER_ARMABLE_BANDS
# -----------------------------------------------------------------------------
# Type: frozenset[str]
# Purpose: The complete set of band keys on which the SNR-edge
#          auto-capture trigger may be armed.
# How it works: set_trigger_armed() validates its band argument against
#               this set and raises ValueError for anything outside it;
#               the scan loop also checks membership before consulting
#               the armed flag, so an out-of-set band can never fire.
# Why this set: These are exactly the four BAND_PROFILES entries whose
#               signal_threshold_db carries a real "# Calibrated:"
#               comment above (fm_broadcast, aprs, ism, adsb) - that is,
#               thresholds measured against live Adelaide signals with
#               the telescopic whip antenna. aviation, acars and ais are
#               deliberately excluded: their thresholds are estimates
#               that have never been field-verified, so an SNR edge
#               against them could be a false or meaningless crossing
#               that writes a capture file for pure noise. noise_floor
#               is excluded for a different reason: it is a zero-gain
#               noise baseline reference, not a signal band, so "signal
#               crosses threshold" has no meaning there.
TRIGGER_ARMABLE_BANDS: frozenset[str] = frozenset(
    {"fm_broadcast", "aprs", "ism", "adsb"}
)

# -----------------------------------------------------------------------------
# trigger_armed / _trigger_last_snr / trigger_state_lock
# -----------------------------------------------------------------------------
# Type: dict[str, bool] / dict[str, float | None] / threading.Lock
# Purpose: trigger_armed holds the per-band armed flag the operator sets
#          via the set_capture_trigger SocketIO event. _trigger_last_snr
#          holds the SNR (dB) measured on the previous scan cycle for
#          each band; the edge detector compares it against the current
#          SNR to decide whether the threshold has just been crossed.
# How it works: Both dicts carry one entry per TRIGGER_ARMABLE_BANDS key,
#               armed=False / snr=None initially. They are always read and
#               written under trigger_state_lock (one lock is sufficient
#               because the two dicts are updated together in practice).
# Why the leading underscore on _trigger_last_snr: external callers
#               should only touch it through get_last_trigger_snr() and
#               set_last_trigger_snr() below, which take the lock.
#               Direct dict access would bypass the lock.
trigger_armed: dict[str, bool] = {band: False for band in TRIGGER_ARMABLE_BANDS}

_trigger_last_snr: dict[str, float | None] = {
    band: None for band in TRIGGER_ARMABLE_BANDS
}

trigger_state_lock = threading.Lock()


def set_trigger_armed(band: str, armed: bool) -> None:
    """Arm or disarm the SNR-edge auto-capture trigger for a band.

    Only bands in TRIGGER_ARMABLE_BANDS may be armed. The restriction
    exists because the trigger fires when the measured SNR crosses the
    band's signal_threshold_db, and that threshold is only meaningful on
    the field-calibrated bands. fm_broadcast and aprs are field-calibrated:
    only the HackRF reaches them, below the Pluto's 325 MHz floor. ism is
    field-calibrated on the HackRF only; the Pluto ism value is still
    provisional. adsb is field-calibrated on the Pluto only; the HackRF
    adsb value is a placeholder (see docs/TECH_DEBT.md HIGH-01). On
    the uncalibrated bands (aviation, acars, ais) the threshold is an
    unverified estimate, so an edge crossing there could be a false or
    meaningless trigger that writes a capture file for pure noise.

    Disarming also clears the band's stored last-SNR reading. Without
    this, a band re-armed later would compare its first new SNR reading
    against a stale pre-disarm value, so the edge detector could fire -
    or stay suppressed - off a baseline that no longer reflects the
    current spectrum. Arming deliberately leaves any stored reading
    untouched: only the disarm transition resets the edge baseline.

    Args:
        band: A TRIGGER_ARMABLE_BANDS key (e.g. "adsb").
        armed: True to arm, False to disarm.

    Raises:
        ValueError: If band is not in TRIGGER_ARMABLE_BANDS. The
            SocketIO handler validates band membership before calling
            this, so a malformed browser message can never raise here
            in production; the raise is a fail-fast guard for direct
            programmatic callers.
    """
    if band not in TRIGGER_ARMABLE_BANDS:
        raise ValueError(
            f"Unknown trigger band {band!r} - valid trigger bands: "
            f"{', '.join(sorted(TRIGGER_ARMABLE_BANDS))}"
        )
    with trigger_state_lock:
        trigger_armed[band] = bool(armed)
        if not trigger_armed[band]:
            _trigger_last_snr[band] = None


def is_trigger_armed(band: str) -> bool:
    """Return True if the SNR-edge auto-capture trigger is armed for band.

    Never raises: an unknown band key simply reads as not-armed, via a
    defensive .get() with a False default instead of indexing. This is
    deliberate - the function is called from the hot scan loop on every
    cycle (~4 Hz), and a raised exception there would kill capture.

    Args:
        band: Any band key string, known or unknown.

    Returns:
        True if the trigger is armed for band, False otherwise.
    """
    with trigger_state_lock:
        return trigger_armed.get(band, False)


def get_last_trigger_snr(band: str) -> float | None:
    """Return the SNR (dB) recorded for band on the previous scan cycle.

    None means no reading has been recorded yet (first cycle after
    startup), which the edge detector treats as "cannot fire" - a
    crossing requires both a previous and a current reading. Uses the
    same defensive .get()-with-default style as is_trigger_armed() so
    an unknown band key reads as None rather than raising.

    Args:
        band: Any band key string, known or unknown.

    Returns:
        The previous cycle's SNR in dB, or None if none recorded.
    """
    with trigger_state_lock:
        return _trigger_last_snr.get(band)


def set_last_trigger_snr(band: str, snr_db: float | None) -> None:
    """Record the SNR (dB) measured for band on the current scan cycle.

    Called by the scan loop once per cycle for armed bands, after the
    edge-detection check, so the next cycle's check sees this reading
    as its "previous" value. This is what makes the trigger a rising
    edge detector with re-arm: once a reading at or above the threshold
    is stored, the trigger cannot fire again until a below-threshold
    reading is stored first.

    Args:
        band: A band key string.
        snr_db: The measured SNR in dB, or None if the fingerprint
                produced no SNR reading this cycle.
    """
    with trigger_state_lock:
        _trigger_last_snr[band] = snr_db


def check_and_update_trigger_state(
    band: str,
    current_snr: float | None,
) -> tuple[bool, float | None]:
    """Atomically check trigger state and, if armed, record this
    cycle's SNR.

    Combines what were three separate lock acquisitions
    (is_trigger_armed, get_last_trigger_snr, set_last_trigger_snr)
    into one critical section, closing a TOCTOU gap: previously, a
    concurrent set_trigger_armed(band, False) could land between the
    armed-check and the SNR write, silently repopulating a baseline
    that disarm had just cleared. With a single lock acquisition
    this interleaving cannot happen: either the disarm's write
    happens fully before this call takes the lock, or fully after
    it releases the lock.

    Returns (was_armed, prev_snr) as the state observed at the
    moment the lock was acquired:
      - was_armed: whether the band was armed.
      - prev_snr: the SNR recorded on the previous cycle, or None.

    The write is conditional on was_armed AND current_snr being not
    None, matching the pre-existing contract: only armed bands ever
    have their last-SNR reading updated, and a None reading (where
    the fingerprint produced no SNR) never clobbers a real prior
    value. An unarmed band's entry is left untouched regardless of
    current_snr - this preserves the invariant that _trigger_last_snr
    only reflects activity for bands the operator has actually armed,
    which several tests (e.g. TestScanLoopDeviceGuard, which runs the
    real scan loop on TRIGGER_ARMABLE_BANDS frequencies without arming
    anything) rely on implicitly.

    Args:
        band: A TRIGGER_ARMABLE_BANDS key. Unknown keys behave
            defensively like is_trigger_armed()/get_last_trigger_snr()
            (read as not-armed / None) rather than raising, since this
            is called from the hot scan loop.
        current_snr: This cycle's measured SNR (dB), or None.

    Returns:
        (was_armed, prev_snr) tuple describing state observed before
        any write this call makes.
    """
    with trigger_state_lock:
        was_armed = trigger_armed.get(band, False)
        prev_snr = _trigger_last_snr.get(band)
        if was_armed and current_snr is not None:
            _trigger_last_snr[band] = current_snr
        return was_armed, prev_snr


def unsupported_bands_for_device(device: str) -> dict[str, str]:
    """Return {band_key: reason} for every band the named device cannot
    physically receive.

    Iterates BAND_PROFILES, skips ``noise_floor`` (it is a zero-gain
    reference, never a user-facing band — consistent with
    ``get_nearest_band_for_freq`` / ``band_key_for_freq``), and calls the
    existing ``band_supported_by_device(band, device)`` for each. For the
    unsupported bands, reads the reason string from PLUTO_BAND_PROFILES,
    defaulting to "Unsupported on this device" when the reason is missing.
    The map is keyed by band_key (e.g. "fm_broadcast"), not freq_hz, because the
    frontend has the freq_hz -> band_key mapping and the backend has the
    reverse; the shared device value flows through unchanged.

    Empty dict means the device supports every band. HackRF returns {}
    because its 1 MHz–6 GHz tuning range covers the entire current plan.

    This is a pure, read-only helper. It takes no locks and mutates
    nothing. Used by ``dashboard/server.py`` ``emit_stats()`` to populate
    the ``unsupported_bands`` field of the system_stats payload, which the
    App band buttons consume to grey out bands the active device cannot
    receive.

    Args:
        device: A DEVICE_PROFILES driver key ("hackrf" / "plutosdr").

    Returns:
        Dict mapping band_key to its PLUTO_BAND_PROFILES reason string for
        every band the device does not support, with a default reason when
        missing. Empty dict if the device supports all bands.

    Raises:
        KeyError: If device is not a known DEVICE_PROFILES driver key —
            propagated from ``band_supported_by_device`` and caught by the
            stats helper in ``dashboard/server.py``.
    """
    unsupported: dict[str, str] = {}
    for band_key, _profile in BAND_PROFILES.items():
        if band_key == "noise_floor":
            continue
        if not band_supported_by_device(band_key, device):
            # band_supported_by_device has already validated that the
            # device is a known DEVICE_PROFILES key; the device-specific
            # reason string lives on PLUTO_BAND_PROFILES, with a fallback
            # for entries that omit it.
            unsupported[band_key] = PLUTO_BAND_PROFILES[band_key].get(
                "reason", "Unsupported on this device"
            )
    return unsupported


def display_name_for_device(device: str) -> str:
    """Return the human-friendly display name for a device driver key.

    Single source of truth for the frontend's DEVICE row in the
    signal-detail panel: it reads the friendly name from
    ``DEVICE_PROFILES[device]["display_name"]`` so the operator sees
    "HackRF One" / "ADALM-PLUTO" rather than the raw SoapySDR driver
    key. Add a new band? Add a new device? Update DEVICE_PROFILES —
    this helper picks it up automatically.

    Args:
        device: A DEVICE_PROFILES driver key ("hackrf" / "plutosdr").

    Returns:
        The friendly display name string (e.g. "HackRF One").

    Raises:
        KeyError: If device is not a known DEVICE_PROFILES driver key.
    """
    if device not in DEVICE_PROFILES:
        raise KeyError(
            f"Unknown device {device!r} — not a DEVICE_PROFILES key"
        )
    return DEVICE_PROFILES[device]["display_name"]
