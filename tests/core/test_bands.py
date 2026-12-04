"""Check canonical band exports, import isolation and bandwidth minima."""

import subprocess
import sys
from pathlib import Path

import pytest

from core.config import bands
import dashboard.shared_state as shared_state


@pytest.mark.parametrize("name", [
    "BAND_PROFILES",
    "PLUTO_BAND_PROFILES",
    "band_key_for_freq",
    "band_supported_by_device",
    "resolve_band_profile",
])
def test_shared_state_reexports_canonical_objects(name: str) -> None:
    """Dashboard re-exports retain the identity of all five canonical names."""
    assert getattr(shared_state, name) is getattr(bands, name)


def test_import_bands_does_not_import_dashboard() -> None:
    """Importing band configuration in a fresh interpreter loads no dashboard."""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys\n"
            "import core.config.bands\n"
            "assert not any(name == 'dashboard' or name.startswith('dashboard.') "
            "for name in sys.modules)\n",
        ],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "band_key", sorted(shared_state.TRIGGER_ARMABLE_BANDS),
)
def test_trigger_minimum_fits_crop_window(band_key: str) -> None:
    """Bound each minimum by its crop as a sanity check, not calibration."""
    profile = bands.BAND_PROFILES[band_key]
    minimum = profile["trigger_min_bandwidth_hz"]
    assert 0 < minimum <= 2 * profile["crop_half_width_hz"]


@pytest.mark.parametrize("band_key", ["adsb", "ism"])
def test_pluto_inherits_trigger_minimum(band_key: str) -> None:
    """Pluto inherits the base minimum alongside its own dB threshold."""
    resolved = bands.resolve_band_profile(band_key, "plutosdr")
    assert resolved["trigger_min_bandwidth_hz"] == (
        bands.BAND_PROFILES[band_key]["trigger_min_bandwidth_hz"]
    )
