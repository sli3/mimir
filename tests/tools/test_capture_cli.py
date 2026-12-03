"""Check capture dispatch and legacy wrappers with execution mocked."""

import importlib
import sys
from types import ModuleType
from unittest.mock import MagicMock

import pytest

from tools.capture import calibrate, store
from tools.capture.cli import main


@pytest.fixture(autouse=True)
def block_capture_calls(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reject unintended RF calls while dispatch and wrapper runs are mocked."""
    for module in (calibrate, store):
        for name in ("capture_iq", "capture_iq_pluto"):
            monkeypatch.setattr(
                module, name,
                MagicMock(side_effect=AssertionError("Unexpected RF capture")),
            )


@pytest.mark.parametrize(
    ("command", "module", "flags", "expected"),
    [
        (
            "calibrate", calibrate, [],
            {"wipe": False, "device": "hackrf", "verbose": False},
        ),
        (
            "calibrate", calibrate,
            ["--wipe", "--device", "pluto", "--verbose"],
            {"wipe": True, "device": "pluto", "verbose": True},
        ),
        (
            "store", store, [],
            {"verbose": False, "wipe": False, "device": "hackrf",
             "band": None, "freq_mhz": None, "captures": None},
        ),
        (
            "store", store,
            ["--verbose", "--wipe", "--device", "pluto", "--band", "adsb",
             "--freq-mhz", "1090", "--captures", "3"],
            {"verbose": True, "wipe": True, "device": "pluto",
             "band": "adsb", "freq_mhz": 1090.0, "captures": 3},
        ),
    ],
)
@pytest.mark.parametrize("code", [0, 1, 130])
def test_dispatch(
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    module: ModuleType,
    flags: list[str],
    expected: dict[str, object],
    code: int,
) -> None:
    """Forward every flag and default to only the chosen mocked workflow."""
    runs = {}
    for candidate in (calibrate, store):
        runs[candidate] = MagicMock(return_value=code)
        monkeypatch.setattr(candidate, "run", runs[candidate])
    assert main([command, *flags]) == code
    runs[module].assert_called_once()
    assert vars(runs[module].call_args.args[0]) == {
        "command": command, **expected,
    }
    other = store if module is calibrate else calibrate
    runs[other].assert_not_called()


def test_missing_subcommand(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Report argparse's missing-command error before running either workflow."""
    runs = [MagicMock(), MagicMock()]
    for module, run in zip((calibrate, store), runs):
        monkeypatch.setattr(module, "run", run)
    with pytest.raises(SystemExit) as error:
        main([])
    assert error.value.code == 2
    captured = capsys.readouterr()
    assert "usage: capture" in captured.err
    assert "the following arguments are required: command" in captured.err
    assert captured.out == ""
    for run in runs:
        run.assert_not_called()


@pytest.mark.parametrize(
    ("legacy", "command", "module", "flags", "expected"),
    [
        (
            "calibrate_thresholds", "calibrate", calibrate,
            ["--device", "pluto", "--wipe", "--verbose"],
            {"wipe": True, "device": "pluto", "verbose": True},
        ),
        (
            "capture_to_vectorstore", "store", store,
            ["--device", "pluto", "--wipe", "--verbose", "--band", "ism",
             "--freq-mhz", "915", "--captures", "2"],
            {"verbose": True, "wipe": True, "device": "pluto",
             "band": "ism", "freq_mhz": 915.0, "captures": 2},
        ),
    ],
)
@pytest.mark.parametrize("code", [0, 1, 130])
def test_legacy_shim(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    legacy: str,
    command: str,
    module: ModuleType,
    flags: list[str],
    expected: dict[str, object],
    code: int,
) -> None:
    """Print each legacy notice to stderr and preserve flags and exit codes."""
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
        f"Use ./mimir tool capture {command} instead of {legacy}.\n"
    )
    assert captured.out == ""
