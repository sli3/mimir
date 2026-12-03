"""Compatibility wrapper for ``./mimir tool capture calibrate``."""

from __future__ import annotations

import argparse
import sys

from tools.capture import calibrate


def main() -> None:
    """Forward legacy flags to capture calibrate and preserve the exit code."""
    print(
        "Use ./mimir tool capture calibrate instead of calibrate_thresholds.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool capture calibrate.",
    )
    calibrate.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(calibrate.run(args))


if __name__ == "__main__":
    main()
