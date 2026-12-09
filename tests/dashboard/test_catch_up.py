"""Check catch-up buffering and delivery without servers or hardware."""

from collections.abc import Callable, Iterator
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

import dashboard.server as server
from core.pipeline.scan_result import ScanResult
from dashboard.adsb_field_tracker import AdsbFieldTracker
from dashboard.catch_up import CatchUpBuffer


@pytest.fixture(autouse=True)
def buffer() -> Iterator[CatchUpBuffer]:
    """Give every test an isolated process-global buffer and server state."""
    isolated = CatchUpBuffer()
    with (
        patch.object(server, "_catch_up", isolated),
        patch.object(server, "_focused_freq_hz", None),
        patch.object(server, "_field_tracker", AdsbFieldTracker()),
        patch.object(server, "_device_ref", None),
        patch.object(server, "_scanner_ref", None),
    ):
        yield isolated


@pytest.mark.parametrize(
    ("method", "key", "cap"),
    [
        ("record_scan_result", "scan_results", 200),
        ("record_acars", "acars_messages", 50),
        ("record_ais", "ais_messages", 50),
    ],
)
def test_event_caps_and_order(
    buffer: CatchUpBuffer, method: str, key: str, cap: int,
) -> None:
    """Keep only the newest bounded payloads, returned oldest first."""
    for index in range(cap + 10):
        getattr(buffer, method)({"timestamp": index})
    assert buffer.snapshot()[key] == [
        {"timestamp": index} for index in range(10, cap + 10)
    ]


def test_adsb_raw_cap_and_empty_frames(buffer: CatchUpBuffer) -> None:
    """Retain only non-empty raw frames with their ICAO and original time."""
    for index in range(60):
        buffer.record_adsb({
            "icao": "ABCDEF", "raw_hex": str(index), "timestamp": index,
        })
    for raw_hex in (None, "", MagicMock()):
        buffer.record_adsb({"icao": "ABCDEF", "raw_hex": raw_hex})
    assert buffer.snapshot()["adsb_raw"] == [
        {"icao": "ABCDEF", "raw_hex": str(index), "timestamp": index}
        for index in range(10, 60)
    ]


def test_adsb_merge_and_position_time(buffer: CatchUpBuffer) -> None:
    """Preserve partial fields and the last actual position fix's time."""
    first = {
        "icao": "ABCDEF", "timestamp": "first", "callsign": "QFA123",
        "bearing_deg": 0, "range_nm": 0, "delta_r_deg_per_sec": 0.5,
        "altitude_ft": None,
    }
    buffer.record_adsb(first)
    before = buffer.snapshot()["adsb_aircraft"][0]
    buffer.record_adsb({
        "icao": "ABCDEF", "timestamp": "second", "callsign": None,
        "altitude_ft": 30000, "bearing_deg": None, "range_nm": None,
    })
    merged = buffer.snapshot()["adsb_aircraft"][0]
    assert merged == {
        **first, "timestamp": "second", "altitude_ft": 30000,
        "position_timestamp": "first",
    }
    # This is the bearing rate as emitted, not the frontend range rate.
    assert merged["delta_r_deg_per_sec"] == 0.5
    assert before == {**first, "position_timestamp": "first"}
    assert "position_timestamp" not in first
    buffer.record_adsb({"icao": "ABCDEF", "timestamp": None, "track": 90})
    assert buffer.snapshot()["adsb_aircraft"][0]["timestamp"] == "second"
    buffer.record_adsb({
        "icao": "ABCDEF", "timestamp": "third",
        "bearing_deg": 45, "range_nm": 10,
    })
    latest = buffer.snapshot()["adsb_aircraft"][0]
    assert latest["position_timestamp"] == "third"


@pytest.mark.parametrize("fields", [
    {},
    {"bearing_deg": None, "range_nm": None},
    {"bearing_deg": 45},
    {"range_nm": 10},
    {"bearing_deg": True, "range_nm": 10},
    {"bearing_deg": 45, "range_nm": False},
    {"bearing_deg": float("nan"), "range_nm": 10},
    {"bearing_deg": 45, "range_nm": float("inf")},
    {"bearing_deg": "45", "range_nm": 10},
])
def test_invalid_position_preserves_time(
    buffer: CatchUpBuffer, fields: dict[str, Any],
) -> None:
    """Require two finite real numbers, excluding booleans, for a fix."""
    buffer.record_adsb({"icao": "NEW", "timestamp": "new", **fields})
    assert "position_timestamp" not in buffer.snapshot()["adsb_aircraft"][0]
    buffer.record_adsb({
        "icao": "OLD", "timestamp": "fix", "bearing_deg": 45, "range_nm": 10,
    })
    buffer.record_adsb({"icao": "OLD", "timestamp": "later", **fields})
    latest = buffer.snapshot()["adsb_aircraft"][-1]
    assert latest["position_timestamp"] == "fix"


