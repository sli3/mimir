"""Summarise saved captures, receive-only under AU/SA law, ACMA authority.

Radiocommunications Act 1992 (Cth). Never opens an SDR, never transmits,
and never writes files.

Usage: env PYTHONPATH=. .venv-scan/bin/python -s -m tools.offline stats \
data/captures/<capture>.sigmf-meta [more files]

Clipping assumes saved CF32 samples use full scale 1.0, the SoapySDR CF32
convention. SoapySDR supports transmission; this tool uses only the SigMF
file reader and does not import SoapySDR.
"""

from __future__ import annotations

import argparse
import math
import shutil
from pathlib import Path

import numpy as np
from sigmf import SigMFFile
from sigmf.error import SigMFError

from core.config.bands import (
    BAND_PROFILES,
    band_key_for_freq,
    resolve_band_profile,
)
from core.pipeline.fft import DEFAULT_NFFT
from core.pipeline.replay import ReplayFileError, _load_sigmf, _validate_sequence
from tools._console import box, fail, ok, table, warn

CLIP_CHUNK_SAMPLES = 1_048_576
CLIP_LEVEL = 0.99
TRIGGER_HOLDOFF_SEC = 30.0
SPREAD_FIELDS = (
    "snr_db", "bandwidth_hz", "peak_power_db", "noise_floor_db",
    "spectral_flatness",
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Require one or more positional SigMF paths, with no custom options."""
    parser.add_argument("paths", type=Path, nargs="+", help="Saved SigMF paths.")


def _finite_number(value: object) -> bool:
    """Identify finite numeric measurements, excluding booleans and nulls."""
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _should_fire_trigger(
    prev_value: float | None,
    current_value: float | None,
    minimum: float | None,
) -> bool:
    """Detect prev < minimum <= current; missing/non-numeric values cannot fire.

    Mirrors the scanner's rule locally to avoid its runtime dependencies.
    A missing previous value suppresses the first frame.
    """
    if any(
        not isinstance(value, (int, float)) or isinstance(value, bool)
        for value in (prev_value, current_value, minimum)
    ):
        return False
    return bool(prev_value < minimum <= current_value)


def _holdoff_active(
    last_fire_sec: float | None, now_sec: float, holdoff_sec: float,
) -> bool:
    """Mirror the scanner's exclusive hold-off boundary and absent-fire rule."""
    if last_fire_sec is None:
        return False
    return now_sec - last_fire_sec < holdoff_sec


def _spread_rows(frames: list[dict]) -> list[list[str]]:
    """Return finite counts and min/median/p90/p99/max for saved measurements."""
    rows = []
    for field in SPREAD_FIELDS:
        values = [frame.get(field) for frame in frames
                  if _finite_number(frame.get(field))]
        spread = (
            [f"{value:.6g}"
             for value in np.percentile(values, [0, 50, 90, 99, 100])]
            if values else ["---"] * 5
        )
        rows.append([field, str(len(values)), *spread])
    return rows


def _spread_table(rows: list[list[str]], width: int) -> list[str]:
    """Group spread columns to fit, repeating measurement names and counts.

    Keep formatted values intact so six-significant-digit precision survives.
    """
    headers = ["Measurement", "Count", "Min", "Median", "p90", "p99", "Max"]
    widths = [max(len(row[index]) for row in [headers, *rows])
              for index in range(len(headers))]
    groups: list[list[int]] = []
    columns = [0, 1]
    used = widths[0] + widths[1] + 3
    for index in range(2, len(headers)):
        # table() separates columns with three spaces; never split a cell.
        if len(columns) > 2 and used + 3 + widths[index] > width:
            groups.append(columns)
            columns = [0, 1]
            used = widths[0] + widths[1] + 3
        columns.append(index)
        used += 3 + widths[index]
    groups.append(columns)
    lines: list[str] = []
    for group in groups:
        if lines:
            lines.append("")
        lines.extend(table(
            [[row[index] for index in group] for row in rows],
            headers=[headers[index] for index in group],
        ))
    return lines


def _clipping(meta: SigMFFile, total_samples: int) -> tuple[float, int]:
    """Scan bounded file chunks for component peaks and clipped sample counts.

    Assumes saved CF32 full scale is 1.0 (SoapySDR CF32 convention).
    Each sample counts once even when both I and Q reach CLIP_LEVEL.
    """
    peak = 0.0
    clipped = 0
    for start in range(0, total_samples, CLIP_CHUNK_SAMPLES):
        count = min(CLIP_CHUNK_SAMPLES, total_samples - start)
        samples = meta.read_samples(start_index=start, count=count)
        if len(samples) != count or not np.all(np.isfinite(samples)):
            raise ReplayFileError("incomplete or non-finite saved IQ samples")
        components = np.maximum(np.abs(samples.real), np.abs(samples.imag))
        peak = max(peak, float(np.max(components)))
        clipped += int(np.count_nonzero(components >= CLIP_LEVEL))
    return peak, clipped


def _print_trigger(
    frames: list[dict], core_freq: float, device: str,
    recorded_threshold: float | None,
) -> None:
    """Box thresholds, rising edges and fires with the live hold-off.

    Saved frame times only approximate the live loop's clock. Missing or
    non-numeric or non-finite timestamps never hold off a fire or change its
    last time.
    Backwards timestamps never hold off a fire and reset its last time.
    """
    if not any(profile["center_freq_hz"] == int(core_freq)
               for profile in BAND_PROFILES.values()):
        box("Trigger check", ["Band: no matching band"])
        return
    band_key = band_key_for_freq(core_freq)
    profile = resolve_band_profile(band_key, device)
    lines = [f"Band: {band_key}; device: {device}"]
    if int(core_freq) == 98_000_000:
        lines.append("98 MHz is shared by fm_broadcast and noise_floor; "
                     "band_key_for_freq resolves to fm_broadcast.")
    lines.append(
        f"Today's signal_threshold_db: {profile['signal_threshold_db']}"
    )
    if recorded_threshold is not None:
        lines.append(
            "Stored fingerprints used the threshold recorded in the file: "
            f"{recorded_threshold} (a recording stores its first cycle's)."
        )
    else:
        lines.append(
            "Stored fingerprints used the threshold in force at record time; "
            "the file does not record that threshold."
        )
    minimum = profile.get("trigger_min_bandwidth_hz")
    if minimum is None:
        lines.append("Trigger: not armable (no trigger_min_bandwidth_hz)")
        box("Trigger check", lines)
        return
    lines.append(
        f"trigger_min_bandwidth_hz: {minimum} Hz; provisional (rf#71)"
    )
    above = 0
    fires = 0
    held_fires = 0
    last_fire_sec = None
    previous = None
    for frame in frames:
        current = frame.get("bandwidth_hz")
        above += int(_finite_number(current) and current >= minimum)
        if _should_fire_trigger(previous, current, minimum):
            fires += 1
            timestamp = frame.get("timestamp_sec")
            if not _finite_number(timestamp):
                held_fires += 1
            elif (
                (last_fire_sec is not None and timestamp < last_fire_sec)
                or not _holdoff_active(
                    last_fire_sec, timestamp, TRIGGER_HOLDOFF_SEC,
                )
            ):
                held_fires += 1
                last_fire_sec = timestamp
        previous = current
    lines.append(
        f"Bandwidth at or above minimum: {above}/{len(frames)} frames"
    )
    lines.append(f"Rising-edge fires: {fires}")
    lines.append(
        f"Fires with the {TRIGGER_HOLDOFF_SEC:g} s live hold-off: {held_fires} "
        "(what live scanning would save; uses saved frame times, which only "
        "approximate the live loop's clock; the scanner saves nothing during "
        "an operator Record)"
    )
    box("Trigger check", lines)


def _summarise(path: Path) -> None:
    """Validate fingerprints and box recording facts and statistics.

    Older files without receiver settings show an explicit 'not recorded'.
    Report a finite numeric saved threshold, or retain the unknown-threshold
    message when it is missing or invalid. Group measurement columns to fit
    the box while keeping the saved statistics' precision.
    """
    meta = _load_sigmf(path)
    try:
        captures = meta.get_captures()
        core_freq = captures[0].get("core:frequency") if captures else None
        if core_freq is None:
            raise ReplayFileError("missing core:frequency capture field")
        try:
            core_freq = float(core_freq)
            sample_rate = float(meta.sample_rate)
        except (TypeError, ValueError) as exc:
            raise ReplayFileError("invalid frequency or sample rate") from exc
        if not math.isfinite(core_freq):
            raise ReplayFileError("core:frequency must be finite")
        if not math.isfinite(sample_rate) or sample_rate <= 0:
            raise ReplayFileError("core:sample_rate must be finite and positive")
        total_samples = int(meta.sample_count or 0)
        sequence = meta.get_global_field("mimir:fingerprint_sequence")
        single = meta.get_global_field("mimir:fingerprint")
        if sequence is not None:
            frames = _validate_sequence(sequence, total_samples)
        elif isinstance(single, dict):
            frames = [single]
        else:
            raise ReplayFileError("missing or invalid saved fingerprint")
        device = meta.get_global_field("mimir:device_profile") or "hackrf"
        peak, clipped = _clipping(meta, total_samples)
    except SigMFError as exc:
        raise ReplayFileError(f"sigmf library error: {exc}") from exc

    recording = [
        f"File: {path}",
        f"Frequency: {core_freq / 1e6:g} MHz ({core_freq:g} Hz)",
        f"Sample rate: {sample_rate:g} Hz",
        f"frames: {len(frames)}; samples: {total_samples}",
    ]
    settings = meta.get_global_field("mimir:receiver_settings")
    recorded_threshold = (
        settings["signal_threshold_db"]
        if isinstance(settings, dict)
        and _finite_number(settings.get("signal_threshold_db")) else None
    )
    if isinstance(settings, dict):
        values = [
            settings[key] if settings.get(key) is not None else "not recorded"
            for key in ("gain", "signal_threshold_db", "antenna")
        ]
        recording.append(
            f"Receiver settings: gain {values[0]}, threshold {values[1]}, "
            f"antenna {values[2]}"
        )
    else:
        recording.append("Receiver settings: not recorded")
    box("Recording", recording)
    # Match the box's default width after its borders and padding.
    content_width = min(72, shutil.get_terminal_size((80, 24)).columns) - 6
    box("Saved measurements", _spread_table(
        _spread_rows(frames), content_width,
    ))
    bin_hz = sample_rate / DEFAULT_NFFT
    centre = sum(
        _finite_number(frame.get("peak_freq_hz"))
        and abs(frame["peak_freq_hz"] - core_freq) <= bin_hz
        for frame in frames
    )
    share = centre / len(frames) if frames else 0.0
    box("Centre spike", [
        f"Centre spike heuristic: {centre}/{len(frames)} frames "
        f"({share:.2%}) within one FFT bin ({bin_hz:g} Hz); "
        "may be the receiver's DC artefact or a real signal at centre.",
    ])
    _print_trigger(frames, core_freq, device, recorded_threshold)
    peak_dbfs = 20 * math.log10(peak) if peak else -math.inf
    share = clipped / total_samples if total_samples else 0.0
    box("Clipping", [
        "Clipping assumes saved CF32 full scale 1.0 "
        "(SoapySDR CF32 convention).",
        f"Peak absolute I or Q component: {peak:.6g}; {peak_dbfs:.3f} dBFS",
        f"Samples at or above {CLIP_LEVEL}: {clipped}/{total_samples} "
        f"({share:.2%})",
        warn("clipping suspected") if clipped else ok("no clipping found"),
    ])


def run(args: argparse.Namespace) -> int:
    """Summarise each path; return 1 on any file failure or 130 on Ctrl+C."""
    failed = False
    try:
        for path in args.paths:
            try:
                _summarise(path)
            except (ReplayFileError, OSError, ValueError, KeyError) as exc:
                print(fail(f"ERROR: {path}: {exc}"))
                failed = True
    except KeyboardInterrupt:
        print("\nInterrupted: statistics abandoned before completion.")
        return 130
    return 1 if failed else 0
