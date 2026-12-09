"""
tests/tools/test_offline_replay.py — Tests for the replay CLI tool (Phase 70)

Exercises tools/offline/replay.py's argparse structure, exit codes, JSON
output flag, tolerance override, and Ctrl+C handling against REAL SigMF
files built in tmp_path via save_capture() / save_recording() — no
hardware.

Run with:
    uv run pytest tests/tools/test_offline_replay.py -v
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pytest

from core.pipeline.capture import save_capture, save_recording
from core.pipeline.fft import compute_psd
from core.pipeline.features import fingerprint_spectrum
from dashboard.shared_state import BAND_PROFILES
from tools.offline.cli import main
from tools.offline.replay import add_arguments


def _parse_args() -> argparse.Namespace:
    """Parse offline subcommand flags using the shared argument definitions."""
    parser = argparse.ArgumentParser()
    add_arguments(parser)
    return parser.parse_args()


_FREQ_HZ = 98_000_000
_SAMPLE_RATE_HZ = 2_000_000


def _make_samples(num_samples: int, seed: int = 42) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return (
        rng.standard_normal(num_samples) + 1j * rng.standard_normal(num_samples)
    ).astype(np.complex64)


def _expected_fingerprint(samples, freq_hz, sample_rate_hz, band_key):
    profile = BAND_PROFILES[band_key]
    psd_result = compute_psd(samples, sample_rate_hz, freq_hz)
    return fingerprint_spectrum(
        psd_result,
        signal_threshold_db=profile.get("signal_threshold_db"),
        crop_half_width_hz=profile.get("crop_half_width_hz"),
        burst_use_wide_window=profile.get("burst_use_wide_window", False),
        trace_key=profile.get("fingerprint_trace_key", "psd_db"),
    )


def _build_one_shot(tmp_path: Path, snr_bump_db: float = 0.0) -> Path:
    """Write a real one-shot capture; optionally skew the saved snr_db."""
    samples = _make_samples(16_384)
    fingerprint = _expected_fingerprint(
        samples, _FREQ_HZ, _SAMPLE_RATE_HZ, "fm_broadcast"
    )
    if snr_bump_db:
        fingerprint["snr_db"] = float(fingerprint["snr_db"]) + snr_bump_db
    return save_capture(
        samples,
        freq_hz=_FREQ_HZ,
        sample_rate_hz=_SAMPLE_RATE_HZ,
        output_dir=tmp_path,
        fingerprint=fingerprint,
    )


def _build_recording(tmp_path: Path) -> Path:
    """Write a real 2-cycle Record-mode capture."""
    samples = _make_samples(2 * 8192)
    sequence = []
    start = 0
    for chunk_samples in (samples[0:8192], samples[8192:16384]):
        fingerprint = _expected_fingerprint(
            chunk_samples, _FREQ_HZ, _SAMPLE_RATE_HZ, "fm_broadcast"
        )
        sequence.append({
            **fingerprint,
            "sample_start": start,
            "sample_count": len(chunk_samples),
            "timestamp_sec": start / _SAMPLE_RATE_HZ,
        })
        start += len(chunk_samples)
    return save_recording(
        samples,
        freq_hz=_FREQ_HZ,
        sample_rate_hz=_SAMPLE_RATE_HZ,
        device="hackrf",
        fingerprint_sequence=sequence,
        output_dir=tmp_path,
    )


def _run_main(
    monkeypatch: pytest.MonkeyPatch, argv: list[str],
) -> int:
    """Invoke offline replay through the package CLI and return its code."""
    return main(["replay", *argv])


class TestParseArgs:
    """Argparse structure and defaults."""

    @pytest.mark.parametrize("value", ["nan", "inf", "-inf", "-1"])
    def test_rejects_invalid_tolerance(
        self, monkeypatch: pytest.MonkeyPatch, value: str,
    ) -> None:
        """CLI tolerances must be finite and non-negative."""
        monkeypatch.setattr(
            sys, "argv", ["replay_capture.py", "capture.sigmf-meta",
                          f"--tolerance-db={value}"],
        )
        with pytest.raises(SystemExit) as error:
            _parse_args()
        assert error.value.code == 2

    @pytest.mark.parametrize("value", ["0", "0.25"])
    def test_accepts_valid_tolerance(
        self, monkeypatch: pytest.MonkeyPatch, value: str,
    ) -> None:
        """Zero and fractional non-negative tolerances remain valid."""
        monkeypatch.setattr(
            sys, "argv", ["replay_capture.py", "capture.sigmf-meta",
                          "--tolerance-db", value],
        )
        assert _parse_args().tolerance_db == float(value)

    def test_defaults(self, monkeypatch):
        monkeypatch.setattr(sys, "argv", ["replay_capture.py", "some.sigmf-meta"])
        args = _parse_args()
        assert args.path == Path("some.sigmf-meta")
        assert args.json is None
        assert args.tolerance_db == 0.1

    def test_json_and_tolerance_flags(self, monkeypatch):
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "replay_capture.py",
                "some.sigmf-meta",
                "--json",
                "out.json",
                "--tolerance-db",
                "0.25",
            ],
        )
        args = _parse_args()
        assert args.json == Path("out.json")
        assert args.tolerance_db == 0.25


def test_print_chunk_handles_null_measurements(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Show nulls as dashes in the SNR table and other field warnings."""
    chunk = {
        "sample_start": 0,
        "timestamp_sec": None,
        "comparison": {
            "all_match": False,
            "field_results": {
                "snr_db": {
                    "saved": None, "replayed": None,
                    "delta_db": None, "match": False,
                },
                "bandwidth_hz": {
                    "saved": None, "replayed": 1000, "match": False,
                },
            },
        },
    }
    result = {
        "file_metadata": {
            "path": "fixture.sigmf-meta", "core_frequency_hz": _FREQ_HZ,
            "core_sample_rate_hz": _SAMPLE_RATE_HZ,
            "fingerprint_field": "mimir:fingerprint_sequence",
        },
        "band_resolution": {
            "band_key": "fm_broadcast", "match": "exact",
            "band_center_freq_hz": _FREQ_HZ,
        },
        "per_chunk_results": [chunk],
        "summary": {"matched_chunks": 0, "total_chunks": 1},
    }
    monkeypatch.setattr(
        "tools.offline.replay.replay_capture", lambda *a, **kw: result,
    )
    assert main(["replay", "fixture.sigmf-meta"]) == 0
    output = capsys.readouterr().out
    row = next(line.split() for line in output.splitlines()
               if line.startswith("0 "))
    assert row == ["0", "0", "---", "---", "---", "---", "MISMATCH"]
    assert "chunk 0 bandwidth_hz: saved=--- replayed=1000" in output
    assert "None" not in output


