"""Check read-only statistics against real temporary SigMF files, without SDRs."""

import argparse
import ast
import json
from pathlib import Path

import numpy as np
import pytest

from core.config.bands import resolve_band_profile
from core.pipeline.capture import save_capture, save_recording
from core.pipeline.fft import DEFAULT_NFFT
from core.pipeline.scanner import _should_fire_trigger as scanner_trigger
from tools.offline import stats
from tools.offline.cli import main

FREQUENCY = 98_000_000
SAMPLE_RATE = 2_048_000


def _fingerprint(value: float | None = 10.0) -> dict:
    """Build all seven saved measurement fields with a controllable SNR."""
    return {
        "snr_db": value,
        "bandwidth_hz": 0.0,
        "peak_power_db": -20.0,
        "noise_floor_db": -40.0,
        "spectral_flatness": 0.1,
        "peak_freq_hz": float(FREQUENCY),
        "occupied_bins": 0,
    }


def _recording(
    tmp_path: Path,
    frames: list[dict],
    samples: np.ndarray | None = None,
    frequency: float = FREQUENCY,
) -> Path:
    """Save real Record-mode metadata with one valid sample slice per frame."""
    if samples is None:
        samples = np.full(len(frames) * 4, 0.1 + 0.2j, dtype=np.complex64)
    sequence = [
        {**frame, "sample_start": index, "sample_count": 1,
         "timestamp_sec": index / SAMPLE_RATE}
        for index, frame in enumerate(frames)
    ]
    return save_recording(
        samples, frequency, SAMPLE_RATE, "hackrf", sequence, output_dir=tmp_path,
    )


def _update_globals(path: Path, updates: dict) -> None:
    """Alter fixture metadata on disk without replacing the real file reader."""
    metadata = json.loads(path.read_text())
    metadata["global"].update(updates)
    path.write_text(json.dumps(metadata))


def test_receiver_settings_displayed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Show configured gain, cycle threshold and antenna from metadata."""
    path = save_capture(
        np.zeros(256, dtype=np.complex64), FREQUENCY, SAMPLE_RATE,
        output_dir=tmp_path, fingerprint=_fingerprint(),
        receiver_settings={
            "gain": {"gain_db": 40.0}, "signal_threshold_db": 12.25,
            "antenna": "test antenna",
        },
    )
    assert main(["stats", str(path)]) == 0
    assert (
        "Receiver settings: gain {'gain_db': 40.0}, threshold 12.25, "
        "antenna test antenna"
    ) in capsys.readouterr().out


@pytest.mark.parametrize("settings", [
    None, "invalid", {},
    {"gain": None, "signal_threshold_db": None, "antenna": None},
])
def test_missing_receiver_settings_displayed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], settings: object,
) -> None:
    """Old files and invalid or incomplete settings show explicit unknowns."""
    path = _recording(tmp_path, [_fingerprint()])
    if settings is not None:
        _update_globals(path, {"mimir:receiver_settings": settings})
    assert main(["stats", str(path)]) == 0
    expected = (
        "Receiver settings: gain not recorded, threshold not recorded, "
        "antenna not recorded"
        if isinstance(settings, dict) else "Receiver settings: not recorded"
    )
    assert expected in capsys.readouterr().out


def test_record_spreads(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Render correct finite counts and percentiles from a real recording."""
    frames = [_fingerprint(value) for value in (0.0, 10.0, 20.0, None)]
    frames[0]["spectral_flatness"] = None
    frames[1]["spectral_flatness"] = float("nan")
    frames[2]["spectral_flatness"] = float("inf")
    frames[3]["spectral_flatness"] = -float("inf")
    path = _recording(tmp_path, frames)
    assert main(["stats", str(path)]) == 0
    rows = {parts[0]: parts[1:] for line in capsys.readouterr().out.splitlines()
            if (parts := line.split()) and parts[0] in stats.SPREAD_FIELDS}
    assert rows["snr_db"] == ["3", "0", "10", "18", "19.8", "20"]
    assert rows["bandwidth_hz"] == ["4", "0", "0", "0", "0", "0"]
    assert rows["peak_power_db"] == ["4"] + ["-20"] * 5
    assert rows["noise_floor_db"] == ["4"] + ["-40"] * 5
    assert rows["spectral_flatness"] == ["0"] + ["---"] * 5


