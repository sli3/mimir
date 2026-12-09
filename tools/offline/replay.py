"""
replay.py — Replay a saved SigMF capture through the fingerprint pipeline

Offline calibration/diagnostic tool. Reads a SigMF capture already on
disk (one-shot Phase 66 "mimir:fingerprint" or Record-mode Phase 68
"mimir:fingerprint_sequence"), recomputes the spectral fingerprint of the
recorded samples under TODAY's BAND_PROFILES thresholds, and reports
field-by-field match/mismatch against the fingerprint saved at capture
time. NO hardware is touched — every sample comes from the .sigmf-data
file. Mismatches are findings, not failures: the tool exits 0 with the
full comparison printed. File-level problems (missing/malformed file, no
fingerprint field, resource-cap breach) are hard errors: exit 1.

Usage:
    ./mimir tool offline replay data/captures/capture_98000000hz_20260819_120000.sigmf-meta
    ./mimir tool offline replay path/to/capture.sigmf-data --tolerance-db 0.25
    ./mimir tool offline replay path/to/capture.sigmf-meta --json result.json

Legal: Receive-only. Radiocommunications Act 1992 (Cth).
       No transmission. Jurisdiction: AU/SA. Authority: ACMA.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
from pathlib import Path

from core.pipeline.replay import ReplayBusyError, ReplayFileError, replay_capture
from tools._console import box, fail, ok, table, warn

logger = logging.getLogger(__name__)

def _tolerance_db(value: str) -> float:
    """Parse a finite, non-negative dB tolerance for argparse."""
    try:
        tolerance = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("tolerance must be a number") from exc
    if not math.isfinite(tolerance) or tolerance < 0:
        raise argparse.ArgumentTypeError(
            "tolerance must be finite and non-negative"
        )
    return tolerance


def _display_value(value: object, format_spec: str = "") -> str:
    """Format a CLI value, displaying sanitised None values as three dashes."""
    return "---" if value is None else format(value, format_spec)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Add the legacy flags and defaults to the offline subcommand parser."""
    parser.add_argument(
        "path",
        type=Path,
        help="Path to .sigmf-meta (or .sigmf-data) file.",
    )
    parser.add_argument(
        "--json",
        type=Path,
        default=None,
        help="Also write the structured result to this path as JSON.",
    )
    parser.add_argument(
        "--tolerance-db",
        type=_tolerance_db,
        default=0.1,
        help=(
            "Match tolerance in dB for snr_db/peak_power_db/noise_floor_db "
            "(default: 0.1)."
        ),
    )


def _chunk_row(index: int, chunk: dict) -> list[str]:
    """Build an SNR comparison row, showing missing values as dashes."""
    snr = chunk["comparison"]["field_results"]["snr_db"]
    return [
        str(index),
        _display_value(chunk.get("sample_start")),
        _display_value(chunk.get("timestamp_sec"), ".3f"),
        _display_value(snr["saved"]),
        _display_value(snr["replayed"]),
        _display_value(snr["delta_db"], "+.3f"),
        ok("MATCH") if snr["match"] else fail("MISMATCH"),
    ]


