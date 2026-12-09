"""Check offline ADS-B calibration using synthetic temporary SigMF files."""

import argparse
import ast
import json
from pathlib import Path
from unittest.mock import MagicMock

import numpy as np
import pytest
from sigmf import SigMFFile
from sigmf.error import SigMFFileError

from core.config.bands import resolve_band_profile
from core.pipeline.capture import save_capture, save_recording
from core.pipeline.fft import DEFAULT_NFFT
from core.pipeline.replay import ReplayFileError
from modules.adsb.constants import (
    MESSAGE_SAMPLES,
    PREAMBLE_HIGH_INDICES,
    PREAMBLE_SAMPLES,
)
from tools._thresholds import THRESHOLD_CANDIDATES
from tools.offline import calibrate
from tools.offline.cli import main

FREQUENCY = 1_090_000_000
SAMPLE_RATE = 2_000_000
FRAME_SAMPLES = 4096
VALID_HEX = "8D40621D58C382D690C8AC2863A7"


def _fingerprint() -> dict:
    """Build the seven saved measurements needed by replay validation."""
    return {
        "snr_db": 10.0,
        "bandwidth_hz": 0.0,
        "peak_power_db": -20.0,
        "noise_floor_db": -40.0,
        "spectral_flatness": 0.1,
        "peak_freq_hz": float(FREQUENCY),
        "occupied_bins": 0,
    }


def _noise(frames: int) -> np.ndarray:
    """Return deterministic complex noise with no deliberate preambles."""
    rng = np.random.default_rng(148)
    count = frames * FRAME_SAMPLES
    samples = rng.normal(size=count) + 1j * rng.normal(size=count)
    return (0.001 * samples).astype(np.complex64)


def _embed(samples: np.ndarray, start: int, raw_hex: str = VALID_HEX) -> None:
    """Place synthetic preamble and bit pulses in an in-memory test array."""
    samples[start + np.asarray(PREAMBLE_HIGH_INDICES)] += 1.0
    bits = np.unpackbits(np.frombuffer(bytes.fromhex(raw_hex), dtype=np.uint8))
    positions = (
        start + PREAMBLE_SAMPLES + 2 * np.arange(len(bits)) + (1 - bits)
    )
    samples[positions] += 1.0


def _recording(
    tmp_path: Path,
    samples: np.ndarray,
    frequency: float = FREQUENCY,
    sample_rate: float = SAMPLE_RATE,
    device: str = "hackrf",
) -> Path:
    """Save real metadata and equal-sized frame slices entirely in tmp_path."""
    sequence = [
        {**_fingerprint(), "sample_start": start,
         "sample_count": FRAME_SAMPLES, "timestamp_sec": start / sample_rate}
        for start in range(0, len(samples), FRAME_SAMPLES)
    ]
    return save_recording(
        samples, frequency, sample_rate, device, sequence, output_dir=tmp_path,
        receiver_settings={"gain": 24, "antenna": "synthetic fixture"},
    )


def _update_globals(path: Path, updates: dict) -> None:
    """Change only temporary fixture metadata for malformed-file cases."""
    metadata = json.loads(path.read_text())
    metadata["global"].update(updates)
    path.write_text(json.dumps(metadata))


def _box_text(output: str) -> str:
    """Join boxed text without depending on terminal wrapping and padding."""
    return " ".join(
        line.strip("│ ") for line in output.splitlines()
        if line.startswith("│")
    )


def test_crc_referee_labels_frames(tmp_path: Path) -> None:
    """Label a CRC-valid DF17, plain noise and a corrupt frame correctly."""
    samples = _noise(3)
    _embed(samples, 500)
    # Flip a parity bit, preserving the preamble and a detectable candidate.
    invalid_hex = f"{int(VALID_HEX, 16) ^ 1:028X}"
    _embed(samples, 2 * FRAME_SAMPLES + 500, invalid_hex)
    recording = calibrate._analyse(_recording(tmp_path, samples))
    assert [frame.label for frame in recording.frames] == [
        "plane", "empty", "maybe",
    ]
    candidate = recording.frames[0].candidates[0]
    assert candidate.sample_index == 500
    assert candidate.valid
    assert candidate.snr_db is not None
    assert candidate.snr_db > 40


@pytest.mark.parametrize("start", [FRAME_SAMPLES - 120, FRAME_SAMPLES - 1,
                                  FRAME_SAMPLES])