def test_centre_spike_and_trigger(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Count one-bin peaks and ordered rising edges, suppressing the first frame."""
    minimum = resolve_band_profile("fm_broadcast", "hackrf")[
        "trigger_min_bandwidth_hz"
    ]
    widths = [minimum, minimum - 1, minimum, minimum + 1, 0, minimum]
    frames = [
        {**_fingerprint(), "bandwidth_hz": width,
         "peak_freq_hz": FREQUENCY + offset}
        for width, offset in zip(widths, [0, 1000, -1000, 1001, -1001, 2000])
    ]
    assert SAMPLE_RATE / DEFAULT_NFFT == 1000
    assert main(["stats", str(_recording(tmp_path, frames))]) == 0
    output = capsys.readouterr().out
    assert "Centre spike heuristic: 3/6 frames (50.00%)" in output
    assert "DC artefact or a real signal at centre" in output
    assert "Bandwidth at or above minimum: 4/6 frames" in output
    assert "Rising-edge fires: 2" in output
    assert "provisional (rf#71)" in output
    assert "resolves to fm_broadcast" in output
    assert "the file does not record that threshold" in output


def test_recorded_trigger_threshold(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Report the saved threshold and its first-cycle recording semantics."""
    path = save_capture(
        np.zeros(256, dtype=np.complex64), FREQUENCY, SAMPLE_RATE,
        output_dir=tmp_path, fingerprint=_fingerprint(),
        receiver_settings={"signal_threshold_db": 12.25},
    )
    assert main(["stats", str(path)]) == 0
    output = capsys.readouterr().out
    assert (
        "Stored fingerprints used the threshold recorded in the file: "
        "12.25 (a recording stores its first cycle's)."
    ) in output
    assert "the file does not record that threshold" not in output


@pytest.mark.parametrize("threshold", [None, "12", True])
def test_invalid_recorded_trigger_threshold(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], threshold: object,
) -> None:
    """Keep the legacy threshold message for invalid receiver-setting values."""
    path = _recording(tmp_path, [_fingerprint()])
    _update_globals(path, {
        "mimir:receiver_settings": {"signal_threshold_db": threshold},
    })
    assert main(["stats", str(path)]) == 0
    assert (
        "Stored fingerprints used the threshold in force at record time; "
        "the file does not record that threshold."
    ) in capsys.readouterr().out


@pytest.mark.parametrize(
    ("previous", "current", "minimum", "expected"),
    [(None, 10, 10, False), (9, 10, 10, True), (10, 10, 10, False),
     (11, 12, 10, False), (11, 9, 10, False), (0, 20, None, False),
     (False, 20, 10, False), (0, True, 1, False), (0, 1, True, False),
     ("0", 20, 10, False), (0, "20", 10, False), (0, None, 10, False),
     (0, 20, "10", False), (float("nan"), 20, 10, False)],
)
def test_trigger_matches_scanner(
    previous: object, current: object, minimum: object, expected: bool,
) -> None:
    """Preserve the scanner's numeric, boolean and equality edge semantics."""
    assert stats._should_fire_trigger(previous, current, minimum) is expected
    assert stats._should_fire_trigger(previous, current, minimum) == (
        scanner_trigger(previous, current, minimum)
    )


def test_no_exact_band(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Avoid nearest-band thresholds when the saved centre has no exact match."""
    path = _recording(tmp_path, [_fingerprint()], frequency=99_000_000)
    assert main(["stats", str(path)]) == 0
    output = capsys.readouterr().out
    assert "no matching band" in output
    assert "signal_threshold_db" not in output
    assert "Rising-edge fires" not in output


def test_non_armable_band(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Report an exact band with no configured trigger minimum as not armable."""
    path = _recording(tmp_path, [_fingerprint()], frequency=129_125_000)
    assert main(["stats", str(path)]) == 0
    output = capsys.readouterr().out
    assert "Band: acars" in output
    assert "not armable" in output
    assert "Rising-edge fires" not in output


@pytest.mark.parametrize("clipped", [False, True])
def test_chunked_clipping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str], clipped: bool,
) -> None:
    """Read real SigMF chunks and find a component peak in the last short chunk."""
    monkeypatch.setattr(stats, "CLIP_CHUNK_SAMPLES", 4)
    samples = np.full(11, 0.1 + 0.2j, dtype=np.complex64)
    samples[-1] = 1.0 - 1.0j if clipped else 0.1 - 0.5j
    path = _recording(tmp_path, [_fingerprint()], samples=samples)
    before = {item: item.read_bytes() for item in tmp_path.iterdir()}
    assert main(["stats", str(path)]) == 0
    output = capsys.readouterr().out
    assert "full scale 1.0" in output
    if clipped:
        assert "Peak absolute I or Q component: 1; 0.000 dBFS" in output
        assert "1/11 (9.09%)" in output
        assert "clipping suspected" in output
    else:
        assert "Peak absolute I or Q component: 0.5; -6.021 dBFS" in output
        assert "0/11 (0.00%)" in output
        assert "no clipping found" in output
    assert {item: item.read_bytes() for item in tmp_path.iterdir()} == before


