"""
Tests for the diagnose fingerprints subcommand.

Guard tests that verify TARGETS stays in sync with BAND_PROFILES.
Importing the module is inert; execution uses mocked capture and processing.
"""

import argparse
import importlib
from unittest.mock import MagicMock, call, patch

import numpy as np
import pytest

from dashboard.shared_state import BAND_PROFILES
from tools.diagnose import fingerprints


LABEL_TO_KEY = {
    "FM_broadcast": "fm_broadcast",
    "Aviation_VHF": "aviation",
    "ACARS": "acars",
    "APRS": "aprs",
    "AIS": "ais",
    "ISM_LoRa": "ism",
    "ADS_B": "adsb",
}


@pytest.fixture
def targets() -> list[dict]:
    """Read configured targets directly from the inert fingerprints module."""
    return fingerprints.TARGETS


def test_targets_gains_match_band_profiles(targets: list[dict]) -> None:
    """Keep diagnose fingerprints gains aligned with dashboard band profiles."""
    for target in targets:
        if target["label"] == "noise_floor":
            continue
        profile = BAND_PROFILES[LABEL_TO_KEY[target["label"]]]
        assert (target["lna_gain_db"], target["vga_gain_db"]) == (profile["lna_gain_db"], profile["vga_gain_db"])


def test_noise_floor_intentionally_diverges(targets: list[dict]) -> None:
    """Retain the diagnostic noise-floor target's deliberate gain difference."""
    noise_floor = next(t for t in targets if t["label"] == "noise_floor")
    lna = noise_floor["lna_gain_db"]
    vga = noise_floor["vga_gain_db"]
    noise_profile = BAND_PROFILES["noise_floor"]
    assert (lna, vga) != (noise_profile["lna_gain_db"], noise_profile["vga_gain_db"])


def test_signal_thresholds_match_band_profiles(targets: list[dict]) -> None:
    """Keep configured thresholds and the noise-floor exception in diagnose."""
    for target in targets:
        if target["label"] == "noise_floor":
            assert target["signal_threshold_db"] == 10.0
            continue
        profile = BAND_PROFILES[LABEL_TO_KEY[target["label"]]]
        assert target["signal_threshold_db"] == profile["signal_threshold_db"]


def test_adsb_only_uses_max_hold(targets: list[dict]) -> None:
    """Use the max-hold trace only for diagnose fingerprints' ADS_B target."""
    for target in targets:
        if target["label"] == "ADS_B":
            assert target.get("trace_key") == "psd_max_hold_db"
        else:
            assert "trace_key" not in target


def test_import_does_not_capture(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reload fingerprints without invoking the mocked capture function."""
    # Remember the original binding so the reload's mock is undone at teardown.
    monkeypatch.setattr(fingerprints, "capture_iq", fingerprints.capture_iq)
    with patch(
        "core.pipeline.capture.capture_iq",
        side_effect=AssertionError("Import must not capture"),
    ) as capture:
        importlib.reload(fingerprints)
        capture.assert_not_called()


def test_run_captures_each_target_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward each target's gains, threshold and trace through mocked stages."""
    samples = np.zeros(8, dtype=np.complex64)
    capture = MagicMock(return_value=samples)
    psd = {"psd_db": np.zeros(8)}
    compute_psd = MagicMock(return_value=psd)
    fingerprint = MagicMock(return_value={"bandwidth_hz": 0})
    monkeypatch.setattr(fingerprints, "capture_iq", capture)
    monkeypatch.setattr(fingerprints, "compute_psd", compute_psd)
    monkeypatch.setattr(fingerprints, "fingerprint_spectrum", fingerprint)

    assert fingerprints.run(argparse.Namespace()) == 0

    assert capture.call_args_list == [
        call(
            freq_hz=target["freq_hz"], num_samples=256_000,
            sample_rate_hz=2_000_000, lna_gain_db=target["lna_gain_db"],
            vga_gain_db=target["vga_gain_db"],
        )
        for target in fingerprints.TARGETS
    ]
    assert compute_psd.call_args_list == [
        call(samples, 2_000_000, target["freq_hz"])
        for target in fingerprints.TARGETS
    ]
    assert fingerprint.call_args_list == [
        call(
            psd, signal_threshold_db=target["signal_threshold_db"],
            trace_key=target.get("trace_key", "psd_db"),
        )
        for target in fingerprints.TARGETS
    ]

