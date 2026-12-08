"""
tests/core/test_factory.py
Mimir RF Scanner — Device Factory Tests

Legal: Receive-only. Radiocommunications Act 1992 (Cth).
       No transmission. Jurisdiction: AU/SA. Authority: ACMA.

Tests for core/device/factory.py (build_device).
Hardware is never touched: the factory returns UN-OPENED receiver
instances, and no test here calls open().
"""

import os
import sys
from unittest.mock import patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from core.device.factory import build_device, receiver_gain_settings
from core.device.hackrf_rx import HackRFReceiver
from core.device.pluto_rx import PlutoReceiver
from core.device.receiver_process import ReceiverProcess
from core.legal.compliance_guard import HardwareTransmitError


@pytest.mark.parametrize("driver", ["hackrf", "plutosdr"])
def test_receiver_gain_settings_match_factory(driver: str) -> None:
    """Describe configured gains without constructing or opening a receiver."""
    with patch("core.device.factory.HackRFReceiver") as hackrf, patch(
        "core.device.factory.PlutoReceiver", wraps=PlutoReceiver,
    ) as pluto:
        pluto.DEFAULT_GAIN_DB = PlutoReceiver.DEFAULT_GAIN_DB
        settings = receiver_gain_settings(
            driver, lna_gain_db=16, vga_gain_db=20, amp_enable=True,
        )
        hackrf.assert_not_called()
        pluto.assert_not_called()
    if driver == "hackrf":
        assert settings == {
            "lna_gain_db": 16.0, "vga_gain_db": 20.0, "amp_enable": True,
        }
        assert type(settings["lna_gain_db"]) is float
        assert type(settings["vga_gain_db"]) is float
        assert type(settings["amp_enable"]) is bool
    else:
        assert settings == {"gain_db": PlutoReceiver.DEFAULT_GAIN_DB}


def test_receiver_gain_settings_reject_unknown_driver() -> None:
    """Unknown receiver identities cannot acquire invented gain metadata."""
    with pytest.raises(ValueError, match="unknown"):
        receiver_gain_settings(
            "unknown", lna_gain_db=24.0, vga_gain_db=26.0, amp_enable=False,
        )


class TestBuildDevice:
    """Tests for build_device() driver routing and gain handling."""

    def test_hackrf_returns_hackrf_receiver_instance(self):
        """build_device("hackrf") returns an un-opened HackRFReceiver."""
        receiver = build_device("hackrf")
        assert isinstance(receiver, HackRFReceiver)
        assert receiver.is_open is False

    def test_hackrf_uses_config_gains(self):
        """HackRF split gains passed as keywords land on the instance."""
        receiver = build_device(
            "hackrf", lna_gain_db=16.0, vga_gain_db=20.0, amp_enable=True
        )
        assert receiver._lna_gain_db == 16.0
        assert receiver._vga_gain_db == 20.0
        assert receiver._amp_enable is True

    def test_plutosdr_returns_pluto_receiver_instance(self):
        """build_device("plutosdr") returns an un-opened PlutoReceiver."""
        receiver = build_device("plutosdr")
        assert isinstance(receiver, PlutoReceiver)
        assert receiver.gain_db == PlutoReceiver.DEFAULT_GAIN_DB
        assert receiver.is_open is False

    def test_plutosdr_uses_default_gain_regardless_of_kwargs(self):
        """HackRF LNA/VGA/amp kwargs must NOT be forwarded to Pluto.

        Pluto has a single combined gain stage; the HackRF split-gain
        vocabulary has no principled mapping onto it, so the factory
        always uses PlutoReceiver.DEFAULT_GAIN_DB instead.
        """
        receiver = build_device(
            "plutosdr", lna_gain_db=99.0, vga_gain_db=99.0, amp_enable=True
        )
        assert receiver.gain_db == PlutoReceiver.DEFAULT_GAIN_DB

    @pytest.mark.parametrize("helper_process", [False, True])
    def test_unknown_driver_raises_value_error(self, helper_process: bool) -> None:
        """Unknown drivers fail before constructing a direct receiver or proxy."""
        with pytest.raises(ValueError) as exc_info:
            build_device("rtlsdr", helper_process=helper_process)
        message = str(exc_info.value)
        assert "--device" in message
        assert "hackrf" in message
        assert "plutosdr" in message

    @pytest.mark.parametrize("driver", ["hackrf", "plutosdr"])
    def test_helper_process_returns_unopened_proxy(self, driver: str) -> None:
        """Helper routing preserves gain kwargs and starts no process."""
        with patch(
            "core.device.receiver_process.multiprocessing.get_context"
        ) as get_context:
            receiver = build_device(
                driver, lna_gain_db=16.0, vga_gain_db=20.0,
                amp_enable=True, helper_process=True,
            )
            try:
                assert isinstance(receiver, ReceiverProcess)
                assert not receiver.is_open
                assert receiver._process is None
                assert receiver._driver == driver
                assert receiver._gain_kwargs == {
                    "lna_gain_db": 16.0, "vga_gain_db": 20.0, "amp_enable": True,
                }
                get_context.assert_not_called()
            finally:
                receiver.close()

    def test_returns_unopened_instance(self):
        """Neither driver path opens hardware inside the factory."""
        assert build_device("hackrf").is_open is False
        assert build_device("plutosdr").is_open is False

    def test_plutosdr_constructed_blocks_transmit(self):
        """TX methods on the factory-built Pluto raise HardwareTransmitError."""
        receiver = build_device("plutosdr")
        with pytest.raises(HardwareTransmitError):
            receiver.transmit()
        with pytest.raises(HardwareTransmitError):
            receiver.writeStream()
        with pytest.raises(HardwareTransmitError):
            receiver.setupTxStream()

    def test_hackrf_constructed_blocks_transmit(self):
        """TX methods on the factory-built HackRF raise HardwareTransmitError."""
        receiver = build_device("hackrf")
        with pytest.raises(HardwareTransmitError):
            receiver.transmit()
        with pytest.raises(HardwareTransmitError):
            receiver.writeStream()
        with pytest.raises(HardwareTransmitError):
            receiver.setupTxStream()

    def test_factory_uses_keyword_only_args(self):
        """Gain arguments are keyword-only; positional passing raises TypeError."""
        with pytest.raises(TypeError):
            build_device("hackrf", 24.0, 26.0, False)
