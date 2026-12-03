"""Parse and dispatch diagnostics that open the SDR (receive only).

Usage: ./mimir tool diagnose <threshold|gain|fingerprints|decode-rate> ...
"""

from __future__ import annotations

import argparse

from tools.diagnose import decode_rate, fingerprints, gain, threshold


def main(argv: list[str] | None = None) -> int:
    """Dispatch a required diagnose subcommand and return its exit code."""
    parser = argparse.ArgumentParser(
        prog="diagnose",
        description="Diagnose thresholds, gain, fingerprints or decode rates. "
        "Opens the SDR (receive only).",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    commands = {
        "threshold": (threshold, "Sweep per-band signal thresholds for Mimir."),
        "gain": (gain, "Sweep Pluto combined gain candidates for Mimir."),
        "fingerprints": (fingerprints, "Print raw fingerprint features per band."),
        "decode-rate": (
            decode_rate, "Compare HackRF and Pluto accepted ADS-B frame rates.",
        ),
    }
    for name, (module, help_text) in commands.items():
        module.add_arguments(subparsers.add_parser(name, help=help_text))
    args = parser.parse_args(argv)
    return commands[args.command][0].run(args)
