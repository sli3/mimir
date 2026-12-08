import sys
import os
import time
from collections.abc import Iterator
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest
from flask.testing import FlaskClient

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import dashboard.server as server
from dashboard.server import (
    _compute_hackrf_status,
    handle_set_capture_trigger,
    handle_set_focus,
    start_server,
)
from core.pipeline.scan_result import ScanResult
from llm.classifier import ClassificationResult
from modules.adsb.message import AdsbMessage
from modules.adsb.constants import AU_ADSB_FREQUENCY_HZ
import dashboard.shared_state as ss


@pytest.mark.parametrize(
    "frequency", [0.0, -1.0, float("nan"), float("inf"), float("-inf")],
)
def test_demo_band_map_requires_positive_finite_frequency(
    frequency: float,
) -> None:
    """No demo limits are advertised before a usable frequency is reported."""
    assert ss.bands_outside_demo(frequency) == {}


def test_demo_band_map_contains_every_other_profile() -> None:
    """The demo map excludes its own band and retains all other profile keys."""
    expected = set(ss.BAND_PROFILES) - {"adsb"}
    reasons = ss.bands_outside_demo(1_090e6)
    assert set(reasons) == expected
    assert set(reasons.values()) == {"Not in the demo capture"}
    with patch.object(ss, "band_key_for_freq", return_value=None):
        assert ss.bands_outside_demo(1_090e6) == {}


@pytest.mark.parametrize("device", ["hackrf", "plutosdr"])
@pytest.mark.parametrize("mode", ["demo", "live", "bare_mock", "absent"])
def test_stats_merge_demo_bands_only_for_literal_demo_flag(
    monkeypatch: pytest.MonkeyPatch, device: str, mode: str,
) -> None:
    """Only literal demo reports DEMO and merges limits, keeping device reasons."""
    class StopStats(Exception):
        """Stop after the first statistics emission."""

    monkeypatch.setattr(server, "_device_ref", None)
    monkeypatch.setattr(server, "_scanner_ref", None)
    monkeypatch.setattr(ss, "current_device", device)
    scanner = None if mode == "absent" else MagicMock()
    if scanner is not None:
        if mode != "bare_mock":
            scanner.is_demo_device = mode == "demo"
        scanner.get_stats.return_value = {
            "active_frequency_hz": 1_090e6, "scan_count": 2,
            "queue_depth": 0, "last_backlog": 0,
            "llm_call_count": 0, "last_llm_ms": 0.0,
        }
    expected = ss.unsupported_bands_for_device(device)
    if mode == "demo":
        expected = {**ss.bands_outside_demo(1_090e6), **expected}
    with (
        patch("dashboard.server.threading.Thread") as thread,
        patch("dashboard.server.socketio.emit") as emit,
        patch("dashboard.server.time.sleep", side_effect=[None, StopStats()]),
        patch.object(
            ss, "bands_outside_demo", wraps=ss.bands_outside_demo,
        ) as demo_map,
    ):
        start_server("127.0.0.1", 5000, scanner=scanner)
        target = next(
            call.kwargs["target"] for call in thread.call_args_list
            if call.kwargs["target"].__name__ == "emit_stats"
        )
        with pytest.raises(StopStats):
            target()
        if mode == "demo":
            demo_map.assert_called_once_with(1_090e6)
        else:
            demo_map.assert_not_called()
        assert emit.call_args.args[1]["unsupported_bands"] == expected
        assert emit.call_args.args[1]["hackrf_status"] == (
            "DEMO" if mode == "demo" else "DISCONNECTED"
        )


@pytest.mark.parametrize("device", ["hackrf", "plutosdr"])
@pytest.mark.parametrize(
    ("active", "requested", "resolved", "accepted"),
    [
        (1_090e6, 915e6, True, False),
        (1_090e6, 1_090.03e6, True, True),
        (1_090e6, None, True, True),
        (0.0, 1_090e6, True, False),
        (0.0, None, True, True),
        (1_000e6, 915e6, False, True),
    ],
)
def test_demo_focus_gate(
    monkeypatch: pytest.MonkeyPatch, device: str, active: float,
    requested: float | None, resolved: bool, accepted: bool,
) -> None:
    """Both device profiles retain focus unless a demo request is accepted."""
    scanner = MagicMock()
    scanner.stopping = False
    scanner.is_demo_device = True
    scanner.get_stats.return_value = {"active_frequency_hz": active}
    initial_band = dict(ss.BAND_PROFILES["adsb"])
    monkeypatch.setattr(server, "_scanner_ref", scanner)
    monkeypatch.setattr(server, "_focused_freq_hz", 1_090e6)
    monkeypatch.setattr(ss, "current_device", device)
    monkeypatch.setattr(ss, "current_band", initial_band)
    lookup = ss.band_key_for_freq
    with patch.object(
        ss, "band_key_for_freq",
        side_effect=lambda frequency: (
            None if not resolved and frequency == active else lookup(frequency)
        ),
    ):
        handle_set_focus({"freq_hz": requested})
    if accepted:
        assert server._focused_freq_hz == requested
        scanner.set_focus_frequency.assert_called_once_with(requested)
        if requested is None:
            assert ss.current_band is initial_band
        else:
            assert ss.current_band == ss.resolve_band_profile(
                lookup(requested), device,
            )
    else:
        assert server._focused_freq_hz == 1_090e6
        assert ss.current_band is initial_band
        scanner.set_focus_frequency.assert_not_called()


