"""Tests for AdsbSubscriber — lifecycle, queue, frequency filter, scan loop integration, flush harvest."""

import logging
import queue
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest

from core.config.loader import MimirConfig
from core.pipeline.scanner import ScanRunner
from modules.adsb import AdsbSubscriber
from modules.adsb.constants import AU_ADSB_FREQUENCY_HZ, STATS_LOG_INTERVAL_SEC
from modules.adsb.message import AdsbMessage
from tests.wait_helpers import wait_until


class MockDevice:
    """Fake SDR that returns synthetic IQ samples."""

    def __init__(self, samples=None):
        self._samples = samples
        self.is_open = True

    def set_center_frequency(self, freq_hz: float) -> None:
        pass

    def read_samples(self, num_samples: int):
        if self._samples is not None:
            return self._samples
        return np.zeros(num_samples, dtype=np.complex64)

    def close(self):
        self.is_open = False


class MockEmbedder:
    def embed(self, fingerprint):
        return [0.0] * 8


class MockStore:
    def query(self, vector, n_results=5):
        return {"metadatas": [[]], "distances": [[]]}


class MockClassifier:
    def classify(self, fingerprint, neighbours, acma_allocations=None):
        class Result:
            signal_type = "TEST"
            confidence = "high"
            confidence_score = 0.99
            novel = False
            au_legal_status = "LEGAL"
            reasoning = "test"
        return Result()


