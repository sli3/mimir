"""
tests/core/test_scanner.py
Mimir RF Scanner — ScanRunner Tests

Tests for core/pipeline/scanner.py
All tests use mocks — no hardware required.
"""

import logging
import os
import sys
import threading
import time
from collections.abc import Callable, Iterator
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from core.config.loader import MimirConfig
from core.device.pluto_rx import PlutoReceiver
from core.pipeline import features
from core.pipeline.scan_result import ScanResult
from core.pipeline.scanner import (
    ScanRunner,
    _SCAN_ERROR_BACKOFF_SEC,
    _SDR_OUTAGE_REMINDER_SEC,
    _should_fire_trigger,
    _trigger_holdoff_active,
)
import dashboard.shared_state as shared_state
from llm.classifier import ClassificationResult
from tests.wait_helpers import wait_until


@pytest.fixture
def config():
    return MimirConfig(
        frequencies_hz=[98_000_000.0, 145_175_000.0],
        dwell_time_sec=0.01,
        num_samples=2048,
        lna_gain_db=32.0,
        vga_gain_db=40.0,
        amp_enable=False,
        queue_maxsize=3,
        dashboard_host="127.0.0.1",
        dashboard_port=5000,
    )


@pytest.fixture
def mock_device():
    d = MagicMock()
    d.read_samples.return_value = (
        __import__("numpy").random.randn(2048).astype("float32")
        + 1j * __import__("numpy").random.randn(2048).astype("float32")
    )
    return d


@pytest.fixture
def mock_embedder():
    e = MagicMock()
    e.embed.return_value = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3]
    return e


@pytest.fixture
def mock_store():
    s = MagicMock()
    s.query.return_value = {
        "ids": [["a", "b"]],
        "distances": [[0.01, 0.05]],
        "metadatas": [[{"label": "fm_broadcast"}, {"label": "noise"}]],
    }
    return s


@pytest.fixture
def mock_classifier():
    c = MagicMock()
    # Phase 41: the AI loop calls is_noise_shaped() before classify(). A bare
    # MagicMock attribute is truthy, which would silently route every test
    # through the deterministic noise gate. Default to False so existing
    # tests exercise the query+classify path; the noise-gate tests set it
    # to True explicitly.
    c.is_noise_shaped.return_value = False
    c.classify.return_value = ClassificationResult(
        signal_type="fm_broadcast",
        confidence="high",
        confidence_score=0.95,
        novel=False,
        reasoning="Strong match to FM broadcast",
        au_legal_status="legal_rx",
        frequency_band="fm_broadcast_band",
        raw_response='{"signal_type": "fm_broadcast"}',
    )
    return c


@pytest.fixture
def mock_on_hw_error() -> MagicMock:
    """Provide an injectable hardware-error accounting callback."""
    return MagicMock()


@pytest.fixture
def scanner(
    config: MimirConfig, mock_device: MagicMock, mock_embedder: MagicMock,
    mock_store: MagicMock, mock_classifier: MagicMock,
    mock_on_hw_error: MagicMock,
) -> ScanRunner:
    """Build a scanner with mocked dependencies and error accounting."""
    return ScanRunner(
        mock_device, mock_embedder, mock_store, mock_classifier, config,
        on_hw_error=mock_on_hw_error,
    )


@pytest.fixture(params=[
    ("hackrf", False), ("plutosdr", False),
    ("hackrf", True), ("plutosdr", True),
])
def receiver_scanner(
    request: pytest.FixtureRequest, config: MimirConfig,
    mock_device: MagicMock, mock_embedder: MagicMock,
    mock_store: MagicMock, mock_classifier: MagicMock,
) -> tuple[ScanRunner, dict | None]:
    """Supply live and demo scanners with independently expected provenance."""
    driver, demo = request.param
    config.antenna = "test antenna"
    runner = ScanRunner(
        mock_device, mock_embedder, mock_store, mock_classifier, config,
        device_driver=driver, is_demo_device=demo,
    )
    gain = (
        {"lna_gain_db": 32.0, "vga_gain_db": 40.0, "amp_enable": False}
        if driver == "hackrf" else {"gain_db": PlutoReceiver.DEFAULT_GAIN_DB}
    )
    expected = None if demo else {
        "gain": gain, "signal_threshold_db": 12.25, "antenna": "test antenna",
    }
    return runner, expected