class TestMainSuccess:
    """Successful replays return zero even with fingerprint mismatches."""

    def test_one_shot_success(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Show the replay header, comparison table and successful summary."""
        meta_path = _build_one_shot(tmp_path)
        _run_main(monkeypatch, [str(meta_path)])
        out = capsys.readouterr().out
        assert "1/1 chunks matched within 0.1 dB tolerance" in out
        assert "fm_broadcast (exact match" in out
        assert "╭─ Replay " in out
        assert "╭─ Replay summary " in out
        for heading in ("Chunk", "Sample start", "Time s", "Saved SNR",
                        "Replayed SNR", "Delta dB", "Result"):
            assert heading in out
        assert "MATCH" in out

    def test_record_mode_success(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Show sample slicing context and matched counts for record mode."""
        meta_path = _build_recording(tmp_path)
        _run_main(monkeypatch, [str(meta_path)])
        out = capsys.readouterr().out
        assert "2/2 chunks matched within 0.1 dB tolerance" in out
        # The table carries each chunk's sample offset and timestamp.
        row = next(line.split() for line in out.splitlines()
                   if line.startswith("1 "))
        assert row[:3] == ["1", "8192", "0.004"]

    def test_mismatch_still_exits_zero(self, tmp_path, monkeypatch, capsys):
        """A 5 dB saved/replayed gap prints MISMATCH but does not fail."""
        meta_path = _build_one_shot(tmp_path, snr_bump_db=5.0)
        _run_main(monkeypatch, [str(meta_path)])
        out = capsys.readouterr().out
        assert "0/1 chunks matched within 0.1 dB tolerance" in out
        assert "MISMATCH" in out

    def test_json_flag_writes_structured_result(
        self, tmp_path, monkeypatch, capsys
    ):
        meta_path = _build_one_shot(tmp_path)
        json_path = tmp_path / "result.json"
        _run_main(monkeypatch, [str(meta_path), "--json", str(json_path)])
        result = json.loads(json_path.read_text())
        assert result["summary"] == {
            "total_chunks": 1,
            "matched_chunks": 1,
            "mismatched_chunks": 0,
        }
        assert result["band_resolution"]["band_key"] == "fm_broadcast"
        assert "per_chunk_results" in result
        assert "written to" in capsys.readouterr().out

    def test_tolerance_override_honoured(self, tmp_path, monkeypatch, capsys):
        """The same 5 dB-skewed file flips to a match at 10 dB tolerance."""
        meta_path = _build_one_shot(tmp_path, snr_bump_db=5.0)
        _run_main(monkeypatch, [str(meta_path), "--tolerance-db", "10.0"])
        out = capsys.readouterr().out
        assert "1/1 chunks matched within 10.0 dB tolerance" in out


class TestMainFailures:
    """File-level failures return 1; Ctrl+C returns 130."""

    def test_malformed_file_exits_1(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Offline replay reports malformed files and returns 1."""
        bad_path = tmp_path / "capture_98000000hz_20260819_000000.sigmf-meta"
        bad_path.write_text("not sigmf {{")
        assert _run_main(monkeypatch, [str(bad_path)]) == 1
        assert "ERROR" in capsys.readouterr().out

    def test_missing_file_exits_1(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Offline replay returns 1 for a missing file."""
        assert _run_main(monkeypatch, [str(tmp_path / "nope.sigmf-meta")]) == 1

    def test_keyboard_interrupt_exits_130(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Offline replay reports interruption and returns 130."""
        meta_path = _build_one_shot(tmp_path)

        def _interrupt(*args, **kwargs):
            raise KeyboardInterrupt

        # Patch the shared replay helper in the offline subcommand namespace.
        monkeypatch.setattr("tools.offline.replay.replay_capture", _interrupt)
        assert _run_main(monkeypatch, [str(meta_path)]) == 130
        assert "Interrupted" in capsys.readouterr().out


@pytest.mark.parametrize("fake_tty", [False, True])
def test_replay_output_without_ansi(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str], fake_tty: bool,
) -> None:
    """Capture and NO_COLOR on a fake TTY suppress all replay ANSI escapes."""
    monkeypatch.delenv("NO_COLOR", raising=False)
    if fake_tty:
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        monkeypatch.setenv("NO_COLOR", "1")
    meta_path = _build_one_shot(tmp_path, snr_bump_db=5.0)
    assert main(["replay", str(meta_path)]) == 0
    output = capsys.readouterr().out
    assert "MISMATCH" in output
    assert "\x1b[" not in output
