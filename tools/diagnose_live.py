"""Compatibility wrapper for ``./mimir tool offline live-check``."""

from __future__ import annotations

import argparse
import sys

from tools.offline import live_check


def main() -> None:
    """Parse legacy flags and forward to offline live-check, preserving exit codes."""
    print(
        "Use ./mimir tool offline live-check instead of diagnose_live.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool offline live-check.",
    )
    live_check.add_arguments(parser)
    args = parser.parse_args()
    code = live_check.run(args)
    raise SystemExit(code)


if __name__ == "__main__":
    main()
