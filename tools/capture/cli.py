"""Parse and dispatch captures that open the SDR (receive only).

Usage: ./mimir tool capture <calibrate|store> ...
"""

from __future__ import annotations

import argparse

from tools.capture import calibrate, store


def main(argv: list[str] | None = None) -> int:
    """Dispatch a required capture subcommand and return its exit code."""
    parser = argparse.ArgumentParser(
        prog="capture",
        description="Calibrate classifier thresholds or store live vectors. "
        "Opens the SDR (receive only).",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    commands = {
        "calibrate": (calibrate, "Calibrate thresholds from real RF captures."),
        "store": (store, "Store live spectrum embeddings in data/vectorstore."),
    }
    for name, (module, help_text) in commands.items():
        module.add_arguments(subparsers.add_parser(name, help=help_text))
    args = parser.parse_args(argv)
    return commands[args.command][0].run(args)
