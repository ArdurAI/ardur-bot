#!/usr/bin/env python3
"""Fail if a help link the app can open has no page or anchor on the built site.

packages/core/src/feature-docs-runtime.json lists every feature id with its step and error
anchors; the app turns those into <docsUrl><id>/#step-<step> and #error-<error>.

Usage: python3 site/scripts/validate_help_pages.py site/public
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
RUNTIME = REPO_ROOT / "packages" / "core" / "src" / "feature-docs-runtime.json"


def check(public: Path, runtime: dict) -> list[str]:
    failures: list[str] = []
    for feature, anchors in sorted(runtime["features"].items()):
        page = public / "docs" / "features" / feature / "index.html"
        if not page.is_file():
            failures.append(f"no help page for {feature}")
            continue
        ids = set(re.findall(r"""\bid=["']?([^"'\s>]+)""", page.read_text(encoding="utf-8")))
        for prefix, names in zip(("step", "error"), anchors):
            for name in filter(None, (names or "").split("|")):
                if f"{prefix}-{name}" not in ids:
                    failures.append(f"{feature}: no #{prefix}-{name} on its help page")
    return failures


def main() -> int:
    public = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "site" / "public"
    runtime = json.loads(RUNTIME.read_text(encoding="utf-8"))
    failures = check(public, runtime)
    for failure in failures:
        print(f"help page check failed: {failure}", file=sys.stderr)
    if failures:
        return 1
    print(f"verified {len(runtime['features'])} help pages")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
