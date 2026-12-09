"""Report ADS-B calibration from saved SigMF samples, receive-only in AU/SA.

ACMA authority, Radiocommunications Act 1992 (Cth). This command reads files
only: no SDR, transmission, LLM, file writes or band configuration changes.
SigMFFile.read_samples is the file reader, never a hardware operation.
"""

from __future__ import annotations

import argparse
import logging
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from pyModeS import PipeDecoder
from sigmf import SigMFFile
from sigmf.error import SigMFError

from core.config.bands import resolve_band_profile
from core.pipeline.features import fingerprint_spectrum
from core.pipeline.fft import DEFAULT_NFFT, compute_psd
from core.pipeline.replay import (
    MAX_ONE_SHOT_SAMPLES,
    ReplayFileError,
    _load_sigmf,
    _resolve_band,
    _validate_measurement_keys,
    _validate_sequence,
)
from modules.adsb.constants import MESSAGE_SAMPLES, PREAMBLE_HIGH_INDICES
from modules.adsb.demodulator import AdsbDemodulator
from tools._console import box, fail, table, warn
from tools._thresholds import THRESHOLD_CANDIDATES

logger = logging.getLogger(__name__)

SAMPLE_RATE_HZ = 2_000_000
NOISE_WINDOW_SAMPLES = 200
TRIGGER_PERCENTILES = (0, 10, 25, 50, 75, 90, 100)


@dataclass
class Candidate:
    """A demodulated candidate, its file position and local amplitude SNR."""

    sample_index: int
    valid: bool
    snr_db: float | None


@dataclass
class Frame:
    """Candidate labels and recomputed bandwidths for one saved frame."""

    sample_start: int
    candidates: list[Candidate]
    bandwidths: dict[float, float]

    @property
    def label(self) -> str:
        """Separate valid planes, unverified candidates and empty frames."""
        if any(candidate.valid for candidate in self.candidates):
            return "plane"
        return "maybe" if self.candidates else "empty"


@dataclass
class Recording:
    """Validated recording provenance and per-frame calibration results."""

    path: Path
    device: str
    profile: dict
    settings: dict
    frames: list[Frame]


