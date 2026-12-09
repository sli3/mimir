"""Inspect stored SNR and optionally delete a strictly below-cut selection.

Inspection and previews are read-only. Execution requires a persistent store,
a successful directory backup and confirmation of the selected record count.
"""

from __future__ import annotations

import argparse
import shlex
from collections import Counter

from embeddings.store import SignalStore
from tools._console import (
    FAILURE, OK, WARNING, box, fail, next_step, ok, table, warn,
)
from tools.vectors import _store_ops

# Labels must match the stored string exactly, including ADS_B's underscore.
DEFAULT_LABEL = "ADS_B"


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Add SNR inspection flags and the explicit deletion opt-in."""
    parser.add_argument(
        "--path", default="data/vectorstore",
        help="Path to the ChromaDB store (default: data/vectorstore).",
    )
    parser.add_argument(
        "--label", default=DEFAULT_LABEL,
        help=f"Label to inspect (default: {DEFAULT_LABEL}).",
    )
    parser.add_argument(
        "--max-snr", type=float,
        help="Select records with snr_db STRICTLY BELOW this optional cut.",
    )
    parser.add_argument(
        "--execute", action="store_true",
        help="Back up, confirm and delete; requires --max-snr.",
    )


def _bucket(snr: float) -> str:
    """Return the existing 2 dB-wide histogram bucket label."""
    lo = int(snr // 2) * 2
    return f"[{lo:>3d}, {lo + 2:>3d})"


def _read_rows(store: SignalStore, label: str) -> list[dict]:
    """Read labelled SNR rows, excluding records without a stored SNR."""
    dump = store.get_all_embeddings()
    rows: list[dict] = []
    for rec_id, meta in zip(dump["ids"], dump["metadatas"]):
        if not meta or str(meta.get("label")) != label:
            continue
        snr = meta.get("snr_db")
        if snr is None:
            continue
        rows.append({
            "id": rec_id,
            "snr_db": float(snr),
            "threshold_db": meta.get("signal_threshold_db"),
            "peak_power_db": meta.get("peak_power_db"),
            "timestamp": meta.get("timestamp"),
        })
    rows.sort(key=lambda row: row["snr_db"])
    return rows


def _print_report(rows: list[dict], label: str) -> None:
    """Box SNR context and print the lowest-15 table without wrapping."""
    snrs = [r["snr_db"] for r in rows]
    lines = [
        f"SNR min / median / max: "
        f"{snrs[0]:.2f} / {snrs[len(snrs) // 2]:.2f} / {snrs[-1]:.2f} dB",
        "",
    ]

    # Keep the original ascending 2 dB buckets and their count bars.
    lines.append("SNR histogram (2 dB buckets):")
    hist = Counter(_bucket(s) for s in snrs)
    for bucket in sorted(hist, key=lambda b: int(b.split(",")[0].strip("[ "))):
        bar = "#" * hist[bucket]
        lines.append(f"  {bucket} dB  {hist[bucket]:>4d}  {bar}")
    lines.append("")

    # The stored capture threshold is context for inspection, not selection.
    below = [
        r for r in rows
        if r["threshold_db"] is not None
        and r["snr_db"] < float(r["threshold_db"])
    ]
    lines.append(
        f"Records below their own stored signal_threshold_db: "
        f"{len(below)} of {len(rows)}"
    )
    if below:
        lines.append(
            "  (these were sub-threshold at capture time — likely noise)"
        )
        lines.append(
            f"  their SNR range: "
            f"{min(r['snr_db'] for r in below):.2f} .. "
            f"{max(r['snr_db'] for r in below):.2f} dB"
        )
    lines.append("")

    # Timestamp spread helps identify records from the same capture run.
    stamps = sorted(str(r["timestamp"]) for r in rows if r["timestamp"])
    if stamps:
        lines.append(f"Timestamp range: {stamps[0]}  ..  {stamps[-1]}")
    box(f"{label} records: {len(rows)}", lines)

    # Keep timestamps intact by printing the aligned table outside the box.
    print("Lowest 15 by SNR (candidate noise — inspect before trusting):")
    records = []
    for r in rows[:15]:
        thr = (
            f"{float(r['threshold_db']):.1f}"
            if r["threshold_db"] is not None else "  ?  "
        )
        peak = (
            f"{float(r['peak_power_db']):.1f}"
            if r["peak_power_db"] is not None else "   ?   "
        )
        records.append([f"{r['snr_db']:.2f}", thr, peak, str(r['timestamp'])])
    for line in table(
        records, headers=["snr_db", "thresh", "peak_db", "timestamp"],
    ):
        print(f"  {line}")
    print()


def _print_selection(
    rows: list[dict], label: str, max_snr: float, total: int,
) -> None:
    """Box strict-cut counts and print selected ids in an unwrapped table."""
    box(f"Preview: --max-snr {max_snr:.2f} strictly below", [
        f"Would select {len(rows)} of {total} '{label}' "
        "record(s) for deletion.",
        f"Matched {len(rows)} record(s).",
    ])
    if not rows:
        return
    records = []
    for r in rows:
        thr = (
            f"{float(r['threshold_db']):.1f}"
            if r["threshold_db"] is not None else "  ?  "
        )
        peak = (
            f"{float(r['peak_power_db']):.1f}"
            if r["peak_power_db"] is not None else "   ?   "
        )
        records.append([f"{r['snr_db']:.2f}", thr, peak, str(r['id'])])
    for line in table(records, headers=["snr_db", "thresh", "peak_db", "id"]):
        print(f"  {line}")


def run(path: str, label: str, max_snr: float | None, execute: bool) -> int:
    """Show boxed SNR reports and statuses around the guarded deletion flow."""
    if execute and max_snr is None:
        argparse.ArgumentParser(prog="vectors snr").error(
            "--execute requires --max-snr"
        )
    if execute and path == _store_ops.MEMORY_STORE:
        print(fail(f"{FAILURE} {_store_ops.MEMORY_STORE_REFUSAL}"))
        return 1

    store = SignalStore(path=path)
    total_before = store.count()
    box("Vector store", [
        f"Store: {path}",
        f"Total records in collection: {total_before}",
        f"Labels present: {', '.join(store.list_labels()) or '(none)'}",
    ])
    rows = _read_rows(store, label)
    if not rows:
        print(warn(
            f"{WARNING} No records found with label '{label}'. "
            "Nothing to inspect."
        ))
        return 0
    _print_report(rows, label)
    selected = []
    if max_snr is not None:
        selected = [r for r in rows if r["snr_db"] < max_snr]
        _print_selection(selected, label, max_snr, len(rows))
        if not selected:
            print(warn(f"{WARNING} Nothing matches the cut. No changes made."))
            return 0

    if not execute:
        print(warn(
            f"{WARNING} DRY RUN: nothing was deleted. "
            "This script made NO changes."
        ))
        if max_snr is not None:
            print("To delete exactly these, run:")
            command = ["./mimir", "tool", "vectors", "snr"]
            # Include custom paths so the suggested command targets this store.
            if path != "data/vectorstore":
                command.extend(["--path", path])
            command.extend([
                "--label", label, "--max-snr", str(max_snr), "--execute",
            ])
            next_step(shlex.join(command))
        else:
            next_step(
                "Choose a cut from the histogram and preview it "
                "with --max-snr."
            )
        return 0

    # A successful directory backup must precede confirmation and deletion.
    print("\nCreating backup before deletion...")
    try:
        backup_path = _store_ops.make_backup(path)
    except OSError as exc:
        print(fail(f"{FAILURE} BACKUP FAILED: {exc}"))
        print(fail(f"{FAILURE} Aborting. No records were deleted."))
        return 1
    print(ok(f"{OK} Backup created: {backup_path}"))
    ids = [r["id"] for r in selected]
    print(
        f"\nAbout to permanently delete {len(ids)} '{label}' record(s) "
        f"with snr_db < {max_snr:.2f} dB."
    )
    if not _store_ops.confirm_count(len(ids)):
        print(fail(
            f"{FAILURE} Confirmation did not match. "
            "Aborting. No records were deleted."
        ))
        print(
            f"(Your backup at {backup_path} is untouched and can be removed.)"
        )
        return 1

    deleted = _store_ops.delete_ids(store, ids)
    print(ok(f"{OK} Deleted {deleted} record(s)."))
    print(
        f"Collection now holds {store.count()} record(s) (was {total_before})."
    )
    print(f"\nBackup retained at: {backup_path}")
    print("To roll back, remove the current store and restore the backup:")
    print(f"    rm -rf {shlex.quote(path)}")
    print(f"    mv {shlex.quote(str(backup_path))} {shlex.quote(path)}")
    return 0