def test_aircraft_cap_uses_update_order(buffer: CatchUpBuffer) -> None:
    """Evict the least recently updated ICAO, even if timestamps are null."""
    for index in range(50):
        buffer.record_adsb({"icao": str(index), "timestamp": index})
    buffer.record_adsb({"icao": "0", "timestamp": None})
    buffer.record_adsb({"icao": "50"})
    records = buffer.snapshot()["adsb_aircraft"]
    assert len(records) == 50
    assert [record["icao"] for record in records] == [
        *map(str, range(2, 50)), "0", "50",
    ]


@pytest.mark.parametrize(
    ("method", "key"),
    [
        ("record_scan_result", "scan_results"),
        ("record_acars", "acars_messages"),
        ("record_ais", "ais_messages"),
        ("record_adsb", "adsb_aircraft"),
        ("record_adsb", "adsb_raw"),
    ],
)
def test_payload_and_snapshot_copies(
    buffer: CatchUpBuffer, method: str, key: str,
) -> None:
    """Input and returned dict mutations must not change the buffered event."""
    payload = {"icao": "ABCDEF", "timestamp": "original", "raw_hex": "1234"}
    getattr(buffer, method)(payload)
    payload["timestamp"] = "input mutated"
    snapshot = buffer.snapshot()
    snapshot[key][0]["timestamp"] = "snapshot mutated"
    snapshot[key].clear()
    assert buffer.snapshot()[key][0]["timestamp"] == "original"


@pytest.mark.parametrize("method", [
    "record_scan_result", "record_acars", "record_ais", "record_adsb",
])
@pytest.mark.parametrize("payload", [None, [], "invalid", 42, MagicMock()])
def test_bad_payload_never_raises(
    buffer: CatchUpBuffer, method: str, payload: Any,
) -> None:
    """Malformed inputs cannot interrupt a live emission thread."""
    getattr(buffer, method)(payload)
    assert all(not records for records in buffer.snapshot().values())


@pytest.mark.parametrize("payload", [{}, {"icao": []}, {"icao": None}])
def test_bad_icao_never_raises(
    buffer: CatchUpBuffer, payload: dict[str, Any],
) -> None:
    """Ignore ADS-B payloads whose ICAO cannot key an aircraft record."""
    buffer.record_adsb(payload)
    assert buffer.snapshot()["adsb_aircraft"] == []


def decoded_message() -> SimpleNamespace:
    """Supply scalar decoded fields for all four emitter paths."""
    return SimpleNamespace(
        timestamp=datetime(2026, 12, 9, tzinfo=timezone.utc),
        freq_hz=129125000, registration=" VH-ABC ", label="Q0", block_id="1",
        text="decoded", crc_ok=True, mmsi=123456789, vessel_name="Vessel",
        lat=-34.5, lon=138.6, speed=10, course=90,
        channel="A", raw_nmea="!AIVDM",
        icao="ABCDEF", callsign="QFA123", altitude_ft=30000,
        latitude=-34.5, longitude=138.6, groundspeed=400, track=90,
        vertical_rate=0, squawk="1234", bearing_deg=45, range_nm=10,
        delta_r_deg_per_sec=0.5, raw_hex="8DABCDEF",
    )


