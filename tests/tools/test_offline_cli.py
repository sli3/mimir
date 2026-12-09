"""Check offline dispatch and compatibility wrappers without files or servers."""

import importlib
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tools.offline import calibrate, demo_cache, live_check, replay, stats
from tools.offline.cli import main


def test_dispatch_replay(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward replay paths and flags and propagate the run result."""
    run = MagicMock(return_value=130)
    monkeypatch.setattr(replay, "run", run)
    assert main([
        "replay", "x.sigmf-meta", "--json", "result.json",
        "--tolerance-db", "0.25",
    ]) == 130
    run.assert_called_once()
    args = run.call_args.args[0]
    assert args.path == Path("x.sigmf-meta")
    assert args.json == Path("result.json")
    assert args.tolerance_db == 0.25


def test_dispatch_demo_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward demo-cache files and output settings and propagate failure."""
    run = MagicMock(return_value=1)
    monkeypatch.setattr(demo_cache, "run", run)
    assert main([
        "demo-cache", "--files", "a.sigmf-meta", "b.sigmf-meta",
        "--cache", "cache.json", "--dry-run",
    ]) == 1
    run.assert_called_once()
    args = run.call_args.args[0]
    assert args.files == [Path("a.sigmf-meta"), Path("b.sigmf-meta")]
    assert args.cache == Path("cache.json")
    assert args.dry_run is True


def test_dispatch_live_check(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward live-check duration and URL and propagate success."""
    run = MagicMock(return_value=0)
    monkeypatch.setattr(live_check, "run", run)
    assert main([
        "live-check", "--duration", "15", "--url", "http://localhost:5001",
    ]) == 0
    run.assert_called_once()
    args = run.call_args.args[0]
    assert args.duration == 15
    assert args.url == "http://localhost:5001"


def test_missing_subcommand() -> None:
    """Require an offline subcommand with argparse's standard error code."""
    with pytest.raises(SystemExit) as error:
        main([])
    assert error.value.code == 2


def test_dispatch_stats(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward positional stats paths and propagate the run result."""
    run = MagicMock(return_value=1)
    monkeypatch.setattr(stats, "run", run)
    assert main(["stats", "a.sigmf-meta", "b.sigmf-data"]) == 1
    run.assert_called_once()
    assert run.call_args.args[0].paths == [
        Path("a.sigmf-meta"), Path("b.sigmf-data"),
    ]


def test_dispatch_calibrate(monkeypatch: pytest.MonkeyPatch) -> None:
    """Forward positional calibration paths and propagate the run result."""
    run = MagicMock(return_value=1)
    monkeypatch.setattr(calibrate, "run", run)
    assert main(["calibrate", "a.sigmf-meta", "b.sigmf-data"]) == 1
    run.assert_called_once()
    assert run.call_args.args[0].paths == [
        Path("a.sigmf-meta"), Path("b.sigmf-data"),
    ]


@pytest.mark.parametrize(
    ("legacy", "command", "module", "flags", "expected"),
    [
        (
            "replay_capture", "replay", replay,
            ["x.sigmf-meta", "--json", "out.json", "--tolerance-db", "0.25"],
            {"path": Path("x.sigmf-meta"), "json": Path("out.json"),
             "tolerance_db": 0.25},
        ),
        (
            "generate_demo_cache", "demo-cache", demo_cache,
            ["--files", "a.sigmf-meta", "b.sigmf-meta", "--cache",
             "cache.json", "--dry-run"],
            {"files": [Path("a.sigmf-meta"), Path("b.sigmf-meta")],
             "cache": Path("cache.json"), "dry_run": True},
        ),
        (
            "diagnose_live", "live-check", live_check,
            ["--duration", "15", "--url", "http://localhost:5001"],
            {"duration": 15, "url": "http://localhost:5001"},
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
    """Each legacy shim prints its notice, forwards flags and preserves exits."""
    shim = importlib.import_module(f"tools.{legacy}")
    run = MagicMock(return_value=code)
    monkeypatch.setattr(module, "run", run)
    monkeypatch.setattr(sys, "argv", [f"{legacy}.py", *flags])
    if legacy == "replay_capture" and code == 0:
        assert shim.main() is None
    else:
        with pytest.raises(SystemExit) as error:
            shim.main()
        assert error.value.code == code
    run.assert_called_once()
    assert vars(run.call_args.args[0]) == expected
    captured = capsys.readouterr()
    assert captured.err == (
        f"Use ./mimir tool offline {command} instead of {legacy}.\n"
    )
    assert captured.out == ""
