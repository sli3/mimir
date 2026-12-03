"""Compatibility wrapper for ``./mimir tool diagnose fingerprints``."""

from __future__ import annotations

import argparse
import sys

from tools.diagnose import fingerprints


def main() -> None:
    """Forward legacy flags to diagnose fingerprints and preserve the exit code."""
    print(
        "Use ./mimir tool diagnose fingerprints instead of diagnose_fingerprints.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool diagnose fingerprints.",
    )
    fingerprints.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(fingerprints.run(args))


if __name__ == "__main__":
    main()
