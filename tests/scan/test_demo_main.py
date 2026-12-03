"""
tests/scan/test_demo_main.py
Mimir RF Scanner — Phase 76 scan.py demo-mode dispatch tests

PURPOSE
-------
Tests for ``scan.py`` argument parsing and the demo-mode branch in
``main()``. Proves that ``--demo`` skips hardware detection, skips device
construction, skips ACARS and AIS, and enables automatic ADS-B replay only
when the first capture is near 1090 MHz. Explicit ADS-B replay warns when
the dashboard will show not tuned. The live path requests a helper-process
receiver.

Run with:
    uv run pytest tests/scan/test_demo_main.py -v
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent.parent.parent))

from core.pipeline.capture import save_capture
from core.pipeline.fft import compute_psd
from core.pipeline.features import fingerprint_spectrum
from dashboard.shared_state import BAND_PROFILES
from dashboard.server import record_hw_error
from scan import _find_adsb_demo_file, _first_capture_frequency_hz, main


_FREQ_HZ = 98_000_000
_SAMPLE_RATE_HZ = 2_000_000


def _make_samples(num_samples: int = 16_384, seed: int = 42) -> np.ndarray:
    """Reproducible synthetic noise IQ."""
    rng = np.random.default_rng(seed)
    return (
        rng.standard_normal(num_samples) + 1j * rng.standard_normal(num_samples)
    ).astype(np.complex64)


def _expected_fingerprint(samples, freq_hz, sample_rate_hz, band_key):
    """Fingerprint computed with the band profile parameterisation."""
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
    """Write a real one-shot SigMF capture at 98 MHz."""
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


def _write_cache(path: Path) -> None:
    """Write a minimal valid demo cache JSON."""
    path.parent.mkdir(parents=True, exist_ok=True)
    cache = {
        "version": 1,
        "device_driver": "hackrf",
        "files": {
            "abc": {
                "path": "/tmp/demo.sigmf-meta",
                "device_profile": "hackrf",
                "chunks": {
                    "0": {
                        "signal_type": "fm_broadcast",
                        "confidence": "high",
                        "confidence_score": 0.94,
                        "novel": False,
                        "reasoning": "Demo cache hit.",
                        "au_legal_status": "legal_rx",
                        "frequency_band": "fm_broadcast_band",
                        "raw_response": "{}",
                    }
                },
            }
        },
    }
    path.write_text(json.dumps(cache), encoding="utf-8")


def _patch_dependencies():
    """Return a context manager stack of patches for the demo branch."""
    # Each patch is applied via a context manager; the caller uses them
    # in a ``with`` chain.
    p_start_server = patch("scan.start_server")
    p_scanner = patch("scan.ScanRunner")
    p_demo_classifier = patch("scan.DemoSignalClassifier")
    p_demo_producer = patch("scan.DemoProducer")
    p_detect_device = patch("scan.detect_device")
    p_build_device = patch("scan.build_device")
    p_acars = patch("scan.AcarsSubscriber")
    p_ais = patch("scan.AisSubscriber")
    p_adsb = patch("scan.AdsbSubscriber")
    p_load_config = patch("scan.load_config")
    p_signal_store = patch("scan.SignalStore")
    p_embedder = patch("scan.SpectrumEmbedder")
    p_adsb_demo = patch("scan.AdsbDemoProducer")
    return (
        p_start_server,
        p_scanner,
        p_demo_classifier,
        p_demo_producer,
        p_detect_device,
        p_build_device,
        p_acars,
        p_ais,
        p_adsb,
        p_load_config,
        p_signal_store,
        p_embedder,
        p_adsb_demo,
    )


def _apply_patches(patches):
    """Enter all patches and return their mock objects plus a cleanup list."""
    mocks = []
    stack = []
    for p in patches:
        cm = p
        m = cm.start()
        mocks.append(m)
        stack.append(cm)

    # Configure the most common mocks so callers don't have to.
    mocks[0].return_value._broadcast_spectrum_fn = MagicMock()
    mocks[0]._broadcast_spectrum_fn = MagicMock()
    mocks[10].return_value = MagicMock()
    # AdsbDemoProducer mock needs the same shape as the real instance for
    # scan.py's finally block.
    mocks[12].return_value._thread = MagicMock()
    mocks[12].return_value._stop_event = MagicMock()

    return mocks, stack


def _stop_all(stack):
    """Exit all patches in reverse order."""
    for cm in reversed(stack):
        cm.stop()


# ── Argument-parsing tests ───────────────────────────────────────────────────

class TestDemoArgumentValidation:
    """Tests for the new --demo / --demo-files / --demo-cache arguments."""

    @patch.object(sys, "argv", ["scan.py", "--demo", "--device", "hackrf"])
    def test_demo_and_device_are_mutually_exclusive(self) -> None:
        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code != 0

    @patch.object(sys, "argv", ["scan.py", "--demo"])
    def test_demo_without_demo_files_errors(self) -> None:
        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code != 0


class TestFirstCaptureFrequencyHz:
    """Check first-capture frequency lookup independently of replay suitability."""

    def test_valid_capture_returns_frequency(self, tmp_path: Path) -> None:
        """Read the frequency from a real main demo capture."""
        meta_path = _build_one_shot(tmp_path)

        assert _first_capture_frequency_hz(meta_path) == _FREQ_HZ

    @pytest.mark.parametrize(
        "captures",
        [
            [], [{}], [{"core:frequency": float("nan")}],
            [{"core:frequency": float("inf")}],
        ],
    )
    def test_missing_or_non_finite_frequency_returns_none(
        self, captures: list[dict], caplog: pytest.LogCaptureFixture
    ) -> None:
        """Return None and a DEBUG diagnostic for absent or non-finite metadata."""
        meta = MagicMock()
        meta.get_captures.return_value = captures

        with patch("scan._load_sigmf", return_value=meta):
            with caplog.at_level("DEBUG", logger="scan"):
                frequency = _first_capture_frequency_hz(Path("demo.sigmf-meta"))
                assert frequency is None

        assert "Could not read first capture frequency" in caplog.text


class TestFindAdsbDemoFile:
    """Check ADS-B candidate selection without starting replay components."""

    def test_skips_fm_and_returns_first_adsb_file(self, tmp_path: Path) -> None:
        """Skip a real FM capture and select the first suitable ADS-B file."""
        fm_path = _build_one_shot(tmp_path)
        adsb_paths = [
            save_capture(
                _make_samples(),
                freq_hz=1_090_000_000,
                sample_rate_hz=_SAMPLE_RATE_HZ,
                output_dir=tmp_path,
            )
            for _ in range(2)
        ]

        assert _find_adsb_demo_file([fm_path, *adsb_paths]) == adsb_paths[0]
        assert _find_adsb_demo_file([fm_path]) is None

    @pytest.mark.parametrize(
        ("sample_rate", "captures", "sample_count"),
        [
            (1_000_000, [{"core:frequency": 1_090_000_000}], 16_384),
            (2_000_000, [{}], 16_384),
            (2_000_000, [], 16_384),
            (2_000_000, [{"core:frequency": float("nan")}], 16_384),
            (2_000_000, [{"core:frequency": float("inf")}], 16_384),
            (2_000_000, [{"core:frequency": 1_090_000_000}], 0),
        ],
    )
    def test_skips_unsuitable_metadata(
        self, sample_rate: float, captures: list[dict], sample_count: int
    ) -> None:
        """Reject wrong rates, missing or non-finite frequencies, and no samples."""
        unsuitable_path = Path("unsuitable.sigmf-meta")
        valid_path = Path("valid.sigmf-meta")
        unsuitable = MagicMock(sample_rate=sample_rate, sample_count=sample_count)
        unsuitable.get_captures.return_value = captures
        valid = MagicMock(sample_rate=2_000_000, sample_count=16_384)
        valid.get_captures.return_value = [{"core:frequency": 1_090_000_000}]

        with patch("scan._load_sigmf", side_effect=[unsuitable, valid]):
            assert _find_adsb_demo_file([unsuitable_path, valid_path]) == valid_path
        with patch("scan._load_sigmf", return_value=unsuitable):
            assert _find_adsb_demo_file([unsuitable_path]) is None

    def test_no_candidates_returns_none(self) -> None:
        """An empty candidate list has no ADS-B replay file."""
        assert _find_adsb_demo_file([]) is None


# ── Branch dispatch tests ─────────────────────────────────────────────────────

class TestDemoBranch:
    """Tests proving the demo branch executes and skips live-only setup."""

    @pytest.mark.parametrize("explicit_adsb", [False, True])
    def test_adsb_demo_uses_main_capture_unless_explicit(
        self, tmp_path: Path, explicit_adsb: bool
    ) -> None:
        """Use a suitable main capture by default, with an explicit path winning."""
        meta_path = save_capture(
            _make_samples(),
            freq_hz=1_090_000_000,
            sample_rate_hz=_SAMPLE_RATE_HZ,
            output_dir=tmp_path,
        )
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)
        expected_path = meta_path
        argv = [
            "scan.py", "--demo", "--demo-files", str(meta_path),
            "--demo-cache", str(cache_path),
        ]
        if explicit_adsb:
            expected_path = tmp_path / "explicit.sigmf-meta"
            expected_path.touch()
            argv.extend(["--demo-files-adsb", str(expected_path)])

        mocks, stack = _apply_patches(_patch_dependencies())
        mocks[1].return_value.start_ai_only.side_effect = KeyboardInterrupt
        try:
            with patch.object(sys, "argv", argv):
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 0
            mocks[12].assert_called_once_with(
                sigmf_path=expected_path,
                adsb_subscriber=mocks[8].return_value,
            )
            mocks[12].return_value.start.assert_called_once()
        finally:
            _stop_all(stack)

    def test_demo_device_attributes(self, tmp_path: Path) -> None:
        """DemoDevice.is_open is False, close() is a no-op, and any other
        attribute access raises NotImplementedError after a required exit 0."""
        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            _mock_start_server,
            mock_scanner,
            _mock_demo_classifier,
            _mock_demo_producer,
            _mock_detect_device,
            _mock_build_device,
            _mock_acars,
            _mock_ais,
            _mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            _mock_adsb_demo,
        ) = mocks

        mock_scanner.return_value.start_ai_only.side_effect = KeyboardInterrupt

        with patch.object(sys, "argv", [
            "scan.py",
            "--demo",
            "--demo-files", str(meta_path),
            "--demo-cache", str(cache_path),
        ]):
            try:
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 0
            finally:
                _stop_all(stack)

        assert mock_scanner.call_count == 1
        demo_device = mock_scanner.call_args[0][0]
        assert demo_device.is_open is False
        demo_device.close()  # no-op, must not raise
        with pytest.raises(NotImplementedError):
            demo_device.read_samples(1)

    def test_demo_branch_sets_shared_state_current_device(
        self, tmp_path: Path
    ) -> None:
        """Demo mode writes the real device driver key to
        shared_state.current_device before starting the producer and exits 0."""
        import dashboard.shared_state as shared_state

        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        # Save original value for restoration.
        original_device = shared_state.current_device

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            _mock_start_server,
            mock_scanner,
            _mock_demo_classifier,
            _mock_demo_producer,
            _mock_detect_device,
            _mock_build_device,
            _mock_acars,
            _mock_ais,
            _mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            _mock_adsb_demo,
        ) = mocks

        mock_scanner.return_value.start_ai_only.side_effect = KeyboardInterrupt

        with patch.object(sys, "argv", [
            "scan.py",
            "--demo",
            "--demo-files", str(meta_path),
            "--demo-cache", str(cache_path),
        ]):
            try:
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 0
            finally:
                _stop_all(stack)
                shared_state.current_device = original_device

        assert shared_state.current_device == "hackrf"

    def test_demo_branch_skips_hardware_and_non_adsb_subscribers(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """FM demo skips hardware and decoders and injects error accounting."""
        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        # An existing default must not enable ADS-B when the main file is FM.
        default_adsb_path = (
            tmp_path / "data" / "captures" /
            "capture_1090030000hz_20260820_153307.sigmf-meta"
        )
        default_adsb_path.parent.mkdir(parents=True, exist_ok=True)
        default_adsb_path.touch()
        monkeypatch.chdir(tmp_path)

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            mock_start_server,
            mock_scanner,
            mock_demo_classifier,
            mock_demo_producer,
            mock_detect_device,
            mock_build_device,
            mock_acars,
            mock_ais,
            mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            mock_adsb_demo,
        ) = mocks

        # Simulate the AI loop returning quickly.
        mock_scanner.return_value.start_ai_only.side_effect = KeyboardInterrupt

        with patch.object(sys, "argv", [
            "scan.py",
            "--demo",
            "--demo-files", str(meta_path),
            "--demo-cache", str(cache_path),
        ]):
            try:
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 0
            finally:
                _stop_all(stack)

        mock_detect_device.assert_not_called()
        mock_build_device.assert_not_called()
        mock_acars.assert_not_called()
        mock_ais.assert_not_called()
        # The active frequency follows the first file, so ADS-B stays off.
        mock_adsb.assert_not_called()
        mock_adsb_demo.assert_not_called()
        mock_demo_classifier.assert_called_once()
        mock_demo_producer.assert_called_once()
        mock_scanner.return_value.start_ai_only.assert_called_once()
        assert mock_scanner.call_args.kwargs["on_hw_error"] is record_hw_error
        mock_start_server.assert_called_once()

    @pytest.mark.parametrize("later_adsb", [False, True])
    def test_fm_main_disables_automatic_adsb_replay(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture, later_adsb: bool,
    ) -> None:
        """Keep ADS-B off for FM first, despite a default or later ADS-B capture."""
        meta_path = _build_one_shot(tmp_path)
        demo_files = [meta_path]
        if later_adsb:
            demo_files.append(save_capture(
                _make_samples(),
                freq_hz=1_090_000_000,
                sample_rate_hz=_SAMPLE_RATE_HZ,
                output_dir=tmp_path,
            ))
        default_adsb_path = (
            tmp_path / "data" / "captures" /
            "capture_1090030000hz_20260820_153307.sigmf-meta"
        )
        default_adsb_path.parent.mkdir(parents=True, exist_ok=True)
        default_adsb_path.touch()
        monkeypatch.chdir(tmp_path)
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        mocks, stack = _apply_patches(_patch_dependencies())
        mocks[1].return_value.start_ai_only.side_effect = KeyboardInterrupt
        try:
            with caplog.at_level("INFO", logger="scan"):
                with patch.object(sys, "argv", [
                    "scan.py", "--demo", "--demo-files",
                    *(str(path) for path in demo_files),
                    "--demo-cache", str(cache_path),
                ]):
                    with pytest.raises(SystemExit) as exc_info:
                        main()
                    assert exc_info.value.code == 0
            mocks[8].assert_not_called()
            mocks[12].assert_not_called()
            assert any(
                record.levelname == "INFO"
                and "ADS-B decode path is off" in record.getMessage()
                and "--demo-files-adsb" in record.getMessage()
                for record in caplog.records
            )
        finally:
            _stop_all(stack)

    def test_fm_main_with_explicit_adsb_replay_warns_not_tuned(
        self, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Replay explicit ADS-B for an FM main, warning about hidden aircraft."""
        meta_path = _build_one_shot(tmp_path)
        explicit_path = save_capture(
            _make_samples(),
            freq_hz=1_090_000_000,
            sample_rate_hz=_SAMPLE_RATE_HZ,
            output_dir=tmp_path,
        )
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        mocks, stack = _apply_patches(_patch_dependencies())
        mocks[1].return_value.start_ai_only.side_effect = KeyboardInterrupt
        try:
            with caplog.at_level("WARNING", logger="scan"):
                with patch.object(sys, "argv", [
                    "scan.py", "--demo", "--demo-files", str(meta_path),
                    "--demo-cache", str(cache_path),
                    "--demo-files-adsb", str(explicit_path),
                ]):
                    with pytest.raises(SystemExit) as exc_info:
                        main()
                    assert exc_info.value.code == 0
            mocks[8].assert_called_once()
            mocks[12].assert_called_once_with(
                sigmf_path=explicit_path,
                adsb_subscriber=mocks[8].return_value,
            )
            mocks[12].return_value.start.assert_called_once()
            assert any(
                record.levelname == "WARNING"
                and "not tuned to ADS-B" in record.getMessage()
                and "98.000 MHz" in record.getMessage()
                and "/radar" in record.getMessage()
                and str(explicit_path) in record.getMessage()
                for record in caplog.records
            )
        finally:
            _stop_all(stack)

    def test_demo_cache_missing_exits_with_error(
        self, tmp_path: Path
    ) -> None:
        """Require exit 1 when the demo cache is missing."""
        meta_path = _build_one_shot(tmp_path)
        missing_cache = tmp_path / "no_cache.json"

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            _mock_start_server,
            mock_scanner,
            _mock_demo_classifier,
            _mock_demo_producer,
            mock_detect_device,
            mock_build_device,
            mock_acars,
            mock_ais,
            mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            _mock_adsb_demo,
        ) = mocks

        with patch.object(sys, "argv", [
            "scan.py",
            "--demo",
            "--demo-files", str(meta_path),
            "--demo-cache", str(missing_cache),
        ]):
            try:
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 1
            finally:
                _stop_all(stack)

        mock_detect_device.assert_not_called()
        mock_build_device.assert_not_called()
        mock_acars.assert_not_called()
        mock_ais.assert_not_called()
        mock_adsb.assert_not_called()

    @pytest.mark.skipif(sys.platform != "linux", reason="Requires /proc/self/fd")
    def test_invalid_demo_json_exits_without_leaking_file_descriptor(
        self, tmp_path: Path
    ) -> None:
        """Require exit 1 with no open malformed metadata file or startup."""
        meta_path = tmp_path / "invalid.sigmf-meta"
        meta_path.write_text("{invalid JSON", encoding="utf-8")
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        try:
            with patch.object(sys, "argv", [
                "scan.py",
                "--demo",
                "--demo-files", str(meta_path),
                "--demo-cache", str(cache_path),
            ]):
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 1

            # Retain exc_info so exception tracebacks cannot release a leaked
            # SigMF handle before the descriptor check observes it.
            for descriptor in Path("/proc/self/fd").iterdir():
                try:
                    target = descriptor.readlink()
                except FileNotFoundError:
                    # Descriptors can close between listing and readlink.
                    continue
                assert target != meta_path.resolve()

            # Config loading precedes metadata parsing; other dependencies
            # must never be constructed or started for malformed metadata.
            for mock in mocks[:9] + mocks[10:]:
                mock.assert_not_called()
        finally:
            _stop_all(stack)

    def test_demo_files_missing_exits_with_error(
        self, tmp_path: Path
    ) -> None:
        missing_file = tmp_path / "missing.sigmf-meta"

        with pytest.raises(SystemExit) as exc_info:
            with patch.object(sys, "argv", [
                "scan.py",
                "--demo",
                "--demo-files", str(missing_file),
                "--demo-cache", str(tmp_path / "cache.json"),
            ]):
                main()

        assert exc_info.value.code == 1

    def test_explicit_adsb_demo_file_missing_exits_with_error(
        self, tmp_path: Path
    ) -> None:
        """Require exit 1 for a missing explicit ADS-B file before setup."""
        meta_path = _build_one_shot(tmp_path)
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)
        missing_adsb = tmp_path / "missing_adsb.sigmf-meta"

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            mock_start_server,
            mock_scanner,
            mock_demo_classifier,
            mock_demo_producer,
            mock_detect_device,
            mock_build_device,
            mock_acars,
            mock_ais,
            mock_adsb,
            mock_load_config,
            mock_store,
            mock_embedder,
            mock_adsb_demo,
        ) = mocks

        try:
            with patch.object(sys, "argv", [
                "scan.py",
                "--demo",
                "--demo-files", str(meta_path),
                "--demo-cache", str(cache_path),
                "--demo-files-adsb", str(missing_adsb),
            ]):
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 1
        finally:
            _stop_all(stack)

        mock_start_server.assert_not_called()
        mock_scanner.assert_not_called()
        mock_demo_classifier.assert_not_called()
        mock_demo_producer.assert_not_called()
        mock_detect_device.assert_not_called()
        mock_build_device.assert_not_called()
        mock_acars.assert_not_called()
        mock_ais.assert_not_called()
        mock_adsb.assert_not_called()
        mock_load_config.assert_not_called()
        mock_store.assert_not_called()
        mock_embedder.assert_not_called()
        mock_adsb_demo.assert_not_called()

    def test_missing_default_adsb_demo_path_graceful_degradation(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Handle an absent default for a 1090 MHz main at an unsuitable rate."""
        meta_path = save_capture(
            _make_samples(),
            freq_hz=1_090_000_000,
            sample_rate_hz=1_000_000,
            output_dir=tmp_path,
        )
        cache_path = tmp_path / "demo_cache.json"
        _write_cache(cache_path)

        # The main frequency enables selection, but its sample rate rejects
        # it as an ADS-B source. Run where the fallback default is absent.
        monkeypatch.chdir(tmp_path)

        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            mock_start_server,
            mock_scanner,
            mock_demo_classifier,
            mock_demo_producer,
            _mock_detect_device,
            _mock_build_device,
            _mock_acars,
            _mock_ais,
            mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            mock_adsb_demo,
        ) = mocks

        mock_scanner.return_value.start_ai_only.side_effect = KeyboardInterrupt

        with caplog.at_level("WARNING"):
            with patch.object(sys, "argv", [
                "scan.py",
                "--demo",
                "--demo-files", str(meta_path),
                "--demo-cache", str(cache_path),
            ]):
                try:
                    with pytest.raises(SystemExit) as exc_info:
                        main()
                    assert exc_info.value.code == 0
                finally:
                    _stop_all(stack)

        mock_adsb.assert_not_called()
        mock_adsb_demo.assert_not_called()
        mock_demo_classifier.assert_called_once()
        mock_demo_producer.assert_called_once()
        mock_start_server.assert_called_once()
        assert "ADS-B demo file not found" in caplog.text


class TestLiveBranch:
    """Tests proving the non-demo path remains the live hardware path."""

    @patch("llm.classifier.requests.get")
    def test_live_path_calls_detect_and_build_device(self, mock_get: MagicMock) -> None:
        """Require a helper-process live receiver and exit 0 after mocked cleanup."""
        patches = _patch_dependencies()
        mocks, stack = _apply_patches(patches)
        (
            mock_start_server,
            mock_scanner,
            _mock_demo_classifier,
            _mock_demo_producer,
            mock_detect_device,
            mock_build_device,
            mock_acars,
            mock_ais,
            mock_adsb,
            _mock_load_config,
            _mock_store,
            _mock_embedder,
            _mock_adsb_demo,
        ) = mocks

        fake_device = MagicMock()
        fake_device.driver = "hackrf"
        fake_device.is_open = True
        fake_device.close = MagicMock()
        mock_build_device.return_value = fake_device

        fake_detected = MagicMock()
        fake_detected.driver = "hackrf"
        fake_detected.display_name = "HackRF One"
        mock_detect_device.return_value = fake_detected

        mock_scanner.return_value.run.side_effect = KeyboardInterrupt

        # Fake a reachable LLM so check_connection() does not try real HTTP.
        mock_response = MagicMock()
        mock_response.raise_for_status.return_value = None
        mock_get.return_value = mock_response

        with patch.object(sys, "argv", ["scan.py", "--device", "hackrf"]):
            try:
                with pytest.raises(SystemExit) as exc_info:
                    main()
                assert exc_info.value.code == 0
            finally:
                _stop_all(stack)

        mock_detect_device.assert_called_once()
        config = _mock_load_config.return_value
        mock_build_device.assert_called_once_with(
            "hackrf",
            lna_gain_db=config.lna_gain_db,
            vga_gain_db=config.vga_gain_db,
            amp_enable=config.amp_enable,
            helper_process=True,
        )
        mock_acars.assert_called_once()
        mock_ais.assert_called_once()
        mock_adsb.assert_called_once()
        mock_scanner.return_value.run.assert_called_once()
        fake_device.close.assert_called_once()