class TestScanRunner:
    @pytest.mark.parametrize("driver", ["hackrf", "plutosdr"])
    def test_mock_config_has_json_safe_receiver_settings(
        self, driver: str,
    ) -> None:
        """Unset mock fields cannot become gain or antenna metadata."""
        config = MagicMock(queue_maxsize=3, frequencies_hz=[98_000_000.0])
        runner = ScanRunner(
            MagicMock(), MagicMock(), MagicMock(), MagicMock(), config,
            device_driver=driver,
        )
        assert runner._receiver_antenna is None
        assert runner._receiver_gain == (
            None if driver == "hackrf"
            else {"gain_db": PlutoReceiver.DEFAULT_GAIN_DB}
        )

    @pytest.mark.parametrize("gain", [
        None, "invalid", ValueError("invalid gain"),
    ])
    def test_unavailable_receiver_gain_is_not_recorded(
        self, config: MimirConfig, gain: object,
    ) -> None:
        """A failed or non-dict gain description falls back to unknown gain."""
        with patch("core.pipeline.scanner.receiver_gain_settings") as describe:
            if isinstance(gain, ValueError):
                describe.side_effect = gain
            else:
                describe.return_value = gain
            runner = ScanRunner(
                MagicMock(), MagicMock(), MagicMock(), MagicMock(), config,
            )
        assert runner._receiver_gain is None
        assert runner._receiver_antenna is None

    @pytest.mark.parametrize("demo", [False, True])
    def test_demo_reports_count_chunks_and_expose_mode(
        self, config: MimirConfig, mock_device: MagicMock,
        mock_embedder: MagicMock, mock_store: MagicMock,
        mock_classifier: MagicMock, demo: bool,
    ) -> None:
        """Only demo reports count chunks; the mode property is read-only."""
        runner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            is_demo_device=demo,
        )
        assert runner.is_demo_device is demo
        assert runner.get_stats()["scan_count"] == 0
        for index in range(1, 3):
            runner.report_demo_frequency(1_090_000_000.0)
            assert runner.get_stats()["scan_count"] == (index if demo else 0)
        with pytest.raises(AttributeError):
            runner.is_demo_device = not demo

    def test_single_cycle_emits_scan_result(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Wait for a ScanResult broadcast before stopping the workers."""
        emitted = []
        scanner._broadcast_fn = lambda sr: emitted.append(sr)

        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: len(emitted) >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert len(emitted) >= 1
        assert isinstance(emitted[0], ScanResult)

    def test_latest_wins_drains_stale_items(self, scanner: ScanRunner) -> None:
        """
        Verify that when the queue is pre-filled with stale items, running the scan
        loop until a cycle completes leaves at most one fresh queued item,
        not the pre-filled stale count.

        Wait for a completed scan and a queue depth of at most one.
        """
        maxsize = scanner._queue.maxsize
        for i in range(maxsize):
            scanner._queue.put_nowait({"freq_hz": i, "fingerprint": {}, "vector": [0] * 7})
        assert scanner._queue.qsize() == maxsize

        scanner._running = True
        t = threading.Thread(target=scanner._scan_loop, daemon=True)
        t.start()
        try:
            wait_until(
                lambda: scanner._scan_count >= 1
                and scanner._queue.qsize() <= 1
            )
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert scanner._queue.qsize() <= 1

    def test_latest_wins_queue_never_saturates(
        self,
        scanner: ScanRunner,
    ) -> None:
        """
        Verify that after at least ten completed scan cycles,
        the queue depth never reaches maxsize — the drain-before-insert prevents
        permanent saturation.

        Wait for ten completed cycles before checking the final queue depth.
        """
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(
                lambda: scanner._scan_count >= 10
                and scanner._queue.qsize() <= 1
            )
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert scanner._queue.qsize() <= 1

    def test_stop_joins_both_threads(self, scanner: ScanRunner) -> None:
        """Allow worker startup before checking that stop joins the threads."""
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        # Keep a short delay to exercise stopping after both workers start.
        time.sleep(0.05)
        scanner.stop()
        t.join(timeout=3)
        assert not t.is_alive()

    def test_wait_stopped_after_stop(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """Observe scan-loop completion after requesting shutdown."""
        read_entered = threading.Event()
        samples = mock_device.read_samples.return_value

        def read_samples(num_samples: int) -> object:
            """Signal that the real scan loop has reached its fake receiver."""
            read_entered.set()
            return samples

        mock_device.read_samples.side_effect = read_samples
        runner_thread = threading.Thread(target=scanner.run, daemon=True)
        runner_thread.start()
        try:
            assert read_entered.wait(timeout=3)
            scanner.stop()
            assert scanner.wait_stopped(timeout=3) is True
            assert scanner._scan_thread is not None
            assert scanner._scan_loop_finished.is_set()
        finally:
            scanner.stop()
            runner_thread.join(timeout=3)
        assert not runner_thread.is_alive()

    def test_wait_stopped_before_run(self, scanner: ScanRunner) -> None:
        """No scan thread means stopped, without inspecting or joining AI."""
        scanner._ai_thread = MagicMock()

        assert scanner.wait_stopped(timeout=0.01) is True
        scanner._ai_thread.is_alive.assert_not_called()
        scanner._ai_thread.join.assert_not_called()

    @pytest.mark.parametrize("reported_alive", [True, False])
    def test_wait_stopped_times_out_during_read(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        reported_alive: bool,
    ) -> None:
        """A blocked read times out even when its thread reports not alive."""
        read_entered = threading.Event()
        release_read = threading.Event()
        samples = mock_device.read_samples.return_value

        def blocked_read(num_samples: int) -> object:
            """Hold the fake receiver read until the test permits shutdown."""
            read_entered.set()
            release_read.wait()
            return samples

        mock_device.read_samples.side_effect = blocked_read
        runner_thread = threading.Thread(target=scanner.run, daemon=True)
        runner_thread.start()
        try:
            assert read_entered.wait(timeout=3)
            scanner.stop()
            assert scanner._scan_thread is not None
            # Reproduce the misleading liveness state after a Python 3.11
            # interrupted join while the fake receiver is still blocked.
            with patch.object(
                scanner._scan_thread, "is_alive", return_value=reported_alive,
            ) as is_alive:
                assert scanner.wait_stopped(timeout=0.01) is False
                release_read.set()
                assert scanner.wait_stopped(timeout=3) is True
                is_alive.assert_not_called()
        finally:
            scanner.stop()
            release_read.set()
            runner_thread.join(timeout=3)
        assert not runner_thread.is_alive()
        assert scanner.wait_stopped(timeout=0.01) is True

    def test_wait_stopped_does_not_join_current_thread(
        self,
        scanner: ScanRunner,
    ) -> None:
        """A scan-thread wait returns immediately without waiting or joining."""
        scanner._scan_thread = threading.current_thread()
        with (
            patch.object(scanner._scan_thread, "join") as join,
            patch.object(scanner._scan_loop_finished, "wait") as wait,
        ):
            assert scanner.wait_stopped(timeout=0.01) is False
        join.assert_not_called()
        wait.assert_not_called()

    def test_scan_loop_completion_signalled_on_exception(
        self,
        scanner: ScanRunner,
    ) -> None:
        """Signal completion on an escaping scan-loop error and propagate it."""
        scanner._scan_loop_finished.clear()
        with patch.object(
            scanner, "_scan_loop", side_effect=RuntimeError("Scan loop failed"),
        ):
            with pytest.raises(RuntimeError, match="Scan loop failed"):
                scanner._run_scan_loop()
        assert scanner._scan_loop_finished.is_set()

    def test_scan_loop_stays_on_focus_frequency(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """Wait for five cycles before checking every tuned frequency."""
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._scan_count >= 5)
        finally:
            scanner.stop()
            t.join(timeout=3)

        calls = mock_device.set_center_frequency.call_args_list
        assert len(calls) >= 1
        for call in calls:
            assert call[0][0] == 98_000_000.0

    def test_scan_loop_skips_redundant_retune(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """set_center_frequency must be called once, not on every iteration.

        With the frequency cache, a steady-state scan loop running N cycles
        at the same focus frequency should call set_center_frequency exactly
        once (the initial tune), not N times.

        Wait for five completed cycles before checking the single retune.
        """
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._scan_count >= 5)
        finally:
            scanner.stop()
            t.join(timeout=3)

        calls = mock_device.set_center_frequency.call_args_list
        # Must be called at least once (initial tune) but NOT once per cycle.
        # After five cycles, uncached code would retune at least five times.
        # Cached code must call exactly once for a single focus frequency.
        assert len(calls) == 1
        assert calls[0][0][0] == 98_000_000.0

    def test_stop_sets_stopping(self, scanner: ScanRunner) -> None:
        """Shutdown remains observable even before workers have started."""
        assert scanner.stopping is False
        scanner.stop()
        assert scanner.stopping is True

    @pytest.mark.parametrize("freq_hz", [1_090_000_000.0, None])
    def test_set_focus_frequency_ignored_after_stop(
        self, scanner: ScanRunner, freq_hz: float | None,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Stopped focus requests preserve the frequency and queued results."""
        initial_focus = scanner._focus_freq_hz
        queued_items = [{"freq_hz": i} for i in range(3)]
        for item in queued_items:
            scanner._queue.put_nowait(item)
        scanner.stop()

        with caplog.at_level(logging.INFO, logger="core.pipeline.scanner"):
            scanner.set_focus_frequency(freq_hz)

        assert scanner._focus_freq_hz == initial_focus
        assert scanner._queue.qsize() == len(queued_items)
        for item in queued_items:
            assert scanner._queue.get_nowait() is item
        expected = (
            "Ignoring focus change: scanner is stopping"
            if freq_hz is None else
            "Ignoring focus change to 1090.000 MHz: scanner is stopping"
        )
        assert caplog.messages == [expected]

    @pytest.mark.parametrize("start_method", ["run", "start_ai_only"])
    def test_start_resets_stopping(
        self, scanner: ScanRunner, start_method: str,
    ) -> None:
        """Both start paths clear shutdown before starting mocked workers."""
        scanner.stop()
        assert scanner.stopping is True

        def observe_start() -> None:
            """Check worker startup state without running either worker."""
            assert scanner.stopping is False
            assert scanner._running is True

        with patch("core.pipeline.scanner.threading.Thread") as thread:
            thread.return_value.start.side_effect = observe_start
            getattr(scanner, start_method)()
            assert thread.return_value.start.called

        assert scanner.stopping is False

    def test_set_focus_frequency_flushes_queue(self, scanner: ScanRunner) -> None:
        """Startup focus applies and flushes queued items before run()."""
        assert scanner._running is False
        assert scanner.stopping is False
        for i in range(3):
            scanner._queue.put_nowait({"freq_hz": i, "fingerprint": {}, "vector": [0] * 7})
        assert scanner._queue.qsize() == 3
        scanner.set_focus_frequency(1_090_000_000.0)
        assert scanner._queue.qsize() == 0
        assert scanner._focus_freq_hz == 1_090_000_000.0

    def test_set_focus_frequency_skips_queue_flush_in_demo_mode(
        self, config, mock_device, mock_embedder, mock_store, mock_classifier,
    ):
        """Demo mode must not flush the queue on focus changes.

        In demo mode, ``DemoProducer`` is the queue producer; the scan
        loop never runs (``start_ai_only()`` is the only thread). Any
        chunks in the queue were legitimately captured from the demo
        file and must reach the AI loop. The browser's deliberate
        ``set_focus_frequency`` re-emit on every socket connect (see
        ``useSocket.js``) would otherwise drain them on every reconnect
        — this is the Phase 76 Bug 2 fix.

        Live-mode regression guard is ``test_set_focus_frequency_flushes_queue``
        above: the default fixture scanner has ``is_demo_device=False``, so
        that test continues to exercise the drain.
        """
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            is_demo_device=True,
        )
        for i in range(3):
            scanner._queue.put_nowait(
                {"freq_hz": float(i), "fingerprint": {}, "vector": [0.0] * 7}
            )
        assert scanner._queue.qsize() == 3
        scanner.set_focus_frequency(1_090_000_000.0)
        # Queue must NOT be flushed in demo mode.
        assert scanner._queue.qsize() == 3
        # Focus frequency IS still updated (harmless in demo mode but
        # keeps state consistent if anything ever reads it).
        assert scanner._focus_freq_hz == 1_090_000_000.0
        # Flag persisted correctly.
        assert scanner._is_demo_device is True

    def test_read_error_calls_record_hw_error(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """Wait for the injected hardware-error callback before stopping."""
        mock_device.read_samples.side_effect = RuntimeError("USB timeout")
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            on_hw_error=mock_on_hw_error,
        )

        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: mock_on_hw_error.call_count >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        mock_on_hw_error.assert_called()

    def test_read_error_backs_off_once(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """A failed read calls the injected callback once and backs off."""
        mock_device.read_samples.side_effect = RuntimeError("USB timeout")
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            on_hw_error=mock_on_hw_error,
        )

        def stop_after_error(_seconds: float) -> None:
            """Stop the synchronous scan loop when it reaches the back-off."""
            scanner._running = False

        with patch(
            "core.pipeline.scanner.time.sleep", side_effect=stop_after_error
        ) as mock_sleep:
            scanner._running = True
            scanner._scan_loop()

            mock_sleep.assert_called_once_with(_SCAN_ERROR_BACKOFF_SEC)
            mock_on_hw_error.assert_called_once()

    def test_read_error_without_callback_backs_off_once(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """The default None callback permits read-outage handling and back-off."""
        samples = mock_device.read_samples.return_value
        mock_device.read_samples.side_effect = [
            samples,  # Initial retune's discard read succeeds.
            RuntimeError("USB timeout"),
        ]
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
        )

        def stop_after_error(_seconds: float) -> None:
            """Stop when the failed main read reaches its fixed back-off."""
            scanner._running = False

        with patch(
            "core.pipeline.scanner.time.sleep", side_effect=stop_after_error
        ) as mock_sleep:
            scanner._running = True
            scanner._scan_loop()

        mock_sleep.assert_called_once_with(_SCAN_ERROR_BACKOFF_SEC)
        assert scanner.sdr_unresponsive is True
        assert scanner._scan_count == 0

    def test_first_read_error_logs_advice_and_debug_traceback(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """First-failure advice and debug details accompany the injected callback."""
        scanner.set_focus_frequency(98_000_000.0)
        # The initial retune's discard succeeds before the main read fails.
        mock_device.read_samples.side_effect = [
            mock_device.read_samples.return_value,
            RuntimeError("USB timeout"),
        ]

        def stop_after_error(_seconds: float) -> None:
            """Stop at the first failed main read's back-off."""
            scanner._running = False

        with caplog.at_level(logging.DEBUG, logger="core.pipeline.scanner"):
            with patch(
                "core.pipeline.scanner.time.sleep", side_effect=stop_after_error
            ) as mock_sleep:
                scanner._running = True
                scanner._scan_loop()

        records = [r for r in caplog.records if r.name == "core.pipeline.scanner"]
        errors = [r for r in records if r.levelno == logging.ERROR]
        assert len(errors) == 1
        assert "HackRF One" in errors[0].getMessage()
        assert "98.000 MHz" in errors[0].getMessage()
        assert "Check the USB cable" in errors[0].getMessage()
        assert "Mimir reconnects automatically" in errors[0].getMessage()
        assert "USB timeout" not in errors[0].getMessage()
        assert errors[0].exc_info is None
        details = [r for r in records if r.levelno == logging.DEBUG]
        assert len(details) == 1
        assert "USB timeout" in details[0].getMessage()
        assert details[0].exc_info is not None
        assert not any("Scan loop error" in r.getMessage() for r in records)
        mock_on_hw_error.assert_called_once()
        mock_sleep.assert_called_once_with(_SCAN_ERROR_BACKOFF_SEC)

    def test_repeated_read_errors_inside_reminder_window_are_quiet(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """Each failed read calls the callback; one outage logs advice once."""
        scanner.set_focus_frequency(98_000_000.0)
        mock_device.read_samples.side_effect = [
            mock_device.read_samples.return_value,
            *[RuntimeError("USB timeout") for _ in range(3)],
        ]
        clock = [1000.0]
        failures = 0

        def stop_after_errors(_seconds: float) -> None:
            """Advance within the reminder window and stop after three failures."""
            nonlocal failures
            failures += 1
            clock[0] += _SDR_OUTAGE_REMINDER_SEC / 4
            if failures == 3:
                scanner._running = False

        with caplog.at_level(logging.DEBUG, logger="core.pipeline.scanner"):
            with patch("time.monotonic", side_effect=lambda: clock[0]), patch(
                "core.pipeline.scanner.time.sleep", side_effect=stop_after_errors
            ) as mock_sleep:
                scanner._running = True
                scanner._scan_loop()

        records = [r for r in caplog.records if r.name == "core.pipeline.scanner"]
        assert [r.levelno for r in records] == [logging.ERROR, logging.DEBUG]
        assert mock_on_hw_error.call_count == 3
        assert mock_sleep.call_count == 3
        assert all(
            call.args == (_SCAN_ERROR_BACKOFF_SEC,)
            for call in mock_sleep.call_args_list
        )
        assert scanner._sdr_unresponsive is True
        assert scanner._sdr_unresponsive_last_log == 1000.0

    def test_read_outage_reminder_waits_for_interval_since_last_log(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """Reminders respect their interval while each failure calls the callback."""
        scanner.set_focus_frequency(98_000_000.0)
        mock_device.read_samples.side_effect = [
            mock_device.read_samples.return_value,
            *[RuntimeError("USB timeout") for _ in range(4)],
        ]
        clock = [1000.0]
        failures = 0

        def advance_clock_or_stop(_seconds: float) -> None:
            """Cross the reminder boundary once, then stop inside its new window."""
            nonlocal failures
            failures += 1
            if failures == 1:
                clock[0] += _SDR_OUTAGE_REMINDER_SEC - 1
            elif failures == 2:
                clock[0] += 1
            elif failures == 3:
                clock[0] += 1
            else:
                scanner._running = False

        with caplog.at_level(logging.DEBUG, logger="core.pipeline.scanner"):
            with patch("time.monotonic", side_effect=lambda: clock[0]), patch(
                "core.pipeline.scanner.time.sleep", side_effect=advance_clock_or_stop
            ):
                scanner._running = True
                scanner._scan_loop()

        records = [r for r in caplog.records if r.name == "core.pipeline.scanner"]
        assert [r.levelno for r in records] == [
            logging.ERROR, logging.DEBUG, logging.WARNING,
        ]
        assert records[-1].getMessage() == (
            "SDR still not responding at 98.000 MHz. Check the USB cable. "
            "Mimir reconnects automatically once the SDR is plugged back in."
        )
        assert records[-1].exc_info is None
        assert mock_on_hw_error.call_count == 4
        assert scanner._sdr_unresponsive_last_log == (
            1000.0 + _SDR_OUTAGE_REMINDER_SEC
        )

    def test_good_main_read_clears_outage_and_later_failure_logs_again(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """Outage state recovers; the callback counts failures across outages."""
        assert scanner.sdr_unresponsive is False
        scanner.set_focus_frequency(98_000_000.0)
        samples = mock_device.read_samples.return_value
        mock_device.read_samples.side_effect = [
            samples,  # Initial retune's discard read.
            RuntimeError("USB timeout"),
            samples,
            RuntimeError("USB timeout again"),
        ]
        clock = [1000.0]
        states: list[tuple[bool, float | None]] = []

        def stop_after_second_outage(_seconds: float) -> None:
            """Observe the public flag and log time after failure and recovery."""
            states.append((
                scanner.sdr_unresponsive, scanner._sdr_unresponsive_last_log
            ))
            clock[0] += 1
            if len(states) == 3:
                scanner._running = False

        with caplog.at_level(logging.DEBUG, logger="core.pipeline.scanner"):
            with patch("time.monotonic", side_effect=lambda: clock[0]), patch(
                "core.pipeline.scanner.time.sleep",
                side_effect=stop_after_second_outage,
            ) as mock_sleep:
                scanner._running = True
                scanner._scan_loop()

        records = [r for r in caplog.records if r.name == "core.pipeline.scanner"]
        assert [r.levelno for r in records] == [
            logging.ERROR, logging.DEBUG, logging.INFO,
            logging.ERROR, logging.DEBUG,
        ]
        assert records[2].getMessage() == "SDR responding again at 98.000 MHz"
        assert states == [(True, 1000.0), (False, None), (True, 1002.0)]
        assert scanner._scan_count == 1
        assert scanner._queue.qsize() == 1
        assert mock_device.read_samples.call_count == 4
        assert mock_on_hw_error.call_count == 2
        assert [call.args for call in mock_sleep.call_args_list] == [
            (_SCAN_ERROR_BACKOFF_SEC,),
            (scanner._config.dwell_time_sec,),
            (_SCAN_ERROR_BACKOFF_SEC,),
        ]

    def test_retune_error_logs_cycle_frequency_and_backs_off_once(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
        mock_on_hw_error: MagicMock,
    ) -> None:
        """A failed retune backs off without calling the main-read callback."""
        scanner.set_focus_frequency(98_000_000.0)
        mock_device.set_center_frequency.side_effect = RuntimeError(
            "Retune failed"
        )

        def stop_after_error(_seconds: float) -> None:
            """Stop the synchronous scan loop at its error back-off."""
            scanner._running = False

        with caplog.at_level(logging.ERROR, logger="core.pipeline.scanner"):
            with patch(
                "core.pipeline.scanner.time.sleep",
                side_effect=stop_after_error,
            ) as mock_sleep:
                scanner._running = True
                scanner._scan_loop()

        assert "Scan loop error at 98.000 MHz" in caplog.text
        mock_sleep.assert_called_once_with(_SCAN_ERROR_BACKOFF_SEC)
        mock_on_hw_error.assert_not_called()

    def test_ai_thread_classifies_queued_item(
        self,
        scanner: ScanRunner,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Wait for classification before checking its input fingerprint."""
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })

        t = threading.Thread(target=scanner._ai_loop, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._llm_call_count == 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        mock_classifier.classify.assert_called_once()
        call_args = mock_classifier.classify.call_args[0]
        assert call_args[0]["center_freq_hz"] == 98_000_000.0
        assert "chroma_distance" in call_args[0]
        assert call_args[0]["chroma_distance"] == 0.01

    def test_get_stats_returns_expected_keys(self, scanner):
        stats = scanner.get_stats()
        assert set(stats.keys()) == {
            "active_frequency_hz", "scan_count", "queue_depth", "last_backlog", "llm_call_count", "last_llm_ms"
        }

    def test_get_stats_includes_last_backlog_key(self, scanner):
        """
        Verify get_stats() always returns last_backlog key even before any
        AI loop cycles complete.
        """
        assert "last_backlog" in scanner.get_stats()
        assert scanner.get_stats()["last_backlog"] == 0

    def test_last_backlog_populated_after_ai_loop(
        self,
        scanner: ScanRunner,
    ) -> None:
        """
        Verify both backlog counters remain non-negative after classification.

        Wait for classification before checking the backlog counters.
        """
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._llm_call_count >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert scanner.get_stats()["last_backlog"] >= 0
        assert scanner._scan_count_since_llm >= 0

    def test_llm_call_count_zero_before_ai_loop(self, scanner):
        """
        Verify llm_call_count is 0 before any AI loop cycles run.
        """
        assert scanner.get_stats()["llm_call_count"] == 0

    def test_llm_call_count_increments_after_classify(
        self,
        scanner: ScanRunner,
    ) -> None:
        """
        Verify llm_call_count increments after the AI loop successfully classifies.

        Wait for the first counted classification before stopping the workers.
        """
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner.get_stats()["llm_call_count"] >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert scanner.get_stats()["llm_call_count"] >= 1

    def test_scan_count_increments_after_run(
        self,
        scanner: ScanRunner,
    ) -> None:
        """Wait for a completed scan before checking its count."""
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner.get_stats()["scan_count"] > 0)
        finally:
            scanner.stop()
            t.join(timeout=3)
        assert scanner.get_stats()["scan_count"] > 0

    def test_demo_frequency_report_updates_stats(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Demo stats start at zero and then reflect the reported centre."""
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            is_demo_device=True,
        )
        assert scanner.get_stats()["active_frequency_hz"] == 0.0

        scanner.report_demo_frequency(1_090_030_000.0)

        assert scanner.get_stats()["active_frequency_hz"] == 1_090_030_000.0

    def test_live_demo_frequency_reports_are_ignored_with_one_warning(
        self,
        scanner: ScanRunner,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Repeated demo reports preserve live stats and warn once per runner."""
        with caplog.at_level(logging.WARNING, logger="core.pipeline.scanner"):
            scanner.report_demo_frequency(1_090_030_000.0)
            scanner.report_demo_frequency(1_090_000_000.0)

        assert scanner.get_stats()["active_frequency_hz"] == 0.0
        records = [
            record for record in caplog.records
            if record.name == "core.pipeline.scanner"
            and record.levelno == logging.WARNING
        ]
        assert len(records) == 1
        assert records[0].getMessage() == (
            "Ignoring demo frequency report in live mode"
        )

    def test_active_freq_hz_set_after_run(
        self,
        scanner: ScanRunner,
        config: MimirConfig,
    ) -> None:
        """Wait until a configured frequency becomes active."""
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(
                lambda: scanner.get_stats()["active_frequency_hz"]
                in config.frequencies_hz
            )
        finally:
            scanner.stop()
            t.join(timeout=3)
        assert scanner.get_stats()["active_frequency_hz"] in config.frequencies_hz

    def test_queue_depth_is_non_negative(self, scanner):
        assert scanner.get_stats()["queue_depth"] >= 0

    def test_last_llm_ms_non_negative(self, scanner):
        assert scanner.get_stats()["last_llm_ms"] >= 0.0

    def test_last_llm_ms_populated_after_ai_loop(
        self,
        scanner: ScanRunner,
    ) -> None:
        """Wait for classification before checking the inference time."""
        scanner._broadcast_fn = lambda sr: None
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._llm_call_count >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)
        assert scanner.get_stats()["last_llm_ms"] >= 0.0

    def test_scan_loop_broadcasts_spectrum(
        self,
        scanner: ScanRunner,
        config: MimirConfig,
    ) -> None:
        """_broadcast_spectrum_fn must be called from _scan_loop, not _ai_loop.

        Wait for a spectrum broadcast before checking its shape and bounds.
        """
        emitted = []
        scanner._broadcast_spectrum_fn = lambda *args: emitted.append(args)
        scanner._running = True
        t = threading.Thread(target=scanner._scan_loop, daemon=True)
        t.start()
        try:
            wait_until(lambda: len(emitted) >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

        assert len(emitted) >= 1
        psd_db, center, freq_min, freq_max = emitted[0]
        assert center == config.frequencies_hz[0]
        # Bounds are derived from the actual PSD frequency axis, not hardcoded ±1 MHz
        assert freq_min < center
        assert freq_max > center
        assert freq_max - freq_min == pytest.approx(2_000_000, abs=2_000)
        assert len(psd_db) == 2048

    def test_emit_result_does_not_broadcast_spectrum(self, scanner):
        """_emit_result must NOT call _broadcast_spectrum_fn after decoupling."""
        scan_results = []
        spectrum_calls = []
        scanner._broadcast_fn = lambda sr: scan_results.append(sr)
        scanner._broadcast_spectrum_fn = lambda *args: spectrum_calls.append(args)

        scan_result = ScanResult(
            timestamp="2026-06-16T12:00:00",
            center_freq_hz=98_000_000.0,
            fingerprint={},
            classification=ClassificationResult(
                signal_type="fm_broadcast",
                confidence="high",
                confidence_score=0.95,
                novel=False,
                reasoning="Strong match",
                au_legal_status="legal_rx",
                frequency_band="fm_broadcast_band",
                raw_response='{}',
            ),
            psd_db=[-50.0] * 2048,
        )
        scanner._emit_result(scan_result)

        assert len(scan_results) == 1
        assert scan_results[0] is scan_result
        assert len(spectrum_calls) == 0

    def test_ai_loop_suppresses_rapid_offline_emits(
        self,
        scanner: ScanRunner,
        mock_classifier: MagicMock,
    ) -> None:
        """If an llm_offline result arrives within the 5-second emit window, it must
        not be emitted and _last_offline_emit must remain unchanged.

        Wait for classification, then join before checking suppression.
        """
        mock_classifier.classify.return_value = ClassificationResult(
            signal_type="llm_offline",
            confidence="low",
            confidence_score=0.0,
            novel=False,
            reasoning="LLM unreachable",
            au_legal_status="legal_rx",
            frequency_band="unknown",
            raw_response='{}',
        )
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })
        original_last_emit = time.time()
        scanner._last_offline_emit = original_last_emit

        with patch.object(scanner, "_emit_result") as mock_emit:
            t = threading.Thread(target=scanner._ai_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: scanner._llm_call_count == 1)
            finally:
                scanner.stop()
                t.join(timeout=3)

            mock_emit.assert_not_called()

        assert scanner._last_offline_emit == original_last_emit

    def test_ai_loop_emits_offline_after_interval(
        self,
        scanner: ScanRunner,
        mock_classifier: MagicMock,
    ) -> None:
        """If the 5-second emit window has expired, an llm_offline result must be
        emitted and _last_offline_emit updated to approximately now.

        Wait for the offline emission before checking its updated timestamp.
        """
        mock_classifier.classify.return_value = ClassificationResult(
            signal_type="llm_offline",
            confidence="low",
            confidence_score=0.0,
            novel=False,
            reasoning="LLM unreachable",
            au_legal_status="legal_rx",
            frequency_band="unknown",
            raw_response='{}',
        )
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })
        scanner._last_offline_emit = time.time() - 10.0

        with patch.object(scanner, "_emit_result") as mock_emit:
            t = threading.Thread(target=scanner._ai_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: mock_emit.call_count == 1)
            finally:
                scanner.stop()
                t.join(timeout=3)

            mock_emit.assert_called_once()

        assert scanner._last_offline_emit > time.time() - 2.0

    def test_ai_loop_normal_results_always_emitted(
        self,
        scanner: ScanRunner,
        mock_classifier: MagicMock,
    ) -> None:
        """The llm_offline rate-limit gate must never suppress normal
        classification results, even when the offline emit window is active.

        Wait for the normal emission before checking the call count.
        """
        mock_classifier.classify.return_value = ClassificationResult(
            signal_type="fm_broadcast",
            confidence="high",
            confidence_score=0.95,
            novel=False,
            reasoning="Strong match to FM broadcast",
            au_legal_status="legal_rx",
            frequency_band="fm_broadcast_band",
            raw_response='{}',
        )
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })
        scanner._last_offline_emit = time.time()

        with patch.object(scanner, "_emit_result") as mock_emit:
            t = threading.Thread(target=scanner._ai_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: mock_emit.call_count == 1)
            finally:
                scanner.stop()
                t.join(timeout=3)

            mock_emit.assert_called_once()

    def test_scan_loop_forwards_crop_half_width_hz(
        self,
        scanner: ScanRunner,
    ) -> None:
        """_scan_loop must read band['crop_half_width_hz'] from shared_state
        and forward it to fingerprint_spectrum() (Phase 30).

        Patches features.fingerprint_spectrum with a capturing side_effect,
        drives the scan loop for one cycle on the fm_broadcast band, and
        asserts the forwarded crop_half_width_hz matches the BAND_PROFILES
        value (112_500 for fm_broadcast).

        Wait for the expected crop width to reach fingerprint_spectrum().
        """
        import dashboard.shared_state as shared_state

        # Snapshot and set current_band to fm_broadcast explicitly
        with shared_state.current_band_lock:
            original_band = dict(shared_state.current_band)
            shared_state.current_band.clear()
            shared_state.current_band.update(shared_state.BAND_PROFILES["fm_broadcast"])

        captured = {}

        def capture_fn(psd_result, **kwargs):
            captured["crop_half_width_hz"] = kwargs.get("crop_half_width_hz")
            # Return a minimal valid fingerprint so embedder does not choke
            return {
                "center_freq_hz": 98_000_000,
                "peak_freq_hz": 98_000_000,
                "peak_power_db": -10.0,
                "noise_floor_db": -80.0,
                "snr_db": 70.0,
                "bandwidth_hz": 200_000,
                "occupied_bins": 200,
                "spectral_flatness": 0.5,
                "signal_threshold_db": 21.0,
                "snr_margin_db": 46.0,
                "peak_bin_power_db": -10.0,
            }

        try:
            with patch(
                "core.pipeline.scanner.features.fingerprint_spectrum",
                side_effect=capture_fn,
            ):
                scanner._running = True
                t = threading.Thread(target=scanner._scan_loop, daemon=True)
                t.start()
                try:
                    wait_until(
                        lambda: captured.get("crop_half_width_hz") == 112_500
                    )
                finally:
                    scanner.stop()
                    t.join(timeout=3)

            assert captured.get("crop_half_width_hz") == 112_500
        finally:
            with shared_state.current_band_lock:
                shared_state.current_band.clear()
                shared_state.current_band.update(original_band)


class TestScanLoopTraceKey:
    """_scan_loop must forward the band's fingerprint_trace_key to
    fingerprint_spectrum() (Phase 65, Finding B).

    ADS-B is a pulsed/bursty signal (~120 us squitters at ~1% duty
    cycle); fingerprinting the averaged trace loses ~9.6 dB of measured
    SNR, so the adsb band profile carries
    fingerprint_trace_key="psd_max_hold_db". Continuous-signal bands
    must keep the 'psd_db' default.
    """

    def _run_loop_and_capture_trace_key(
        self,
        scanner: ScanRunner,
        band_key: str,
        freq_hz: float,
    ) -> str | None:
        """Wait for the expected trace key on freq_hz with current_band set to
        BAND_PROFILES[band_key] and return the trace_key kwarg that was
        forwarded to fingerprint_spectrum()."""
        with shared_state.current_band_lock:
            original_band = dict(shared_state.current_band)
            shared_state.current_band.clear()
            shared_state.current_band.update(shared_state.BAND_PROFILES[band_key])

        captured = {}

        def capture_fn(psd_result, **kwargs):
            captured["trace_key"] = kwargs.get("trace_key")
            # Minimal valid fingerprint so the embedder does not choke.
            return {
                "center_freq_hz": freq_hz,
                "peak_freq_hz": freq_hz,
                "peak_power_db": -10.0,
                "noise_floor_db": -80.0,
                "snr_db": 70.0,
                "bandwidth_hz": 200_000,
                "occupied_bins": 200,
                "spectral_flatness": 0.5,
                "signal_threshold_db": 3.0,
                "snr_margin_db": 46.0,
                "peak_bin_power_db": -10.0,
            }

        try:
            scanner.set_focus_frequency(freq_hz)
            with patch(
                "core.pipeline.scanner.features.fingerprint_spectrum",
                side_effect=capture_fn,
            ):
                scanner._running = True
                t = threading.Thread(target=scanner._scan_loop, daemon=True)
                t.start()
                try:
                    wait_until(
                        lambda: captured.get("trace_key")
                        == shared_state.BAND_PROFILES[band_key].get(
                            "fingerprint_trace_key", "psd_db"
                        )
                    )
                finally:
                    scanner.stop()
                    t.join(timeout=3)
            return captured.get("trace_key")
        finally:
            with shared_state.current_band_lock:
                shared_state.current_band.clear()
                shared_state.current_band.update(original_band)

    def test_adsb_band_passes_psd_max_hold_trace_key(self, scanner):
        """On the adsb band the scan loop must fingerprint the max-hold
        trace, using the real BAND_PROFILES entry so the test tracks the
        configured value rather than a hardcoded string."""
        expected = shared_state.BAND_PROFILES["adsb"]["fingerprint_trace_key"]
        assert expected == "psd_max_hold_db"  # sanity: the key exists
        trace_key = self._run_loop_and_capture_trace_key(
            scanner, "adsb", 1_090_000_000.0
        )
        assert trace_key == expected

    def test_non_adsb_band_passes_default_psd_db_trace_key(self, scanner):
        """Bands without fingerprint_trace_key must keep the 'psd_db'
        default — no silent spread of max-hold to continuous-signal
        bands. fm_broadcast covers the HackRF path; ism covers a
        Pluto-supported band."""
        assert "fingerprint_trace_key" not in shared_state.BAND_PROFILES["fm_broadcast"]
        assert "fingerprint_trace_key" not in shared_state.BAND_PROFILES["ism"]
        assert self._run_loop_and_capture_trace_key(
            scanner, "fm_broadcast", 98_000_000.0
        ) == "psd_db"
        assert self._run_loop_and_capture_trace_key(
            scanner, "ism", 915_000_000.0
        ) == "psd_db"


class TestAiLoopNoiseGate:
    """Tests for the pre-LLM deterministic noise gate in _ai_loop (Phase 41).

    When is_noise_shaped() returns True for a fingerprint, the AI loop must
    emit a deterministic "noise" ScanResult and skip BOTH the ChromaDB query
    and the LLM call. When it returns False, the existing query+classify
    path must run unchanged.
    """

    @staticmethod
    def _noise_result() -> ClassificationResult:
        """The deterministic verdict the gate emits for noise-shaped scans."""
        return ClassificationResult(
            signal_type="noise",
            confidence="low",
            confidence_score=0.9,
            novel=False,
            reasoning="Deterministic noise gate: LLM classification skipped.",
            au_legal_status="legal_rx",
            frequency_band="unknown",
            raw_response="",
        )

    @staticmethod
    def _queue_noise_item(scanner):
        """Pre-fill the queue with a single noise-shaped scan item."""
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {
                "center_freq_hz": 98_000_000.0,
                "occupied_bins": 0,
                "spectral_flatness": 0.99,
            },
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })

    def _drive_ai_loop(self, scanner: ScanRunner) -> None:
        """Wait for the mocked emitter before stopping the AI loop."""
        t = threading.Thread(target=scanner._ai_loop, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._emit_result.call_count >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)

    def test_noise_shaped_skips_chroma_query(
        self, scanner, mock_store, mock_classifier
    ):
        """A noise-shaped fingerprint skips the ChromaDB query and the LLM
        call, but still emits a ScanResult with signal_type "noise"."""
        mock_classifier.is_noise_shaped.return_value = True
        mock_classifier.classify_noise_deterministic.return_value = (
            self._noise_result()
        )
        scanner._running = True
        self._queue_noise_item(scanner)

        with patch.object(scanner, "_emit_result") as mock_emit:
            self._drive_ai_loop(scanner)

            mock_store.query.assert_not_called()
            mock_classifier.classify.assert_not_called()
            mock_emit.assert_called_once()
            emitted = mock_emit.call_args[0][0]
            assert isinstance(emitted, ScanResult)
            assert emitted.classification.signal_type == "noise"

    def test_noise_shaped_does_not_increment_llm_call_count(
        self, scanner, mock_classifier
    ):
        """No LLM call was made, so _llm_call_count stays at 0."""
        mock_classifier.is_noise_shaped.return_value = True
        mock_classifier.classify_noise_deterministic.return_value = (
            self._noise_result()
        )
        scanner._running = True
        self._queue_noise_item(scanner)

        with patch.object(scanner, "_emit_result"):
            self._drive_ai_loop(scanner)

        assert scanner._llm_call_count == 0

    def test_noise_shaped_emits_chroma_distance_none(
        self, scanner, mock_classifier
    ):
        """chroma_distance must be None (no query ran), not 0.0 — an honest
        null, not a fake perfect match."""
        mock_classifier.is_noise_shaped.return_value = True
        mock_classifier.classify_noise_deterministic.return_value = (
            self._noise_result()
        )
        scanner._running = True
        self._queue_noise_item(scanner)

        with patch.object(scanner, "_emit_result") as mock_emit:
            self._drive_ai_loop(scanner)

            mock_emit.assert_called_once()
            emitted = mock_emit.call_args[0][0]
            assert emitted.fingerprint["chroma_distance"] is None

    def test_real_signal_path_unchanged(
        self, scanner, mock_store, mock_classifier
    ):
        """When is_noise_shaped returns False, the existing query+classify
        path runs unchanged."""
        mock_classifier.is_noise_shaped.return_value = False
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })

        with patch.object(scanner, "_emit_result") as mock_emit:
            self._drive_ai_loop(scanner)

            mock_store.query.assert_called_once()
            mock_classifier.classify.assert_called_once()
            mock_emit.assert_called_once()


class TestScanLoopDeviceGuard:
    """Tests for the unsupported-band guard in _scan_loop (Phase 37).

    The guard lets devices with a narrow tuning range (e.g. Pluto,
    325 MHz floor) skip focus frequencies they cannot physically receive,
    instead of tuning into noise. HackRF supports every band and bypasses
    the guard entirely. These tests use the REAL
    shared_state.band_supported_by_device — it is a pure function over
    module dicts, so the tests also prove the wiring is integrated
    correctly.
    """

    def _run_briefly(
        self,
        scanner: ScanRunner,
        predicate: Callable[[], bool],
        observation_sec: float = 0.0,
    ) -> None:
        """Wait for a scan or skip outcome, then stop and join the workers.

        Negative device-call and repeated-warning checks retain their original
        bounded observation windows after the first skip has been confirmed.
        """
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(predicate)
            if observation_sec:
                # Keep the window to detect forbidden calls or repeat warnings.
                threading.Event().wait(observation_sec)
        finally:
            scanner.stop()
            t.join(timeout=3)

    def test_scan_loop_hackrf_default_skips_guard(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Default device_driver="hackrf" tunes and reads as before — the
        guard adds no behavioural change on the HackRF path.

        Wait for five completed scan cycles before checking device calls.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config)
        self._run_briefly(scanner, lambda: scanner._scan_count >= 5)
        mock_device.set_center_frequency.assert_called_with(98_000_000.0)
        mock_device.read_samples.assert_called()

    def test_scan_loop_plutosdr_skips_unsupported_band(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Pluto focused on 98 MHz (below its 325 MHz floor) must never
        tune or read samples.

        Confirm a skip, then keep a bounded window to detect forbidden calls.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config,
                             device_driver="plutosdr")
        self._run_briefly(
            scanner,
            lambda: scanner._last_unsupported_log_hz == scanner._focus_freq_hz,
            observation_sec=0.3,
        )
        mock_device.set_center_frequency.assert_not_called()
        mock_device.read_samples.assert_not_called()

    def test_scan_loop_plutosdr_tunes_supported_band(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Pluto focused on 1090 MHz (ADS-B, supported) tunes and reads.

        Wait for five completed scan cycles before checking device calls.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config,
                             device_driver="plutosdr")
        scanner.set_focus_frequency(1_090_000_000.0)
        self._run_briefly(scanner, lambda: scanner._scan_count >= 5)
        mock_device.set_center_frequency.assert_called_with(1_090_000_000.0)
        mock_device.read_samples.assert_called()

    def test_scan_loop_plutosdr_logs_once_per_focus_change(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Dwelling on an unsupported band logs the skip warning exactly
        once, not once per scan iteration.

        Confirm a skip, then keep the warning-suppression observation window.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config,
                             device_driver="plutosdr")
        with caplog.at_level(logging.WARNING, logger="core.pipeline.scanner"):
            self._run_briefly(
                scanner,
                lambda: scanner._last_unsupported_log_hz
                == scanner._focus_freq_hz,
                observation_sec=0.5,
            )
        skipping = [r for r in caplog.records if "Skipping" in r.getMessage()]
        assert len(skipping) == 1

    def test_scan_loop_plutosdr_resets_log_gate_on_supported_focus(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Leaving an unsupported band for a supported one resets the log
        gate, so returning to the unsupported band logs again.

        Wait for each skip, supported scan, and return warning in sequence.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config,
                             device_driver="plutosdr")
        with caplog.at_level(logging.WARNING, logger="core.pipeline.scanner"):
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            try:
                wait_until(
                    lambda: scanner._last_unsupported_log_hz == 98_000_000.0
                )
                scanner.set_focus_frequency(1_090_000_000.0)
                wait_until(
                    lambda: scanner._scan_count >= 1
                    and scanner._last_unsupported_log_hz is None
                )
                scanner.set_focus_frequency(98_000_000.0)
                wait_until(
                    lambda: sum(
                        "Skipping" in r.getMessage() for r in caplog.records
                    ) == 2
                )
            finally:
                scanner.stop()
                t.join(timeout=3)
        skipping = [r for r in caplog.records if "Skipping" in r.getMessage()]
        assert len(skipping) == 2

    def test_scan_loop_plutosdr_skips_out_of_range_freq(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """Pluto focused on 4 GHz — above its 3.8 GHz ceiling — must never
        tune or read samples, even though the nearest-band lookup resolves
        it to "adsb" (a Pluto-supported band). HIGH-01: the raw frequency
        range check is the authoritative gate, not the band lookup.

        Confirm a skip, then keep a bounded window to detect forbidden calls.
        """
        scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                             mock_classifier, config,
                             device_driver="plutosdr")
        scanner.set_focus_frequency(4_000_000_000.0)
        self._run_briefly(
            scanner,
            lambda: scanner._last_unsupported_log_hz == scanner._focus_freq_hz,
            observation_sec=0.3,
        )
        mock_device.set_center_frequency.assert_not_called()
        mock_device.read_samples.assert_not_called()


class TestScanLoopRetuneDiscard:
    """Tests for the Phase 44 discard read after a retune.

    The first read after a retune would return the PLL settling transient,
    so the scan loop performs a throwaway discard read immediately after
    set_center_frequency — inside the retune conditional, so it cannot
    fire when the frequency is unchanged.
    """

    def test_discard_read_immediately_follows_retune(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """T6: the first set_center_frequency must be followed directly by
        a read_samples (the discard), with nothing in between.

        Wait for a read before checking the ordered device calls.
        """
        manager = MagicMock()
        manager.attach_mock(mock_device.set_center_frequency, "set_center_frequency")
        manager.attach_mock(mock_device.read_samples, "read_samples")
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: mock_device.read_samples.call_count >= 1)
        finally:
            scanner.stop()
            t.join(timeout=3)
        calls = [c[0] for c in manager.mock_calls]
        # First retune must be immediately followed by a discard read
        assert "set_center_frequency" in calls, "set_center_frequency was never called"
        retune_idx = calls.index("set_center_frequency")
        # The very next call must be read_samples (the discard)
        assert calls[retune_idx + 1] == "read_samples", (
            f"Expected discard read_samples immediately after retune, "
            f"but got: {calls[retune_idx:retune_idx+3]}"
        )

    def test_no_discard_read_when_freq_unchanged(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """T7: across many steady-state cycles there is exactly ONE
        read_samples immediately preceded by set_center_frequency — the
        single discard after the single initial retune.

        Wait for three completed cycles before counting discard reads.
        """
        manager = MagicMock()
        manager.attach_mock(mock_device.set_center_frequency, "set_center_frequency")
        manager.attach_mock(mock_device.read_samples, "read_samples")
        t = threading.Thread(target=scanner.run, daemon=True)
        t.start()
        try:
            wait_until(lambda: scanner._scan_count >= 3)
        finally:
            scanner.stop()
            t.join(timeout=3)
        calls = [c[0] for c in manager.mock_calls]
        # Count the number of "read_samples immediately after set_center_frequency"
        retune_then_read = sum(
            1 for i in range(len(calls) - 1)
            if calls[i] == "set_center_frequency" and calls[i + 1] == "read_samples"
        )
        assert retune_then_read == 1, (
            f"Expected exactly 1 discard read (the one after the single retune), "
            f"but found {retune_then_read} read_samples calls preceded by set_center_frequency"
        )

    def test_discard_read_after_focus_change(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
    ) -> None:
        """T7b: each retune's discarded buffer never reaches PSD processing.

        Wait for reads before the focus change and processing after the retune.
        """
        import numpy as np
        from unittest.mock import DEFAULT

        from core.pipeline.fft import compute_psd

        read_indices: list[int] = []
        processed_indices: list[int] = []

        def distinct_samples(num_samples: int) -> np.ndarray:
            """Return a distinct complex64 buffer and record its read index."""
            index = len(read_indices) + 1
            read_indices.append(index)
            return np.full(num_samples, index, dtype=np.complex64)

        def record_processing(
            samples: np.ndarray, *args: object, **kwargs: object,
        ) -> object:
            """Record the buffer index, then defer to the wrapped real FFT."""
            processed_indices.append(int(samples[0].real))
            return DEFAULT

        mock_device.read_samples.side_effect = distinct_samples
        manager = MagicMock()
        manager.attach_mock(mock_device.set_center_frequency, "set_center_frequency")
        manager.attach_mock(mock_device.read_samples, "read_samples")
        with patch(
            "core.pipeline.scanner.compute_psd",
            wraps=compute_psd,
            side_effect=record_processing,
        ):
            t = threading.Thread(target=scanner.run, daemon=True)
            t.start()
            try:
                wait_until(lambda: mock_device.read_samples.call_count >= 2)
                scanner.set_focus_frequency(145_175_000.0)
                wait_until(lambda: mock_device.set_center_frequency.call_count >= 2)
                read_count = mock_device.read_samples.call_count
                wait_until(lambda: mock_device.read_samples.call_count >= read_count + 2)
                wait_until(
                    lambda: bool(processed_indices)
                    and processed_indices[-1] >= read_count + 2
                )
            finally:
                scanner.stop()
                t.join(timeout=3)
        calls = [c[0] for c in manager.mock_calls]
        retune_then_read = sum(
            1 for i in range(len(calls) - 1)
            if calls[i] == "set_center_frequency" and calls[i + 1] == "read_samples"
        )
        assert retune_then_read == 2
        assert mock_device.set_center_frequency.call_args_list == [
            ((98_000_000.0,), {}),
            ((145_175_000.0,), {}),
        ]
        # Map each tune to its first two reads using the ordered device log.
        reads_before_tune = 0
        for name in calls:
            if name == "set_center_frequency":
                discard_index = read_indices[reads_before_tune]
                next_index = read_indices[reads_before_tune + 1]
                assert discard_index not in processed_indices
                assert next_index in processed_indices
            elif name == "read_samples":
                reads_before_tune += 1


class TestDeviceDriverValidation:
    """ScanRunner.__init__ must reject unknown device_driver strings.

    Without validation, a typo (e.g. "rtlsdr") would reach the scan loop's
    guard, where band_supported_by_device() raises KeyError — caught by the
    broad except Exception, logged, and retried in a tight error loop.
    """

    def test_scan_runner_rejects_unknown_device_driver(
            self, config, mock_device, mock_embedder, mock_store,
            mock_classifier):
        with pytest.raises(ValueError, match="Unknown device driver 'rtlsdr'"):
            ScanRunner(mock_device, mock_embedder, mock_store,
                       mock_classifier, config,
                       device_driver="rtlsdr")

    def test_scan_runner_accepts_all_known_drivers(
            self, config, mock_device, mock_embedder, mock_store,
            mock_classifier):
        from core.device.profiles import DEVICE_PROFILES
        for driver in DEVICE_PROFILES:
            scanner = ScanRunner(mock_device, mock_embedder, mock_store,
                                 mock_classifier, config,
                                 device_driver=driver)
            assert scanner._device_driver == driver


class TestEmitResultThrottle:
    """Tests for the per-frequency unchanged-verdict throttle in
    _emit_result() (Phase 43).

    Three emit rules under test:
      a) First emit for a frequency always passes.
      b) A CHANGED signal_type at a frequency always emits immediately.
      c) An UNCHANGED verdict (same freq, same signal_type) is suppressed
         until unchanged_emit_interval_sec has elapsed.

    All tests patch time.monotonic — never time.sleep — to control the
    clock deterministically.
    """

    @staticmethod
    def _make_result(freq_hz, signal_type="fm_broadcast"):
        """Build a minimal ScanResult for a given frequency and verdict."""
        return ScanResult(
            timestamp="2026-07-25T12:00:00",
            center_freq_hz=freq_hz,
            fingerprint={},
            classification=ClassificationResult(
                signal_type=signal_type,
                confidence="high",
                confidence_score=0.95,
                novel=False,
                reasoning="test",
                au_legal_status="legal_rx",
                frequency_band="fm_broadcast_band",
                raw_response="{}",
            ),
            psd_db=None,
        )

    @staticmethod
    def _reset(scanner):
        """Fresh throttle state + observable broadcast mock per test."""
        scanner._last_emit_by_freq = {}
        scanner._broadcast_fn = MagicMock()
        return scanner

    def test_first_emit_for_freq_always_passes(self, scanner):
        scanner = self._reset(scanner)
        result = self._make_result(98_000_000.0)
        scanner._emit_result(result)
        scanner._broadcast_fn.assert_called_once_with(result)

    def test_identical_verdict_within_interval_suppressed(self, scanner, capsys):
        scanner = self._reset(scanner)
        interval = scanner._config.unchanged_emit_interval_sec
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            capsys.readouterr()  # drain the first emit's terminal output
            clock[0] += interval / 2  # still inside the interval
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
        scanner._broadcast_fn.assert_called_once()
        assert capsys.readouterr().out == ""

    def test_identical_verdict_after_interval_emits(self, scanner):
        scanner = self._reset(scanner)
        interval = scanner._config.unchanged_emit_interval_sec
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            clock[0] += interval  # interval fully elapsed
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
        assert scanner._broadcast_fn.call_count == 2

    def test_changed_signal_type_emits_immediately_within_window(self, scanner):
        scanner = self._reset(scanner)
        interval = scanner._config.unchanged_emit_interval_sec
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            scanner._emit_result(self._make_result(98_000_000.0, "noise"))
            clock[0] += interval / 100  # barely advanced — well inside window
            # Rule b: a changed verdict always wins over the interval gate.
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
        assert scanner._broadcast_fn.call_count == 2

    def test_per_frequency_independence(self, scanner):
        scanner = self._reset(scanner)
        interval = scanner._config.unchanged_emit_interval_sec
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            clock[0] += interval / 2
            # Second emit for freq A is suppressed (same verdict, in window)...
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            # ...but freq B's first emit must not be blocked by A's throttle.
            result_b = self._make_result(145_175_000.0, "aprs")
            scanner._emit_result(result_b)
        assert scanner._broadcast_fn.call_count == 2
        scanner._broadcast_fn.assert_called_with(result_b)

    def test_verdict_flapping_back_emits_on_each_change(self, scanner):
        scanner = self._reset(scanner)
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            # noise -> fm_broadcast -> noise at the same freq: every step is
            # a change relative to the previous emit, so all three must emit.
            scanner._emit_result(self._make_result(98_000_000.0, "noise"))
            clock[0] += 0.001
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            clock[0] += 0.001
            scanner._emit_result(self._make_result(98_000_000.0, "noise"))
        assert scanner._broadcast_fn.call_count == 3

    def test_suppressed_emit_does_not_print_to_terminal(self, scanner, capsys):
        scanner = self._reset(scanner)
        interval = scanner._config.unchanged_emit_interval_sec
        clock = [1000.0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            first_out = capsys.readouterr().out
            assert first_out != ""  # sanity: the first emit does print
            clock[0] += interval / 2
            scanner._emit_result(self._make_result(98_000_000.0, "fm_broadcast"))
            assert capsys.readouterr().out == ""


class TestShouldFireTrigger:
    """Check bandwidth rising edges, re-arming and invalid-input guards."""

    def test_prev_none_never_fires(self) -> None:
        """The first cycle has no baseline from which to detect an edge."""
        assert _should_fire_trigger(None, 75_000.0, 50_000.0) is False

    def test_crossing_fires(self) -> None:
        """Bandwidth rising through the minimum fires once."""
        assert _should_fire_trigger(10_000.0, 75_000.0, 50_000.0) is True

    def test_exact_minimum_counts_as_fire(self) -> None:
        """Landing exactly on the minimum counts as an upward crossing."""
        assert _should_fire_trigger(49_999.0, 50_000.0, 50_000.0) is True

    @pytest.mark.parametrize("prev_value", [50_000.0, 75_000.0])
    def test_staying_above_does_not_fire(self, prev_value: float) -> None:
        """A baseline at or above the minimum suppresses repeated captures."""
        assert _should_fire_trigger(prev_value, 80_000.0, 50_000.0) is False

    def test_rearm_after_drop_below_minimum(self) -> None:
        """A drop below the minimum allows a later upward crossing to fire."""
        assert _should_fire_trigger(75_000.0, 10_000.0, 50_000.0) is False
        assert _should_fire_trigger(10_000.0, 60_000.0, 50_000.0) is True

    def test_current_none_never_fires(self) -> None:
        """A fingerprint without a bandwidth reading cannot fire."""
        assert _should_fire_trigger(10_000.0, None, 50_000.0) is False

    def test_minimum_none_never_fires(self) -> None:
        """A profile without trigger_min_bandwidth_hz cannot fire."""
        assert _should_fire_trigger(10_000.0, 75_000.0, None) is False

    @pytest.mark.parametrize("index", [0, 1, 2])
    @pytest.mark.parametrize("invalid", ["50000", True, False, [], {}])
    def test_non_number_never_fires(self, index: int, invalid: object) -> None:
        """Non-numeric inputs, including bools, cannot establish an edge."""
        values = [10_000.0, 75_000.0, 50_000.0]
        values[index] = invalid
        assert _should_fire_trigger(*values) is False

    def test_staying_below_does_not_fire(self) -> None:
        """Increasing bandwidth below the minimum does not fire."""
        assert _should_fire_trigger(10_000.0, 20_000.0, 50_000.0) is False

    def test_dropping_from_above_to_below_does_not_fire(self) -> None:
        """A falling edge cannot fire the trigger."""
        assert _should_fire_trigger(75_000.0, 10_000.0, 50_000.0) is False


class TestTriggerHoldoffActive:
    """Check the exclusive time boundary of the auto-capture hold-off."""

    def test_no_previous_fire_never_holds_off(self) -> None:
        """A band without a previous fire has no hold-off."""
        assert _trigger_holdoff_active(None, 100.0, 30.0) is False

    def test_inside_window_holds_off(self) -> None:
        """Elapsed time shorter than the hold-off suppresses another fire."""
        assert _trigger_holdoff_active(100.0, 129.999, 30.0) is True

    def test_exact_boundary_does_not_hold_off(self) -> None:
        """Exactly the hold-off duration elapsed permits another fire."""
        assert _trigger_holdoff_active(100.0, 130.0, 30.0) is False

    def test_after_window_does_not_hold_off(self) -> None:
        """Elapsed time longer than the hold-off permits another fire."""
        assert _trigger_holdoff_active(100.0, 131.0, 30.0) is False


class TestScanLoopCaptureTrigger:
    """Drive bandwidth crossings through the real scan loop with mocked I/O.

    Fingerprints hold snr_db constant while occupied bandwidth crosses the
    band's minimum. Trigger state and the active profile are isolated by
    the fixture; capture writes are mocked in every test.
    """

    @pytest.fixture(autouse=True)
    def reset_shared_state(self) -> Iterator[None]:
        """Isolate bandwidth baselines, armed flags and the active profile."""
        with shared_state.trigger_state_lock:
            saved_armed = dict(shared_state.trigger_armed)
            saved_values = dict(shared_state._trigger_last_value)
            shared_state.trigger_armed.clear()
            shared_state._trigger_last_value.clear()
        with shared_state.current_band_lock:
            saved_band = dict(shared_state.current_band)
            shared_state.current_band.clear()
            shared_state.current_band.update(
                shared_state.BAND_PROFILES["fm_broadcast"]
            )
        yield
        with shared_state.trigger_state_lock:
            shared_state.trigger_armed.clear()
            shared_state.trigger_armed.update(saved_armed)
            shared_state._trigger_last_value.clear()
            shared_state._trigger_last_value.update(saved_values)
        with shared_state.current_band_lock:
            shared_state.current_band.clear()
            shared_state.current_band.update(saved_band)

    @staticmethod
    def _fingerprint(
        bandwidth_hz: float,
        snr_db: float = 25.0,
        freq_hz: float = 98_000_000,
    ) -> dict:
        """Return controlled bandwidth, fixed SNR and a capture threshold."""
        return {
            "center_freq_hz": freq_hz,
            "peak_freq_hz": freq_hz,
            "peak_power_db": -10.0,
            "noise_floor_db": -80.0,
            "snr_db": snr_db,
            "bandwidth_hz": bandwidth_hz,
            "occupied_bins": int(bandwidth_hz / 1000),
            "spectral_flatness": 0.5,
            "signal_threshold_db": 12.25,
        }

    def _drive_scan_loop(
        self,
        scanner: ScanRunner,
        low_bandwidth_hz: float = 10_000.0,
        high_bandwidth_hz: float = 75_000.0,
        snr_db: float = 25.0,
    ) -> None:
        """Complete three cycles with one bandwidth rise and constant SNR.

        Defaults cross the provisional FM minimum of 50,000 Hz. Later
        cycles stay high so repeated captures would expose a broken edge.
        """
        start_count = scanner._scan_count
        with shared_state.current_band_lock:
            freq_hz = shared_state.current_band["center_freq_hz"]
        low = self._fingerprint(low_bandwidth_hz, snr_db, freq_hz)
        high = self._fingerprint(high_bandwidth_hz, snr_db, freq_hz)
        calls = {"n": 0}

        def fake_fingerprint(psd: dict, **kwargs: object) -> dict:
            """Return one low bandwidth followed by sustained high readings."""
            calls["n"] += 1
            return low if calls["n"] == 1 else high

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fake_fingerprint,
        ):
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: scanner._scan_count >= start_count + 3)
            finally:
                scanner.stop()
                t.join(timeout=3)
        assert calls["n"] >= 3, "scan loop did not complete enough cycles"

    def _drive_trigger_sequence(
        self,
        scanner: ScanRunner,
        bandwidths: tuple[float, ...],
        clock_values: tuple[float, ...],
        before_cycle: Callable[[int], None] | None = None,
    ) -> list[float | None]:
        """Run exact cycles with a trigger-only clock and collect each baseline."""
        assert len(bandwidths) == len(clock_values)
        cycle = 0
        baselines: list[float | None] = []
        start_count = scanner._scan_count

        def fake_fingerprint(psd: dict, **kwargs: object) -> dict:
            """Observe the previous baseline and supply the next bandwidth."""
            nonlocal cycle
            if cycle:
                baselines.append(
                    shared_state.get_last_trigger_value("fm_broadcast")
                )
            if before_cycle is not None:
                before_cycle(cycle)
            fingerprint = self._fingerprint(bandwidths[cycle])
            cycle += 1
            scanner._running = cycle < len(bandwidths)
            return fingerprint

        def trigger_clock() -> float:
            """Return this cycle's time without changing other monotonic clocks."""
            return clock_values[cycle - 1]

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fake_fingerprint,
        ), patch(
            "core.pipeline.scanner._trigger_clock",
            side_effect=trigger_clock,
        ):
            scanner._running = True
            try:
                scanner._scan_loop()
            finally:
                scanner.stop()
        baselines.append(shared_state.get_last_trigger_value("fm_broadcast"))
        assert scanner._scan_count == start_count + len(bandwidths)
        return baselines

    def test_second_rise_inside_holdoff_does_not_save(
        self, scanner: ScanRunner, caplog: pytest.LogCaptureFixture,
    ) -> None:
        """A second rise inside 30 s saves once and logs suppression at debug."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            with caplog.at_level(logging.DEBUG, logger="core.pipeline.scanner"):
                self._drive_trigger_sequence(
                    scanner,
                    (10_000.0, 75_000.0, 10_000.0, 75_000.0),
                    (100.0, 101.0, 102.0, 103.0),
                )
        mock_save.assert_called_once()
        held_off = [
            record for record in caplog.records
            if "Auto-capture trigger held off" in record.getMessage()
        ]
        assert len(held_off) == 1
        assert held_off[0].levelno == logging.DEBUG
        assert "band=fm_broadcast" in held_off[0].getMessage()
        assert "bandwidth_hz=75000.0" in held_off[0].getMessage()
        assert "seconds_left=28.0" in held_off[0].getMessage()

    @pytest.mark.parametrize("second_fire_time", [131.0, 132.0])
    def test_second_rise_when_holdoff_elapsed_saves(
        self, scanner: ScanRunner, second_fire_time: float,
    ) -> None:
        """A new rise at or after the 30 s boundary produces a second save."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_trigger_sequence(
                scanner,
                (10_000.0, 75_000.0, 10_000.0, 75_000.0),
                (100.0, 101.0, 102.0, second_fire_time),
            )
        assert mock_save.call_count == 2

    @pytest.mark.parametrize("rearm_between_cycles", [False, True])
    def test_rearming_clears_holdoff(
        self, scanner: ScanRunner, rearm_between_cycles: bool,
    ) -> None:
        """Re-arming clears hold-off even when no scan cycle sees the disarm."""
        shared_state.set_trigger_armed("fm_broadcast", True)

        def change_arming(cycle: int) -> None:
            """Disarm after the first fire and re-arm before the next rise."""
            if cycle == 2:
                shared_state.set_trigger_armed("fm_broadcast", False)
                if rearm_between_cycles:
                    shared_state.set_trigger_armed("fm_broadcast", True)
            elif cycle == 3 and not rearm_between_cycles:
                shared_state.set_trigger_armed("fm_broadcast", True)

        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_trigger_sequence(
                scanner,
                (10_000.0, 75_000.0, 10_000.0, 10_000.0, 75_000.0),
                (100.0, 101.0, 102.0, 103.0, 104.0),
                before_cycle=change_arming,
            )
        assert mock_save.call_count == 2

    def test_holdoff_keeps_baseline_current_each_cycle(
        self, scanner: ScanRunner,
    ) -> None:
        """Suppressed rises still update the baseline on every scan cycle."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        bandwidths = (10_000.0, 75_000.0, 10_000.0, 75_000.0, 80_000.0)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            baselines = self._drive_trigger_sequence(
                scanner, bandwidths, (100.0, 101.0, 102.0, 103.0, 132.0),
            )
        assert baselines == list(bandwidths)
        # Expiry alone cannot fire while bandwidth stays above the minimum.
        mock_save.assert_called_once()

    def test_save_failure_still_starts_holdoff(
        self, scanner: ScanRunner,
    ) -> None:
        """A failed save holds off the next rise while scan cycles continue."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch(
            "core.pipeline.scanner.save_capture",
            side_effect=OSError("disk full"),
        ) as mock_save:
            self._drive_trigger_sequence(
                scanner,
                (10_000.0, 75_000.0, 10_000.0, 75_000.0),
                (100.0, 101.0, 102.0, 103.0),
            )
        mock_save.assert_called_once()

    def test_trigger_passes_receiver_settings(
        self, receiver_scanner: tuple[ScanRunner, dict | None],
    ) -> None:
        """Auto-capture saves the cycle threshold or omits demo settings."""
        runner, expected = receiver_scanner
        # FM is below Pluto's range; use a supported band for both receivers.
        runner.set_focus_frequency(915_000_000)
        with shared_state.current_band_lock:
            shared_state.current_band.clear()
            shared_state.current_band.update(shared_state.BAND_PROFILES["ism"])
        shared_state.set_trigger_armed("ism", True)
        with patch("core.pipeline.scanner.save_capture") as save:
            self._drive_scan_loop(runner, low_bandwidth_hz=0.0)
        save.assert_called_once()
        assert save.call_args.kwargs["receiver_settings"] == expected

    def test_armed_band_saves_once_on_bandwidth_crossing(
        self, scanner: ScanRunner,
    ) -> None:
        """A 10,000 to 75,000 Hz rise fires once while SNR stays at 25 dB."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_scan_loop(scanner)
        assert mock_save.call_count == 1
        args, kwargs = mock_save.call_args
        # Raw samples passed positionally; everything else by keyword.
        assert len(args) == 1
        assert kwargs["freq_hz"] == 98_000_000.0
        assert kwargs["sample_rate_hz"] == 2_000_000
        assert kwargs["device"] == "hackrf"
        assert kwargs["fingerprint"]["bandwidth_hz"] == 75_000.0
        assert kwargs["fingerprint"]["snr_db"] == 25.0
        # Occupied bandwidth is fingerprint metadata, not a declared RF filter.
        assert "bandwidth_hz" not in kwargs

    def test_unarmed_band_never_saves(self, scanner: ScanRunner) -> None:
        """A bandwidth crossing cannot save when the trigger is disarmed."""
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_scan_loop(scanner)
        mock_save.assert_not_called()
        assert shared_state.get_last_trigger_value("fm_broadcast") is None

    def test_other_armed_band_does_not_fire_for_this_freq(
        self, scanner: ScanRunner,
    ) -> None:
        """Arming ADS-B cannot fire the FM trigger; arming is per band."""
        shared_state.set_trigger_armed("adsb", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_scan_loop(scanner)
        mock_save.assert_not_called()

    def test_high_snr_narrow_pluto_artefact_never_fires(
        self,
        config: MimirConfig,
        mock_device: MagicMock,
        mock_embedder: MagicMock,
        mock_store: MagicMock,
        mock_classifier: MagicMock,
    ) -> None:
        """A narrow Pluto ADS-B artefact cannot fire despite its high SNR."""
        scanner = ScanRunner(
            mock_device, mock_embedder, mock_store, mock_classifier, config,
            device_driver="plutosdr",
        )
        scanner.set_focus_frequency(1_090_000_000)
        with shared_state.current_band_lock:
            shared_state.current_band.clear()
            shared_state.current_band.update(
                shared_state.resolve_band_profile("adsb", "plutosdr")
            )
        shared_state.set_trigger_armed("adsb", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            self._drive_scan_loop(
                scanner, low_bandwidth_hz=0.0, high_bandwidth_hz=4_883.0,
                snr_db=21.0,
            )
        mock_save.assert_not_called()
        assert shared_state.get_last_trigger_value("adsb") == 4_883.0

    def test_save_failure_does_not_kill_scan_loop(
        self, scanner: ScanRunner,
    ) -> None:
        """A bandwidth-triggered save failure cannot stop later scan cycles."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch(
            "core.pipeline.scanner.save_capture",
            side_effect=OSError("disk full"),
        ) as mock_save:
            self._drive_scan_loop(scanner)
        assert mock_save.call_count == 1
        assert scanner._scan_count >= 3

    def test_last_value_recorded_each_cycle(self, scanner: ScanRunner) -> None:
        """The latest occupied bandwidth becomes the next cycle's baseline."""
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch("core.pipeline.scanner.save_capture"):
            self._drive_scan_loop(scanner)
        assert shared_state.get_last_trigger_value("fm_broadcast") == 75_000.0

    def test_missing_signal_threshold_keeps_fingerprint_fallback(
        self, scanner: ScanRunner,
    ) -> None:
        """EDGE-03 keeps its fingerprint fallback independently of the trigger.

        Missing signal_threshold_db uses features.SIGNAL_THRESHOLD_DB for
        fingerprinting; the trigger still receives trigger_min_bandwidth_hz
        in Hz, without substituting the dB fallback for a bandwidth minimum.
        """
        with shared_state.current_band_lock:
            shared_state.current_band.pop("signal_threshold_db")
            minimum = shared_state.current_band["trigger_min_bandwidth_hz"]
        shared_state.set_trigger_armed("fm_broadcast", True)
        captured = {}

        def fake_fingerprint(psd: dict, **kwargs: object) -> dict:
            """Observe the dB fallback while supplying a bandwidth reading."""
            captured["fingerprint_threshold"] = kwargs["signal_threshold_db"]
            return self._fingerprint(10_000.0)

        def fake_should_fire(
            prev_value: float | None,
            current_value: float | None,
            minimum: float | None,
        ) -> bool:
            """Observe the independent trigger metric and minimum in Hz."""
            captured["trigger_value"] = current_value
            captured["trigger_minimum"] = minimum
            return False

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fake_fingerprint,
        ), patch(
            "core.pipeline.scanner._should_fire_trigger",
            side_effect=fake_should_fire,
        ), patch("core.pipeline.scanner.save_capture"):
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: scanner._scan_count >= 3)
            finally:
                scanner.stop()
                t.join(timeout=3)

        assert captured["fingerprint_threshold"] == (
            features.SIGNAL_THRESHOLD_DB
        )
        assert captured["trigger_value"] == 10_000.0
        assert captured["trigger_minimum"] == minimum

    def test_missing_bandwidth_minimum_never_fires_and_warns_once(
        self, scanner: ScanRunner, caplog: pytest.LogCaptureFixture,
    ) -> None:
        """A missing minimum warns once and disables firing, preserving state.

        Several cycles cross the normal FM minimum with high SNR; a missing
        bandwidth minimum must not fall back to the dB detection threshold.
        """
        with shared_state.current_band_lock:
            shared_state.current_band.pop("trigger_min_bandwidth_hz")
        shared_state.set_trigger_armed("fm_broadcast", True)
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            with caplog.at_level(
                logging.WARNING, logger="core.pipeline.scanner",
            ):
                self._drive_scan_loop(scanner, low_bandwidth_hz=0.0)
        mock_save.assert_not_called()
        assert shared_state.get_last_trigger_value("fm_broadcast") == 75_000.0
        warnings = [
            record for record in caplog.records
            if "missing trigger_min_bandwidth_hz" in record.getMessage()
        ]
        assert len(warnings) == 1
        assert warnings[0].levelno == logging.WARNING
        assert "fm_broadcast" in warnings[0].getMessage()


