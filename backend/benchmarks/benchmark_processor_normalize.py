#!/usr/bin/env python3
"""Benchmark the production Insights normalizer's raw-row ownership path.

Both modes produce equal normalized values. The owned mode is only valid when
the caller will not mutate or reuse the API response row dictionaries.
"""

from __future__ import annotations

import argparse
import copy
import json
import platform
import sys
import time
import tracemalloc
from typing import Any

BACKEND_DIR = __import__("pathlib").Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from processor import (  # noqa: E402
    _copy_meta_response_value,
    normalize_insights,
    normalize_insights_owned,
)


def make_row(index: int) -> dict[str, Any]:
    campaign_id = f"campaign-{index:07d}"
    actions = [
        {"action_type": "lead", "value": str(index % 5)},
        {"action_type": "onsite_conversion.lead_grouped", "value": str(index % 3)},
        {
            "action_type": "onsite_conversion.messaging_conversation_started_7d",
            "value": str(index % 7),
        },
        {"action_type": "video_view", "value": "120"},
        {"action_type": "post_engagement", "value": "18"},
    ]
    return {
        "account_id": "123456789",
        "campaign_id": campaign_id,
        "campaign_name": f"Synthetic campaign {index:07d}",
        "date_start": "2026-12-01",
        "date_stop": "2026-12-01",
        "spend": str(125000 + index % 1000),
        "impressions": str(5200 + index % 500),
        "reach": str(4100 + index % 300),
        "clicks": str(143 + index % 40),
        "ctr": "2.75",
        "cpc": "874.12",
        "actions": actions,
        "video_play_actions": [
            {"action_type": "video_view", "value": "120"}
        ],
        "video_p25_watched_actions": [
            {"action_type": "video_view", "value": "60"}
        ],
        "quality_ranking": "AVERAGE",
        "custom_metadata": {
            "nested": {"retained": True, "zero": 0},
            "labels": ["synthetic", "monthly", "insights"],
        },
    }


def measure(
    source_rows: list[dict[str, Any]],
    *,
    owned: bool,
) -> tuple[float, int, list[dict[str, Any]]]:
    # Model the API response already in memory before normalization begins.
    # Exclude fixture construction from the timed/allocation window.
    rows = copy.deepcopy(source_rows)
    before = copy.deepcopy(rows)

    tracemalloc.start()
    started = time.perf_counter()
    if owned:
        output = normalize_insights_owned(rows, "campaign")
    else:
        output = normalize_insights(rows, "campaign")
    elapsed = time.perf_counter() - started
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    if rows != before:
        raise RuntimeError("Normalizer mutated its input API rows.")

    return elapsed, peak_bytes, output


def measure_row_clone(
    source_rows: list[dict[str, Any]],
    *,
    json_clone: bool,
) -> tuple[float, int, list[dict[str, Any]]]:
    clone = _copy_meta_response_value if json_clone else copy.deepcopy

    tracemalloc.start()
    started = time.perf_counter()
    cloned_rows = [clone(row) for row in source_rows]
    elapsed = time.perf_counter() - started
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    return elapsed, peak_bytes, cloned_rows


def reduction(before: float, after: float) -> float:
    if before <= 0:
        return 0.0
    return round((before - after) * 100 / before, 2)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", type=int, default=2000)
    args = parser.parse_args()
    if args.rows < 1:
        parser.error("--rows must be >= 1")

    source_rows = [make_row(index) for index in range(args.rows)]
    safe_seconds, safe_peak, safe_output = measure(source_rows, owned=False)
    owned_seconds, owned_peak, owned_output = measure(source_rows, owned=True)

    if safe_output != owned_output:
        raise RuntimeError("Safe and owned normalization outputs differ.")

    deepcopy_clone_seconds, deepcopy_clone_peak, deepcopy_rows = measure_row_clone(
        source_rows,
        json_clone=False,
    )
    json_clone_seconds, json_clone_peak, json_rows = measure_row_clone(
        source_rows,
        json_clone=True,
    )
    if deepcopy_rows != json_rows:
        raise RuntimeError("Deepcopy and JSON-aware row clones differ.")
    if deepcopy_rows != source_rows or json_rows != source_rows:
        raise RuntimeError("A row-clone benchmark changed its source rows.")

    # Prove both clone strategies isolate a representative nested payload.
    deepcopy_rows[0]["custom_metadata"]["nested"]["retained"] = False
    json_rows[0]["custom_metadata"]["nested"]["retained"] = False
    if source_rows[0]["custom_metadata"]["nested"]["retained"] is not True:
        raise RuntimeError("A row clone aliases nested source data.")

    report = {
        "benchmark": "meta_insights_normalization",
        "python": platform.python_version(),
        "platform": platform.platform(),
        "rows": args.rows,
        "outputs_equal": True,
        "safe_snapshot_seconds": round(safe_seconds, 4),
        "owned_raw_row_seconds": round(owned_seconds, 4),
        "time_reduction_percent": reduction(safe_seconds, owned_seconds),
        "safe_snapshot_peak_traced_bytes": safe_peak,
        "owned_raw_row_peak_traced_bytes": owned_peak,
        "peak_reduction_percent": reduction(safe_peak, owned_peak),
        "json_clone_vs_deepcopy_seconds": {
            "deepcopy": round(deepcopy_clone_seconds, 4),
            "json_clone": round(json_clone_seconds, 4),
        },
        "json_clone_time_reduction_percent": reduction(
            deepcopy_clone_seconds,
            json_clone_seconds,
        ),
        "json_clone_vs_deepcopy_peak_traced_bytes": {
            "deepcopy": deepcopy_clone_peak,
            "json_clone": json_clone_peak,
        },
        "json_clone_peak_reduction_percent": reduction(
            deepcopy_clone_peak,
            json_clone_peak,
        ),
        "scope_note": (
            "Synthetic CPU/memory benchmark of Insights normalization only. "
            "Does not measure Meta API latency, storage merge/write, Git commits, "
            "full 365-day sync, or production data."
        ),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