@dataclass
class Score:
    """Plane catches and empty-frame false fires at one candidate setting."""

    value: float
    caught: int
    false: int
    j: float | None


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Require saved SigMF paths without output-write options."""
    parser.add_argument(
        "paths", type=Path, nargs="+", help="Saved SigMF paths.",
    )


def _valid_message(pipe: PipeDecoder, raw_hex: str, timestamp: float) -> bool:
    """Referee DF17/18 typecodes 1-22 without requiring a position."""
    try:
        result = pipe.decode(raw_hex, timestamp=timestamp)
    except Exception:
        # Match the live decoder's isolation of malformed candidate failures.
        logger.debug("ADS-B PipeDecoder failed for %s", raw_hex, exc_info=True)
        return False
    if not isinstance(result, dict) or not result.get("crc_valid", False):
        return False
    typecode = result.get("typecode")
    return (
        result.get("df") in (17, 18)
        and typecode is not None
        and 1 <= typecode <= 22
    )


def _message_snr(magnitude: np.ndarray, start: int) -> float | None:
    """Compare preamble pulse mean with preceding local median magnitude."""
    noise_samples = magnitude[max(0, start - NOISE_WINDOW_SAMPLES):start]
    if not noise_samples.size:
        return None
    noise = float(np.median(noise_samples))
    pulse = float(np.mean(magnitude[
        start + np.asarray(PREAMBLE_HIGH_INDICES)
    ]))
    if noise <= 0 or pulse <= 0:
        return None
    snr = 20 * math.log10(pulse / noise)
    return snr if math.isfinite(snr) else None


def _analyse_frame(
    meta: SigMFFile,
    entry: dict,
    total_samples: int,
    core_freq: float,
    profile: dict,
    pipe: PipeDecoder,
) -> Frame:
    """Read one frame plus a message tail; own candidates by preamble start.

    Only the original frame enters the PSD. The extended chunk lets a
    message finish across a frame boundary without counting it twice.
    """
    start = entry["sample_start"]
    count = entry["sample_count"]
    end = min(total_samples, start + count + MESSAGE_SAMPLES - 1)
    samples = meta.read_samples(start_index=start, count=end - start)
    magnitude = np.abs(samples)
    candidates = []
    for raw_hex, offset in AdsbDemodulator().demodulate_frames(samples):
        if not 0 <= offset < count:
            continue
        sample_index = start + offset
        candidates.append(Candidate(
            sample_index=sample_index,
            valid=_valid_message(pipe, raw_hex, sample_index / SAMPLE_RATE_HZ),
            snr_db=_message_snr(magnitude, offset),
        ))
    psd = compute_psd(
        samples[:count], SAMPLE_RATE_HZ, core_freq, nfft=DEFAULT_NFFT,
    )
    thresholds = dict.fromkeys([
        *THRESHOLD_CANDIDATES, profile["signal_threshold_db"],
    ])
    bandwidths = {
        threshold: float(fingerprint_spectrum(
            psd,
            signal_threshold_db=threshold,
            crop_half_width_hz=profile.get("crop_half_width_hz"),
            burst_use_wide_window=profile.get("burst_use_wide_window", False),
            trace_key=profile.get("fingerprint_trace_key", "psd_db"),
        )["bandwidth_hz"])
        for threshold in thresholds
    }
    return Frame(start, candidates, bandwidths)


def _analyse(path: Path) -> Recording:
    """Validate replay metadata and analyse bounded chunks with one referee.

    Record slices use replay's sequence validation. One-shot fingerprints
    are one frame, subject to replay's sample cap. SigMF and malformed-file
    failures surface as ReplayFileError rather than a library traceback.
    """
    try:
        meta = _load_sigmf(path)
        captures = meta.get_captures()
        core_freq = captures[0].get("core:frequency") if captures else None
        if core_freq is None:
            raise ReplayFileError("missing core:frequency capture field")
        core_freq = float(core_freq)
        band, _ = _resolve_band(core_freq)
        if band != "adsb":
            raise ReplayFileError(
                "calibration requires a file resolving to adsb"
            )
        if float(meta.sample_rate) != SAMPLE_RATE_HZ:
            raise ReplayFileError(
                "ADS-B calibration requires core:sample_rate 2000000"
            )
        total_samples = int(meta.sample_count or 0)
        sequence = meta.get_global_field("mimir:fingerprint_sequence")
        if sequence is not None:
            entries = _validate_sequence(sequence, total_samples)
        else:
            _validate_measurement_keys(
                meta.get_global_field("mimir:fingerprint"),
                "mimir:fingerprint",
            )
            if total_samples > MAX_ONE_SHOT_SAMPLES:
                raise ReplayFileError(
                    "one-shot calibration refused: file implies "
                    f"{total_samples} "
                    f"samples, exceeding the {MAX_ONE_SHOT_SAMPLES}-sample cap"
                )
            if total_samples < 1:
                raise ReplayFileError("one-shot file has no samples")
            entries = [{"sample_start": 0, "sample_count": total_samples}]
        device = meta.get_global_field("mimir:device_profile") or "hackrf"
        profile = resolve_band_profile("adsb", device)
        settings = meta.get_global_field("mimir:receiver_settings")
        pipe = PipeDecoder(pair_window=10.0, eviction_ttl=300.0)
        frames = [
            _analyse_frame(
                meta, entry, total_samples, core_freq, profile, pipe,
            )
            for entry in entries
        ]
    except SigMFError as exc:
        raise ReplayFileError(f"sigmf library error: {exc}") from exc
    except (OSError, TypeError, ValueError, KeyError) as exc:
        raise ReplayFileError(f"invalid calibration file: {exc}") from exc
    return Recording(
        path, device, profile, settings if isinstance(settings, dict) else {},
        frames,
    )


def _sweep(
    frames: list[Frame],
    values: list[float],
    threshold: float | None,
    minimum: float,
) -> list[Score]:
    """Score thresholds or trigger minima, excluding every maybe frame.

    A missing fixed threshold sweeps the spectral threshold at the fixed
    minimum. Otherwise sweep the minimum at today's spectral threshold.
    J requires both plane and empty frames, so an absent class yields None.
    """
    planes = [frame for frame in frames if frame.label == "plane"]
    empty = [frame for frame in frames if frame.label == "empty"]
    scores = []
    for value in values:
        key = value if threshold is None else threshold
        limit = minimum if threshold is None else value
        caught = sum(frame.bandwidths[key] >= limit for frame in planes)
        false = sum(frame.bandwidths[key] >= limit for frame in empty)
        j = (
            caught / len(planes) - false / len(empty)
            if planes and empty else None
        )
        scores.append(Score(value, caught, false, j))
    return scores


def _best(scores: list[Score]) -> float | None:
    """Choose highest J, breaking ties towards the higher, cautious value."""
    eligible = [score for score in scores if score.j is not None]
    if not eligible:
        return None
    return max(eligible, key=lambda score: (score.j, score.value)).value


def _score_table(
    scores: list[Score], frames: list[Frame], unit: str,
) -> list[str]:
    """Render comparable caught/plane and false/empty counts and J scores."""
    planes = sum(frame.label == "plane" for frame in frames)
    empty = sum(frame.label == "empty" for frame in frames)
    return table([
        [f"{score.value:g}", f"{score.caught}/{planes}",
         f"{score.false}/{empty}",
         f"{score.j:.3f}" if score.j is not None else "n/a"]
        for score in scores
    ], headers=[unit, "caught/plane", "false/empty", "J"])


def _snr_lines(candidates: list[Candidate]) -> list[str]:
    """Render SNR spreads and decode shares in half-open 3 dB buckets."""
    lines = [
        "SNR: 20 log10(preamble pulse mean / preceding local noise median).",
    ]
    rows = []
    for valid, label in ((True, "valid"), (False, "failed")):
        values = [item.snr_db for item in candidates
                  if item.valid == valid and item.snr_db is not None]
        spread = (
            [f"{value:.2f}"
             for value in np.percentile(values, [0, 10, 50, 90])]
            if values else ["n/a"] * 4
        )
        rows.append([label, str(len(values)), *spread])
    lines.extend(table(
        rows, headers=["group", "n", "min", "p10", "median", "p90"],
    ))
    skipped = sum(item.snr_db is None for item in candidates)
    lines.append(f"SNR unavailable (no usable local noise): {skipped}")
    buckets: dict[int, list[bool]] = {}
    for item in candidates:
        if item.snr_db is not None:
            bucket = math.floor(item.snr_db / 3) * 3
            buckets.setdefault(bucket, []).append(item.valid)
    lines.extend(table([
        [f"[{low}, {low + 3})", f"{sum(values)}/{len(values)}",
         f"{sum(values) / len(values):.1%}"]
        for low, values in sorted(buckets.items())
    ], headers=["SNR dB", "valid/candidates", "decode share"]))
    return lines


def _report(recording: Recording) -> None:
    """Box provenance, labels, both calibration sweeps and their limits."""
    frames = recording.frames
    threshold = recording.profile["signal_threshold_db"]
    minimum = recording.profile["trigger_min_bandwidth_hz"]
    gain = recording.settings.get("gain", "not recorded")
    antenna = recording.settings.get("antenna", "not recorded")
    box("Recording", [
        f"File: {recording.path}",
        f"Device: {recording.device}; frames: {len(frames)}",
        f"Today's threshold: {threshold:g} dB",
        f"Today's trigger minimum: {minimum:g} Hz",
        f"Recorded gain: {gain}",
        f"Recorded antenna: {antenna}",
    ])
    box("Labels", table([
        [label, str(sum(frame.label == label for frame in frames))]
        for label in ("plane", "maybe", "empty")
    ], headers=["label", "frames"]) + [
        "plane: valid ADS-B; maybe: candidates only; empty: no candidates.",
        "Maybe frames are shown but excluded from both calibration scores.",
    ])
    candidates = [item for frame in frames for item in frame.candidates]
    box("Message SNR", _snr_lines(candidates))
    thresholds = _sweep(frames, list(THRESHOLD_CANDIDATES), None, minimum)
    box("Threshold table", _score_table(thresholds, frames, "dB") + [
        f"Fixed trigger minimum: {minimum:g} Hz",
        "J = caught share minus false share.",
    ])
    plane_bandwidths = [frame.bandwidths[threshold] for frame in frames
                        if frame.label == "plane"]
    minima = {float(minimum)}
    if plane_bandwidths:
        minima.update(float(value) for value in np.percentile(
            plane_bandwidths, TRIGGER_PERCENTILES,
        ))
    triggers = _sweep(frames, sorted(minima), threshold, minimum)
    box("Trigger table", _score_table(triggers, frames, "Hz") + [
        f"Fixed signal threshold: {threshold:g} dB",
        "Minimum candidates: plane bandwidth p0/p10/p25/p50/p75/p90/p100 "
        "and today's value.",
    ])
    best_threshold = _best(thresholds)
    best_minimum = _best(triggers)
    best = [
        "Best threshold: " + (
            f"{best_threshold:g} dB (today's trigger minimum)"
            if best_threshold is not None else "unavailable"
        ),
        "Best trigger minimum: " + (
            f"{best_minimum:g} Hz (today's signal threshold)"
            if best_minimum is not None else "unavailable"
        ),
        "These are separate sweeps, not a jointly optimised pair.",
        "Both plane and empty frames are required to pick values; ties favour "
        "the higher threshold or minimum.",
        "The rising-edge rule is not re-simulated: "
        "this measures per-frame firing.",
        "Results apply only to the recorded device, gain and antenna.",
        "Empty frames may hide missed weak planes, so results lean cautious.",
        "Each frame is demodulated on its own chunk. A false preamble in the "
        "previous frame's message tail can slightly inflate maybe counts.",
        "Narrows the rf#72 and rf#75 live checks; does not replace them.",
    ]
    if recording.device == "hackrf":
        best.append(warn("The HackRF ADS-B threshold is a placeholder."))
    box("Best values", best)


def run(args: argparse.Namespace) -> int:
    """Report every file; return 1 on any file failure or 130 on Ctrl+C."""
    failed = False
    try:
        for path in args.paths:
            try:
                _report(_analyse(path))
            except ReplayFileError as exc:
                box("Error", [f"ERROR: {path}: {exc}"], style=fail)
                failed = True
    except KeyboardInterrupt:
        box(
            "Interrupted", ["Calibration abandoned before completion."],
            style=warn,
        )
        return 130
    return 1 if failed else 0
