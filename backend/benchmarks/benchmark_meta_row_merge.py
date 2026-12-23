#!/usr/bin/env python3
"""Synthetic benchmark for duplicate Meta Insights row merging."""

from __future__ import annotations

import argparse
import copy
import json
import platform
import sys
import time
import tracemalloc
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from meta_api import MetaAPIClient  # noqa: E402


def make_rows(count: int) -> list[dict[str, Any]]:
    rows = []
    for index in range(count):
        base = {
            "account_id": "123456789",
            "campaign_id": f"campaign-{index:07d}",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": str(1000 + index % 500),
            "impressions": str(5000 + index % 1000),
            "actions": [
                {"action_type": "lead", "value": str(index % 5)},
                {"action_type": "purchase", "value": str(index % 2)},
            ],
            "custom": {
                "nested": {"value": index, "active": True},
                "labels": ["meta", "insights", "synthetic"],
            },
        }
        # Simulate two successful field groups returning the same identity.
        rows.append(base)
        rows.append({
            "account_id": base["account_id"],
            "campaign_id": base["campaign_id"],
            "date_start": base["date_start"],
            "date_stop": base["date_stop"],
            "clicks": str(20 + index % 20),
            "ctr": "1.25",
            "video_play_actions": [
                {"action_type": "video_view", "value": str(index % 100)}
            ],
        })
    return rows


def legacy_merge(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    for row in rows:
        key = MetaAPIClient._insight_row_key(row, "campaign")
        if key not in merged:
            merged[key] = dict(row)
        else:
            merged[key].update(row)
    return list(merged.values())


def measure(function, rows):
    # API payload memory is established before starting measurement.
    # The optimized routine takes ownership of its private API row list and
    # merges duplicate fields into the first row for each key. The legacy
    # baseline creates a separate top-level dictionary instead.
    source = copy.deepcopy(rows)
    tracemalloc.start()
    started = time.perf_counter()
    result = function(source)
    elapsed = time.perf_counter() - started
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    return elapsed, peak, result


def reduction(before: float, after: float) -> float:
    return round((before - after) * 100 / before, 2) if before else 0.0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", type=int, default=2000)
    args = parser.parse_args()
    if args.rows < 1:
        parser.error("--rows must be >= 1")

    rows = make_rows(args.rows)
    legacy_seconds, legacy_peak, legacy_rows = measure(legacy_merge, rows)
    optimized_seconds, optimized_peak, optimized_rows = measure(
        lambda source: MetaAPIClient._merge_insight_rows(source, "campaign"),
        rows,
    )
    if legacy_rows != optimized_rows:
        raise RuntimeError("Legacy and optimized row merge outputs differ.")

    print(json.dumps({
        "benchmark": "meta_insights_duplicate_row_merge",
        "python": platform.python_version(),
        "platform": platform.platform(),
        "unique_keys": args.rows,
        "input_rows": len(rows),
        "outputs_equal": True,
        "legacy_seconds": round(legacy_seconds, 4),
        "optimized_seconds": round(optimized_seconds, 4),
        "time_reduction_percent": reduction(legacy_seconds, optimized_seconds),
        "legacy_peak_traced_bytes": legacy_peak,
        "optimized_peak_traced_bytes": optimized_peak,
        "peak_reduction_percent": reduction(legacy_peak, optimized_peak),
        "scope_note": (
            "Synthetic in-memory field-group deduplication only. Does not "
            "measure Meta API latency, pagination/network memory, storage, "
            "full 365-day sync, or production data."
        ),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
