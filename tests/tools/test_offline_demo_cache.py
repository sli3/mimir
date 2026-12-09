"""
tests/tools/test_offline_demo_cache.py — Tests for offline demo-cache

The offline demo-cache tool reads SigMF files, fingerprints each chunk,
queries ChromaDB, and calls the LLM classifier to build a JSON cache. These
tests verify the CLI shape, dry-run behaviour, cache output format, and
error handling using real SigMF files built in tmp_path. The LLM is mocked
so no network calls are made.
"""

import argparse
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest

from core.config.loader import ConfigError
from core.pipeline.capture import save_capture, save_recording
from core.pipeline.fft import compute_psd
from core.pipeline.features import fingerprint_spectrum
from core.pipeline.replay import MAX_SEQUENCE_ENTRIES
from dashboard.shared_state import BAND_PROFILES
from llm.classifier import ClassificationResult
from tools.offline import demo_cache
from tools.offline.cli import main
from tools.offline.demo_cache import add_arguments, run


def _parse_args() -> argparse.Namespace:
    """Parse offline subcommand flags using the shared argument definitions."""
    parser = argparse.ArgumentParser()
    add_arguments(parser)
    return parser.parse_args()


_FREQ_HZ = 98_000_000
_SAMPLE_RATE_HZ = 2_000_000


@pytest.fixture(autouse=True)
def mock_config(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    """Keep offline demo-cache tests independent of the real configuration."""
    loader = MagicMock(return_value=SimpleNamespace(
        llm_url="configured-endpoint",
        llm_cooldown_sec=17.0,
        llm_connect_timeout_sec=3.0,
    ))
    monkeypatch.setattr("tools.offline.demo_cache.load_config", loader)
    monkeypatch.delenv("MIMIR_LLM_URL", raising=False)
    return loader


@pytest.mark.parametrize("override", [None, "environment-endpoint"])
def test_classifier_uses_configured_settings(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mock_config: MagicMock,
    override: str | None,
) -> None:
    """Offline demo-cache uses config timeouts and honours the URL override."""
    meta_path = tmp_path / "input.sigmf-meta"
    meta_path.touch()
    classifier = MagicMock()
    monkeypatch.setattr("tools.offline.demo_cache.SignalClassifier", classifier)
    monkeypatch.setattr("tools.offline.demo_cache.SpectrumEmbedder", MagicMock())
    monkeypatch.setattr("tools.offline.demo_cache.AcmaReference", MagicMock())
    monkeypatch.setattr(
        "tools.offline.demo_cache._build_cache", MagicMock(return_value=0)
    )
    monkeypatch.delenv("MIMIR_LLM_URL", raising=False)
    if override is not None:
        monkeypatch.setenv("MIMIR_LLM_URL", override)

    exit_code = _run_main(monkeypatch, [
        "--files", str(meta_path), "--cache", str(tmp_path / "cache.json"),
    ])

    assert exit_code == 0
    mock_config.assert_called_once_with()
    config = mock_config.return_value
    classifier.assert_called_once_with(
        base_url=config.llm_url if override is None else override,
        cooldown_sec=config.llm_cooldown_sec,
        connect_timeout_sec=config.llm_connect_timeout_sec,
    )


def test_config_error_exits_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    mock_config: MagicMock,
) -> None:
    """Offline demo-cache reports configuration errors and returns 1."""
    meta_path = tmp_path / "input.sigmf-meta"
    meta_path.touch()
    mock_config.side_effect = ConfigError("invalid scanner settings")
    classifier = MagicMock()
    monkeypatch.setattr("tools.offline.demo_cache.SignalClassifier", classifier)

    exit_code = _run_main(monkeypatch, [
        "--files", str(meta_path), "--cache", str(tmp_path / "cache.json"),
    ])

    assert exit_code == 1
    captured = capsys.readouterr()
    assert "ERROR: invalid scanner settings" in captured.out
    assert "Traceback" not in captured.out + captured.err
    classifier.assert_not_called()


def _make_samples(num_samples: int = 16_384, seed: int = 42) -> np.ndarray:
    """Reproducible synthetic noise IQ."""
    rng = np.random.default_rng(seed)
    return (
        rng.standard_normal(num_samples) + 1j * rng.standard_normal(num_samples)
    ).astype(np.complex64)