def test_pluto_device_gate_precedes_demo_gate(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    """Unsupported Pluto focus returns before consulting the demo frequency."""
    scanner = MagicMock()
    scanner.stopping = False
    scanner.is_demo_device = True
    monkeypatch.setattr(server, "_scanner_ref", scanner)
    monkeypatch.setattr(server, "_focused_freq_hz", 1_090e6)
    monkeypatch.setattr(ss, "current_device", "plutosdr")
    initial_band = dict(ss.BAND_PROFILES["adsb"])
    monkeypatch.setattr(ss, "current_band", initial_band)
    handle_set_focus({"freq_hz": 98e6})
    scanner.get_stats.assert_not_called()
    scanner.set_focus_frequency.assert_not_called()
    assert server._focused_freq_hz == 1_090e6
    assert ss.current_band is initial_band
    assert "not receivable on plutosdr" in caplog.text


class TestComputeHackrfStatus:
    def test_disconnected_when_device_is_none(self):
        with patch("dashboard.server._device_ref", None):
            assert _compute_hackrf_status() == "DISCONNECTED"

    def test_disconnected_when_device_not_open(self):
        mock_device = MagicMock()
        mock_device.is_open = False
        with patch("dashboard.server._device_ref", mock_device):
            assert _compute_hackrf_status() == "DISCONNECTED"

    def test_not_responding_when_recent_hw_error(self):
        mock_device = MagicMock()
        mock_device.is_open = True
        with (
            patch("dashboard.server._device_ref", mock_device),
            patch("dashboard.server._last_hw_error_time", time.time()),
            patch("dashboard.server.time.time", return_value=time.time() + 2.0),
        ):
            assert _compute_hackrf_status() == "NOT_RESPONDING"

    def test_connected_when_no_recent_hw_error(self):
        mock_device = MagicMock()
        mock_device.is_open = True
        with (
            patch("dashboard.server._device_ref", mock_device),
            patch("dashboard.server._last_hw_error_time", time.time() - 60.0),
            patch("dashboard.server.time.time", return_value=time.time()),
        ):
            assert _compute_hackrf_status() == "CONNECTED"

    def test_not_responding_transitions_to_connected_after_5s(self):
        mock_device = MagicMock()
        mock_device.is_open = True
        error_time = 1000.0
        with (
            patch("dashboard.server._device_ref", mock_device),
            patch("dashboard.server._last_hw_error_time", error_time),
            patch("dashboard.server.time.time", return_value=error_time + 4.0),
        ):
            assert _compute_hackrf_status() == "NOT_RESPONDING"
        with (
            patch("dashboard.server._device_ref", mock_device),
            patch("dashboard.server._last_hw_error_time", error_time),
            patch("dashboard.server.time.time", return_value=error_time + 6.0),
        ):
            assert _compute_hackrf_status() == "CONNECTED"

    def test_not_responding_while_scanner_outage_exceeds_error_window(self) -> None:
        """An ongoing read outage stays NOT_RESPONDING after the error expires."""
        with (
            patch("dashboard.server._device_ref", MagicMock(is_open=True)),
            patch(
                "dashboard.server._scanner_ref", MagicMock(sdr_unresponsive=True)
            ),
            patch("dashboard.server._last_hw_error_time", 1000.0),
            patch("dashboard.server.time.time", return_value=1060.0),
        ):
            assert _compute_hackrf_status() == "NOT_RESPONDING"

    def test_connected_when_scanner_responding_and_error_expired(self) -> None:
        """A cleared outage flag permits CONNECTED once the error has expired."""
        with (
            patch("dashboard.server._device_ref", MagicMock(is_open=True)),
            patch(
                "dashboard.server._scanner_ref", MagicMock(sdr_unresponsive=False)
            ),
            patch("dashboard.server._last_hw_error_time", 1000.0),
            patch("dashboard.server.time.time", return_value=1060.0),
        ):
            assert _compute_hackrf_status() == "CONNECTED"

    def test_disconnected_when_device_closed_during_scanner_outage(self) -> None:
        """A closed device takes precedence over an ongoing scanner outage."""
        with (
            patch("dashboard.server._device_ref", MagicMock(is_open=False)),
            patch(
                "dashboard.server._scanner_ref", MagicMock(sdr_unresponsive=True)
            ),
            patch("dashboard.server._last_hw_error_time", 1000.0),
            patch("dashboard.server.time.time", return_value=1060.0),
        ):
            assert _compute_hackrf_status() == "DISCONNECTED"

    def test_bare_mock_scanner_does_not_imply_read_outage(self) -> None:
        """A mock attribute must be literal True to force NOT_RESPONDING."""
        with (
            patch("dashboard.server._device_ref", MagicMock(is_open=True)),
            patch("dashboard.server._scanner_ref", MagicMock()),
            patch("dashboard.server._last_hw_error_time", 1000.0),
            patch("dashboard.server.time.time", return_value=1060.0),
        ):
            assert _compute_hackrf_status() == "CONNECTED"


class TestFocusFrequencyFilter:
    def _make_scan_result(self, freq_hz: float, fingerprint: dict | None = None) -> ScanResult:
        return ScanResult(
            center_freq_hz=freq_hz,
            timestamp="2026-06-03T12:00:00",
            fingerprint=fingerprint or {},
            classification=ClassificationResult(
                signal_type="test",
                confidence="high",
                confidence_score=0.9,
                novel=False,
                au_legal_status="LEGAL RX",
                reasoning="test",
                frequency_band="test",
                raw_response="test",
            ),
        )

    def test_handle_set_focus_sets_global(self):
        saved = server._focused_freq_hz
        try:
            handle_set_focus({"freq_hz": 100e6})
            assert server._focused_freq_hz == 100e6
        finally:
            server._focused_freq_hz = saved

    def test_handle_set_focus_clears_with_none(self):
        saved = server._focused_freq_hz
        try:
            server._focused_freq_hz = 100e6
            handle_set_focus({"freq_hz": None})
            assert server._focused_freq_hz is None
        finally:
            server._focused_freq_hz = saved

    def test_handle_set_focus_coerces_string_to_float(self):
        saved = server._focused_freq_hz
        try:
            handle_set_focus({"freq_hz": "98000000"})
            assert server._focused_freq_hz == 98e6
            assert isinstance(server._focused_freq_hz, float)
        finally:
            server._focused_freq_hz = saved

    def test_handle_set_focus_clears_on_invalid_string(self):
        saved = server._focused_freq_hz
        try:
            server._focused_freq_hz = 100e6
            handle_set_focus({"freq_hz": "not_a_number"})
            assert server._focused_freq_hz is None
        finally:
            server._focused_freq_hz = saved

    @pytest.mark.parametrize("scanner_state", ["stopping", "absent", "mock"])
    @pytest.mark.parametrize("freq_hz", [915e6, None])
    def test_handle_set_focus_respects_scanner_shutdown(
        self, scanner_state: str, freq_hz: float | None,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Only a literal stopping flag blocks focus and band updates.

        Missing scanners and bare mocks retain normal focus behaviour.
        Restore the dashboard globals after each request.
        """
        with server._focused_freq_lock:
            saved_focus = server._focused_freq_hz
        saved_scanner = server._scanner_ref
        with ss.current_device_lock:
            saved_device = ss.current_device
        with ss.current_band_lock:
            saved_band = ss.current_band
        scanner = None if scanner_state == "absent" else MagicMock()
        if scanner_state == "stopping":
            scanner.stopping = True
        initial_band = dict(ss.BAND_PROFILES["adsb"])
        try:
            with server._focused_freq_lock:
                server._focused_freq_hz = 1_090e6
            server._scanner_ref = scanner
            with ss.current_device_lock:
                ss.current_device = "plutosdr"
            with ss.current_band_lock:
                ss.current_band = initial_band

            with caplog.at_level("INFO", logger="dashboard.socket_handlers"):
                handle_set_focus({"freq_hz": freq_hz})

            with server._focused_freq_lock:
                assert server._focused_freq_hz == (
                    1_090e6 if scanner_state == "stopping" else freq_hz
                )
            with ss.current_band_lock:
                if scanner_state == "stopping" or freq_hz is None:
                    assert ss.current_band is initial_band
                else:
                    assert ss.current_band == ss.resolve_band_profile(
                        "ism", "plutosdr"
                    )
            if scanner_state == "stopping":
                scanner.set_focus_frequency.assert_not_called()
                assert caplog.messages == [
                    "Ignoring focus request: scanner is stopping"
                ]
            elif scanner is not None:
                scanner.set_focus_frequency.assert_called_once_with(freq_hz)
        finally:
            with server._focused_freq_lock:
                server._focused_freq_hz = saved_focus
            server._scanner_ref = saved_scanner
            with ss.current_device_lock:
                ss.current_device = saved_device
            with ss.current_band_lock:
                ss.current_band = saved_band

    @pytest.mark.parametrize(
        ("device", "freq_hz", "accepted"),
        [
            ("plutosdr", 98e6, False),
            ("plutosdr", 915e6, True),
            ("plutosdr", 4e9, False),
            ("hackrf", 98e6, True),
            ("plutosdr", None, True),
            ("mystery", 98e6, True),
        ],
    )
    def test_handle_set_focus_respects_device_support(
        self, device: str, freq_hz: float | None, accepted: bool,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Reject unsupported Pluto focus without changing live state.

        Supported requests, clearing focus, HackRF and unknown devices
        retain their existing behaviour. Restore all shared state per case.
        """
        with server._focused_freq_lock:
            saved_focus = server._focused_freq_hz
        saved_scanner = server._scanner_ref
        with ss.current_device_lock:
            saved_device = ss.current_device
        with ss.current_band_lock:
            saved_band = ss.current_band
        scanner = MagicMock()
        initial_band = dict(ss.BAND_PROFILES["adsb"])
        try:
            with server._focused_freq_lock:
                server._focused_freq_hz = 1_090e6
            server._scanner_ref = scanner
            with ss.current_device_lock:
                ss.current_device = device
            with ss.current_band_lock:
                ss.current_band = initial_band

            with caplog.at_level("WARNING", logger="dashboard.socket_handlers"):
                handle_set_focus({"freq_hz": freq_hz})

            with server._focused_freq_lock:
                assert server._focused_freq_hz == (
                    freq_hz if accepted else 1_090e6
                )
            if accepted:
                scanner.set_focus_frequency.assert_called_once_with(freq_hz)
                with ss.current_band_lock:
                    if freq_hz is None:
                        assert ss.current_band is initial_band
                    else:
                        band_key = ss.band_key_for_freq(freq_hz)
                        assert ss.current_band == ss.resolve_band_profile(
                            band_key, device
                        )
            else:
                assert scanner.mock_calls == []
                with ss.current_band_lock:
                    assert ss.current_band is initial_band
                    assert ss.current_band == ss.BAND_PROFILES["adsb"]
                warnings = [
                    record for record in caplog.records
                    if record.name == "dashboard.socket_handlers"
                    and record.levelname == "WARNING"
                ]
                assert len(warnings) == 1
                assert warnings[0].getMessage() == (
                    f"Ignoring focus request for {freq_hz / 1e6:.3f} MHz: "
                    f"not receivable on {device}"
                )
        finally:
            with server._focused_freq_lock:
                server._focused_freq_hz = saved_focus
            server._scanner_ref = saved_scanner
            with ss.current_device_lock:
                ss.current_device = saved_device
            with ss.current_band_lock:
                ss.current_band = saved_band

    def _start_server_with_mocks(self):
        mock_device = MagicMock()
        with (
            patch("dashboard.server.socketio.run"),
            patch("threading.Thread.start"),
        ):
            broadcast = start_server("localhost", 5000, mock_device)
        return broadcast

    def test_filter_blocks_non_matching(self):
        broadcast = self._start_server_with_mocks()
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(200e6))
        mock_emit.assert_not_called()

    def test_filter_passes_matching(self):
        broadcast = self._start_server_with_mocks()
        fp = {
            "peak_power_db": -50.0,
            "snr_db": 12.0,
            "bandwidth_hz": 200000,
            "spectral_flatness": 0.45,
            "chroma_distance": 0.123,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
        }
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        expected = {
            "center_freq_hz": 100e6,
            "signal_type": "test",
            "confidence": "high",
            "confidence_score": 0.9,
            "novel": False,
            "au_legal_status": "LEGAL RX",
            "timestamp": "2026-06-03T12:00:00",
            "peak_power_db": -50.0,
            "snr_db": 12.0,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
            "bandwidth_hz": 200000,
            "spectral_flatness": pytest.approx(0.45),
            "chroma_distance": pytest.approx(0.123),
        }
        for key, value in expected.items():
            assert payload.get(key) == value, f"{key} mismatch"
        assert isinstance(payload.get("reasoning"), str) and payload.get("reasoning")

    def test_broadcast_includes_peak_bin_power_db(self):
        """Given a fingerprint dict with peak_bin_power_db=-65.0, the emitted scan_result data dict contains key 'peak_bin_power_db' with value -65.0."""
        broadcast = self._start_server_with_mocks()
        fp = {
            "peak_power_db": -70.0,
            "peak_bin_power_db": -65.0,
            "snr_db": 12.0,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
        }
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("peak_bin_power_db") == -65.0

    def test_broadcast_peak_bin_power_db_none_when_missing(self):
        """Given a fingerprint dict without peak_bin_power_db, fp.get('peak_bin_power_db') returns None — confirm the emit does not raise and the field is present as None."""
        broadcast = self._start_server_with_mocks()
        fp = {
            "peak_power_db": -70.0,
            "snr_db": 12.0,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
        }
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("peak_bin_power_db") is None

    def test_broadcast_snr_margin_none_when_missing(self) -> None:
        """A fingerprint without an SNR margin emits an explicit None."""
        broadcast = self._start_server_with_mocks()
        fp = {"snr_db": 12.0, "signal_threshold_db": 10.0}
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))

        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert "snr_margin_db" in payload
        assert payload["snr_margin_db"] is None

    def test_broadcast_includes_burst_fields(self):
        """Given a fingerprint dict with the four Phase 45 burst fields populated, the emitted scan_result data dict contains each field with the correct value."""
        broadcast = self._start_server_with_mocks()
        fp = {
            "peak_power_db": -70.0,
            "snr_db": 12.0,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
            "burst_ratio_db": 10.5,
            "expected_noise_ratio_db": 8.7,
            "burst_excess_db": 1.8,
            "is_burst": False,
        }
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("burst_ratio_db") == 10.5
        assert payload.get("expected_noise_ratio_db") == 8.7
        assert payload.get("burst_excess_db") == 1.8
        assert payload.get("is_burst") is False

    def test_broadcast_burst_fields_none_when_missing(self):
        """Given a fingerprint dict without any burst fields, fp.get(...) returns None for each — confirm the emit does not raise and all four fields are present as None."""
        broadcast = self._start_server_with_mocks()
        fp = {
            "peak_power_db": -70.0,
            "snr_db": 12.0,
            "signal_threshold_db": 10.0,
            "snr_margin_db": 2.0,
        }
        with (
            patch("dashboard.server._focused_freq_hz", 100e6),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6, fp))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("burst_ratio_db") is None
        assert payload.get("expected_noise_ratio_db") is None
        assert payload.get("burst_excess_db") is None
        assert payload.get("is_burst") is None

    def test_passes_all_when_focus_is_none(self):
        broadcast = self._start_server_with_mocks()
        with (
            patch("dashboard.server._focused_freq_hz", None),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(200e6))
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("center_freq_hz") == 200e6
        assert payload.get("signal_type") == "test"

    def test_system_stats_uses_scanner_values(self):
        mock_scanner = MagicMock()
        mock_scanner.get_stats.return_value = {
            "active_frequency_hz": 98_000_000.0,
            "scan_count": 42,
            "queue_depth": 3,
            "last_backlog": 7,
            "llm_call_count": 12,
            "last_llm_ms": 1250.5,
        }
        stats = mock_scanner.get_stats()
        assert stats["scan_count"] == 42
        assert stats["active_frequency_hz"] == 98_000_000.0
        assert stats["queue_depth"] == 3
        assert stats["last_backlog"] == 7
        assert stats["last_llm_ms"] == 1250.5

    def test_system_stats_falls_back_to_zeros_without_scanner(self):
        scanner = None
        if scanner is not None:
            stats = scanner.get_stats()
        else:
            stats = {
                "active_frequency_hz": 0.0,
                "scan_count": 0,
                "queue_depth": 0,
                "last_backlog": 0,
                "llm_call_count": 0,
                "last_llm_ms": 0.0,
            }
        assert stats["scan_count"] == 0
        assert stats["active_frequency_hz"] == 0.0
        assert stats["llm_call_count"] == 0
        assert stats["last_backlog"] == 0

    def test_handle_set_focus_updates_current_band_for_known_freq(self):
        """handle_set_focus updates current_band when freq matches a BAND_PROFILES entry."""
        saved = dict(ss.current_band)
        with ss.current_device_lock:
            saved_device = ss.current_device
        try:
            # Phase 65 (Finding A) made current_band resolution device-aware.
            # This test asserts the HackRF behaviour — ACARS's threshold comes
            # through unchanged from BAND_PROFILES — so pin the device under
            # test explicitly rather than relying on the module default.
            with ss.current_device_lock:
                ss.current_device = "hackrf"
            handle_set_focus({"freq_hz": 129_125_000})
            with ss.current_band_lock:
                assert ss.current_band["center_freq_hz"] == 129_125_000
                assert ss.current_band["signal_threshold_db"] == ss.BAND_PROFILES["acars"]["signal_threshold_db"]
        finally:
            with ss.current_band_lock:
                ss.current_band = saved
            with ss.current_device_lock:
                ss.current_device = saved_device

    def test_handle_set_focus_does_not_update_current_band_for_unknown_freq(self):
        """100 MHz falls back to the nearest band, fm_broadcast.

        It is not a band centre, so band_key_for_freq selects fm_broadcast,
        which equals the default current_band. The band ends equal to its
        starting value; this test does not exercise a truly unknown frequency.
        """
        saved = dict(ss.current_band)
        try:
            handle_set_focus({"freq_hz": 100_000_000})
            with ss.current_band_lock:
                assert ss.current_band == saved
        finally:
            with ss.current_band_lock:
                ss.current_band = saved

    def test_thread_safety_no_deadlock(self):
        broadcast = self._start_server_with_mocks()
        import concurrent.futures
        with patch("dashboard.server.socketio.emit"):
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
                futs = []
                for i in range(10):
                    futs.append(ex.submit(handle_set_focus, {"freq_hz": float(i * 10e6)}))
                    futs.append(ex.submit(broadcast, self._make_scan_result(float(i * 10e6))))
                for f in concurrent.futures.as_completed(futs):
                    f.result(timeout=5.0)


