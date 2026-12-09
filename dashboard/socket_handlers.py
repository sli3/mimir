"""
Register connect, focus-frequency and capture-trigger SocketIO handlers.

Legal: Receive-only. Radiocommunications Act 1992 (Cth).
       No transmission. Jurisdiction: AU/SA. Authority: ACMA.

Registers connect, set_focus_frequency and set_capture_trigger SocketIO events.
Imported only by the import at the bottom of dashboard/server.py, which
must be the first module imported. Callers import these handlers from
dashboard.server.
"""

import logging

from flask_socketio import emit

import dashboard.server as _server
import dashboard.shared_state as shared_state
from core.device.profiles import DEVICE_PROFILES

logger = logging.getLogger(__name__)


@_server.socketio.on("connect")
def handle_connect(auth: object = None) -> None:
    """Send catch-up history and trigger flags only to the connecting client.

    Builds a payload from the catch-up buffer snapshot plus trigger_armed,
    and emits it once as catch_up_snapshot to the connecting client only.
    Focus, band and scanner are left untouched.

    A TypeError, ValueError, KeyError, AttributeError, RuntimeError or
    OSError while building or emitting the snapshot is logged as a warning,
    and the connection is still accepted because the handler returns None.

    An event recorded just before the snapshot is taken but delivered to the
    client after it can appear twice; this race is accepted.
    """
    try:
        payload: dict[str, object] = {
            **_server._catch_up.snapshot(),
            "trigger_armed": shared_state.get_trigger_armed_snapshot(),
        }
        emit("catch_up_snapshot", payload)
    except (
        TypeError, ValueError, KeyError, AttributeError, RuntimeError, OSError,
    ) as exc:
        logger.warning("Could not send catch-up snapshot: %s", exc)
    return None


@_server.socketio.on("set_focus_frequency")
def handle_set_focus(data: dict) -> None:
    """Set or clear the focused frequency filter for scan_result emissions.

    Coerces freq_hz to float. Non-numeric or missing values clear the focus
    (set to None, meaning all frequencies pass through). When a scanner
    reference is available, also calls scanner.set_focus_frequency() to
    retune the SDR and flush any queued results. Known non-HackRF devices
    reject frequencies outside their tuning range or unsupported bands
    before changing focus, the band profile or the scanner. Unknown device
    keys retain the existing behaviour. While the scanner is stopping, all
    requests, including clearing focus, are ignored before changing state.
    After those gates, demo scanners reject non-null focus before the first
    chunk and outside the active capture's resolved band. Clearing remains
    allowed; unresolved positive demo frequencies add no band restriction.

    Also updates shared_state.current_band to the matching band profile
    resolved for the active device (via shared_state.resolve_band_profile)
    when freq_hz corresponds to a known band, so the scan loop applies the
    correct per-band signal_threshold_db without a restart. When freq_hz
    is None, current_band is left untouched.

    Args:
        data: Dict from the browser with key "freq_hz". Values accepted:
              numeric (int/float), string numeric, None (clear focus),
              or missing key (clear focus).
    """
    raw = data.get("freq_hz")
    try:
        freq_hz = float(raw) if raw is not None else None
    except (TypeError, ValueError):
        freq_hz = None
    # Require literal True so truthy MagicMock attributes keep their behaviour.
    if (
        _server._scanner_ref is not None
        and getattr(_server._scanner_ref, "stopping", False) is True
    ):
        logger.info("Ignoring focus request: scanner is stopping")
        return
    if freq_hz is not None:
        with shared_state.current_device_lock:
            active_device = shared_state.current_device
        if active_device != "hackrf" and active_device in DEVICE_PROFILES:
            # Mirror the scan loop: range first, then device band support.
            device_profile = DEVICE_PROFILES[active_device]
            in_range = (
                device_profile["min_freq_hz"]
                <= freq_hz
                <= device_profile["max_freq_hz"]
            )
            band_key = (
                shared_state.band_key_for_freq(freq_hz) if in_range else None
            )
            if (
                not in_range
                or band_key is None
                or not shared_state.band_supported_by_device(
                    band_key, active_device
                )
            ):
                logger.warning(
                    "Ignoring focus request for %.3f MHz: not receivable on %s",
                    freq_hz / 1e6, active_device,
                )
                return
    if (
        _server._scanner_ref is not None
        and getattr(_server._scanner_ref, "is_demo_device", False) is True
        and freq_hz is not None
    ):
        active = _server._scanner_ref.get_stats()["active_frequency_hz"]
        if not active > 0:
            logger.info("Ignoring focus request: no demo chunk reported yet")
            return
        demo_band = shared_state.band_key_for_freq(active)
        if (
            demo_band is not None
            and shared_state.band_key_for_freq(freq_hz) != demo_band
        ):
            logger.warning("Ignoring focus request: not in the demo capture")
            # The demo scan loop never runs, so leaving current_band alone
            # for ignored requests is safe and keeps replay results flowing.
            return
    with _server._focused_freq_lock:
        _server._focused_freq_hz = freq_hz
    band_key = shared_state.band_key_for_freq(freq_hz)
    if band_key is not None:
        # Resolve the band profile for the ACTIVE device (Phase 65,
        # Finding A): on Pluto sessions this overlays Pluto's calibrated
        # signal_threshold_db/gain_db onto the BAND_PROFILES base; on
        # HackRF it returns the BAND_PROFILES copy unchanged. Use the same
        # locked device snapshot as the focus gate above.
        band_profile = shared_state.resolve_band_profile(
            band_key, active_device
        )
        with shared_state.current_band_lock:
            shared_state.current_band = band_profile
    if _server._scanner_ref is not None:
        _server._scanner_ref.set_focus_frequency(freq_hz)