class TestCaptureNow:
    """Tests for the manual capture cross-thread handoff (this build).

    capture_now() is called from the Flask request handler thread; the
    scan loop services the request on its next cycle using the samples
    it has already read (no second device open). These tests drive the
    real scan loop with a mocked device and a patched save_capture /
    fingerprint_spectrum, mirroring the TestScanLoopCaptureTrigger
    pattern above.

    The trigger state and current_band are module-level in
    dashboard.shared_state, so the autouse fixture snapshots and
    restores them around every test, and explicitly disarms every band
    so the Phase 63 auto-trigger can never add a stray save_capture
    call to the assertions.
    """

    @pytest.fixture(autouse=True)
    def reset_shared_state(self) -> Iterator[None]:
        """Isolate armed flags, bandwidth baselines and the active profile."""
        with shared_state.trigger_state_lock:
            saved_armed = dict(shared_state.trigger_armed)
            saved_values = dict(shared_state._trigger_last_value)
            shared_state.trigger_armed.clear()
            shared_state._trigger_last_value.clear()
        with shared_state.current_band_lock:
            saved_band = dict(shared_state.current_band)
            shared_state.current_band.clear()
            shared_state.current_band.update(
                shared_state.BAND_PROFILES["fm_broadcast"]
            )
        yield
        with shared_state.trigger_state_lock:
            shared_state.trigger_armed.clear()
            shared_state.trigger_armed.update(saved_armed)
            shared_state._trigger_last_value.clear()
            shared_state._trigger_last_value.update(saved_values)
        with shared_state.current_band_lock:
            shared_state.current_band.clear()
            shared_state.current_band.update(saved_band)

    @staticmethod
    def _fingerprint() -> dict:
        """Return saved measurements, the cycle threshold and internal fields.

        The seven measurement keys use the metadata allowlist. The threshold
        goes in receiver settings; is_burst is a top-level response sibling.
        Extra fields prove the result fingerprint stays filtered.
        """
        return {
            "center_freq_hz": 98_000_000,
            "peak_freq_hz": 98_100_000,
            "peak_power_db": -12.5,
            "noise_floor_db": -78.0,
            "snr_db": 65.5,
            "bandwidth_hz": 200_000,
            "occupied_bins": 205,
            "spectral_flatness": 0.42,
            "snr_margin_db": 44.5,
            "signal_threshold_db": 12.25,
            "is_burst": False,
        }

    def test_capture_passes_receiver_settings(
        self, receiver_scanner: tuple[ScanRunner, dict | None],
    ) -> None:
        """Capture Now saves its cycle threshold and omits demo provenance."""
        runner, expected = receiver_scanner
        runner.set_focus_frequency(915_000_000)
        runner._capture_request_event.set()

        def fingerprint(psd: dict, **kwargs: object) -> dict:
            """Complete exactly one mocked scan cycle before returning."""
            runner.stop()
            return self._fingerprint()

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fingerprint,
        ), patch("core.pipeline.scanner.save_capture") as save:
            runner._running = True
            runner._scan_loop()
        save.assert_called_once()
        assert save.call_args.kwargs["receiver_settings"] == expected
        assert runner._capture_result["status"] == "ok"

    def test_capture_now_timeout_when_loop_not_running(self, scanner):
        """With the scan loop stopped, capture_now must return a
        structured timeout promptly (not hang), must not call
        save_capture, and must clear the request flag so a late-starting
        cycle cannot service an abandoned request."""
        with patch("core.pipeline.scanner.save_capture") as mock_save:
            start = time.monotonic()
            result = scanner.capture_now(timeout_sec=0.05)
            elapsed = time.monotonic() - start
        assert result == {"status": "timeout"}
        assert elapsed < 1.0
        mock_save.assert_not_called()
        assert not scanner._capture_request_event.is_set()

    def test_capture_now_success_returns_expected_keys(self, scanner):
        """A serviced request returns status ok, the saved file path as a
        string, and a fingerprint filtered to exactly the seven
        _FINGERPRINT_METADATA_KEYS fields with the loop's values."""
        from core.pipeline.capture import _FINGERPRINT_METADATA_KEYS
        from pathlib import Path

        fingerprint = self._fingerprint()
        sentinel = Path("/tmp/sentinel.sigmf-meta")
        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            return_value=fingerprint,
        ), patch(
            "core.pipeline.scanner.save_capture", return_value=sentinel
        ) as mock_save:
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            result = scanner.capture_now(timeout_sec=2.0)
            scanner.stop()
            t.join(timeout=3)

        assert mock_save.call_count == 1
        assert result["status"] == "ok"
        assert result["file"] == str(sentinel)
        assert isinstance(result["file"], str)
        assert set(result["fingerprint"].keys()) == set(
            _FINGERPRINT_METADATA_KEYS
        )
        for key in _FINGERPRINT_METADATA_KEYS:
            assert result["fingerprint"][key] == fingerprint[key]
        # Phase 67: `is_burst` is a top-level sibling of `fingerprint`,
        # NOT inside the filtered sub-dict. _FINGERPRINT_METADATA_KEYS
        # deliberately excludes it so it is never persisted to SigMF.
        assert result["is_burst"] is False
        assert "is_burst" not in result["fingerprint"]

    def test_capture_now_error_surfaces_cause(self, scanner):
        """A save_capture failure (e.g. disk full) surfaces as
        status error with the exception message as cause, and the scan
        loop survives and keeps cycling."""
        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            return_value=self._fingerprint(),
        ), patch(
            "core.pipeline.scanner.save_capture",
            side_effect=OSError("disk full"),
        ) as mock_save:
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            result = scanner.capture_now(timeout_sec=2.0)
            scanner.stop()
            t.join(timeout=3)

        assert mock_save.call_count == 1
        assert result == {"status": "error", "cause": "disk full"}
        # The loop survived the failure and kept scanning.
        assert scanner._scan_count >= 1

    def test_scan_loop_services_manual_request_flag(self, scanner, mock_device):
        """Integration: setting the request event from the caller thread
        is serviced inside the scan loop with the in-flight samples,
        the focus frequency, the device driver key, and this cycle's
        fingerprint; the result slot carries the ok structure."""
        from pathlib import Path

        fingerprint = self._fingerprint()
        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            return_value=fingerprint,
        ), patch(
            "core.pipeline.scanner.save_capture",
            return_value=Path("/tmp/integration.sigmf-meta"),
        ) as mock_save:
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            scanner._capture_request_event.set()
            serviced = scanner._capture_result_event.wait(timeout=2.0)
            scanner.stop()
            t.join(timeout=3)

        assert serviced, "scan loop did not service the manual capture request"
        mock_save.assert_called_once()
        args, kwargs = mock_save.call_args
        # Raw in-flight samples passed positionally; the rest by keyword.
        assert len(args) == 1
        assert args[0] is mock_device.read_samples.return_value
        assert kwargs["freq_hz"] == 98_000_000.0
        assert kwargs["sample_rate_hz"] == 2_000_000
        assert kwargs["device"] == "hackrf"
        assert kwargs["fingerprint"] is fingerprint
        assert "bandwidth_hz" not in kwargs
        with scanner._capture_result_lock:
            result = scanner._capture_result
        assert result is not None
        assert result["status"] == "ok"
        assert result["file"] == "/tmp/integration.sigmf-meta"
        assert result["fingerprint"]["occupied_bins"] == 205
        # Phase 67: `is_burst` rides on top-level, separate from the
        # fingerprint sub-dict.
        assert result["is_burst"] is False
        assert "is_burst" not in result["fingerprint"]

    def test_capture_now_ok_response_is_burst_is_sibling_of_fingerprint(
        self, scanner
    ):
        """Phase 67 contract: when the fingerprint carries
        `is_burst=True`, the manual-capture ok response surfaces it as a
        top-level sibling of `fingerprint` (NOT inside the fingerprint
        sub-dict). The fingerprint sub-dict shape stays exactly the
        seven _FINGERPRINT_METADATA_KEYS fields, so the saved SigMF
        metadata is unaffected by the new top-level key.

        Uses a 5-bin / `is_burst=True` fingerprint — a deliberately
        narrow reading that the dashboard verdict would label as burst
        instead of narrow — so the test confirms the full thread: the
        scan loop reads the burst flag from fingerprint_spectrum(), the
        ok response carries it on top-level, and the filtered fingerprint
        sub-dict still has the original occupied_bins value.
        """
        from pathlib import Path

        fingerprint = self._fingerprint()
        fingerprint["occupied_bins"] = 5
        fingerprint["is_burst"] = True
        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            return_value=fingerprint,
        ), patch(
            "core.pipeline.scanner.save_capture",
            return_value=Path("/tmp/burst.sigmf-meta"),
        ) as mock_save:
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            result = scanner.capture_now(timeout_sec=2.0)
            scanner.stop()
            t.join(timeout=3)

        assert mock_save.call_count == 1
        assert result["status"] == "ok"
        # The burst flag rides on top-level.
        assert result["is_burst"] is True
        # It is NOT inside the fingerprint sub-dict — that key list is
        # the seven _FINGERPRINT_METADATA_KEYS, which deliberately
        # excludes detection-pipeline state.
        assert "is_burst" not in result["fingerprint"]
        # And the original occupied_bins value still rides through the
        # fingerprint sub-dict unchanged.
        assert result["fingerprint"]["occupied_bins"] == 5