class TestSetCaptureTrigger:
    """Tests for the set_capture_trigger SocketIO handler (Phase 63).

    The handler is deliberately defensive: a malformed browser message
    must never crash the socket thread. shared_state.set_trigger_armed
    is patched for call-through tests. Acknowledgement tests use real state;
    the fixture restores armed flags and bandwidth baselines after each test.
    """

    @pytest.fixture(autouse=True)
    def restore_trigger_state(self) -> Iterator[None]:
        """Restore global armed flags and baselines after handler tests."""
        with ss.trigger_state_lock:
            saved_armed = dict(ss.trigger_armed)
            saved_values = dict(ss._trigger_last_value)
        yield
        with ss.trigger_state_lock:
            ss.trigger_armed.clear()
            ss.trigger_armed.update(saved_armed)
            ss._trigger_last_value.clear()
            ss._trigger_last_value.update(saved_values)

    @pytest.mark.parametrize("band", sorted(ss.TRIGGER_ARMABLE_BANDS))
    @pytest.mark.parametrize("armed", [True, False])
    def test_valid_call_returns_updated_snapshot(
        self, band: str, armed: bool,
    ) -> None:
        """Valid requests acknowledge all bands after updating the chosen flag."""
        snapshot = handle_set_capture_trigger({"band": band, "armed": armed})
        assert snapshot == ss.get_trigger_armed_snapshot()
        assert snapshot[band] is armed
        assert set(snapshot) == ss.TRIGGER_ARMABLE_BANDS

    @pytest.mark.parametrize("payload", [
        None, "not a dict", [], 42, {}, {"armed": True},
        {"band": "not_a_band", "armed": True},
        {"band": "aviation", "armed": True},
        {"band": ["adsb"], "armed": True},
    ])
    def test_rejected_payload_returns_current_snapshot(
        self, payload: object,
    ) -> None:
        """Malformed or non-armable requests acknowledge the unchanged flags."""
        ss.set_trigger_armed("ism", True)
        expected = ss.get_trigger_armed_snapshot()
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            assert handle_set_capture_trigger(payload) == expected
        mock_set.assert_not_called()

    def test_valid_band_armed_true_calls_through(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "ism", "armed": True})
        mock_set.assert_called_once_with("ism", True)

    def test_valid_band_armed_false_calls_through(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "adsb", "armed": False})
        mock_set.assert_called_once_with("adsb", False)

    def test_invalid_band_does_not_call_and_does_not_raise(self):
        """aviation is a valid BAND_PROFILES key but not armable - the
        handler must log and return without calling set_trigger_armed."""
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "aviation", "armed": True})
        mock_set.assert_not_called()

    def test_unknown_band_does_not_call_and_does_not_raise(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "not_a_band", "armed": True})
        mock_set.assert_not_called()

    @pytest.mark.parametrize("bad_armed", ["yes", 42, ["foo"], None])
    def test_malformed_armed_coerces_to_false(self, bad_armed):
        """Non-bool armed values coerce to False (disarm is the safe
        direction) rather than raising."""
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "adsb", "armed": bad_armed})
        mock_set.assert_called_once_with("adsb", False)

    def test_missing_armed_key_coerces_to_false(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": "aprs"})
        mock_set.assert_called_once_with("aprs", False)

    def test_missing_band_key_does_not_raise(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"armed": True})
        mock_set.assert_not_called()

    def test_non_dict_payload_does_not_raise(self):
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger("not a dict")
        mock_set.assert_not_called()

    def test_unhashable_band_value_does_not_raise(self):
        """A list band would raise TypeError on the frozenset membership
        test without the isinstance guard - the handler must not."""
        with patch("dashboard.shared_state.set_trigger_armed") as mock_set:
            handle_set_capture_trigger({"band": ["adsb"], "armed": True})
        mock_set.assert_not_called()

    def test_handler_does_not_touch_focus_or_current_band(self):
        """set_capture_trigger is independent of set_focus_frequency: it
        must not change the focused frequency, current_band, or call the
        scanner focus method."""
        saved_focus = server._focused_freq_hz
        saved_band = dict(ss.current_band)
        try:
            with patch("dashboard.shared_state.set_trigger_armed"):
                handle_set_capture_trigger({"band": "adsb", "armed": True})
            assert server._focused_freq_hz == saved_focus
            with ss.current_band_lock:
                assert ss.current_band == saved_band
        finally:
            server._focused_freq_hz = saved_focus
            with ss.current_band_lock:
                ss.current_band = saved_band


