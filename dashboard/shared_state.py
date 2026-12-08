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
# BANDWIDTH-EDGE AUTO-CAPTURE TRIGGER STATE
# =============================================================================

# -----------------------------------------------------------------------------
# TRIGGER_ARMABLE_BANDS
# -----------------------------------------------------------------------------
# Type: frozenset[str]
# Purpose: The complete set of band keys on which the bandwidth-edge
#          auto-capture trigger may be armed.
# How it works: set_trigger_armed() validates its band argument against
#               this set and raises ValueError for anything outside it;
#               the scan loop also checks membership before consulting
#               the armed flag, so an out-of-set band can never fire.
# Why this set: The existing four operator-armable bands now carry
#               provisional trigger_min_bandwidth_hz values pending rf#72.
#               Membership does not imply calibration: occupancy is counted
#               above noise floor + the device's signal_threshold_db, and
#               those thresholds have device-specific limitations documented
#               in core/config/bands.py. aviation, acars and ais have no
#               approved bandwidth minimum. noise_floor is a zero-gain
#               baseline reference rather than a signal band.
TRIGGER_ARMABLE_BANDS: frozenset[str] = frozenset(
    {"fm_broadcast", "aprs", "ism", "adsb"}
)

# -----------------------------------------------------------------------------
# trigger_armed / _trigger_last_value / trigger_state_lock
# -----------------------------------------------------------------------------
# Type: dict[str, bool] / dict[str, float | None] / threading.Lock
# Purpose: trigger_armed holds the per-band armed flag the operator sets
#          via the set_capture_trigger SocketIO event. _trigger_last_value
#          holds the occupied bandwidth (float Hz or None) from the previous
#          armed scan cycle for each band; the edge detector compares it
#          against the current bandwidth to detect a crossing of
#          trigger_min_bandwidth_hz.
#          Armed flags are reported to browsers in system_stats and in the
#          set_capture_trigger acknowledgement.
# How it works: Both dicts carry one entry per TRIGGER_ARMABLE_BANDS key,
#               armed=False / value=None initially. They are always read and
#               written under trigger_state_lock (one lock is sufficient
#               because the two dicts are updated together in practice).
# Why the leading underscore on _trigger_last_value: external callers
#               should only touch it through get_last_trigger_value() and
#               set_last_trigger_value() below, which take the lock. The scan
#               loop uses check_and_update_trigger_state() to update
#               atomically.
#               Direct dict access would bypass the lock.
trigger_armed: dict[str, bool] = {band: False for band in TRIGGER_ARMABLE_BANDS}

_trigger_last_value: dict[str, float | None] = {
    band: None for band in TRIGGER_ARMABLE_BANDS
}

trigger_state_lock = threading.Lock()


def set_trigger_armed(band: str, armed: bool) -> None:
    """Arm or disarm the bandwidth-edge auto-capture trigger for a band.

    Only TRIGGER_ARMABLE_BANDS have approved provisional bandwidth minima.
    They are not calibrated minima; rf#72 must check them in the field at
    each device's signal_threshold_db, which defines occupied bandwidth.

    Disarming clears the stored bandwidth in Hz, so re-arming cannot compare
    the first reading against a stale pre-disarm baseline (LIFE-01). Arming
    leaves any stored reading untouched; only disarming resets the baseline.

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
            _trigger_last_value[band] = None


def get_trigger_armed_snapshot() -> dict[str, bool]:
    """Return a locked copy of the global per-band armed flags for browsers."""
    with trigger_state_lock:
        return dict(trigger_armed)


def is_trigger_armed(band: str) -> bool:
    """Return True if the bandwidth-edge trigger is armed for band.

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


def get_last_trigger_value(band: str) -> float | None:
    """Return the last occupied bandwidth (float Hz or None) recorded for band.

    None means no reading has been recorded yet (first cycle after
    startup), which the edge detector treats as "cannot fire" - a
    crossing requires both a previous and a current reading. Uses the
    same defensive .get()-with-default style as is_trigger_armed() so
    an unknown band key reads as None rather than raising.

    Args:
        band: Any band key string, known or unknown.

    Returns:
        The previous recorded bandwidth in Hz, or None if none recorded.
    """
    with trigger_state_lock:
        return _trigger_last_value.get(band)


def set_last_trigger_value(band: str, value: float | None) -> None:
    """Store an occupied-bandwidth baseline (float Hz or None) under the lock.

    Direct callers can set or clear a baseline. The scan loop instead uses
    check_and_update_trigger_state() to check arming and update atomically.
    A stored bandwidth at or above the band's minimum prevents another fire
    until a below-minimum reading is stored and the bandwidth rises again.

    Args:
        band: A band key string.
        value: The occupied bandwidth in Hz, or None to clear the baseline.
    """
    with trigger_state_lock:
        _trigger_last_value[band] = value


def check_and_update_trigger_state(
    band: str,
    current_value: float | None,
) -> tuple[bool, float | None]:
    """Atomically check arming and record this cycle's bandwidth in Hz.

    Combines what were three separate lock acquisitions
    (is_trigger_armed, get_last_trigger_value, set_last_trigger_value)
    into one critical section, closing a TOCTOU gap: previously, a
    concurrent set_trigger_armed(band, False) could land between the
    armed-check and the bandwidth write, silently repopulating a baseline
    that disarm had just cleared. With a single lock acquisition
    this interleaving cannot happen: either the disarm's write
    happens fully before this call takes the lock, or fully after
    it releases the lock.

    Returns (was_armed, prev_value) as the state observed at the
    moment the lock was acquired:
      - was_armed: whether the band was armed.
      - prev_value: the last occupied bandwidth recorded in Hz, or None.

    The write is conditional on was_armed AND current_value being not
    None, matching the pre-existing contract: only armed bands ever
    have their last bandwidth updated, and a None reading (where
    the fingerprint produced no bandwidth) never clobbers a real prior
    value. An unarmed band's entry is left untouched regardless of
    current_value - this preserves the invariant that _trigger_last_value
    only reflects activity for bands the operator has actually armed,
    which several tests (e.g. TestScanLoopDeviceGuard, which runs the
    real scan loop on TRIGGER_ARMABLE_BANDS frequencies without arming
    anything) rely on implicitly.

    Args:
        band: A TRIGGER_ARMABLE_BANDS key. Unknown keys behave
            defensively like is_trigger_armed()/get_last_trigger_value()
            (read as not-armed / None) rather than raising, since this
            is called from the hot scan loop.
        current_value: This cycle's occupied bandwidth (float Hz), or None.

    Returns:
        (was_armed, prev_value) tuple describing state observed before
        any write this call makes.
    """
    with trigger_state_lock:
        was_armed = trigger_armed.get(band, False)
        prev_value = _trigger_last_value.get(band)
        if was_armed and current_value is not None:
            _trigger_last_value[band] = current_value
        return was_armed, prev_value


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