@pytest.mark.parametrize(
    ("emitter", "event", "key"),
    [
        (server.emit_acars_message, "acars_message", "acars_messages"),
        (server.emit_ais_message, "ais_message", "ais_messages"),
        (server.emit_adsb_aircraft, "adsb_aircraft", "adsb_aircraft"),
        (server.emit_adsb_scan_result, "scan_result", "scan_results"),
    ],
)
def test_emitters_record_before_emitting(
    buffer: CatchUpBuffer, emitter: Callable[..., None], event: str, key: str,
) -> None:
    """Buffer the exact event payload before handing it to SocketIO."""

    def check_recorded(name: str, payload: dict[str, Any]) -> None:
        """Inspect the buffer at emission time, excluding derived metadata."""
        assert name == event
        recorded = buffer.snapshot()[key][0]
        if key == "adsb_aircraft":
            assert recorded.pop("position_timestamp") == payload["timestamp"]
            assert buffer.snapshot()["adsb_raw"] == [{
                field: payload[field]
                for field in ("icao", "raw_hex", "timestamp")
            }]
        assert recorded == payload

    with patch.object(
        server.socketio, "emit", side_effect=check_recorded,
    ) as emit:
        emitter(decoded_message())
    emit.assert_called_once()


def broadcast_callback() -> Callable[[ScanResult], None]:
    """Build the LLM broadcast callback with thread starts mocked."""
    with patch("threading.Thread.start"):
        return server.start_server("localhost", 5000)


def scan_result() -> ScanResult:
    """Construct a fingerprint result using scalar classification fields."""
    return ScanResult(
        timestamp="2026-12-09T00:00:00+00:00", center_freq_hz=98000000,
        fingerprint={"snr_db": 10.0},
        classification=SimpleNamespace(
            signal_type="fm_broadcast", confidence="high",
            confidence_score=0.9,
            novel=False, au_legal_status="legal_rx", reasoning="test",
        ),
    )


def test_broadcast_records_before_emitting(buffer: CatchUpBuffer) -> None:
    """Store the fingerprint-path payload before its unchanged emission."""
    broadcast = broadcast_callback()

    def check_recorded(event: str, payload: dict[str, Any]) -> None:
        """Require the payload to be present when SocketIO receives it."""
        assert event == "scan_result"
        assert buffer.snapshot()["scan_results"] == [payload]

    with patch.object(
        server.socketio, "emit", side_effect=check_recorded,
    ) as emit:
        broadcast(scan_result())
    emit.assert_called_once()


@pytest.mark.parametrize("path", ["fingerprint", "decode"])
def test_focus_filtered_results_are_not_recorded(
    buffer: CatchUpBuffer, path: str,
) -> None:
    """Both scan-result paths drop other bands before buffering or emitting."""
    with (
        patch.object(server, "_focused_freq_hz", 915000000),
        patch.object(server.socketio, "emit") as emit,
    ):
        if path == "fingerprint":
            broadcast_callback()(scan_result())
        else:
            server.emit_adsb_scan_result(decoded_message())
    emit.assert_not_called()
    assert buffer.snapshot()["scan_results"] == []


def test_connect_snapshot_is_private(buffer: CatchUpBuffer) -> None:
    """Only the connecting client receives history and global trigger flags."""
    buffer.record_scan_result({"reasoning": "already known"})
    armed = {"fm_broadcast": False, "adsb": True}
    with patch.object(
        server.shared_state, "get_trigger_armed_snapshot", return_value=armed,
    ):
        observer = server.socketio.test_client(server.app)
        client = None
        try:
            observer.get_received()
            client = server.socketio.test_client(
                server.app, auth={"test": True},
            )
            assert client.is_connected()
            assert client.get_received() == [{
                "name": "catch_up_snapshot",
                "args": [{**buffer.snapshot(), "trigger_armed": armed}],
                "namespace": "/",
            }]
            assert observer.get_received() == []
        finally:
            observer.disconnect()
            if client is not None:
                client.disconnect()


@pytest.mark.parametrize("failure", [
    TypeError, ValueError, KeyError, AttributeError, RuntimeError,
])
def test_snapshot_failure_accepts_connection(
    buffer: CatchUpBuffer, failure: type[Exception],
) -> None:
    """A snapshot error logs a warning without rejecting the new client."""
    with patch.object(buffer, "snapshot", side_effect=failure("bad snapshot")):
        client = server.socketio.test_client(server.app)
        try:
            assert client.is_connected()
            assert client.get_received() == []
        finally:
            client.disconnect()


def test_snapshot_emit_failure_accepts_connection() -> None:
    """A failed private emission also leaves the connection accepted."""
    with patch(
        "dashboard.socket_handlers.emit",
        side_effect=RuntimeError("emit failed"),
    ):
        client = server.socketio.test_client(server.app)
        try:
            assert client.is_connected()
            assert client.get_received() == []
        finally:
            client.disconnect()
