"""Compatibility wrapper for ``./mimir tool diagnose threshold``."""

from __future__ import annotations

import argparse
import sys

from tools.diagnose import threshold


def main() -> None:
    """Forward legacy flags to diagnose threshold and preserve the exit code."""
    print(
        "Use ./mimir tool diagnose threshold instead of diagnose_threshold.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool diagnose threshold.",
    )
    threshold.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(threshold.run(args))


if __name__ == "__main__":
    main()