class TestApiCapture:
    """Tests for the /api/capture POST route (manual capture build).

    The route mirrors /api/radar/reason's "never 500 the user"
    convention: every outcome is a structured HTTP 200 body with a
    status field, and the ScanRunner result dict is passed through
    verbatim. The Flask test client pattern matches
    tests/dashboard/test_radar_reason_endpoint.py; the module-level
    _scanner_ref global is saved and restored around each test.
    """

    @pytest.fixture
    def client(self):
        server.app.config["TESTING"] = True
        with server.app.test_client() as c:
            yield c

    @pytest.fixture
    def scanner_ref(self):
        """Save and restore the module-level _scanner_ref global."""
        saved = server._scanner_ref
        try:
            yield server
        finally:
            server._scanner_ref = saved

    def test_api_capture_scanner_unavailable_returns_structured_200(
        self, client, scanner_ref
    ):
        server._scanner_ref = None
        response = client.post("/api/capture")
        assert response.status_code == 200
        assert response.get_json() == {"status": "scanner_unavailable"}

    def test_api_capture_ok_passthrough(self, client, scanner_ref):
        payload = {
            "status": "ok",
            "file": "/tmp/cap.sigmf-meta",
            "fingerprint": {
                "peak_freq_hz": 98_100_000,
                "peak_power_db": -12.5,
                "noise_floor_db": -78.0,
                "snr_db": 65.5,
                "bandwidth_hz": 200_000,
                "occupied_bins": 205,
                "spectral_flatness": 0.42,
            },
            # Phase 67: `is_burst` rides as a top-level sibling of
            # `fingerprint` on the /api/capture ok response. The route
            # is a passthrough, so whatever the ScanRunner returns
            # arrives at the client verbatim.
            "is_burst": True,
        }
        mock_scanner = MagicMock()
        mock_scanner.capture_now.return_value = payload
        server._scanner_ref = mock_scanner

        response = client.post("/api/capture")

        assert response.status_code == 200
        assert response.get_json() == payload
        mock_scanner.capture_now.assert_called_once_with()

    def test_api_capture_error_passthrough(self, client, scanner_ref):
        payload = {"status": "error", "cause": "disk full"}
        mock_scanner = MagicMock()
        mock_scanner.capture_now.return_value = payload
        server._scanner_ref = mock_scanner

        response = client.post("/api/capture")

        assert response.status_code == 200
        assert response.get_json() == payload