def _expected_fingerprint(samples, freq_hz, sample_rate_hz, band_key):
    """Fingerprint computed with the same band profile parameterisation."""
    profile = BAND_PROFILES[band_key]
    psd_result = compute_psd(samples, sample_rate_hz, freq_hz)
    return fingerprint_spectrum(
        psd_result,
        signal_threshold_db=profile.get("signal_threshold_db"),
        crop_half_width_hz=profile.get("crop_half_width_hz"),
        burst_use_wide_window=profile.get("burst_use_wide_window", False),
        trace_key=profile.get("fingerprint_trace_key", "psd_db"),
    )


def _build_one_shot(tmp_path: Path) -> Path:
    """Write a real one-shot SigMF capture."""
    samples = _make_samples(16_384)
    fingerprint = _expected_fingerprint(
        samples, _FREQ_HZ, _SAMPLE_RATE_HZ, "fm_broadcast"
    )
    return save_capture(
        samples,
        freq_hz=_FREQ_HZ,
        sample_rate_hz=_SAMPLE_RATE_HZ,
        output_dir=tmp_path,
        fingerprint=fingerprint,
    )


def _build_recording(tmp_path: Path, chunks: int = 2) -> Path:
    """Write a real Record-mode SigMF capture with ``chunks`` cycles."""
    samples = _make_samples(chunks * 8192)
    sequence = []
    start = 0
    for _ in range(chunks):
        chunk_samples = samples[start : start + 8192]
        fingerprint = _expected_fingerprint(
            chunk_samples, _FREQ_HZ, _SAMPLE_RATE_HZ, "fm_broadcast"
        )
        sequence.append({
            **fingerprint,
            "sample_start": start,
            "sample_count": 8192,
            "timestamp_sec": start / _SAMPLE_RATE_HZ,
        })
        start += 8192
    return save_recording(
        samples,
        freq_hz=_FREQ_HZ,
        sample_rate_hz=_SAMPLE_RATE_HZ,
        device="hackrf",
        fingerprint_sequence=sequence,
        output_dir=tmp_path,
    )


def _patch_classifier(
    monkeypatch: pytest.MonkeyPatch, result: ClassificationResult,
) -> list[dict]:
    """Replace the offline classifier with one returning a fixed result."""
    calls = []

    class FakeClassifier:
        def __init__(self, *args, **kwargs):
            pass

        def check_connection(self):
            return True

        def classify(self, fingerprint, neighbours, acma_allocations=None):
            calls.append({
                "fingerprint": fingerprint,
                "neighbours": neighbours,
                "acma_allocations": acma_allocations,
            })
            return result

    monkeypatch.setattr("tools.offline.demo_cache.SignalClassifier", FakeClassifier)
    return calls


def _run_main(
    monkeypatch: pytest.MonkeyPatch,
    argv: list[str],
    fake_result: ClassificationResult | None = None,
) -> int:
    """Invoke offline demo-cache through the CLI with mocked dependencies."""
    if fake_result is not None:
        _patch_classifier(monkeypatch, fake_result)
    monkeypatch.setattr(sys, "argv", ["generate_demo_cache.py", *argv])
    monkeypatch.setattr("tools.offline.demo_cache.SignalStore", lambda path: MagicMock(
        query=lambda vector, n_results=5: {
            "metadatas": [[]],
            "distances": [[]],
        },
    ))
    return main(["demo-cache", *argv])


