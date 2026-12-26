#!/usr/bin/env python3
"""Synthetic benchmark for the monthly Insights record-merge hot path.

This compares the former copy-on-merge strategy with the current in-place
merge on a deterministic set of nested rows. It does not read or modify
production dashboard data.
"""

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

import storage  # noqa: E402


def legacy_merge_dict(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """Reference version of the former recursive copy-on-merge helper."""
    result = copy.deepcopy(old)
    for key, value in new.items():
        if value is None:
            continue
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = legacy_merge_dict(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def legacy_merge_record(
    old_row: dict[str, Any],
    new_row: dict[str, Any],
) -> dict[str, Any]:
    """Reference version of the former full-row deepcopy merge."""
    result = copy.deepcopy(old_row)

    for key, value in new_row.items():
        if value is None:
            continue

        if key == "raw_insights":
            old_raw = result.get("raw_insights")
            if isinstance(old_raw, dict) and isinstance(value, dict):
                result["raw_insights"] = legacy_merge_dict(old_raw, value)
            else:
                result["raw_insights"] = copy.deepcopy(value)
            continue

        if key == "_collector":
            result["_collector"] = copy.deepcopy(value)
            continue

        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = legacy_merge_dict(result[key], value)
        else:
            result[key] = copy.deepcopy(value)

    return result


def make_row(index: int) -> dict[str, Any]:
    object_id = f"campaign-{index:07d}"
    action_rows = [
        {"action_type": "lead", "value": "2"},
        {"action_type": "onsite_conversion.lead_grouped", "value": "2"},
        {
            "action_type": "onsite_conversion.messaging_conversation_started_7d",
            "value": "4",
        },
        {"action_type": "video_view", "value": "120"},
        {"action_type": "post_engagement", "value": "18"},
    ]
    return {
        "account_id": "123456789",
        "level": "campaign",
        "object_id": object_id,
        "campaign_id": object_id,
        "campaign_name": f"Campaign {index:07d}",
        "date_start": "2026-12-01",
        "date_stop": "2026-12-01",
        "account_currency": "VND",
        "spend": 125000.0,
        "impressions": 5200,
        "clicks": 143,
        "ctr": 2.75,
        "results": 4.0,
        "lead_results": 2.0,
        "raw_insights": {
            "spend": "125000",
            "impressions": "5200",
            "clicks": "143",
            "actions": copy.deepcopy(action_rows),
            "video_play_actions": [{"action_type": "video_view", "value": "120"}],
            "delivery": {"optimization_goal": "LEAD_GENERATION", "status": "ACTIVE"},
        },
        "_collector": {
            "collector": "META_ADS_DATA_COLLECTOR",
            "processor_version": "benchmark",
            "level": "campaign",
            "received_fields": [
                "account_id",
                "campaign_id",
                "campaign_name",
                "date_start",
                "date_stop",
                "spend",
                "impressions",
                "clicks",
                "ctr",
                "actions",
                "video_play_actions",
            ],
            "raw_field_count": 11,
            "has_actions": True,
            "action_count": len(action_rows),
        },
        "custom_metadata": {
            "nested": {"retained": True, "zero": 0},
            "labels": ["performance", "monthly", "insights"],
        },
    }


def build_updates(rows: list[dict[str, Any]], changed: bool) -> list[dict[str, Any]]:
    updates = []
    for index, row in enumerate(rows):
        incoming = copy.deepcopy(row)
        if changed:
            incoming["spend"] = 125001.0 + (index % 7)
            incoming["raw_insights"]["spend"] = str(incoming["spend"])
        updates.append(incoming)
    return updates


def measure(
    rows: list[dict[str, Any]],
    updates: list[dict[str, Any]],
    use_optimized: bool,
) -> tuple[float, int, list[dict[str, Any]]]:
    # Recreate the freshly loaded month outside the timed/allocation window.
    working_rows = copy.deepcopy(rows)
    merged = {row["object_id"]: row for row in working_rows}

    tracemalloc.start()
    started = time.perf_counter()

    for incoming in updates:
        current = merged[incoming["object_id"]]
        if use_optimized:
            storage._merge_record_in_place(current, incoming)
        else:
            merged[incoming["object_id"]] = legacy_merge_record(current, incoming)

    output_rows = list(merged.values())
    elapsed = time.perf_counter() - started
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    return elapsed, peak_bytes, output_rows


def percent_reduction(before: float, after: float) -> float | None:
    if before <= 0:
        return None
    return round((before - after) * 100 / before, 2)


def run_case(
    name: str,
    rows: list[dict[str, Any]],
    updates: list[dict[str, Any]],
) -> dict[str, Any]:
    legacy_seconds, legacy_peak, legacy_rows = measure(
        rows,
        updates,
        use_optimized=False,
    )
    optimized_seconds, optimized_peak, optimized_rows = measure(
        rows,
        updates,
        use_optimized=True,
    )

    equivalent = legacy_rows == optimized_rows
    if not equivalent:
        raise RuntimeError(f"Merge output mismatch in benchmark case: {name}")

    return {
        "case": name,
        "rows": len(rows),
        "outputs_equal": equivalent,
        "legacy_seconds": round(legacy_seconds, 4),
        "optimized_seconds": round(optimized_seconds, 4),
        "time_reduction_percent": percent_reduction(
            legacy_seconds,
            optimized_seconds,
        ),
        "legacy_peak_traced_bytes": legacy_peak,
        "optimized_peak_traced_bytes": optimized_peak,
        "peak_reduction_percent": percent_reduction(
            legacy_peak,
            optimized_peak,
        ),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--rows",
        type=int,
        default=2000,
        help="Number of synthetic monthly insight rows (default: 2000).",
    )
    args = parser.parse_args()

    if args.rows < 1:
        parser.error("--rows must be >= 1")

    rows = [make_row(index) for index in range(args.rows)]
    unchanged_updates = build_updates(rows, changed=False)
    changed_updates = build_updates(rows, changed=True)

    report = {
        "benchmark": "monthly_insights_record_merge",
        "python": platform.python_version(),
        "platform": platform.platform(),
        "rows": args.rows,
        "serialized_sample_row_bytes": len(
            json.dumps(rows[0], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ),
        "cases": [
            run_case("identical_meta_response", rows, unchanged_updates),
            run_case("metric_only_update", rows, changed_updates),
        ],
        "scope_note": (
            "Synthetic in-memory record-merge benchmark only. "
            "Does not measure Meta API latency, full 365-day sync, Git commits, "
            "dashboard load time, or live production data."
        ),
    }

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