def test_boundary_message_owned_once(tmp_path: Path, start: int) -> None:
    """Own boundary messages by preamble, including a frame's last sample."""
    samples = _noise(2)
    _embed(samples, start)
    recording = calibrate._analyse(_recording(tmp_path, samples))
    valid = [
        (index, candidate.sample_index)
        for index, frame in enumerate(recording.frames)
        for candidate in frame.candidates if candidate.valid
    ]
    assert valid == [(start // FRAME_SAMPLES, start)]


def test_bounded_reads_and_exact_psd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Check bounded reads, frame-only PSDs and fingerprint profile defaults."""
    path = _recording(tmp_path, _noise(2), device="plutosdr")
    original_read = SigMFFile.read_samples
    original_psd = calibrate.compute_psd
    original_fingerprint = calibrate.fingerprint_spectrum
    reads = []
    psds = []
    fingerprints = []

    def read_samples(
        self: SigMFFile, start_index: int = 0, count: int = -1,
    ) -> np.ndarray:
        """Track real bounded file-reader calls, without hardware."""
        reads.append((start_index, count))
        return original_read(self, start_index=start_index, count=count)

    def compute_psd(
        samples: np.ndarray, sample_rate_hz: float, center_freq_hz: float,
        nfft: int = DEFAULT_NFFT,
    ) -> dict:
        """Record PSD input sizes while retaining the real spectral maths."""
        psds.append((len(samples), sample_rate_hz, nfft))
        return original_psd(samples, sample_rate_hz, center_freq_hz, nfft=nfft)

    def fingerprint(psd_result: dict, **kwargs: object) -> dict:
        """Record threshold and profile settings passed to real extraction."""
        fingerprints.append(kwargs)
        return original_fingerprint(psd_result, **kwargs)

    monkeypatch.setattr(SigMFFile, "read_samples", read_samples)
    monkeypatch.setattr(calibrate, "compute_psd", compute_psd)
    monkeypatch.setattr(calibrate, "fingerprint_spectrum", fingerprint)
    recording = calibrate._analyse(path)
    assert reads == [
        (0, FRAME_SAMPLES + MESSAGE_SAMPLES - 1),
        (FRAME_SAMPLES, FRAME_SAMPLES),
    ]
    assert psds == [(FRAME_SAMPLES, SAMPLE_RATE, DEFAULT_NFFT)] * 2
    profile = resolve_band_profile("adsb", "plutosdr")
    assert recording.profile == profile
    assert {call["signal_threshold_db"] for call in fingerprints} == set(
        THRESHOLD_CANDIDATES,
    )
    for call in fingerprints:
        assert call["trace_key"] == profile["fingerprint_trace_key"]
        assert call["crop_half_width_hz"] == profile["crop_half_width_hz"]
        assert (
            call["burst_use_wide_window"]
            == profile.get("burst_use_wide_window", False)
        )


def test_referee_timestamps_and_file_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use fresh referees and timestamp candidates by file sample index."""
    samples = _noise(2)
    _embed(samples, FRAME_SAMPLES + 500)
    path = _recording(tmp_path, samples)
    instances = []

    def make_pipe(pair_window: float, eviction_ttl: float) -> MagicMock:
        """Track distinct referees and their required cache settings."""
        assert pair_window == 10.0 and eviction_ttl == 300.0
        pipe = MagicMock(decode=MagicMock(return_value={
            "crc_valid": True, "df": 17, "typecode": 11,
        }))
        instances.append(pipe)
        return pipe

    factory = MagicMock(side_effect=make_pipe)
    monkeypatch.setattr(calibrate, "PipeDecoder", factory)
    for _ in range(2):
        recording = calibrate._analyse(path)
        assert recording.frames[1].label == "plane"
    assert factory.call_count == 2
    assert instances[0] is not instances[1]
    for pipe in instances:
        pipe.decode.assert_called_once_with(
            VALID_HEX.lower(), timestamp=(FRAME_SAMPLES + 500) / SAMPLE_RATE,
        )


@pytest.mark.parametrize(("result", "expected"), [
    ({"crc_valid": True, "df": 17, "typecode": 1}, True),
    ({"crc_valid": True, "df": 18, "typecode": 22}, True),
    ({"crc_valid": False, "df": 17, "typecode": 11}, False),
    ({"crc_valid": True, "df": 4, "typecode": 11}, False),
    ({"crc_valid": True, "df": 5}, False),
    ({"crc_valid": True, "df": 11}, False),
    ({"crc_valid": True, "df": 17, "typecode": 0}, False),
    ({"crc_valid": True, "df": 17, "typecode": 23}, False),
    ({"crc_valid": True, "df": 17}, False),
    (None, False),
])
def test_referee_formats(result: object, expected: bool) -> None:
    """Accept only CRC-valid DF17/18 with typecodes in the approved range."""
    pipe = MagicMock(decode=MagicMock(return_value=result))
    assert calibrate._valid_message(pipe, VALID_HEX, 0.5) is expected


def test_referee_exception() -> None:
    """Treat a candidate's decoder exception as a failed candidate."""
    pipe = MagicMock(decode=MagicMock(side_effect=ValueError("bad candidate")))
    assert calibrate._valid_message(pipe, VALID_HEX, 0.5) is False


def test_message_snr_local_window() -> None:
    """Use magnitude ratio and only the preceding 200 noise samples."""
    magnitude = np.full(300, 100.0)
    magnitude[50:250] = 2.0
    magnitude[250 + np.asarray(PREAMBLE_HIGH_INDICES)] = 20.0
    assert calibrate._message_snr(magnitude, 250) == pytest.approx(20.0)
    assert calibrate._message_snr(magnitude, 0) is None
    assert calibrate._message_snr(np.zeros(300), 250) is None
    magnitude[:10] = 2.0
    magnitude[10 + np.asarray(PREAMBLE_HIGH_INDICES)] = 20.0
    assert calibrate._message_snr(magnitude, 10) == pytest.approx(20.0)


def test_threshold_and_trigger_counts() -> None:
    """Exclude maybes, score class shares and break ties cautiously."""
    valid = [calibrate.Candidate(10, True, 20.0)]
    failed = [calibrate.Candidate(10, False, 10.0)]
    frames = [
        calibrate.Frame(0, valid, {3: 80.0, 5: 60.0, 8: 40.0}),
        calibrate.Frame(100, valid, {3: 70.0, 5: 55.0, 8: 10.0}),
        calibrate.Frame(200, [], {3: 55.0, 5: 20.0, 8: 0.0}),
        calibrate.Frame(300, [], {3: 0.0, 5: 0.0, 8: 0.0}),
        calibrate.Frame(400, failed, {3: 200.0, 5: 200.0, 8: 200.0}),
    ]
    thresholds = calibrate._sweep(frames, [3, 5, 8], None, 50.0)
    assert [(row.caught, row.false, row.j) for row in thresholds] == [
        (2, 1, 0.5), (2, 0, 1.0), (0, 0, 0.0),
    ]
    assert calibrate._best(thresholds) == 5
    triggers = calibrate._sweep(frames, [10.0, 30.0, 50.0], 5, 50.0)
    assert [(row.caught, row.false, row.j) for row in triggers] == [
        (2, 1, 0.5), (2, 0, 1.0), (2, 0, 1.0),
    ]
    assert calibrate._best(triggers) == 50.0
    assert calibrate._best([
        calibrate.Score(3, 2, 0, 1.0), calibrate.Score(5, 2, 0, 1.0),
    ]) == 5
    rendered = "\n".join(calibrate._score_table(thresholds, frames, "dB"))
    assert "2/2" in rendered and "1/2" in rendered


@pytest.mark.parametrize("label", ["plane", "empty", "maybe"])
def test_missing_class_has_no_recommendation(label: str) -> None:
    """Avoid invented J scores and best values when either class is absent."""
    candidates = [] if label == "empty" else [
        calibrate.Candidate(0, label == "plane", None),
    ]
    frames = [calibrate.Frame(0, candidates, {3: 100.0})]
    scores = calibrate._sweep(frames, [3], None, 50.0)
    assert scores[0].j is None
    assert calibrate._best(scores) is None


def test_snr_spreads_and_buckets() -> None:
    """Report valid/failed spreads and exact 3 dB bucket membership."""
    candidates = [
        calibrate.Candidate(1, True, -0.1),
        calibrate.Candidate(2, True, 3.0),
        calibrate.Candidate(3, False, 4.0),
        calibrate.Candidate(4, False, None),
    ]
    output = "\n".join(calibrate._snr_lines(candidates))
    assert "-0.10" in output and "2.69" in output
    assert "4.00" in output
    assert "[-3, 0)" in output and "[3, 6)" in output
    assert "1/2" in output and "50.0%" in output
    assert "SNR unavailable (no usable local noise): 1" in output


@pytest.mark.parametrize(("frequency", "sample_rate", "error"), [
    (915_000_000, SAMPLE_RATE, "resolving to adsb"),
    (FREQUENCY, 2_048_000, "core:sample_rate 2000000"),
])
def test_refuse_wrong_band_or_rate(
    tmp_path: Path, frequency: float, sample_rate: float, error: str,
) -> None:
    """Refuse non-ADS-B metadata and incompatible sample rates."""
    path = _recording(tmp_path, _noise(1), frequency, sample_rate)
    with pytest.raises(ReplayFileError, match=error):
        calibrate._analyse(path)


def test_one_shot_data_path_and_default_device(tmp_path: Path) -> None:
    """Read one-shot data as one frame, defaulting its missing device."""
    samples = _noise(1)
    _embed(samples, 500)
    path = save_capture(
        samples, FREQUENCY, SAMPLE_RATE, output_dir=tmp_path,
        fingerprint=_fingerprint(),
    )
    _update_globals(path, {"mimir:device_profile": None})
    recording = calibrate._analyse(path.with_suffix(".sigmf-data"))
    assert recording.device == "hackrf"
    assert len(recording.frames) == 1
    assert recording.frames[0].label == "plane"


def test_one_shot_cap_before_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Enforce replay's one-shot cap before reading any samples."""
    path = save_capture(
        _noise(1), FREQUENCY, SAMPLE_RATE, output_dir=tmp_path,
        fingerprint=_fingerprint(),
    )
    monkeypatch.setattr(calibrate, "MAX_ONE_SHOT_SAMPLES", FRAME_SAMPLES - 1)
    read = MagicMock(side_effect=AssertionError("must not read"))
    monkeypatch.setattr(SigMFFile, "read_samples", read)
    with pytest.raises(ReplayFileError, match="sample cap"):
        calibrate._analyse(path)
    read.assert_not_called()


def test_invalid_sequence_before_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject an out-of-file frame with replay validation before reading."""
    path = _recording(tmp_path, _noise(1))
    _update_globals(path, {"mimir:fingerprint_sequence": [{
        **_fingerprint(), "sample_start": FRAME_SAMPLES,
        "sample_count": FRAME_SAMPLES, "timestamp_sec": 0.0,
    }]})
    read = MagicMock(side_effect=AssertionError("must not read"))
    monkeypatch.setattr(SigMFFile, "read_samples", read)
    with pytest.raises(ReplayFileError, match="exceeds"):
        calibrate._analyse(path)
    read.assert_not_called()


def test_sigmf_errors_are_file_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Convert file-reader library failures to the file-error contract."""
    path = _recording(tmp_path, _noise(1))
    monkeypatch.setattr(SigMFFile, "read_samples", MagicMock(
        side_effect=SigMFFileError("fixture read failure"),
    ))
    with pytest.raises(ReplayFileError, match="sigmf library error"):
        calibrate._analyse(path)


def test_report_without_colour_or_file_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Render every report section and caveat without ANSI or file changes."""
    samples = _noise(2)
    _embed(samples, 500)
    path = _recording(tmp_path, samples)
    before = {file: file.read_bytes() for file in tmp_path.iterdir()}
    monkeypatch.setenv("NO_COLOR", "1")
    assert main(["calibrate", str(path)]) == 0
    output = capsys.readouterr().out
    text = _box_text(output)
    assert "\x1b" not in output
    for title in ("Recording", "Labels", "Message SNR", "Threshold table",
                  "Trigger table", "Best values"):
        assert title in output
    for phrase in ("threshold is a placeholder", "rf#72 and rf#75",
                   "not re-simulated", "recorded device, gain and antenna",
                   "missed weak planes", "inflate maybe counts",
                   "separate sweeps"):
        assert phrase in text
    assert before == {file: file.read_bytes() for file in tmp_path.iterdir()}


def test_bad_file_continues(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Report a bad path, continue to the valid file and return 1."""
    good = _recording(tmp_path, _noise(1))
    bad = tmp_path / "missing.sigmf-meta"
    assert main(["calibrate", str(bad), str(good)]) == 1
    output = _box_text(capsys.readouterr().out)
    assert "ERROR:" in output
    assert "missing.sigmf-meta" in "".join(output.split())
    assert str(good) in "".join(output.split())
    assert "Best threshold: unavailable" in output


def test_keyboard_interrupt(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Return 130 when interrupted during file calibration."""
    monkeypatch.setattr(calibrate, "_analyse", MagicMock(
        side_effect=KeyboardInterrupt,
    ))
    args = argparse.Namespace(paths=[Path("x.sigmf-meta")])
    assert calibrate.run(args) == 130
    assert "Interrupted" in capsys.readouterr().out


def test_direct_import_boundaries() -> None:
    """Reject capture/diagnose and direct hardware/scanner imports."""
    source = Path(calibrate.__file__).read_text()
    forbidden = (
        "tools.capture", "tools.diagnose", "core.device",
        "core.pipeline.scanner",
    )
    for node in ast.walk(ast.parse(source)):
        modules = []
        if isinstance(node, ast.Import):
            modules = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            modules = [module, *(f"{module}.{alias.name}"
                                 for alias in node.names)]
        assert not any(
            module == prefix or module.startswith(prefix + ".")
            for module in modules for prefix in forbidden
        )