class TestAdsbSubscriber:
    def test_subscriber_ignores_non_adsb_frequency(self):
        """IQ chunks at 98 MHz are silently dropped."""
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        sub.receive(np.zeros(100, dtype=np.complex64), 98_000_000.0, 2_000_000.0)
        assert sub._queue.empty()

    def test_subscriber_accepts_adsb_frequency(self):
        """IQ chunks at 1090 MHz are queued."""
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        sub.receive(np.zeros(100, dtype=np.complex64), 1_090_000_000.0, 2_000_000.0)
        assert not sub._queue.empty()

    def test_receive_queues_chunk_receipt_time(
        self, monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Queue original chunk metadata and its wall-clock receipt time."""
        sub = AdsbSubscriber(broadcast_fn=MagicMock())
        iq_chunk = np.zeros(1024, dtype=np.complex64)
        received_at = 1000.0
        monkeypatch.setattr(
            "modules.adsb.subscriber.time.time", lambda: received_at,
        )

        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)
        queued = sub._queue.get_nowait()

        assert len(queued) == 4
        assert queued[0] is iq_chunk
        assert queued[1:] == (AU_ADSB_FREQUENCY_HZ, 2_000_000.0, received_at)

    def test_decode_loop_passes_sample_offset_timestamps(
        self, monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Estimate distinct capture times from receipt and sample offsets."""
        sub = AdsbSubscriber(broadcast_fn=MagicMock())
        iq_chunk = np.zeros(1024, dtype=np.complex64)
        rate = 2_000_000.0
        received_at = 1000.0
        frames = [("00" * 14, 100), ("11" * 14, 900)]
        sub._demodulator.demodulate_frames = MagicMock(return_value=frames)
        sub._decoder.decode = MagicMock(return_value=None)
        # The worker needs only a monotonic clock, even after queueing delays.
        monkeypatch.setattr(
            "modules.adsb.subscriber.time",
            SimpleNamespace(monotonic=lambda: 0.0),
        )

        def next_chunk(
            timeout: float,
        ) -> tuple[np.ndarray, float, float, float]:
            """Supply one queued chunk and finish its decode iteration."""
            sub._running = False
            return iq_chunk, float(AU_ADSB_FREQUENCY_HZ), rate, received_at

        sub._queue.get = MagicMock(side_effect=next_chunk)
        sub._running = True
        sub._decode_loop()

        calls = sub._decoder.decode.call_args_list
        assert [call.args for call in calls] == [
            (raw_hex,) for raw_hex, _ in frames
        ]
        timestamps = [call.kwargs["timestamp"] for call in calls]
        assert timestamps == [
            received_at - (len(iq_chunk) - start) / rate for _, start in frames
        ]
        assert timestamps[0] < timestamps[1]

    @pytest.mark.parametrize("second_start", [100, 900])
    def test_decode_loop_keeps_overlapping_chunk_times_increasing(
        self, monkeypatch: pytest.MonkeyPatch, second_start: int,
    ) -> None:
        """Advance earlier or equal estimates to 1 us after the last frame."""
        sub = AdsbSubscriber(broadcast_fn=MagicMock())
        iq_chunk = np.zeros(1024, dtype=np.complex64)
        rate = 2_000_000.0
        received_at = 1000.0
        sub._demodulator.demodulate_frames = MagicMock(
            side_effect=[
                [("00" * 14, 100), ("11" * 14, 900)],
                [("22" * 14, second_start)],
            ],
        )
        sub._decoder.decode = MagicMock(return_value=None)
        monkeypatch.setattr(
            "modules.adsb.subscriber.time",
            SimpleNamespace(monotonic=lambda: 0.0),
        )
        chunks_remaining = 2

        def next_chunk(
            timeout: float,
        ) -> tuple[np.ndarray, float, float, float]:
            """Supply overlapping chunks and finish the second iteration."""
            nonlocal chunks_remaining
            chunks_remaining -= 1
            if chunks_remaining == 0:
                sub._running = False
            return iq_chunk, float(AU_ADSB_FREQUENCY_HZ), rate, received_at

        sub._queue.get = MagicMock(side_effect=next_chunk)
        sub._running = True
        sub._decode_loop()

        calls = sub._decoder.decode.call_args_list
        timestamps = [call.kwargs["timestamp"] for call in calls]
        last_chunk_frame_ts = received_at - (len(iq_chunk) - 900) / rate
        assert timestamps == [
            received_at - (len(iq_chunk) - 100) / rate,
            last_chunk_frame_ts,
            last_chunk_frame_ts + 1e-6,
        ]
        assert sub._last_frame_ts == timestamps[-1]

    def test_subscriber_accepts_frequency_within_tolerance(self):
        """IQ chunks within 2 MHz of 1090 MHz are queued."""
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        sub.receive(np.zeros(100, dtype=np.complex64), 1_089_000_000.0, 2_000_000.0)
        assert not sub._queue.empty()

    def test_subscriber_drops_when_queue_full(self):
        """When queue is full, new chunks are dropped without exception."""
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        for _ in range(64):
            sub.receive(np.zeros(100, dtype=np.complex64), 1_090_000_000.0, 2_000_000.0)
        sub.receive(np.zeros(100, dtype=np.complex64), 1_090_000_000.0, 2_000_000.0)
        assert sub._queue.qsize() == 64

    def test_subscriber_lifecycle_start_stop(self) -> None:
        """Start a worker and allow a short shutdown grace period."""
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        sub.start()
        assert sub._thread is not None
        assert sub._thread.is_alive()
        sub.stop()
        # Keep a short grace period for the lifecycle shutdown assertion.
        time.sleep(0.1)
        assert not sub._thread.is_alive()

    def test_stop_flushes_after_decode_thread_exits(self) -> None:
        """The final decoder flush observes shutdown and a joined worker."""
        sub = AdsbSubscriber(broadcast_fn=lambda msg: None)
        observed: list[tuple[bool, bool]] = []

        def flush_spy() -> list[AdsbMessage]:
            """Record worker lifecycle state at the final decoder flush."""
            assert sub._thread is not None
            observed.append((sub._running, sub._thread.is_alive()))
            return []

        sub._decoder.flush = flush_spy
        sub.start()
        sub.stop()

        assert observed == [(False, False)]

    def test_stop_harvests_without_starting_thread(self) -> None:
        """A never-started subscriber still performs its final decoder flush."""
        sub = AdsbSubscriber(broadcast_fn=lambda msg: None)
        flush = MagicMock(return_value=[])
        sub._decoder.flush = flush

        sub.stop()

        assert sub._thread is None
        assert sub._running is False
        flush.assert_called_once_with()

    def test_register_iq_subscriber_adds_to_list(self):
        """ScanRunner.register_iq_subscriber appends the subscriber."""
        device = MockDevice()
        config = MimirConfig(
            frequencies_hz=[1_090_000_000],
            num_samples=1024,
            dwell_time_sec=0.01,
            queue_maxsize=10,
            lna_gain_db=0.0,
            vga_gain_db=0.0,
            amp_enable=False,
            llm_url="http://localhost:8080/v1",
            dashboard_host="127.0.0.1",
            dashboard_port=5000,
        )
        scanner = ScanRunner(device, MockEmbedder(), MockStore(), MockClassifier(), config)
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        scanner.register_iq_subscriber(sub)
        assert sub in scanner._iq_subscribers

    def test_scan_loop_broadcasts_to_subscriber(self) -> None:
        """Wait for the expected sample tuple from the scan loop."""
        samples = np.ones(100, dtype=np.complex64)
        device = MockDevice(samples=samples)
        config = MimirConfig(
            frequencies_hz=[1_090_000_000],
            num_samples=100,
            dwell_time_sec=0.01,
            queue_maxsize=10,
            lna_gain_db=0.0,
            vga_gain_db=0.0,
            amp_enable=False,
            llm_url="http://localhost:8080/v1",
            dashboard_host="127.0.0.1",
            dashboard_port=5000,
        )
        scanner = ScanRunner(device, MockEmbedder(), MockStore(), MockClassifier(), config)
        received = []

        class SpySubscriber:
            def receive(self, iq_chunk, freq_hz, sample_rate_hz):
                received.append((iq_chunk, freq_hz, sample_rate_hz))

        scanner.register_iq_subscriber(SpySubscriber())
        scanner._running = True
        thread = threading.Thread(target=scanner._scan_loop)
        thread.start()
        try:
            wait_until(
                lambda: len(received) >= 1
                and np.array_equal(received[0][0], samples)
                and received[0][1] == 1_090_000_000.0
                and received[0][2] == 2_000_000.0
            )
        finally:
            scanner.stop()
            thread.join(timeout=3)
        assert len(received) >= 1
        assert np.array_equal(received[0][0], samples)
        assert received[0][1] == 1_090_000_000.0
        assert received[0][2] == 2_000_000.0

    def test_stop_broadcasts_harvested_messages(self):
        """When flush() returns messages, stop() broadcasts each."""
        harvested = []
        msg1 = AdsbMessage(
            icao="ABC123", callsign="TEST1", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )
        msg2 = AdsbMessage(
            icao="DEF456", callsign="TEST2", latitude=-35.0, longitude=139.0,
            altitude_ft=30000, groundspeed=420.0, track=270.0, vertical_rate=-500,
            raw_hex="8D485020994409940838175B284F",
        )
        sub = AdsbSubscriber(broadcast_fn=lambda m: harvested.append(m))
        sub._decoder.flush = lambda: [msg1, msg2]
        sub.stop()
        assert len(harvested) == 2
        assert harvested[0].icao == "ABC123"
        assert harvested[1].icao == "DEF456"

    def test_stop_no_broadcast_when_flush_empty(self):
        """When flush() returns empty list, no broadcast is made."""
        harvested = []
        sub = AdsbSubscriber(broadcast_fn=lambda m: harvested.append(m))
        sub._decoder.flush = lambda: []
        sub.stop()
        assert len(harvested) == 0

    def test_scan_result_fn_called_on_successful_decode(self) -> None:
        """Deliver a timestamped frame's ICAO through scan_result_fn."""
        broadcast_messages = []
        scan_result_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        def scan_result_spy(msg):
            scan_result_messages.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(
            broadcast_fn=broadcast_spy,
            scan_result_fn=scan_result_spy,
        )

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return one candidate frame with its preamble sample index."""
            return [("8D406B902015A678D4D220AA4BDA", 0)]

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage:
            """Accept an estimated capture timestamp and return the message."""
            return msg

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(
                lambda: len(scan_result_messages) >= 1
                and scan_result_messages[0].icao == "7C4B4C"
            )
        finally:
            sub.stop()

        assert len(scan_result_messages) >= 1
        assert scan_result_messages[0].icao == "7C4B4C"

    def test_scan_result_fn_not_required(self) -> None:
        """Broadcast a timestamped frame without a scan_result_fn callback."""
        broadcast_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(broadcast_fn=broadcast_spy)

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return one candidate frame with its preamble sample index."""
            return [("8D406B902015A678D4D220AA4BDA", 0)]

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage:
            """Accept an estimated capture timestamp and return the message."""
            return msg

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(lambda: len(broadcast_messages) >= 1)
        finally:
            sub.stop()

        assert len(broadcast_messages) >= 1

    def test_stop_calls_scan_result_fn_for_harvested(self):
        """stop() invokes scan_result_fn for each harvested message."""
        harvested_broadcast = []
        harvested_scan = []

        def broadcast_spy(msg):
            harvested_broadcast.append(msg)

        def scan_result_spy(msg):
            harvested_scan.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(
            broadcast_fn=broadcast_spy,
            scan_result_fn=scan_result_spy,
        )
        sub._decoder.flush = lambda: [msg]
        sub.stop()

        assert len(harvested_scan) == 1
        assert harvested_scan[0].icao == "7C4B4C"

    def test_decode_loop_attaches_bearing_report(self) -> None:
        """Attach a first bearing report to a timestamped frame's message."""
        broadcast_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(broadcast_fn=broadcast_spy)

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return one candidate frame with its preamble sample index."""
            return [("8D406B902015A678D4D220AA4BDA", 0)]

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage:
            """Accept an estimated capture timestamp and return the message."""
            return msg

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(
                lambda: len(broadcast_messages) >= 1
                and isinstance(broadcast_messages[0].bearing_deg, float)
                and broadcast_messages[0].delta_r_deg_per_sec is None
            )
        finally:
            sub.stop()

        assert len(broadcast_messages) >= 1
        assert isinstance(broadcast_messages[0].bearing_deg, float)
        assert broadcast_messages[0].delta_r_deg_per_sec is None

    def test_decode_loop_computes_delta_r_on_second_message(self) -> None:
        """Keep bearing rate in degrees/s when decoding timestamped frames."""
        broadcast_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        ts1 = datetime.now(timezone.utc)
        ts2 = ts1 + timedelta(seconds=1.0)
        msg1 = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA", timestamp=ts1,
        )
        msg2 = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.01, longitude=138.01,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D4840D6202CC371C32CE0576098", timestamp=ts2,
        )

        sub = AdsbSubscriber(broadcast_fn=broadcast_spy)

        hex_strings = [
            "8D406B902015A678D4D220AA4BDA",
            "8D4840D6202CC371C32CE0576098",
        ]
        msgs = [msg1, msg2]

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return the next candidate frame and its preamble index."""
            return [(hex_strings.pop(0), 0)] if hex_strings else []

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage | None:
            """Accept a capture timestamp and return the next message."""
            return msgs.pop(0) if msgs else None

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(
                lambda: len(broadcast_messages) >= 2
                and isinstance(
                    broadcast_messages[1].delta_r_deg_per_sec, float
                )
            )
        finally:
            sub.stop()

        assert len(broadcast_messages) >= 2
        assert broadcast_messages[1].delta_r_deg_per_sec is not None
        assert isinstance(broadcast_messages[1].delta_r_deg_per_sec, float)

    def test_stop_flush_attaches_bearing_report(self):
        """stop() attaches bearing_deg to messages harvested by flush()."""
        harvested = []
        msg = AdsbMessage(
            icao="ABC123", callsign="TEST1", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )
        sub = AdsbSubscriber(broadcast_fn=lambda m: harvested.append(m))
        sub._decoder.flush = lambda: [msg]
        sub.stop()
        assert len(harvested) == 1
        assert harvested[0].bearing_deg is not None

    def test_decode_loop_attaches_range_nm(self) -> None:
        """Attach a positive nautical-mile range to a timestamped frame."""
        broadcast_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(broadcast_fn=broadcast_spy)

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return one candidate frame with its preamble sample index."""
            return [("8D406B902015A678D4D220AA4BDA", 0)]

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage:
            """Accept an estimated capture timestamp and return the message."""
            return msg

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(
                lambda: len(broadcast_messages) >= 1
                and isinstance(broadcast_messages[0].range_nm, float)
                and broadcast_messages[0].range_nm > 0.0
            )
        finally:
            sub.stop()

        assert len(broadcast_messages) >= 1
        assert isinstance(broadcast_messages[0].range_nm, float)
        assert broadcast_messages[0].range_nm > 0.0

    def test_stop_attaches_range_nm_on_harvested_messages(self):
        """stop() attaches range_nm to messages harvested by flush()."""
        harvested = []
        msg = AdsbMessage(
            icao="ABC123", callsign="TEST1", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )
        sub = AdsbSubscriber(broadcast_fn=lambda m: harvested.append(m))
        sub._decoder.flush = lambda: [msg]
        sub.stop()
        assert len(harvested) == 1
        assert isinstance(harvested[0].range_nm, float)

    def test_decode_loop_handles_message_with_no_position(self) -> None:
        """Keep empty position, bearing and range on a timestamped frame."""
        broadcast_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        msg = AdsbMessage(
            icao="7C4B4C", callsign="QFA456", latitude=None, longitude=None,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(broadcast_fn=broadcast_spy)

        def fake_demodulate_frames(
            iq_chunk: np.ndarray,
        ) -> list[tuple[str, int]]:
            """Return one candidate frame with its preamble sample index."""
            return [("8D406B902015A678D4D220AA4BDA", 0)]

        def fake_decode(
            raw_hex: str, timestamp: float | None = None,
        ) -> AdsbMessage:
            """Accept an estimated capture timestamp and return the message."""
            return msg

        sub._demodulator.demodulate_frames = fake_demodulate_frames
        sub._decoder.decode = fake_decode

        iq_chunk = np.zeros(1024, dtype=np.complex64)
        sub.receive(iq_chunk, AU_ADSB_FREQUENCY_HZ, 2_000_000.0)

        sub.start()
        try:
            wait_until(
                lambda: len(broadcast_messages) >= 1
                and broadcast_messages[0].bearing_deg is None
                and broadcast_messages[0].delta_r_deg_per_sec is None
                and broadcast_messages[0].range_nm is None
            )
        finally:
            sub.stop()

        assert len(broadcast_messages) >= 1
        assert broadcast_messages[0].bearing_deg is None
        assert broadcast_messages[0].delta_r_deg_per_sec is None
        assert broadcast_messages[0].range_nm is None

    def test_periodic_harvest_broadcasts_messages(self, monkeypatch):
        """Periodic harvest in _decode_loop broadcasts flush-harvested messages.

        FLUSH_INTERVAL_SEC is patched down to 0.05 s so the test does not
        need to run the loop for the real 5 s cadence.
        """
        monkeypatch.setattr("modules.adsb.subscriber.FLUSH_INTERVAL_SEC", 0.05)

        broadcast_event = threading.Event()
        broadcast_messages = []
        scan_result_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)
            broadcast_event.set()

        def scan_result_spy(msg):
            scan_result_messages.append(msg)

        msg = AdsbMessage(
            icao="ABC123", callsign="TEST1", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )
        pending = [msg]

        sub = AdsbSubscriber(
            broadcast_fn=broadcast_spy,
            scan_result_fn=scan_result_spy,
        )
        # Return the crafted message once, then empty, so the stop() harvest
        # at teardown cannot mask whether the periodic path fired.
        sub._decoder.flush = lambda: [pending.pop(0)] if pending else []

        sub.start()
        # Broadcast must arrive while the loop is still running, i.e. via
        # the periodic harvest, not via the stop() harvest.
        fired_before_stop = broadcast_event.wait(timeout=2.0)
        sub.stop()

        assert fired_before_stop
        assert len(broadcast_messages) == 1
        assert broadcast_messages[0].icao == "ABC123"
        assert isinstance(broadcast_messages[0].bearing_deg, float)
        assert broadcast_messages[0].delta_r_deg_per_sec is None
        assert isinstance(broadcast_messages[0].range_nm, float)
        assert len(scan_result_messages) == 1
        assert scan_result_messages[0].icao == "ABC123"

    def test_periodic_harvest_does_not_fire_every_iteration(self) -> None:
        """The timer gate is real: flush is not called on every loop iteration.

        Keeps a 0.4 s absence-check window across queue-timeout iterations
        with the real 5 s FLUSH_INTERVAL_SEC. Asserts flush is never called
        until stop() performs its final harvest.
        """
        flush_calls = []
        sub = AdsbSubscriber(broadcast_fn=lambda m: None)
        sub._decoder.flush = lambda: flush_calls.append(time.monotonic()) or []

        sub.start()
        # Keep the window to prove harvest stays absent across iterations.
        time.sleep(0.4)
        assert len(flush_calls) == 0
        sub.stop()
        assert len(flush_calls) == 1

    def test_harvest_helper_matches_stop_payload_shape(self):
        """_harvest_and_broadcast() produces the same payload shape as stop().

        Calls the helper directly and asserts the identical field set the
        stop() flush tests assert against: broadcast_fn and scan_result_fn
        both invoked, bearing_deg / delta_r_deg_per_sec / range_nm attached.
        """
        broadcast_messages = []
        scan_result_messages = []

        def broadcast_spy(msg):
            broadcast_messages.append(msg)

        def scan_result_spy(msg):
            scan_result_messages.append(msg)

        msg = AdsbMessage(
            icao="ABC123", callsign="TEST1", latitude=-34.0, longitude=138.0,
            altitude_ft=35000, groundspeed=450.0, track=180.0, vertical_rate=0,
            raw_hex="8D406B902015A678D4D220AA4BDA",
        )

        sub = AdsbSubscriber(
            broadcast_fn=broadcast_spy,
            scan_result_fn=scan_result_spy,
        )
        sub._decoder.flush = lambda: [msg]

        sub._harvest_and_broadcast()

        assert len(broadcast_messages) == 1
        assert broadcast_messages[0].icao == "ABC123"
        assert isinstance(broadcast_messages[0].bearing_deg, float)
        assert broadcast_messages[0].delta_r_deg_per_sec is None
        assert isinstance(broadcast_messages[0].range_nm, float)
        assert len(scan_result_messages) == 1
        assert scan_result_messages[0] is broadcast_messages[0]

    def test_periodic_stats_preserve_bearing_and_range_broadcasts(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Log counts on cadence and broadcast timestamped frame reports."""
        monkeypatch.setattr(
            "modules.adsb.subscriber._stats_colour_enabled", lambda: False,
        )
        broadcasts: list[AdsbMessage] = []
        scan_results: list[AdsbMessage] = []
        sub = AdsbSubscriber(
            broadcast_fn=broadcasts.append, scan_result_fn=scan_results.append,
        )
        msg = AdsbMessage(
            icao="ABC123", callsign=None, altitude_ft=35000,
            latitude=-34.0, longitude=138.0, groundspeed=None,
            track=None, vertical_rate=None, raw_hex="00" * 14,
            timestamp=datetime.fromtimestamp(1000.0, timezone.utc),
        )
        sub._demodulator.demodulate_frames = MagicMock(
            return_value=[("00" * 14, 0), ("11" * 14, 300)],
        )
        sub._decoder.decode = MagicMock(side_effect=[msg, None])
        sub._decoder.stats = MagicMock(
            return_value={"frames_in": 2, "accepted": 1},
        )
        sub._harvest_and_broadcast = MagicMock()
        sub._last_harvest_ts = 0.0
        sub._last_stats_ts = 0.0
        interval = STATS_LOG_INTERVAL_SEC
        clock = MagicMock(
            side_effect=[
                interval - 1.0, interval, interval + 0.5, 2 * interval,
            ],
        )
        # Replace the subscriber's clock, leaving logging and pytest alone.
        monkeypatch.setattr(
            "modules.adsb.subscriber.time", SimpleNamespace(monotonic=clock),
        )
        iq_chunk = np.zeros(100, dtype=np.complex64)
        iterations = 0

        def next_chunk(
            timeout: float,
        ) -> tuple[np.ndarray, float, float, float]:
            """Deliver one timestamped chunk, then idle to the second log."""
            nonlocal iterations
            iterations += 1
            if iterations == 1:
                return (
                    iq_chunk, float(AU_ADSB_FREQUENCY_HZ), 2_000_000.0, 1000.0,
                )
            if iterations == 4:
                sub._running = False
            raise queue.Empty

        sub._queue.get = MagicMock(side_effect=next_chunk)
        sub._running = True
        with caplog.at_level(logging.INFO, logger="modules.adsb.subscriber"):
            sub._decode_loop()

        stats_lines = [
            record.getMessage() for record in caplog.records
            if record.getMessage().startswith("ADS-B stats:")
        ]
        assert len(stats_lines) == 2
        for line in stats_lines:
            assert "iq_chunks=1 candidate_frames=2" in line
            assert "decoder={'frames_in': 2, 'accepted': 1}" in line
        assert sub._iq_chunks == 1
        assert sub._candidate_frames == 2
        assert sub._decoder.stats.call_count == 2
        assert broadcasts == [msg]
        assert scan_results == [msg]
        assert isinstance(msg.bearing_deg, float)
        assert msg.delta_r_deg_per_sec is None  # Bearing rate in degrees/s.
        assert isinstance(msg.range_nm, float) and msg.range_nm > 0.0

    @pytest.mark.parametrize(
        ("is_tty", "no_colour", "coloured"),
        [
            (False, None, False),
            (False, "", False),
            (True, None, True),
            (True, "", True),
            (True, "1", False),
            (True, "0", False),
        ],
    )
    def test_stats_colour_respects_terminal_and_no_color(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
        is_tty: bool,
        no_colour: str | None,
        coloured: bool,
    ) -> None:
        """Choose ANSI emphasis at log time without relying on pytest's TTY."""
        sub = AdsbSubscriber(broadcast_fn=MagicMock())
        sub._decoder.stats = MagicMock(return_value={"frames_in": 2})
        sub._iq_chunks = 3
        sub._candidate_frames = 4
        sub._last_stats_ts = 0.0
        now = STATS_LOG_INTERVAL_SEC
        sub._last_harvest_ts = now
        monkeypatch.setattr(
            "modules.adsb.subscriber.time",
            SimpleNamespace(monotonic=lambda: now),
        )
        # Configure both inputs after construction to check the live policy.
        monkeypatch.setattr(
            "modules.adsb.subscriber.sys.stderr.isatty", lambda: is_tty,
        )
        if no_colour is None:
            monkeypatch.delenv("NO_COLOR", raising=False)
        else:
            monkeypatch.setenv("NO_COLOR", no_colour)

        def finish_iteration(timeout: float) -> None:
            """Finish one idle decode iteration after its stats have logged."""
            sub._running = False
            raise queue.Empty

        sub._queue.get = MagicMock(side_effect=finish_iteration)
        sub._running = True
        with caplog.at_level(logging.INFO, logger="modules.adsb.subscriber"):
            sub._decode_loop()

        records = [
            record for record in caplog.records
            if "ADS-B stats:" in record.getMessage()
        ]
        assert len(records) == 1
        plain = (
            "ADS-B stats: iq_chunks=3 candidate_frames=4 "
            "decoder={'frames_in': 2}"
        )
        expected = "\033[1;96m" + plain + "\033[0m" if coloured else plain
        assert records[0].getMessage() == expected
        assert records[0].args == (3, 4, {"frames_in": 2})