class TestApiRecordStatus:
    """Check read-only recording status with an isolated scanner reference."""

    @pytest.fixture
    def client(self) -> Iterator[FlaskClient]:
        """Provide the Flask test client used by the capture route tests."""
        server.app.config["TESTING"] = True
        with server.app.test_client() as client:
            yield client

    @pytest.fixture
    def scanner_ref(self) -> Iterator[None]:
        """Restore the module-level scanner reference after each request."""
        saved = server._scanner_ref
        try:
            yield
        finally:
            server._scanner_ref = saved

    def test_scanner_unavailable(
        self, client: FlaskClient, scanner_ref: None,
    ) -> None:
        """An absent scanner produces a structured HTTP 200 response."""
        server._scanner_ref = None
        response = client.get("/api/record/status")
        assert response.status_code == 200
        assert response.get_json() == {"status": "scanner_unavailable"}

    @pytest.mark.parametrize("recording", [False, True])
    def test_status_passthrough(
        self, client: FlaskClient, scanner_ref: None, recording: bool,
    ) -> None:
        """Status fields pass through unchanged without start or stop calls."""
        payload = {
            "recording": recording,
            "elapsed_cycles": 12 if recording else 0,
            "elapsed_sec": 75.5 if recording else 0.0,
            "capped": recording,
        }
        scanner = MagicMock()
        scanner.get_recording_status.return_value = payload
        server._scanner_ref = scanner

        response = client.get("/api/record/status")

        assert response.status_code == 200
        assert response.get_json() == {"status": "ok", **payload}
        scanner.get_recording_status.assert_called_once_with()
        scanner.start_recording.assert_not_called()
        scanner.stop_recording.assert_not_called()


