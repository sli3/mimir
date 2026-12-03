"""Check canonical band exports and independence from dashboard imports."""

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
