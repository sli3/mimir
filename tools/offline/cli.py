"""Parse and dispatch offline tools without opening an SDR.

Usage: ./mimir tool offline <replay|demo-cache|live-check|stats> ...
"""

from __future__ import annotations

import argparse

from tools.offline import demo_cache, live_check, replay, stats


def main(argv: list[str] | None = None) -> int:
    """Dispatch replay, demo-cache, live-check or stats and return its code."""
    parser = argparse.ArgumentParser(
        prog="offline",
        description="Replay or summarise files, build caches or observe events.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    commands = {
        "replay": (replay, "Replay a saved SigMF capture and compare fingerprints."),
        "demo-cache": (demo_cache, "Build an LLM classification cache from files."),
        "live-check": (live_check, "Check events from the running Mimir server."),
        "stats": (stats, "Summarise saved SigMF captures without writing files."),
    }
    for name, (module, help_text) in commands.items():
        module.add_arguments(subparsers.add_parser(name, help=help_text))
    args = parser.parse_args(argv)
    return commands[args.command][0].run(args)
