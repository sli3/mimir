"""Check diagnose dispatch and legacy wrappers with execution mocked."""

import importlib
import sys
from unittest.mock import MagicMock

import pytest

from tools.diagnose import decode_rate, fingerprints, gain, threshold
from tools.diagnose.cli import main


@pytest.mark.parametrize(
    ("command", "module", "flags", "expected", "code"),
    [
        (
            "threshold", threshold, ["--band", "adsb", "--device", "pluto"],
            {"band": "adsb", "device": "pluto"}, 1,
        ),
        ("gain", gain, ["--band", "ism"], {"band": "ism"}, 0),
        ("fingerprints", fingerprints, [], {}, 0),
        (
            "decode-rate", decode_rate,
            ["--duration", "1", "--hackrf-lna", "16", "--hackrf-vga", "20",
             "--pluto-gain", "28", "--skip-pluto"],
            {"duration": 1.0, "hackrf_lna": 16.0, "hackrf_vga": 20.0,
             "pluto_gain": 28.0, "skip_pluto": True}, 1,
        ),
    ],
)
def test_dispatch(
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    module: object,
    flags: list[str],
    expected: dict[str, object],
    code: int,
) -> None:
    """Forward each subcommand's parsed flags and propagate its mocked result."""
    run = MagicMock(return_value=code)
    monkeypatch.setattr(module, "run", run)
    assert main([command, *flags]) == code
    run.assert_called_once()
    assert vars(run.call_args.args[0]) == {"command": command, **expected}


def test_missing_subcommand() -> None:
    """Require a diagnose subcommand with argparse's standard error code."""
    with pytest.raises(SystemExit) as error:
        main([])
    assert error.value.code == 2


@pytest.mark.parametrize(
    ("legacy", "command", "module", "flags", "expected"),
    [
        (
            "diagnose_threshold", "threshold", threshold,
            ["--band", "adsb", "--device", "pluto"],
            {"band": "adsb", "device": "pluto"},
        ),
        (
            "diagnose_pluto_gain", "gain", gain, ["--band", "adsb"],
            {"band": "adsb"},
        ),
        ("diagnose_fingerprints", "fingerprints", fingerprints, [], {}),
        (
            "compare_decode_rate", "decode-rate", decode_rate,
            ["--duration", "15", "--hackrf-lna", "16", "--hackrf-vga", "20",
             "--pluto-gain", "28", "--skip-pluto"],
            {"duration": 15.0, "hackrf_lna": 16.0, "hackrf_vga": 20.0,
             "pluto_gain": 28.0, "skip_pluto": True},
        ),
    ],
)
@pytest.mark.parametrize("code", [0, 1, 130])
def test_legacy_shim(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    legacy: str,
    command: str,
    module: object,
    flags: list[str],
    expected: dict[str, object],
    code: int,
) -> None:
    """Print the legacy notice, forward parsed flags and preserve exit codes."""
    shim = importlib.import_module(f"tools.{legacy}")
    run = MagicMock(return_value=code)
    monkeypatch.setattr(module, "run", run)
    monkeypatch.setattr(sys, "argv", [f"{legacy}.py", *flags])
    with pytest.raises(SystemExit) as error:
        shim.main()
    assert error.value.code == code
    run.assert_called_once()
    assert vars(run.call_args.args[0]) == expected
    captured = capsys.readouterr()
    assert captured.err == (
        f"Use ./mimir tool diagnose {command} instead of {legacy}.\n"
    )
    assert captured.out == ""