class TestRecording:
    """Tests for the operator-controlled "Record" capture (Phase 68).

    start_recording() / stop_recording() are called from the Flask
    request handler thread; the scan loop appends each cycle's
    already-read samples to an in-memory accumulator while
    _recording is True, up to the memory cap. stop_recording()
    concatenates the retained buffer and writes ONE SigMF file via
    save_recording(), returning cap_reached for a capped recording.

    The trigger state and current_band are module-level in
    dashboard.shared_state, so the autouse fixture snapshots and
    restores them around every test, and explicitly disarms every band
    so the Phase 63 auto-trigger can never add a stray save_capture
    call to the assertions (the trigger-suppression test re-arms
    fm_broadcast explicitly).
    """

    @pytest.fixture(autouse=True)
    def reset_shared_state(self) -> Iterator[None]:
        """Isolate armed flags, bandwidth baselines and the active profile."""
        with shared_state.trigger_state_lock:
            saved_armed = dict(shared_state.trigger_armed)
            saved_values = dict(shared_state._trigger_last_value)
            shared_state.trigger_armed.clear()
            shared_state._trigger_last_value.clear()
        with shared_state.current_band_lock:
            saved_band = dict(shared_state.current_band)
            shared_state.current_band.clear()
            shared_state.current_band.update(
                shared_state.BAND_PROFILES["fm_broadcast"]
            )
        yield
        with shared_state.trigger_state_lock:
            shared_state.trigger_armed.clear()
            shared_state.trigger_armed.update(saved_armed)
            shared_state._trigger_last_value.clear()
            shared_state._trigger_last_value.update(saved_values)
        with shared_state.current_band_lock:
            shared_state.current_band.clear()
            shared_state.current_band.update(saved_band)

    @staticmethod
    def _fingerprint(snr_db: float = 10.0) -> dict:
        """Return measurements, the receiver threshold and internal fields.

        The recording block saves the seven allowlisted measurements per
        cycle and pins the first cycle's threshold in receiver settings.
        """
        return {
            "center_freq_hz": 98_000_000,
            "peak_freq_hz": 98_100_000,
            "peak_power_db": -12.5,
            "noise_floor_db": -78.0,
            "snr_db": snr_db,
            "bandwidth_hz": 200_000,
            "occupied_bins": 205,
            "spectral_flatness": 0.42,
            "snr_margin_db": 44.5,
            "signal_threshold_db": 12.25,
            "is_burst": False,
        }

    def test_recording_pins_first_cycle_receiver_settings(
        self, receiver_scanner: tuple[ScanRunner, dict | None],
    ) -> None:
        """Record pins its first threshold across focus changes, then resets."""
        runner, expected = receiver_scanner
        runner.set_focus_frequency(915_000_000)
        runner._record_signal_threshold_db = 99.0
        assert runner.start_recording() == {"status": "ok"}
        assert runner._record_signal_threshold_db is None
        thresholds = iter((12.25, 7.5))
        observed_frequencies = []

        def fingerprint(psd: dict, **kwargs: object) -> dict:
            """Change focus after cycle one and stop after cycle two."""
            observed_frequencies.append(runner._focus_freq_hz)
            result = self._fingerprint()
            result["signal_threshold_db"] = next(thresholds)
            if len(observed_frequencies) == 1:
                runner.set_focus_frequency(1_090_000_000)
            else:
                runner.stop()
            return result

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fingerprint,
        ), patch("core.pipeline.scanner.save_recording") as save:
            runner._running = True
            runner._scan_loop()
            result = runner.stop_recording()
        assert observed_frequencies == [915_000_000, 1_090_000_000]
        assert result["status"] == "ok"
        save.assert_called_once()
        assert save.call_args.kwargs["receiver_settings"] == expected
        assert len(save.call_args.kwargs["fingerprint_sequence"]) == 2
        assert runner._record_signal_threshold_db is None
        assert runner.start_recording() == {"status": "ok"}
        assert runner._record_signal_threshold_db is None
        assert runner.stop_recording()["status"] == "error"

    def test_recording_status_defaults_to_idle(self, scanner: ScanRunner) -> None:
        """An idle scanner reports empty recording state and no elapsed time."""
        assert scanner._record_started_monotonic is None
        assert scanner.get_recording_status() == {
            "recording": False,
            "elapsed_cycles": 0,
            "elapsed_sec": 0.0,
            "capped": False,
        }

    def test_recording_status_tracks_elapsed_time(
        self, scanner: ScanRunner,
    ) -> None:
        """Status uses monotonic elapsed time and reports retained cycles."""
        with patch("core.pipeline.scanner.time.monotonic", return_value=100.0):
            assert scanner.start_recording() == {"status": "ok"}
        scanner._record_fingerprints.append({"sample_start": 0})
        with patch("core.pipeline.scanner.time.monotonic", return_value=175.5):
            assert scanner.get_recording_status() == {
                "recording": True,
                "elapsed_cycles": 1,
                "elapsed_sec": 75.5,
                "capped": False,
            }

    def test_recording_status_clamps_elapsed_time(
        self, scanner: ScanRunner,
    ) -> None:
        """Status tolerates an earlier clock value or a reset start time."""
        with patch("core.pipeline.scanner.time.monotonic", return_value=100.0):
            scanner.start_recording()
        with patch("core.pipeline.scanner.time.monotonic", return_value=99.0):
            assert scanner.get_recording_status()["elapsed_sec"] == 0.0
        scanner._record_started_monotonic = None
        assert scanner.get_recording_status()["elapsed_sec"] == 0.0

    def test_recording_status_reflects_memory_cap(
        self, scanner: ScanRunner,
    ) -> None:
        """Hitting the memory cap keeps recording active and reports capped."""
        scanner.start_recording()
        scanner._record_capped = True
        status = scanner.get_recording_status()
        assert status["recording"] is True
        assert status["capped"] is True

    @pytest.mark.parametrize("save_fails", [False, True])
    def test_recording_status_resets_after_stop(
        self, scanner: ScanRunner, save_fails: bool,
    ) -> None:
        """Stopping resets status and its timestamp even when saving fails."""
        import numpy as np

        scanner.start_recording()
        scanner._record_buffer.append(np.zeros(8, dtype=np.complex64))
        scanner._record_fingerprints.append({"sample_start": 0})
        scanner._record_sample_offset = 8
        scanner._record_capped = True
        with patch("core.pipeline.scanner.save_recording") as save:
            save.return_value = "/tmp/recording.sigmf-meta"
            if save_fails:
                save.side_effect = OSError("disk full")
            result = scanner.stop_recording()
        assert result["status"] == ("error" if save_fails else "cap_reached")
        assert scanner._record_started_monotonic is None
        assert scanner.get_recording_status() == {
            "recording": False,
            "elapsed_cycles": 0,
            "elapsed_sec": 0.0,
            "capped": False,
        }

    def test_start_recording_resets_state_and_returns_ok(
        self, scanner: ScanRunner
    ) -> None:
        """start_recording() returns ok, sets _recording, resets the
        accumulator and cap flag, and pins the current focus frequency."""
        scanner._record_capped = True
        result = scanner.start_recording()
        assert result == {"status": "ok"}
        assert scanner._recording is True
        assert scanner._record_buffer == []
        assert scanner._record_fingerprints == []
        assert scanner._record_sample_offset == 0
        assert scanner._record_capped is False
        assert scanner._record_freq_hz == scanner._focus_freq_hz

    def test_start_recording_while_already_recording_returns_already_recording_without_reset(
        self, scanner
    ):
        """A second start_recording() while one is in progress returns
        already_recording and must NOT reset the in-progress accumulator —
        a silent reset would throw away samples the operator believes are
        still being captured."""
        import numpy as np

        assert scanner.start_recording() == {"status": "ok"}
        with scanner._record_lock:
            scanner._record_buffer.append(np.zeros(8, dtype=np.complex64))
            scanner._record_sample_offset = 8
        result = scanner.start_recording()
        assert result == {"status": "already_recording"}
        assert len(scanner._record_buffer) == 1
        assert scanner._record_sample_offset == 8

    def test_stop_recording_while_not_recording_returns_not_recording(
        self, scanner
    ):
        """stop_recording() with no recording in progress returns a
        structured not_recording status and touches nothing."""
        with patch("core.pipeline.scanner.save_recording") as mock_save:
            result = scanner.stop_recording()
        assert result == {"status": "not_recording"}
        mock_save.assert_not_called()

    def test_stop_recording_without_samples_returns_error_and_warns_once(
        self,
        scanner: ScanRunner,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Stopping before a scan cycle warns once and resets without saving."""
        with patch(
            "core.pipeline.scanner.save_recording"
        ) as mock_save, caplog.at_level(
            logging.WARNING, logger="core.pipeline.scanner"
        ):
            assert scanner.start_recording() == {"status": "ok"}
            result = scanner.stop_recording()

        assert result == {
            "status": "error",
            "cause": "No samples were recorded, so no file was saved.",
        }
        mock_save.assert_not_called()
        records = [
            record for record in caplog.records
            if record.name == "core.pipeline.scanner"
        ]
        assert len(records) == 1
        assert records[0].levelno == logging.WARNING
        assert records[0].exc_info is None
        assert scanner._recording is False
        assert scanner._record_buffer == []
        assert scanner._record_fingerprints == []
        assert scanner._record_sample_offset == 0
        assert scanner._record_capped is False

    def test_recording_accumulates_samples_and_fingerprints_across_cycles(
        self, scanner: ScanRunner, mock_device: MagicMock
    ) -> None:
        """Integration: with recording active, the scan loop appends each
        cycle's samples to the buffer and one per-cycle fingerprint entry;
        stop_recording() calls save_recording exactly ONCE with the
        concatenated samples and a sequence whose sample_start offsets are
        cumulative.

        The mocked device returns alternating 1024/2048-sample constant-
        filled arrays (fill value = read index), so the concatenation
        order is verifiable against the recorded chunk boundaries.

        Wait for two recorded fingerprints before stopping the recording.
        """
        import numpy as np
        from core.pipeline.capture import _FINGERPRINT_METADATA_KEYS

        lengths = (1024, 2048)
        counter = {"n": 0}

        def fake_read(num_samples):
            n = counter["n"]
            counter["n"] += 1
            return np.full(lengths[n % 2], complex(n, 0), dtype=np.complex64)

        mock_device.read_samples.side_effect = fake_read

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            return_value=self._fingerprint(),
        ), patch(
            "core.pipeline.scanner.save_recording"
        ) as mock_save_rec, patch(
            "core.pipeline.scanner.save_capture"
        ) as mock_save_cap:
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            try:
                assert scanner.start_recording() == {"status": "ok"}
                wait_until(lambda: len(scanner._record_fingerprints) >= 2)
                result = scanner.stop_recording()
            finally:
                scanner.stop()
                t.join(timeout=3)

        assert result["status"] == "ok"
        mock_save_rec.assert_called_once()
        # All bands are disarmed by the fixture, and a recording cycle
        # must never produce a one-shot save_capture() call.
        mock_save_cap.assert_not_called()

        args, kwargs = mock_save_rec.call_args
        samples = args[0]
        assert kwargs["freq_hz"] == 98_000_000.0
        assert kwargs["sample_rate_hz"] == 2_000_000
        assert kwargs["device"] == "hackrf"
        sequence = kwargs["fingerprint_sequence"]

        assert len(sequence) >= 2, "scan loop did not record enough cycles"
        # The saved sample count equals the sum of per-cycle counts.
        total = sum(entry["sample_count"] for entry in sequence)
        assert len(samples) == total
        assert result["cycle_count"] == len(sequence)
        assert result["duration_sec"] == pytest.approx(total / 2_000_000)

        expected_keys = set(_FINGERPRINT_METADATA_KEYS) | {
            "sample_start",
            "sample_count",
            "timestamp_sec",
        }
        offset = 0
        prev_read_index = None
        for entry in sequence:
            assert set(entry.keys()) == expected_keys
            # sample_start is the cumulative offset of this cycle.
            assert entry["sample_start"] == offset
            assert entry["timestamp_sec"] == pytest.approx(
                offset / 2_000_000
            )
            # The chunk at this offset really is the array the device
            # returned for that read: fill value = read index, and read
            # indices must be consecutive (concatenation order).
            read_index = int(samples[offset].real)
            assert entry["sample_count"] == lengths[read_index % 2]
            if prev_read_index is not None:
                assert read_index == prev_read_index + 1
            prev_read_index = read_index
            offset += entry["sample_count"]

    def test_recording_memory_cap_keeps_only_complete_cycles(
        self,
        scanner: ScanRunner,
        mock_device: MagicMock,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Keep cycles up to the cap, warn once, and save aligned metadata.

        The first two chunks exactly fill the cap. A larger third chunk
        trips it; later smaller chunks must also be discarded. The save
        is mocked so the scan thread and test never write capture files.
        """
        import numpy as np

        # The scan loop discards read zero after its initial retune.
        reads = {"n": -1}

        def fake_read(num_samples: int) -> np.ndarray:
            """Return identifiable chunks, including small post-cap cycles."""
            reads["n"] += 1
            n = reads["n"]
            length = 2048 if n <= 2 else (4097 if n == 3 else 2048)
            return np.full(length, complex(n, 0), dtype=np.complex64)

        def fake_fingerprint(psd: dict, **kwargs: object) -> dict:
            """Tag each fingerprint with its sample chunk's read index."""
            return self._fingerprint(float(reads["n"]))

        mock_device.read_samples.side_effect = fake_read
        with patch(
            "core.pipeline.scanner.RECORD_MAX_SAMPLES", 4096
        ), patch(
            "core.pipeline.scanner.time.sleep", return_value=None
        ), patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fake_fingerprint,
        ), patch(
            "core.pipeline.scanner.save_recording",
            return_value="/tmp/capped.sigmf-meta",
        ) as mock_save, caplog.at_level(
            logging.WARNING, logger="core.pipeline.scanner"
        ):
            assert scanner.start_recording() == {"status": "ok"}
            scanner._running = True
            t = threading.Thread(target=scanner._scan_loop, daemon=True)
            t.start()
            try:
                wait_until(lambda: scanner._scan_count >= 5)
                with scanner._record_lock:
                    assert scanner._recording is True
                    assert scanner._record_capped is True
                    assert len(scanner._record_buffer) == 2
                    assert len(scanner._record_fingerprints) == 2
                    assert scanner._record_sample_offset == 4096
                result = scanner.stop_recording()
            finally:
                scanner.stop()
                t.join(timeout=3)

        assert result == {
            "status": "cap_reached",
            "file": "/tmp/capped.sigmf-meta",
            "duration_sec": 4096 / 2_000_000,
            "cycle_count": 2,
        }
        mock_save.assert_called_once()
        samples = mock_save.call_args.args[0]
        np.testing.assert_array_equal(
            samples,
            np.concatenate([
                np.full(2048, 1, dtype=np.complex64),
                np.full(2048, 2, dtype=np.complex64),
            ]),
        )
        sequence = mock_save.call_args.kwargs["fingerprint_sequence"]
        assert [entry["sample_start"] for entry in sequence] == [0, 2048]
        assert [entry["sample_count"] for entry in sequence] == [2048, 2048]
        assert [entry["timestamp_sec"] for entry in sequence] == [
            0, 2048 / 2_000_000,
        ]
        assert [entry["snr_db"] for entry in sequence] == [1.0, 2.0]
        warnings = [
            record for record in caplog.records
            if "Recording memory cap reached" in record.getMessage()
        ]
        assert len(warnings) == 1
        assert "2147483648 bytes" in warnings[0].getMessage()
        assert "seconds recorded so far" in warnings[0].getMessage()
        assert "until RECORD is stopped" in warnings[0].getMessage()
        assert scanner._record_capped is False
        assert scanner._record_buffer == []
        assert scanner._record_fingerprints == []
        assert scanner._record_sample_offset == 0

    def test_trigger_suppressed_during_recording(
        self,
        scanner: ScanRunner,
    ) -> None:
        """Recording suppresses bandwidth captures while keeping the baseline.

        An initial rise occurs during recording. Stopping while bandwidth
        stays high must not fire; a later drop and rise fires exactly once.
        Constant SNR proves the trigger follows bandwidth throughout.
        """
        shared_state.set_trigger_armed("fm_broadcast", True)
        low = self._fingerprint(25.0)
        low["bandwidth_hz"] = 10_000.0
        high = self._fingerprint(25.0)
        high["bandwidth_hz"] = 75_000.0
        calls = {"n": 0}
        observed = {}

        def fake_fingerprint(psd: dict, **kwargs: object) -> dict:
            """Stop recording while high, then supply a new bandwidth rise."""
            calls["n"] += 1
            cycle = calls["n"]
            if cycle == 3:
                # The suppressed rise has already updated the baseline.
                observed["baseline_at_stop"] = (
                    shared_state.get_last_trigger_value("fm_broadcast")
                )
                observed["saves_during_recording"] = mock_save_cap.call_count
                observed["stop_result"] = scanner.stop_recording()
            if cycle == 4:
                # The first post-recording high cycle must not fire.
                observed["saves_after_stop"] = mock_save_cap.call_count
            if cycle >= 6:
                scanner._running = False
            return low if cycle in (1, 4) else high

        with patch(
            "core.pipeline.scanner.features.fingerprint_spectrum",
            side_effect=fake_fingerprint,
        ), patch(
            "core.pipeline.scanner.save_capture"
        ) as mock_save_cap, patch(
            "core.pipeline.scanner.save_recording"
        ) as mock_save_rec:
            assert scanner.start_recording() == {"status": "ok"}
            scanner._running = True
            try:
                scanner._scan_loop()
            finally:
                scanner.stop()

        assert observed["baseline_at_stop"] == 75_000.0
        assert observed["saves_during_recording"] == 0
        assert observed["stop_result"]["status"] == "ok"
        assert observed["saves_after_stop"] == 0
        mock_save_rec.assert_called_once()
        mock_save_cap.assert_called_once()
        assert mock_save_cap.call_args.kwargs["fingerprint"]["snr_db"] == 25.0
        assert (
            mock_save_cap.call_args.kwargs["fingerprint"]["bandwidth_hz"]
            == 75_000.0
        )

    def test_concurrent_stop_resets_state_even_on_save_failure(self, scanner):
        """A save_recording failure (e.g. disk full) surfaces as
        status error with the cause, and the accumulator state is still
        fully reset — a subsequent start_recording() begins clean rather
        than inheriting a stale half-recording."""
        import numpy as np

        assert scanner.start_recording() == {"status": "ok"}
        with scanner._record_lock:
            scanner._record_buffer.append(np.zeros(64, dtype=np.complex64))
            scanner._record_fingerprints.append({"sample_start": 0})
            scanner._record_sample_offset = 64
        with patch(
            "core.pipeline.scanner.save_recording",
            side_effect=OSError("disk full"),
        ):
            result = scanner.stop_recording()
        assert result == {"status": "error", "cause": "disk full"}
        assert scanner._recording is False
        assert scanner._record_buffer == []
        assert scanner._record_fingerprints == []
        assert scanner._record_sample_offset == 0
        # A subsequent recording begins clean.
        assert scanner.start_recording() == {"status": "ok"}


