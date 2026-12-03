"""Compatibility wrapper for ``./mimir tool capture store``."""

from __future__ import annotations

import argparse
import sys

from tools.capture import store


def main() -> None:
    """Forward legacy flags to capture store and preserve the exit code."""
    print(
        "Use ./mimir tool capture store instead of capture_to_vectorstore.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool capture store.",
    )
    store.add_arguments(parser)
    args = parser.parse_args()
    raise SystemExit(store.run(args))


if __name__ == "__main__":
    main()
