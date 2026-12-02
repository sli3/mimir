"""Compatibility wrapper for ``./mimir tool offline demo-cache``."""

from __future__ import annotations

import argparse
import sys

from tools.offline import demo_cache


def main() -> None:
    """Parse legacy flags and forward to offline demo-cache, preserving exit codes."""
    print(
        "Use ./mimir tool offline demo-cache instead of generate_demo_cache.",
        file=sys.stderr,
    )
    parser = argparse.ArgumentParser(
        description="Use ./mimir tool offline demo-cache.",
    )
    demo_cache.add_arguments(parser)
    args = parser.parse_args()
    code = demo_cache.run(args)
    raise SystemExit(code)


if __name__ == "__main__":
    main()
