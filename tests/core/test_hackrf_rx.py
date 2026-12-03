"""
tests/core/test_hackrf_rx.py
Mimir RF Scanner — HackRFReceiver RX stream tests

Tests for core/device/hackrf_rx.py
All tests use mocks — no hardware required.
"""

import os
import sys
from unittest.mock import MagicMock, call, patch

import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from core.device.hackrf_rx import HackRFReceiver
from tests.core.soapy_doubles import FakeSoapySDRKwargs


class TestHackRFReceiver:
    def test_read_samples_restarts_capture_on_overflow(
        self, caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Overflow logs the frequency and retries without resetting the stream."""
        receiver = HackRFReceiver()
        receiver._is_open = True
        receiver._center_freq_hz = 1_090_000_000.0
        mock_stream = MagicMock()
        receiver._stream = mock_stream
        mock_device = MagicMock()
        receiver._device = mock_device

        # A partial capture precedes overflow; retry must request the full buffer.
        good_result = MagicMock()
        good_result.ret = 131072
        overflow_result = MagicMock(ret=-4)
        mock_device.readStream.side_effect = [
            MagicMock(ret=16), overflow_result, good_result,
        ]

        samples = receiver.read_samples(131072)

        mock_device.deactivateStream.assert_not_called()
        mock_device.activateStream.assert_not_called()
        assert [call.args[2] for call in mock_device.readStream.call_args_list] == [
            131072, 131056, 131072,
        ]
        assert len(samples) == 131072
        assert "overflow at 1090.000 MHz" in caplog.text

    def test_read_samples_raises_after_second_overflow(self) -> None:
        """A repeated overflow raises with its code after exactly two reads."""
        receiver = HackRFReceiver()
        receiver._is_open = True
        receiver._center_freq_hz = 1_090_000_000.0
        receiver._stream = MagicMock()
        receiver._device = MagicMock()

        receiver._device.readStream.return_value = MagicMock(ret=-4)

        with pytest.raises(RuntimeError, match="SoapySDR error code -4"):
            receiver.read_samples(131072)
        assert receiver._device.readStream.call_count == 2
        receiver._device.deactivateStream.assert_not_called()
        receiver._device.activateStream.assert_not_called()

    def test_read_samples_timeout_raises_immediately(self) -> None:
        """Timeout -1 fails on the first read without touching the stream."""
        receiver = HackRFReceiver()
        receiver._is_open = True
        receiver._stream = MagicMock()
        receiver._device = MagicMock()
        receiver._device.readStream.return_value = MagicMock(ret=-1)

        with pytest.raises(RuntimeError, match="SoapySDR error code -1"):
            receiver.read_samples(131072)
        receiver._device.readStream.assert_called_once()
        receiver._device.deactivateStream.assert_not_called()
        receiver._device.activateStream.assert_not_called()


class TestHackRFReceiveDirection:
    """Validate and retain SoapySDR's receive direction using mocks only."""

    def test_open_uses_validated_receive_direction(self) -> None:
        """Every direction-taking open call uses the validated RX constant."""
        mock_soapy = MagicMock()
        mock_soapy.SOAPY_SDR_RX = 1
        mock_soapy.SOAPY_SDR_CF32 = "CF32"
        mock_device = mock_soapy.Device.return_value
        mock_soapy.Device.enumerate.return_value = [
            FakeSoapySDRKwargs({"driver": "hackrf", "serial": "0000"})
        ]
        sys.modules["SoapySDR"] = mock_soapy
        try:
            receiver = HackRFReceiver(retune_settle_sec=0.0)
            receiver.open()

            assert receiver._rx == mock_soapy.SOAPY_SDR_RX
            assert receiver.is_open
            mock_device.setSampleRate.assert_called_once_with(
                mock_soapy.SOAPY_SDR_RX, 0, receiver.sample_rate_hz,
            )
            mock_device.setFrequency.assert_called_once_with(
                mock_soapy.SOAPY_SDR_RX, 0, receiver.center_freq_hz,
            )
            assert mock_device.setGain.call_args_list == [
                call(mock_soapy.SOAPY_SDR_RX, 0, "LNA", receiver._lna_gain_db),
                call(mock_soapy.SOAPY_SDR_RX, 0, "VGA", receiver._vga_gain_db),
                call(mock_soapy.SOAPY_SDR_RX, 0, "AMP", 0.0),
            ]
            mock_device.setupStream.assert_called_once_with(
                mock_soapy.SOAPY_SDR_RX, mock_soapy.SOAPY_SDR_CF32,
            )
        finally:
            del sys.modules["SoapySDR"]

    @pytest.mark.parametrize("rx_direction", [0, 7])
    def test_open_rejects_unexpected_receive_direction(
        self, rx_direction: int,
    ) -> None:
        """A mismatched constant fails before device discovery or creation."""
        mock_soapy = MagicMock()
        mock_soapy.SOAPY_SDR_RX = rx_direction
        mock_soapy.SOAPY_SDR_CF32 = "CF32"
        mock_device = mock_soapy.Device.return_value
        sys.modules["SoapySDR"] = mock_soapy
        try:
            receiver = HackRFReceiver(retune_settle_sec=0.0)
            with pytest.raises(
                RuntimeError,
                match="receive constant .* does not match the expected receive",
            ) as exc_info:
                receiver.open()

            assert "the device will not be opened" in str(exc_info.value)
            mock_soapy.Device.enumerate.assert_not_called()
            mock_soapy.Device.assert_not_called()
            mock_device.setupStream.assert_not_called()
            mock_device.setSampleRate.assert_not_called()
            mock_device.setFrequency.assert_not_called()
            mock_device.setGain.assert_not_called()
            assert receiver._rx is None
            assert not receiver.is_open
        finally:
            del sys.modules["SoapySDR"]

    @pytest.mark.parametrize(
        ("setter", "value", "device_method", "expected_args"),
        [
            ("set_center_frequency", 98_000_000.0, "setFrequency",
             (0, 98_000_000.0)),
            ("set_sample_rate", 2_000_000.0, "setSampleRate",
             (0, 2_000_000.0)),
            ("set_gain", 26.0, "setGain", (0, "VGA", 26.0)),
            ("set_lna_gain", 24.0, "setGain", (0, "LNA", 24.0)),
        ],
    )
    def test_setters_use_stored_receive_direction(
        self,
        setter: str,
        value: float,
        device_method: str,
        expected_args: tuple[int | float | str, ...],
    ) -> None:
        """Each setter forwards _rx rather than the expected class constant."""
        receiver = HackRFReceiver(retune_settle_sec=0.0)
        receiver._is_open = True
        receiver._device = MagicMock()
        # A distinct integer proves forwarding to the mock, without hardware.
        receiver._rx = 7

        getattr(receiver, setter)(value)

        getattr(receiver._device, device_method).assert_called_once_with(
            receiver._rx, *expected_args,
        )

    def test_close_resets_receive_direction(self) -> None:
        """Closing an opened mock device clears its captured RX direction."""
        mock_soapy = MagicMock()
        mock_soapy.SOAPY_SDR_RX = 1
        mock_soapy.SOAPY_SDR_CF32 = "CF32"
        mock_device = mock_soapy.Device.return_value
        mock_soapy.Device.enumerate.return_value = [
            FakeSoapySDRKwargs({"driver": "hackrf", "serial": "0000"})
        ]
        sys.modules["SoapySDR"] = mock_soapy
        try:
            receiver = HackRFReceiver(retune_settle_sec=0.0)
            receiver.open()
            assert receiver._rx == mock_soapy.SOAPY_SDR_RX
            assert receiver.is_open
            stream = receiver._stream

            receiver.close()

            mock_device.deactivateStream.assert_called_once_with(stream)
            mock_device.closeStream.assert_called_once_with(stream)
            assert receiver._rx is None
            assert not receiver.is_open
        finally:
            del sys.modules["SoapySDR"]


class TestHackRFLifecycle:
    """Partial opens and cleanup failures release mocked RX resources."""

    @pytest.fixture
    def mock_soapy(self) -> MagicMock:
        """Provide a mocked SoapySDR module with a valid receive constant."""
        mock_soapy = MagicMock()
        mock_soapy.SOAPY_SDR_RX = 1
        mock_soapy.SOAPY_SDR_CF32 = "CF32"
        mock_soapy.Device.enumerate.return_value = [
            FakeSoapySDRKwargs({"driver": "hackrf", "serial": "0000"})
        ]
        return mock_soapy

    def test_interrupted_settle_can_be_closed(
        self, mock_soapy: MagicMock,
    ) -> None:
        """A settle interrupt propagates; caller cleanup frees the idle stream."""
        receiver = HackRFReceiver()
        mock_device = mock_soapy.Device.return_value
        stream = mock_device.setupStream.return_value
        with (
            patch.dict(sys.modules, {"SoapySDR": mock_soapy}),
            patch(
                "core.device.hackrf_rx.time.sleep", side_effect=KeyboardInterrupt,
            ),
        ):
            with pytest.raises(KeyboardInterrupt):
                receiver.open()

        assert receiver.is_open
        assert receiver._device is mock_device
        assert receiver._stream is stream
        assert receiver._rx == 1
        mock_device.activateStream.assert_not_called()

        receiver.close()

        mock_device.deactivateStream.assert_called_once_with(stream)
        mock_device.closeStream.assert_called_once_with(stream)
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    def test_context_manager_interrupted_settle_closes(
        self, mock_soapy: MagicMock,
    ) -> None:
        """Context entry releases the idle stream before propagating Ctrl+C."""
        receiver = HackRFReceiver()
        mock_device = mock_soapy.Device.return_value
        stream = mock_device.setupStream.return_value
        with (
            patch.dict(sys.modules, {"SoapySDR": mock_soapy}),
            patch(
                "core.device.hackrf_rx.time.sleep", side_effect=KeyboardInterrupt,
            ),
        ):
            with pytest.raises(KeyboardInterrupt):
                with receiver:
                    pass

        mock_device.activateStream.assert_not_called()
        mock_device.deactivateStream.assert_called_once_with(stream)
        mock_device.closeStream.assert_called_once_with(stream)
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    def test_context_manager_stream_setup_failure_closes(
        self, mock_soapy: MagicMock,
    ) -> None:
        """Context entry releases the device when stream setup fails."""
        receiver = HackRFReceiver()
        mock_device = mock_soapy.Device.return_value
        mock_device.setupStream.side_effect = RuntimeError("stream setup failed")
        with patch.dict(sys.modules, {"SoapySDR": mock_soapy}):
            with pytest.raises(RuntimeError, match="stream setup failed"):
                with receiver:
                    pass

        mock_device.activateStream.assert_not_called()
        mock_device.deactivateStream.assert_not_called()
        mock_device.closeStream.assert_not_called()
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    def test_context_manager_missing_device_stays_closed(
        self, mock_soapy: MagicMock,
    ) -> None:
        """Context entry propagates absent-device errors without construction."""
        receiver = HackRFReceiver()
        mock_soapy.Device.enumerate.return_value = []
        with patch.dict(sys.modules, {"SoapySDR": mock_soapy}):
            with pytest.raises(RuntimeError, match="No HackRF device found"):
                with receiver:
                    pass

        mock_soapy.Device.assert_not_called()
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    def test_context_manager_cleanup_failure_preserves_open_error(
        self, mock_soapy: MagicMock, caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Log cleanup failures while propagating the original open error."""
        receiver = HackRFReceiver()
        original_error = RuntimeError("stream setup failed")
        mock_soapy.Device.return_value.setupStream.side_effect = original_error
        with (
            patch.dict(sys.modules, {"SoapySDR": mock_soapy}),
            patch.object(
                receiver, "close", side_effect=RuntimeError("cleanup failed"),
            ) as mock_close,
        ):
            with pytest.raises(RuntimeError) as exc_info:
                with receiver:
                    pass

        assert exc_info.value is original_error
        mock_close.assert_called_once_with()
        assert "cleanup failed" in caplog.text

    def test_configuration_failure_can_be_closed(
        self, mock_soapy: MagicMock,
    ) -> None:
        """A configuration failure leaves a handle for stream-free cleanup."""
        receiver = HackRFReceiver()
        mock_device = mock_soapy.Device.return_value
        mock_device.setFrequency.side_effect = RuntimeError(
            "configuration failed"
        )
        with patch.dict(sys.modules, {"SoapySDR": mock_soapy}):
            with pytest.raises(RuntimeError, match="configuration failed"):
                receiver.open()

        assert receiver.is_open
        assert receiver._device is mock_device
        assert receiver._stream is None

        receiver.close()

        mock_device.setupStream.assert_not_called()
        mock_device.activateStream.assert_not_called()
        mock_device.deactivateStream.assert_not_called()
        mock_device.closeStream.assert_not_called()
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    @pytest.mark.parametrize("method", ["deactivateStream", "closeStream"])
    @pytest.mark.parametrize("error", [RuntimeError, OSError])
    def test_cleanup_failure_still_closes_and_resets_state(
        self, method: str, error: type[Exception],
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Log cleanup errors and attempt both steps before resetting state."""
        receiver = HackRFReceiver()
        mock_device = MagicMock()
        stream = MagicMock()
        receiver._device = mock_device
        receiver._stream = stream
        receiver._rx = 1
        receiver._is_open = True
        getattr(mock_device, method).side_effect = error("cleanup failed")

        receiver.close()

        assert mock_device.mock_calls == [
            call.deactivateStream(stream), call.closeStream(stream),
        ]
        assert "cleanup failed" in caplog.text
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open

    def test_close_without_resources_is_silent(self) -> None:
        """Closing a never-opened receiver keeps empty state and logs nothing."""
        receiver = HackRFReceiver()
        with patch("core.device.hackrf_rx.logger") as mock_logger:
            receiver.close()

        assert mock_logger.mock_calls == []
        assert receiver._stream is None
        assert receiver._device is None
        assert receiver._rx is None
        assert not receiver.is_open


class TestHackRFRetuneSettle:
    """Phase 44: the retune settle must run while the stream is STOPPED.

    The PLL settling transient must never be captured into the ring buffer,
    so time.sleep() must run between setFrequency and activateStream (in
    set_center_frequency) and between setupStream and activateStream (in
    open()). All tests pass retune_settle_sec=0.0 except the one test that
    verifies the default, so the suite does not burn real wall-clock time.
    """

    @staticmethod
    def _open_receiver(**kwargs):
        """A receiver wired as if open(), without touching SoapySDR."""
        receiver = HackRFReceiver(**kwargs)
        receiver._is_open = True
        receiver._center_freq_hz = 98_000_000.0
        receiver._stream = MagicMock()
        receiver._device = MagicMock()
        return receiver

    def test_set_center_frequency_settles_before_activate_stream(self):
        """T1: sleep must precede activateStream on a retune (ordering)."""
        receiver = self._open_receiver(retune_settle_sec=0.0)
        manager = MagicMock()
        manager.attach_mock(receiver._device.activateStream, "activateStream")
        with patch("core.device.hackrf_rx.time.sleep") as mock_sleep:
            manager.attach_mock(mock_sleep, "sleep")
            receiver.set_center_frequency(109_000_000.0)
        calls = [c[0] for c in manager.mock_calls]
        sleep_idx = calls.index("sleep")
        activate_idx = calls.index("activateStream")
        assert sleep_idx < activate_idx, (
            f"sleep must precede activateStream, "
            f"got sleep={sleep_idx}, activate={activate_idx}"
        )

    def test_set_center_frequency_sleeps_exactly_once(self):
        """T2: the settle sleep must not be duplicated in the method."""
        receiver = self._open_receiver(retune_settle_sec=0.0)
        with patch("core.device.hackrf_rx.time.sleep") as mock_sleep:
            receiver.set_center_frequency(109_000_000.0)
        assert mock_sleep.call_count == 1

    def test_open_settles_before_activate_stream(self):
        """T3: open() must sleep between setupStream and activateStream."""
        mock_soapy = MagicMock()
        mock_soapy.SOAPY_SDR_RX = 1
        mock_soapy.SOAPY_SDR_CF32 = "CF32"
        mock_device = MagicMock()
        mock_soapy.Device.return_value = mock_device
        mock_soapy.Device.enumerate.return_value = [
            FakeSoapySDRKwargs({"driver": "hackrf", "serial": "0000"})
        ]
        sys.modules["SoapySDR"] = mock_soapy
        try:
            receiver = HackRFReceiver(retune_settle_sec=0.0)
            manager = MagicMock()
            manager.attach_mock(mock_device.activateStream, "activateStream")
            with patch("core.device.hackrf_rx.time.sleep") as mock_sleep:
                manager.attach_mock(mock_sleep, "sleep")
                receiver.open()
            calls = [c[0] for c in manager.mock_calls]
            sleep_idx = calls.index("sleep")
            activate_idx = calls.index("activateStream")
            assert sleep_idx < activate_idx, (
                f"sleep must precede activateStream in open(), "
                f"got sleep={sleep_idx}, activate={activate_idx}"
            )
        finally:
            if "SoapySDR" in sys.modules:
                del sys.modules["SoapySDR"]

    def test_retune_settle_sec_defaults_to_quarter_second(self):
        """T4: the constructor default must be 0.25 (behaviour-neutral)."""
        receiver = HackRFReceiver()
        assert receiver._retune_settle_sec == 0.25

    def test_retune_settle_sec_is_honoured(self):
        """T5: a passed retune_settle_sec value is what time.sleep receives."""
        receiver = self._open_receiver(retune_settle_sec=0.0)
        with patch("core.device.hackrf_rx.time.sleep") as mock_sleep:
            receiver.set_center_frequency(109_000_000.0)
        mock_sleep.assert_called_once_with(0.0)
