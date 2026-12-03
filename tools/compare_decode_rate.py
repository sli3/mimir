"""Compatibility wrapper for ``./mimir tool diagnose decode-rate``."""

from __future__ import annotations

import argparse
import sys

from tools.diagnose import decode_rate


def main() -> None:
    """Forward legacy flags to diagnose decode-rate and preserve the exit code."""
    print(
        "Use ./mimir tool diagnose decode-rate instead of compare_decode_rate.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool diagnose decode-rate.",
    )
    decode_rate.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(decode_rate.run(args))


if __name__ == "__main__":
    main()
