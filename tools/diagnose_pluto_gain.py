"""Compatibility wrapper for ``./mimir tool diagnose gain``."""

from __future__ import annotations

import argparse
import sys

from tools.diagnose import gain


def main() -> None:
    """Forward legacy flags to diagnose gain and preserve the exit code."""
    print(
        "Use ./mimir tool diagnose gain instead of diagnose_pluto_gain.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool diagnose gain.",
    )
    gain.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(gain.run(args))


if __name__ == "__main__":
    main()