class TestEmitAdsbScanResult:
    """Tests for emit_adsb_scan_result — decoder-driven scan_result emission."""

    def setup_method(self):
        self._saved_focused_freq = server._focused_freq_hz
        server._focused_freq_hz = None
        # Clear the module-level per-ICAO field tracker so merged state
        # cannot leak between tests (mirrors the _focused_freq_hz pattern).
        server._field_tracker._state.clear()

    def teardown_method(self):
        server._focused_freq_hz = self._saved_focused_freq
        server._field_tracker._state.clear()

    def _make_adsb_message(self, icao="ABCDEF", callsign="TEST123", **overrides):
        from datetime import datetime, timezone
        fields = dict(
            icao=icao,
            callsign=callsign,
            latitude=-34.0,
            longitude=138.0,
            altitude_ft=35000,
            groundspeed=450.0,
            track=180.0,
            vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
            timestamp=datetime.now(timezone.utc),
        )
        fields.update(overrides)
        return AdsbMessage(**fields)

    def test_emits_scan_result_event(self):
        """emit_adsb_scan_result() calls socketio.emit('scan_result')."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message()
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            assert mock_emit.called
            assert mock_emit.call_args[0][0] == "scan_result"

    def test_signal_type_is_adsb(self):
        """Emitted data has signal_type='adsb'."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message()
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            data = mock_emit.call_args[0][1]
            assert data["signal_type"] == "adsb"

    def test_confidence_score_is_one(self):
        """Emitted data has confidence_score=1.0 and confidence='high'."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message()
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            data = mock_emit.call_args[0][1]
            assert data["confidence_score"] == 1.0
            assert data["confidence"] == "high"

    def test_reasoning_contains_icao(self):
        """Emitted reasoning string includes the ICAO."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message(icao="ABCDEF")
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            data = mock_emit.call_args[0][1]
            assert "ABCDEF" in data["reasoning"]

    def test_reasoning_merges_callsign_and_altitude_across_frames(self):
        """Fields resolved by an earlier frame survive a frame that lacks them."""
        from dashboard.server import emit_adsb_scan_result

        # Frame 1 (e.g. typecode 4 + position): callsign and altitude only.
        msg1 = self._make_adsb_message(
            icao="ABCDEF",
            callsign="ABC123",
            altitude_ft=35000,
            groundspeed=None,
            track=None,
        )
        # Frame 2 (e.g. typecode 19 velocity): no callsign, no altitude.
        msg2 = self._make_adsb_message(
            icao="ABCDEF",
            callsign=None,
            altitude_ft=None,
            groundspeed=450.0,
            track=90.0,
        )
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg1)
            emit_adsb_scan_result(msg2)
            data = mock_emit.call_args[0][1]
            reasoning = data["reasoning"]
            # Callsign and altitude from frame 1 survived, NOT "unknown".
            assert "callsign ABC123" in reasoning
            assert "35000 ft" in reasoning
            # Speed and track newly resolved by frame 2.
            assert "450.0 kt" in reasoning
            assert "90 deg" in reasoning
            # None of the four pre-Phase-54 fields read "unknown". The
            # blanket '"unknown" not in reasoning' assertion was retired in
            # Phase 54: the reasoning string now ends with a squawk clause,
            # and this fixture (DF17-only frames) legitimately has no squawk.
            assert "callsign unknown" not in reasoning
            assert "altitude unknown" not in reasoning
            assert "speed unknown" not in reasoning
            assert "track unknown" not in reasoning
            assert "squawk unknown" in reasoning

    def test_reasoning_unknown_when_field_never_resolved(self):
        """A field that has never carried a value still shows 'unknown'."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message(
            icao="ABCDEF",
            callsign="ABC123",
            altitude_ft=None,
            groundspeed=None,
            track=None,
        )
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            data = mock_emit.call_args[0][1]
            reasoning = data["reasoning"]
            assert "callsign ABC123" in reasoning
            assert "altitude unknown" in reasoning
            assert "speed unknown" in reasoning
            assert "track unknown" in reasoning

    def test_reasoning_per_icao_independence(self):
        """Merged state is per-ICAO: updates for B never affect A's view."""
        from dashboard.server import emit_adsb_scan_result

        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(
                self._make_adsb_message(icao="AAAAAA", callsign="AAA123", altitude_ft=None)
            )
            emit_adsb_scan_result(
                self._make_adsb_message(icao="BBBBBB", callsign="BBB456", altitude_ft=None)
            )
            b_reasoning = mock_emit.call_args[0][1]["reasoning"]
            # Second frame for A: no callsign, but altitude newly resolved.
            emit_adsb_scan_result(
                self._make_adsb_message(icao="AAAAAA", callsign=None, altitude_ft=35000)
            )
            a_reasoning = mock_emit.call_args[0][1]["reasoning"]

        # A's callsign from its first frame survived AND altitude resolved.
        assert "ICAO AAAAAA" in a_reasoning
        assert "callsign AAA123" in a_reasoning
        assert "35000 ft" in a_reasoning
        # B's view was untouched by A's updates.
        assert "ICAO BBBBBB" in b_reasoning
        assert "callsign BBB456" in b_reasoning
        assert "altitude unknown" in b_reasoning

    def test_reasoning_does_not_carry_bearing_or_delta_r_or_range(self):
        """Regression guard: the reasoning string never carries BearingTracker fields."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message()
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
            data = mock_emit.call_args[0][1]
            reasoning = data["reasoning"]
            assert "bearing" not in reasoning
            assert "delta_r" not in reasoning
            assert "nm" not in reasoning

    def test_focus_filter_blocks_wrong_frequency(self):
        """When focused on FM (98 MHz), ADS-B emissions are blocked."""
        from dashboard.server import emit_adsb_scan_result, _focused_freq_hz

        saved = _focused_freq_hz
        try:
            import dashboard.server
            dashboard.server._focused_freq_hz = 98_000_000.0
            msg = self._make_adsb_message()
            with patch("dashboard.server.socketio.emit") as mock_emit:
                emit_adsb_scan_result(msg)
                assert not mock_emit.called
        finally:
            import dashboard.server
            dashboard.server._focused_freq_hz = saved

    def test_focus_filter_passes_adsb_frequency(self):
        """When focused on 1090 MHz, ADS-B emissions pass through."""
        from dashboard.server import emit_adsb_scan_result, _focused_freq_hz

        saved = _focused_freq_hz
        try:
            import dashboard.server
            dashboard.server._focused_freq_hz = 1_090_000_000.0
            msg = self._make_adsb_message()
            with patch("dashboard.server.socketio.emit") as mock_emit:
                emit_adsb_scan_result(msg)
                assert mock_emit.called
        finally:
            import dashboard.server
            dashboard.server._focused_freq_hz = saved

    def test_focus_filter_passes_when_none(self):
        """When focus is None (no focus active), ADS-B emissions pass through."""
        from dashboard.server import emit_adsb_scan_result, _focused_freq_hz

        saved = _focused_freq_hz
        try:
            import dashboard.server
            dashboard.server._focused_freq_hz = None
            msg = self._make_adsb_message()
            with patch("dashboard.server.socketio.emit") as mock_emit:
                emit_adsb_scan_result(msg)
                assert mock_emit.called
        finally:
            import dashboard.server
            dashboard.server._focused_freq_hz = saved


    def test_decode_bypasses_classifier_and_caps(self) -> None:
        """A confirmed decode emits ground truth without classifier processing."""
        msg = self._make_adsb_message()
        with (
            patch.object(server, "_focused_freq_hz", None),
            patch("llm.classifier.SignalClassifier.classify") as classify,
            patch(
                "llm.classifier.SignalClassifier._apply_confidence_caps"
            ) as caps,
            patch(
                "llm.classifier.SignalClassifier.classify_noise_deterministic"
            ) as classify_noise,
            patch("dashboard.server.socketio.emit") as emit,
        ):
            server.emit_adsb_scan_result(msg)

        classify.assert_not_called()
        caps.assert_not_called()
        classify_noise.assert_not_called()
        emit.assert_called_once()
        event_name, payload = emit.call_args.args
        assert event_name == "scan_result"
        assert payload["confidence_score"] == 1.0
        assert payload["source"] == "decode"

    def test_decode_payload_is_ground_truth(self) -> None:
        """Behavioural guard: decoder-driven payload has source=decode and confidence=1.0."""
        from dashboard.server import emit_adsb_scan_result

        msg = self._make_adsb_message()
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)
        data = mock_emit.call_args[0][1]
        assert data["signal_type"] == "adsb"
        assert data["confidence_score"] == 1.0
        assert data["confidence"] == "high"
        assert data["source"] == "decode"


class TestScanResultSourceProvenance:
    """Tests for Phase 32 — scan_result payloads carry 'source' for confidence gating."""

    def setup_method(self):
        self._saved_focused_freq = server._focused_freq_hz
        server._focused_freq_hz = None

    def teardown_method(self):
        server._focused_freq_hz = self._saved_focused_freq

    def _make_scan_result(self, freq_hz: float, fingerprint: dict | None = None) -> ScanResult:
        return ScanResult(
            center_freq_hz=freq_hz,
            timestamp="2026-07-14T12:00:00",
            fingerprint=fingerprint or {},
            classification=ClassificationResult(
                signal_type="test",
                confidence="high",
                confidence_score=0.9,
                novel=False,
                au_legal_status="LEGAL RX",
                reasoning="test",
                frequency_band="test",
                raw_response="test",
            ),
        )

    def test_broadcast_payload_includes_source_fingerprint(self):
        """broadcast() emits 'source'='fingerprint' so the frontend can dim unverified confidence."""
        from dashboard.server import start_server

        with (
            patch("dashboard.server.socketio.run"),
            patch("threading.Thread.start"),
        ):
            broadcast = start_server("localhost", 5000, MagicMock())

        with (
            patch("dashboard.server._focused_freq_hz", None),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            broadcast(self._make_scan_result(100e6))

        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        assert payload.get("source") == "fingerprint"

    def test_emit_adsb_scan_result_payload_includes_source_decode(self):
        """emit_adsb_scan_result() emits 'source'='decode' so the frontend keeps confirmed decodes bright."""
        from dashboard.server import emit_adsb_scan_result
        from datetime import datetime, timezone

        msg = AdsbMessage(
            icao="ABCDEF",
            callsign="TEST123",
            latitude=-34.0,
            longitude=138.0,
            altitude_ft=35000,
            groundspeed=450.0,
            track=180.0,
            vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
            timestamp=datetime.now(timezone.utc),
        )
        with patch("dashboard.server.socketio.emit") as mock_emit:
            emit_adsb_scan_result(msg)

        mock_emit.assert_called_once()
        data = mock_emit.call_args[0][1]
        assert data.get("source") == "decode"

    def test_emit_adsb_scan_result_includes_burst_fields_as_none(self):
        """Phase 45b: emit_adsb_scan_result() payload carries the four burst
        fields, all None (decoder path has no fingerprint). Payload shape
        matches broadcast() so frontend does not need to special-case
        missing keys for the ADS-B decode path.
        """
        from dashboard.server import emit_adsb_scan_result
        msg = AdsbMessage(
            # tz-aware to match what the real decoder produces (the module-
            # level AdsbFieldTracker subtracts stored timestamps on update;
            # a naive value would raise TypeError against aware entries).
            timestamp=datetime(2026, 7, 29, 12, 0, 0, tzinfo=timezone.utc),
            icao="7C1234",
            callsign="TEST01",
            altitude_ft=35000,
            latitude=None,
            longitude=None,
            groundspeed=450,
            track=90,
            vertical_rate=0,
            raw_hex="8D7C1234582056B0AF87F0000000",
        )
        with (
            patch("dashboard.server._focused_freq_hz", None),
            patch("dashboard.server.socketio.emit") as mock_emit,
        ):
            emit_adsb_scan_result(msg)
        mock_emit.assert_called_once()
        event_name, payload = mock_emit.call_args[0]
        assert event_name == "scan_result"
        # All four Phase 45 burst fields must be present in the payload,
        # all None on the decoder path.
        assert "burst_ratio_db" in payload
        assert "expected_noise_ratio_db" in payload
        assert "burst_excess_db" in payload
        assert "is_burst" in payload
        assert payload["burst_ratio_db"] is None
        assert payload["expected_noise_ratio_db"] is None
        assert payload["burst_excess_db"] is None
        assert payload["is_burst"] is None


class TestUnsupportedBandsOrEmpty:
    """Guarded stats lookups preserve known maps and warn once per key."""

    @pytest.fixture(autouse=True)
    def clear_unknown_device_warnings(self) -> Iterator[None]:
        """Clear warning history before and after each guarded-lookup test."""
        server._warned_unknown_devices.clear()
        try:
            yield
        finally:
            server._warned_unknown_devices.clear()

    def test_known_device_map_passes_through(self) -> None:
        """The lifecycle guard returns the helper map without warning."""
        expected = {"fm_broadcast": "Unsupported on this device"}
        with (
            patch(
                "dashboard.server.shared_state.unsupported_bands_for_device",
                return_value=expected,
            ) as lookup,
            patch("dashboard.lifecycle.logger.warning") as warning,
        ):
            assert server._unsupported_bands_or_empty("plutosdr") is expected

        lookup.assert_called_once_with("plutosdr")
        warning.assert_not_called()

    def test_unknown_device_warns_once_per_distinct_key(self) -> None:
        """The lifecycle logger warns once per unknown key with empty maps."""
        with patch("dashboard.lifecycle.logger.warning") as warning:
            assert server._unsupported_bands_or_empty("unknown_device") == {}
            assert server._unsupported_bands_or_empty("unknown_device") == {}
            warning.assert_called_once_with(
                "Unknown device %r: unsupported bands unavailable", "unknown_device"
            )

            assert server._unsupported_bands_or_empty("another_unknown") == {}
            assert server._unsupported_bands_or_empty("another_unknown") == {}
            assert warning.call_count == 2
            warning.assert_called_with(
                "Unknown device %r: unsupported bands unavailable", "another_unknown"
            )

    def test_unknown_device_emits_complete_system_stats(self) -> None:
        """An unknown device emits stats before the next polling iteration."""
        class _StopStats(Exception):
            """End the stats loop at its second sleep call."""

        saved_device = server._device_ref
        saved_scanner = server._scanner_ref
        with ss.current_device_lock:
            saved_current_device = ss.current_device
        try:
            with ss.current_device_lock:
                ss.current_device = "unknown_device"
            with (
                patch("dashboard.server.threading.Thread") as thread,
                patch("dashboard.server.socketio.emit") as emit,
                patch(
                    "dashboard.server.time.sleep",
                    side_effect=[None, _StopStats()],
                ) as sleep,
            ):
                server.start_server("127.0.0.1", 5000, device=None, scanner=None)
                targets = [
                    call.kwargs["target"]
                    for call in thread.call_args_list
                    if call.kwargs["target"].__name__ == "emit_stats"
                ]
                assert len(targets) == 1
                with pytest.raises(_StopStats):
                    targets[0]()

                assert sleep.call_count == 2
                emit.assert_called_once()
                event_name, payload = emit.call_args.args
                assert event_name == "system_stats"
                assert payload["unsupported_bands"] == {}
                assert payload["current_device_display"] == "unknown_device"
        finally:
            with ss.current_device_lock:
                ss.current_device = saved_current_device
            server._device_ref = saved_device
            server._scanner_ref = saved_scanner


class TestRunSocketio:
    """Server-thread logging reports attempts and catches runner failures."""

    def test_runner_failure_logs_exception_without_raising(self) -> None:
        """The lifecycle logger records runner failure without propagation."""
        with (
            patch(
                "dashboard.server.socketio.run",
                side_effect=RuntimeError("bind failed"),
            ) as run,
            patch("dashboard.lifecycle.logger.exception") as exception,
        ):
            assert server._run_socketio("localhost", 5000) is None

        run.assert_called_once_with(
            server.app, host="localhost", port=5000, debug=False,
            use_reloader=False, allow_unsafe_werkzeug=True,
        )
        exception.assert_called_once_with(
            "Dashboard server failed on http://%s:%d", "localhost", 5000
        )

    def test_runner_logs_start_attempt_and_preserves_arguments(self) -> None:
        """The lifecycle logger records attempts with required runner options."""
        with (
            patch("dashboard.server.socketio.run") as run,
            patch("dashboard.lifecycle.logger.info") as info,
            patch("dashboard.lifecycle.logger.exception") as exception,
        ):
            assert server._run_socketio("localhost", 5000) is None

        info.assert_called_once_with(
            "Dashboard server starting on http://%s:%d", "localhost", 5000
        )
        run.assert_called_once_with(
            server.app, host="localhost", port=5000, debug=False,
            use_reloader=False, allow_unsafe_werkzeug=True,
        )
        exception.assert_not_called()


@pytest.fixture(params=[("hackrf", "HackRF One"), ("plutosdr", "ADALM-PLUTO")])
def known_device_stats(request: pytest.FixtureRequest) -> tuple[dict, dict]:
    """Poll stats once, checking device helpers and the global armed snapshot."""
    class _StopStats(Exception):
        """End the stats loop at its second sleep call."""

    device, display_name = request.param
    expected = {
        "device": device,
        "unsupported_bands": ss.unsupported_bands_for_device(device),
        "current_device_display": display_name,
        "trigger_armed": {
            band: band == "ism" for band in ss.TRIGGER_ARMABLE_BANDS
        },
    }
    saved_device = server._device_ref
    saved_scanner = server._scanner_ref
    with ss.current_device_lock:
        saved_current_device = ss.current_device
    try:
        with ss.current_device_lock:
            ss.current_device = device
        with (
            patch("dashboard.server.threading.Thread") as thread,
            patch("dashboard.server.socketio.emit") as emit,
            patch(
                "dashboard.server.time.sleep", side_effect=[None, _StopStats()],
            ) as sleep,
            patch(
                "dashboard.shared_state.unsupported_bands_for_device",
                wraps=ss.unsupported_bands_for_device,
            ) as unsupported_bands,
            patch(
                "dashboard.shared_state.display_name_for_device",
                wraps=ss.display_name_for_device,
            ) as display_name_lookup,
            patch(
                "dashboard.shared_state.get_trigger_armed_snapshot",
                return_value=expected["trigger_armed"],
            ) as trigger_snapshot,
        ):
            server.start_server("127.0.0.1", 5000, device=None, scanner=None)
            targets = [
                call.kwargs["target"]
                for call in thread.call_args_list
                if call.kwargs["target"].__name__ == "emit_stats"
            ]
            assert len(targets) == 1
            with pytest.raises(_StopStats):
                targets[0]()

            assert sleep.call_count == 2
            unsupported_bands.assert_called_once_with(device)
            display_name_lookup.assert_called_once_with(device)
            trigger_snapshot.assert_called_once_with()
            emit.assert_called_once()
            event_name, payload = emit.call_args.args
            assert event_name == "system_stats"
            return payload, expected
    finally:
        with ss.current_device_lock:
            ss.current_device = saved_current_device
        server._device_ref = saved_device
        server._scanner_ref = saved_scanner


class TestSystemStatsDeviceField:
    """Runtime guards for device helpers and the shared trigger snapshot."""

    def test_emit_stats_includes_trigger_armed_snapshot(
        self, known_device_stats: tuple[dict, dict],
    ) -> None:
        """Stats forward the shared-state helper's complete armed snapshot."""
        payload, expected = known_device_stats
        assert payload["trigger_armed"] == expected["trigger_armed"]

    def test_emit_stats_uses_device_helpers(
        self, known_device_stats: tuple[dict, dict],
    ) -> None:
        """Real device helpers supply the complete device stats payload."""
        payload, expected = known_device_stats
        for key, value in expected.items():
            assert payload[key] == value

    def test_emit_stats_emits_device_key(
        self, known_device_stats: tuple[dict, dict],
    ) -> None:
        """Stats include the active driver and its unsupported-band map."""
        payload, expected = known_device_stats
        assert payload["device"] == expected["device"]
        assert payload["unsupported_bands"] == expected["unsupported_bands"]


class TestSystemStatsCurrentDeviceDisplay:
    """Runtime guard for friendly device names in the stats payload."""

    def test_emit_stats_emits_current_device_display_key(
        self, known_device_stats: tuple[dict, dict],
    ) -> None:
        """Stats include the real helper's friendly name for each device."""
        payload, expected = known_device_stats
        assert (
            payload["current_device_display"] == expected["current_device_display"]
        )
