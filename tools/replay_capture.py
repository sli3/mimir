"""Compatibility wrapper for ``./mimir tool offline replay``."""

from __future__ import annotations

import argparse
import sys

from tools.offline import replay


def main() -> None:
    """Parse legacy flags and forward to offline replay, preserving exit codes."""
    print(
        "Use ./mimir tool offline replay instead of replay_capture.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool offline replay.",
    )
    replay.add_arguments(parser)
    args = parser.parse_args()
    code = replay.run(args)
    if code:
        raise SystemExit(code)


if __name__ == "__main__":
    main()