@_server.socketio.on("set_capture_trigger")
def handle_set_capture_trigger(data: object) -> dict[str, bool]:
    """Set a band's auto-capture armed flag and acknowledge the global state.

    Independent of set_focus_frequency: this handler does NOT touch
    shared_state.current_band or the scanner focus.
    It only flips the per-band armed flag in shared_state. The scan loop
    (core/pipeline/scanner.py) consults that flag on every cycle and,
    when the band's occupied bandwidth crosses its provisional
    trigger_min_bandwidth_hz from below, saves a SigMF capture of the raw
    IQ samples. Occupancy is measured above noise floor + signal_threshold_db.

    Defensive by design, mirroring handle_set_focus: a malformed browser
    message must never crash the socket thread. An unknown or
    non-armable band logs a warning and returns the snapshot without raising.
    Only an explicit bool is honoured for "armed"; any other type (string, int,
    list, None, missing key) coerces to False, because disarm is the
    safe direction for a malformed message.

    Args:
        data: Dict from the browser with keys "band" (a
              TRIGGER_ARMABLE_BANDS key, e.g. "adsb") and "armed"
              (bool). Non-dict payloads and missing keys are tolerated.

    Returns:
        A locked copy of all armed flags for the client acknowledgement,
        including when the payload is malformed or the band is rejected.
    """
    if not isinstance(data, dict):
        # Non-dict payload: acknowledge the current state without parsing.
        logger.warning(
            "Ignoring malformed set_capture_trigger payload: %r", data
        )
        return shared_state.get_trigger_armed_snapshot()
    band = data.get("band")
    # isinstance guard first: `in` on a frozenset raises TypeError for
    # unhashable types (e.g. a list), and this handler must never raise.
    if not isinstance(band, str) or band not in shared_state.TRIGGER_ARMABLE_BANDS:
        logger.warning(
            "Ignoring set_capture_trigger for unknown or non-armable band %r",
            band,
        )
        return shared_state.get_trigger_armed_snapshot()
    raw = data.get("armed")
    try:
        # Strict coercion: only an explicit bool passes through. Any
        # other type coerces to False (disarm) rather than raising -
        # mirroring handle_set_focus's "unparseable clears" style.
        armed = raw if isinstance(raw, bool) else False
    except (TypeError, ValueError):
        armed = False
    shared_state.set_trigger_armed(band, armed)
    return shared_state.get_trigger_armed_snapshot()