class TestStartAiOnly:
    """Tests for ScanRunner.start_ai_only() (Phase 76 demo mode).

    Demo mode runs the AI loop without the scan loop because the queue
    is fed by ``DemoProducer`` reading SigMF files. This method must
    start and join only the AI thread, and must leave ``_scan_thread``
    as ``None``.
    """

    def test_start_ai_only_runs_ai_thread_only(
        self,
        scanner: ScanRunner,
    ) -> None:
        """start_ai_only() starts the AI thread and joins until stop().

        Keep a short startup delay in the stopping helper.
        """
        scanner._running = True
        # Pre-fill the queue so the AI loop processes something and then
        # waits, giving us time to stop it cleanly.
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })

        def stop_after_delay() -> None:
            """Allow AI-only startup briefly, then stop it."""
            # Keep a short delay so start_ai_only() can start before stop().
            time.sleep(0.05)
            scanner.stop()

        t = threading.Thread(target=stop_after_delay, daemon=True)
        t.start()
        scanner.start_ai_only()
        t.join(timeout=3)

        assert scanner._ai_thread is not None
        assert not scanner._ai_thread.is_alive()
        assert scanner._scan_thread is None

    def test_start_ai_only_does_not_start_scan_thread(
        self,
        scanner: ScanRunner,
    ) -> None:
        """After start_ai_only() returns, no scan thread was ever created.

        Keep a short startup delay in the stopping helper.
        """
        scanner._running = True
        scanner._queue.put_nowait({
            "freq_hz": 98_000_000.0,
            "fingerprint": {"center_freq_hz": 98_000_000.0},
            "vector": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.3],
        })

        def stop_after_delay() -> None:
            """Allow AI-only startup briefly, then stop it."""
            # Keep a short delay so start_ai_only() can start before stop().
            time.sleep(0.05)
            scanner.stop()

        t = threading.Thread(target=stop_after_delay, daemon=True)
        t.start()
        scanner.start_ai_only()
        t.join(timeout=3)

        assert scanner._scan_thread is None