def run(args: argparse.Namespace) -> int:
    """Run offline replay, returning 0 on success, 1 on error or 130 on Ctrl+C.

    Reads a saved SigMF capture (one-shot "mimir:fingerprint" or Record-mode
    "mimir:fingerprint_sequence"), recomputes its spectral fingerprint under
    TODAY's BAND_PROFILES thresholds via core.pipeline.replay.replay_capture(),
    and prints a header box, SNR table, field warnings and summary box.
    Missing measurements display as '---'; --json writes strict JSON with
    non-finite measurements represented as null.

    Device-profile resolution (HIGH-01): the capture's mimir:device_profile
    field determines which band profile is used for replay.

    Error handling (MED-01): ReplayFileError (malformed file, no fingerprint,
    resource-cap breach, unresolvable band) maps to return code 1 with a red error
    message. All sigmf-library failures are already wrapped as ReplayFileError
    by replay_capture().

    Validation (MED-02, MED-03): Record-mode fingerprint_sequence entries are
    validated before replay, requiring sample_count >= 1 and float-coercible
    timestamp_sec. Any violation raises ReplayFileError and returns an error code.

    Locking: REPLAY_LOCK is acquired inside replay_capture(). The CLI uses
    wait=True (blocking contention), which is correct for single-shot usage.
    The API route uses wait=False for fast-fail 503 responses.
    The lock is per process, so separate CLI and dashboard processes can
    still replay concurrently.
    """
    # Locking happens inside replay_capture() — callers only choose the
    # contention behaviour via wait. Single-shot CLI usage means contention
    # is negligible, and waiting (wait=True) is the correct behaviour (the
    # API route is the path that must fail fast with 503 instead).
    try:
        result = replay_capture(args.path, tolerance_db=args.tolerance_db, wait=True)
    except ReplayFileError as exc:
        print(fail(f"ERROR: {exc}"))
        return 1
    except ReplayBusyError as exc:
        # Effectively unreachable with wait=True; defensive only.
        print(fail(f"ERROR: another replay is in progress: {exc}"))
        return 1
    except KeyboardInterrupt:
        print("\nInterrupted — replay abandoned before completion.")
        return 130

    meta = result["file_metadata"]
    band = result["band_resolution"]
    box("Replay", [
        f"File: {meta['path']}",
        f"Frequency: {_display_value(meta['core_frequency_hz'], '.0f')} Hz",
        "Sample rate: "
        f"{_display_value(meta['core_sample_rate_hz'], '.0f')} Hz",
        f"Field: {meta['fingerprint_field']}",
        f"Band: {band['band_key']} ({band['match']} match, "
        f"centre {_display_value(band['band_center_freq_hz'])} Hz)",
    ])
    chunks = result["per_chunk_results"]
    for line in table(
        [_chunk_row(index, chunk) for index, chunk in enumerate(chunks)],
        headers=["Chunk", "Sample start", "Time s", "Saved SNR",
                 "Replayed SNR", "Delta dB", "Result"],
    ):
        print(line)
    for index, chunk in enumerate(chunks):
        for field, comparison in chunk["comparison"]["field_results"].items():
            if field != "snr_db" and not comparison["match"]:
                print(warn(
                    f"chunk {index} {field}: "
                    f"saved={_display_value(comparison['saved'])} "
                    f"replayed={_display_value(comparison['replayed'])}"
                ))
    summary = result["summary"]
    box("Replay summary", [
        f"{summary['matched_chunks']}/{summary['total_chunks']} chunks "
        f"matched within {args.tolerance_db} dB tolerance",
    ], style=(
        ok if summary['matched_chunks'] == summary['total_chunks'] else warn
    ))

    if args.json is not None:
        args.json.write_text(json.dumps(result, indent=2, allow_nan=False))
        print(f"Structured result written to {args.json}")
    return 0


# ── DEFERRED ITEMS (from Phase 70 dual code review) ───────────────────────────────
# These items are documented technical debt or follow-up work identified during the
# Phase 70 finalise review. They are not blocking issues but should be addressed in
# future phases.

# LOW-05: int(core_freq_hz) truncation remains; the shared replay helper now
#     rejects non-finite frequencies before conversion.
# ADVISORY: large replay runs execute inside the live scan.py process; NumPy releases
#     the GIL during FFTs but scan-cycle latency may rise during a big replay — no
#     action needed unless operators report sluggishness; os.nice is the eventual answer
#     if so.
# ADVISORY: MAX_ONE_SHOT_SAMPLES = 50M is generous (~380x a legitimate one-shot capture);
#     a tighter cap (2-5M) would still clear legitimate files 15-40x over — defensible
#     as-is, no action needed.
# ADVISORY: consider adding a delta (Hz / bins) on the exact-match fields
#     (peak_freq_hz, bandwidth_hz, occupied_bins) for a future "diff against historical
#     threshold" report — own phase.
# ───────────────────────────────────────────────────────────────────────────────────