class TestParseArgs:
    """Argparse structure and validation."""

    def test_files_required(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """The offline CLI rejects demo-cache without the required files flag."""
        monkeypatch.setattr(sys, "argv", ["generate_demo_cache.py"])
        with pytest.raises(SystemExit) as error:
            main(["demo-cache"])
        assert error.value.code == 2

    def test_cache_required_without_dry_run(
        self, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Offline demo-cache requires an output cache unless dry-run is set."""
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "generate_demo_cache.py",
                "--files",
                "some.sigmf-meta",
            ],
        )
        args = _parse_args()
        assert args.dry_run is False
        assert args.cache is None
        assert run(args) == 1
        assert "--cache is required unless --dry-run is set" in capsys.readouterr().out


class TestDryRun:
    """Dry-run validates files and reports counts without classification."""

    def test_dry_run_one_shot(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Box file counts, modes and total without classification."""
        meta_path = _build_one_shot(tmp_path)
        fake_calls = _patch_classifier(
            monkeypatch,
            ClassificationResult(
                signal_type="fm_broadcast",
                confidence="high",
                confidence_score=0.9,
                novel=False,
                reasoning="test",
                au_legal_status="legal_rx",
                frequency_band="fm_broadcast_band",
                raw_response="",
            ),
        )
        exit_code = _run_main(monkeypatch, [
            "--files",
            str(meta_path),
            "--dry-run",
        ])

        assert exit_code == 0
        out = capsys.readouterr().out
        assert "╭─ Dry run " in out
        assert "File" in out and "Chunks" in out and "Mode" in out
        content = " ".join(line.strip("│ ") for line in out.splitlines()
                           if line.startswith("│"))
        assert meta_path.name in "".join(content.split())
        assert "one-shot" in out
        assert "Total expected chunks: 1" in out
        assert fake_calls == []

    def test_dry_run_record_mode(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Box record-mode counts and the expected total in a dry run."""
        meta_path = _build_recording(tmp_path, chunks=3)
        exit_code = _run_main(monkeypatch, [
            "--files",
            str(meta_path),
            "--dry-run",
        ])

        assert exit_code == 0
        out = capsys.readouterr().out
        assert "╭─ Dry run " in out
        assert "record-mode" in out
        assert "Total expected chunks: 3" in out

    @pytest.mark.parametrize("columns", [60, 72, 100])
    @pytest.mark.parametrize(
        ("count", "mode"), [(1, "one-shot"), (123456, "record-mode")],
    )
    def test_long_file_name_keeps_mode_intact(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str], columns: int,
        count: int, mode: str,
    ) -> None:
        """Check long-name layout with a mock compatible with CLI parsing."""
        name = "capture_" + "long_recording_" * 10 + ".sigmf-meta"
        path = tmp_path / name
        path.touch()
        monkeypatch.setattr(demo_cache, "_load_sigmf", MagicMock())
        monkeypatch.setattr(demo_cache, "_count_chunks",
                            MagicMock(return_value=(count, mode)))
        # argparse also calls this shared function without a fallback.
        monkeypatch.setattr(
            demo_cache.shutil, "get_terminal_size",
            lambda fallback=(80, 24): SimpleNamespace(columns=columns),
        )

        assert main(["demo-cache", "--files", str(path), "--dry-run"]) == 0

        output = capsys.readouterr().out
        assert all(len(line) <= min(72, columns)
                   for line in output.splitlines())
        assert any(line.strip("│ ").split()[-2:] == [str(count), mode]
                   for line in output.splitlines() if line.startswith("│"))
        content = "".join(line.strip("│ ") for line in output.splitlines()
                          if line.startswith("│"))
        assert name in "".join(content.split())
        assert f"Total expected chunks: {count}" in output


class TestRealRun:
    """Real runs produce a cache JSON file."""

    def test_one_shot_cache_shape(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Box cached totals and path while preserving the JSON schema."""
        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "cache.json"
        fake_result = ClassificationResult(
            signal_type="fm_broadcast",
            confidence="high",
            confidence_score=0.95,
            novel=False,
            reasoning="Strong FM match.",
            au_legal_status="legal_rx",
            frequency_band="fm_broadcast_band",
            raw_response="{}",
        )
        _patch_classifier(monkeypatch, fake_result)
        monkeypatch.setattr(sys, "argv", [
            "generate_demo_cache.py",
            "--files",
            str(meta_path),
            "--cache",
            str(cache_path),
        ])
        monkeypatch.setattr(
            "tools.offline.demo_cache.SignalStore", lambda path: MagicMock(
                query=lambda vector, n_results=5: {
                    "metadatas": [[{"label": "fm_broadcast"}]],
                    "distances": [[0.031]],
                },
            ),
        )

        exit_code = main(["demo-cache", *sys.argv[1:]])

        assert exit_code == 0
        assert cache_path.exists()
        raw = cache_path.read_text()
        cache = json.loads(raw)
        assert cache["version"] == 1
        assert cache["device_driver"] == "hackrf"
        assert len(cache["files"]) == 1
        file_entry = next(iter(cache["files"].values()))
        assert file_entry["path"] == str(meta_path.resolve())
        assert file_entry["device_profile"] == "hackrf"
        assert "chunks" in file_entry
        assert "0" in file_entry["chunks"]
        chunk = file_entry["chunks"]["0"]
        assert chunk["signal_type"] == "fm_broadcast"
        assert chunk["confidence"] == "high"
        assert chunk["confidence_score"] == pytest.approx(0.95)
        assert chunk["novel"] is False
        assert chunk["au_legal_status"] == "legal_rx"
        assert chunk["frequency_band"] == "fm_broadcast_band"
        assert chunk["raw_response"] == "{}"
        output = capsys.readouterr().out
        assert f"Processing {meta_path.name}..." in output
        assert "╭─ Demo cache built " in output
        content = " ".join(line.strip("│ ") for line in output.splitlines()
                           if line.startswith("│"))
        facts = " ".join(content.split())
        assert "Chunks cached 1" in facts
        assert "Files 1" in facts
        assert str(cache_path) in "".join(content.split())
        # The presentation change retains two-space JSON indentation.
        assert "  \"version\":" in raw

    def test_cache_pretty_printed_indent_2(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Offline demo-cache writes JSON with two-space indentation."""
        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "cache.json"
        fake_result = ClassificationResult(
            signal_type="noise",
            confidence="low",
            confidence_score=0.9,
            novel=False,
            reasoning="noise",
            au_legal_status="legal_rx",
            frequency_band="unknown",
            raw_response="",
        )
        _patch_classifier(monkeypatch, fake_result)
        monkeypatch.setattr(sys, "argv", [
            "generate_demo_cache.py",
            "--files",
            str(meta_path),
            "--cache",
            str(cache_path),
        ])
        monkeypatch.setattr(
            "tools.offline.demo_cache.SignalStore", lambda path: MagicMock(),
        )

        assert main(["demo-cache", *sys.argv[1:]]) == 0

        raw = cache_path.read_text()
        # Indent of 2 spaces means the opening brace is followed by a
        # two-space indented key on the next line.
        assert "\n  \"version\":" in raw

    def test_record_mode_multiple_chunks(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Offline demo-cache classifies and caches every recorded chunk."""
        meta_path = _build_recording(tmp_path, chunks=3)
        cache_path = tmp_path / "cache.json"
        call_count = {"n": 0}

        class CountingClassifier:
            def __init__(self, *args, **kwargs):
                pass

            def classify(self, fingerprint, neighbours, acma_allocations=None):
                call_count["n"] += 1
                return ClassificationResult(
                    signal_type="fm_broadcast",
                    confidence="high",
                    confidence_score=0.9,
                    novel=False,
                    reasoning="test",
                    au_legal_status="legal_rx",
                    frequency_band="fm_broadcast_band",
                    raw_response="",
                )

        monkeypatch.setattr(
            "tools.offline.demo_cache.SignalClassifier", CountingClassifier
        )
        monkeypatch.setattr(sys, "argv", [
            "generate_demo_cache.py",
            "--files",
            str(meta_path),
            "--cache",
            str(cache_path),
        ])
        monkeypatch.setattr(
            "tools.offline.demo_cache.SignalStore", lambda path: MagicMock(
                query=lambda vector, n_results=5: {
                    "metadatas": [[{"label": "fm_broadcast"}]],
                    "distances": [[0.01]],
                },
            ),
        )

        exit_code = main(["demo-cache", *sys.argv[1:]])

        assert exit_code == 0
        cache = json.loads(cache_path.read_text())
        file_entry = next(iter(cache["files"].values()))
        assert set(file_entry["chunks"].keys()) == {"0", "1", "2"}
        assert call_count["n"] == 3


class TestFailures:
    """Malformed files and cap breaches are reported clearly."""

    def test_malformed_file_exits_non_zero(self, tmp_path, monkeypatch, capsys):
        bad_path = tmp_path / "capture_98000000hz_20260819_000000.sigmf-meta"
        bad_path.write_text("not sigmf {{")
        cache_path = tmp_path / "cache.json"
        exit_code = _run_main(monkeypatch, [
            "--files",
            str(bad_path),
            "--cache",
            str(cache_path),
        ])
        assert exit_code == 1
        out = capsys.readouterr().out
        assert "ERROR" in out

    def test_missing_file_exits_non_zero(self, tmp_path, monkeypatch, capsys):
        missing = tmp_path / "nope.sigmf-meta"
        cache_path = tmp_path / "cache.json"
        exit_code = _run_main(monkeypatch, [
            "--files",
            str(missing),
            "--cache",
            str(cache_path),
        ])
        assert exit_code == 1
        assert "file not found" in capsys.readouterr().out

    def test_sequence_entry_cap_exits_non_zero(self, tmp_path, monkeypatch, capsys):
        """A fingerprint_sequence over MAX_SEQUENCE_ENTRIES is rejected."""
        samples = np.zeros(MAX_SEQUENCE_ENTRIES + 1, dtype=np.complex64)
        fingerprint = _expected_fingerprint(
            samples[:2048], _FREQ_HZ, _SAMPLE_RATE_HZ, "fm_broadcast"
        )
        sequence = [
            {
                **fingerprint,
                "sample_start": i,
                "sample_count": 1,
                "timestamp_sec": i / _SAMPLE_RATE_HZ,
            }
            for i in range(MAX_SEQUENCE_ENTRIES + 1)
        ]
        meta_path = save_recording(
            samples,
            freq_hz=_FREQ_HZ,
            sample_rate_hz=_SAMPLE_RATE_HZ,
            device="hackrf",
            fingerprint_sequence=sequence,
            output_dir=tmp_path,
        )
        cache_path = tmp_path / "cache.json"
        exit_code = _run_main(monkeypatch, [
            "--files",
            str(meta_path),
            "--cache",
            str(cache_path),
        ])
        assert exit_code == 1
        out = capsys.readouterr().out
        assert "cap" in out.lower()

    def test_failed_file_does_not_abort_good_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        """Cache good files and box failed-file details, returning 1."""
        good_path = _build_one_shot(tmp_path)
        bad_path = tmp_path / "bad.sigmf-meta"
        bad_path.write_text("not sigmf")
        cache_path = tmp_path / "cache.json"
        fake_result = ClassificationResult(
            signal_type="fm_broadcast",
            confidence="high",
            confidence_score=0.9,
            novel=False,
            reasoning="test",
            au_legal_status="legal_rx",
            frequency_band="fm_broadcast_band",
            raw_response="",
        )
        _patch_classifier(monkeypatch, fake_result)
        monkeypatch.setattr(sys, "argv", [
            "generate_demo_cache.py",
            "--files",
            str(bad_path),
            str(good_path),
            "--cache",
            str(cache_path),
        ])
        monkeypatch.setattr(
            "tools.offline.demo_cache.SignalStore", lambda path: MagicMock(),
        )

        exit_code = main(["demo-cache", *sys.argv[1:]])

        assert exit_code == 1
        cache = json.loads(cache_path.read_text())
        assert len(cache["files"]) == 1
        file_entry = next(iter(cache["files"].values()))
        assert file_entry["path"] == str(good_path.resolve())
        output = capsys.readouterr().out
        assert "╭─ Demo cache built " in output
        assert "╭─ Failed files " in output
        assert "Failed files: 1" in output
        assert "bad.sigmf-meta" in output


@pytest.mark.parametrize("fake_tty", [False, True])
def test_demo_cache_output_without_ansi(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str], fake_tty: bool,
) -> None:
    """Capture and NO_COLOR on a fake TTY suppress demo-cache ANSI escapes."""
    monkeypatch.delenv("NO_COLOR", raising=False)
    if fake_tty:
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        monkeypatch.setenv("NO_COLOR", "1")
    good = _build_one_shot(tmp_path)
    bad = tmp_path / "bad.sigmf-meta"
    bad.write_text("not sigmf")
    assert main([
        "demo-cache", "--files", str(good), str(bad), "--dry-run",
    ]) == 1
    output = capsys.readouterr().out
    assert "╭─ Dry run " in output
    assert "Total expected chunks: 1" in output
    assert "ERROR: bad.sigmf-meta" in output
    assert "Dry run failed for 1 file(s)." in output
    assert "\x1b[" not in output