def test_one_shot_data_path(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Treat a one-shot fingerprint as one frame and accept the data sibling."""
    path = save_capture(
        np.zeros(5, dtype=np.complex64), FREQUENCY, SAMPLE_RATE,
        output_dir=tmp_path, fingerprint=_fingerprint(),
    )
    assert main(["stats", str(path.with_suffix(".sigmf-data"))]) == 0
    output = capsys.readouterr().out
    assert "frames: 1; samples: 5" in output
    assert "Rising-edge fires: 0" in output
    assert "-inf dBFS" in output


def test_bad_path_continues(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Return failure for one bad file while still summarising the next file."""
    good = _recording(tmp_path, [_fingerprint()])
    bad = tmp_path / "missing.sigmf-meta"
    assert main(["stats", str(bad), str(good)]) == 1
    output = capsys.readouterr().out
    assert f"ERROR: {bad}" in output
    assert f"File: {good}" in output
    assert "no clipping found" in output


@pytest.mark.parametrize("arguments", [[], ["x.sigmf-meta", "--json", "x.json"]])
def test_positional_paths_only(arguments: list[str]) -> None:
    """Reject missing paths and custom options with argparse's error code."""
    with pytest.raises(SystemExit) as error:
        main(["stats", *arguments])
    assert error.value.code == 2


@pytest.mark.parametrize("sample_rate", [0, -1, float("nan"), float("inf"), None])
def test_invalid_sample_rate(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], sample_rate: object,
) -> None:
    """Reject non-positive, non-finite and null sample rates as file failures."""
    path = _recording(tmp_path, [_fingerprint()])
    _update_globals(path, {"core:sample_rate": sample_rate})
    assert main(["stats", str(path)]) == 1
    assert "ERROR:" in capsys.readouterr().out


def test_invalid_sequence(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Validate frame slices against the file-implied sample count."""
    path = _recording(tmp_path, [_fingerprint()])
    metadata = json.loads(path.read_text())
    sequence = metadata["global"]["mimir:fingerprint_sequence"]
    sequence[0]["sample_count"] = 100
    _update_globals(path, {"mimir:fingerprint_sequence": sequence})
    assert main(["stats", str(path)]) == 1
    assert "file-implied" in capsys.readouterr().out


def test_missing_frequency(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Reject a capture without its required centre frequency."""
    path = _recording(tmp_path, [_fingerprint()])
    metadata = json.loads(path.read_text())
    del metadata["captures"][0]["core:frequency"]
    path.write_text(json.dumps(metadata))
    assert main(["stats", str(path)]) == 1
    assert "missing core:frequency" in capsys.readouterr().out


def test_missing_fingerprint(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Reject files carrying neither saved fingerprint field."""
    path = _recording(tmp_path, [_fingerprint()])
    _update_globals(path, {"mimir:fingerprint_sequence": None})
    assert main(["stats", str(path)]) == 1
    assert "saved fingerprint" in capsys.readouterr().out


def test_keyboard_interrupt(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Return 130 when interrupted while summarising a file."""
    def interrupt(path: Path) -> None:
        """Simulate an interrupt without opening files or devices."""
        raise KeyboardInterrupt

    monkeypatch.setattr(stats, "_summarise", interrupt)
    assert stats.run(argparse.Namespace(paths=[Path("x.sigmf-meta")])) == 130
    assert "Interrupted" in capsys.readouterr().out


def test_direct_import_boundaries() -> None:
    """Inspect direct imports only for forbidden hardware/tool/scanner modules."""
    source = Path(stats.__file__).read_text()
    forbidden = (
        "tools.capture", "tools.diagnose", "core.device", "core.pipeline.scanner",
    )
    for node in ast.walk(ast.parse(source)):
        modules = []
        if isinstance(node, ast.Import):
            modules = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            modules = [module, *(f"{module}.{alias.name}" for alias in node.names)]
        assert not any(module == prefix or module.startswith(prefix + ".")
                       for module in modules for prefix in forbidden)
