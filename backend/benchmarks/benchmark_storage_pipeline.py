#!/usr/bin/env python3
"""Measure the complete monthly storage update path using temporary JSON files.

The benchmark seeds a 12-month, single-account fixture, then measures the
production update_ads path for an unchanged response and a metric-only update.
All files live in a TemporaryDirectory; production dashboard data is untouched.
"""

from __future__ import annotations

import argparse
import copy
import json
import platform
import sys
import tempfile
import time
import tracemalloc
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import storage  # noqa: E402

ACCOUNT_ID = "123456789"
START_DATE = "2026-01-01"
END_DATE = "2026-12-31"


def make_row(index: int) -> dict[str, Any]:
    row_date = date(2026, 1, 1) + timedelta(days=index % 365)
    object_id = f"campaign-{index:07d}"
    spend = 125000 + index % 100
    actions = [
        {"action_type": "lead", "value": str(index % 5)},
        {
            "action_type": "onsite_conversion.messaging_conversation_started_7d",
            "value": str(index % 7),
        },
        {"action_type": "video_view", "value": "120"},
    ]
    return {
        "account_id": ACCOUNT_ID,
        "level": "campaign",
        "object_id": object_id,
        "campaign_id": object_id,
        "campaign_name": f"Synthetic campaign {index:07d}",
        "date_start": row_date.isoformat(),
        "date_stop": row_date.isoformat(),
        "spend": float(spend),
        "impressions": 5200 + index % 500,
        "clicks": 143 + index % 40,
        "ctr": 2.75,
        "raw_insights": {
            "spend": str(spend),
            "impressions": str(5200 + index % 500),
            "clicks": str(143 + index % 40),
            "actions": actions,
            "video_play_actions": [
                {"action_type": "video_view", "value": "120"}
            ],
            "custom_metadata": {
                "delivery": "ACTIVE",
                "nested": {"retained": True, "zero": 0},
            },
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
            "action_count": len(actions),
        },
    }


def seed_month_files(rows: list[dict[str, Any]]) -> dict[str, int]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        grouped[row["date_start"][:7]].append(row)

    file_sizes: dict[str, int] = {}
    for month, month_rows in grouped.items():
        path = storage._account_month_file(ACCOUNT_ID, month)
        payload = {
            "account_id": ACCOUNT_ID,
            "month": month,
            "updated_at": "2026-12-23T00:00:00+00:00",
            "data": month_rows,
        }
        storage._atomic_write_json(path, payload)
        file_sizes[month] = Path(path).stat().st_size

    return file_sizes


def run_case(
    name: str,
    original_rows: list[dict[str, Any]],
    incoming_rows: list[dict[str, Any]],
    expected_updated: int,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="meta-ads-storage-bench-") as temp_dir:
        with patch.object(storage, "ADS_DATA_DIR", temp_dir):
            before_sizes = seed_month_files(copy.deepcopy(original_rows))
            before_total_bytes = sum(before_sizes.values())

            tracemalloc.start()
            started = time.perf_counter()
            stats = storage.update_ads(
                account={"account_id": ACCOUNT_ID},
                new_rows=incoming_rows,
                since=START_DATE,
                until=END_DATE,
                level="campaign",
            )
            elapsed_seconds = time.perf_counter() - started
            _, peak_traced_bytes = tracemalloc.get_traced_memory()
            tracemalloc.stop()

            month_names = storage._month_range(START_DATE, END_DATE)
            saved_rows: list[dict[str, Any]] = []
            after_bytes = 0
            for month in month_names:
                path = storage._account_month_file(ACCOUNT_ID, month)
                if not Path(path).exists():
                    continue
                after_bytes += Path(path).stat().st_size
                saved_rows.extend(storage.load_month_data(ACCOUNT_ID, month))

            if len(saved_rows) != len(original_rows):
                raise RuntimeError(
                    f"{name}: expected {len(original_rows)} persisted rows, "
                    f"found {len(saved_rows)}"
                )
            if stats["received"] != len(incoming_rows):
                raise RuntimeError(f"{name}: received row count mismatch")
            if stats["updated"] != expected_updated:
                raise RuntimeError(
                    f"{name}: expected {expected_updated} updates, "
                    f"found {stats['updated']}"
                )
            if stats["months_written"] != (12 if expected_updated else 0):
                raise RuntimeError(
                    f"{name}: unexpected months_written={stats['months_written']}"
                )

            saved_by_id = {row["object_id"]: row for row in saved_rows}
            for sample_index in (0, len(original_rows) // 2, len(original_rows) - 1):
                expected = incoming_rows[sample_index]
                actual = saved_by_id[expected["object_id"]]
                if actual["spend"] != expected["spend"]:
                    raise RuntimeError(
                        f"{name}: persisted spend mismatch for {expected['object_id']}"
                    )

            return {
                "case": name,
                "rows": len(incoming_rows),
                "months_seeded": len(before_sizes),
                "months_written": stats["months_written"],
                "inserted": stats["inserted"],
                "updated": stats["updated"],
                "unchanged": stats["unchanged"],
                "preserved": stats["preserved"],
                "outputs_validated": True,
                "elapsed_seconds": round(elapsed_seconds, 4),
                "peak_traced_bytes": peak_traced_bytes,
                "fixture_bytes_before": before_total_bytes,
                "fixture_bytes_after": after_bytes,
            }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--rows",
        type=int,
        default=10000,
        help="Number of synthetic daily insight rows (default: 10000).",
    )
    args = parser.parse_args()
    if args.rows < 12:
        parser.error("--rows must be >= 12 so every month is represented")

    original_rows = [make_row(index) for index in range(args.rows)]
    # Storage writes monthly rows in this stable order. Preserve that invariant
    # so the unchanged case measures no-op merging, not legacy-file repair.
    original_rows.sort(
        key=lambda row: (row["date_start"], row["level"], row["object_id"])
    )
    unchanged_rows = copy.deepcopy(original_rows)
    changed_rows = copy.deepcopy(original_rows)
    for row in changed_rows:
        row["spend"] = float(row["spend"]) + 1.0
        row["raw_insights"]["spend"] = str(int(row["spend"]))

    report = {
        "benchmark": "monthly_storage_filesystem_pipeline",
        "python": platform.python_version(),
        "platform": platform.platform(),
        "account_scope": "one synthetic account",
        "date_range": f"{START_DATE}..{END_DATE}",
        "rows": args.rows,
        "cases": [
            run_case("unchanged_meta_response", original_rows, unchanged_rows, 0),
            run_case("metric_only_update", original_rows, changed_rows, args.rows),
        ],
        "scope_note": (
            "Measures temporary local JSON read, validation, grouping, in-memory "
            "merge, serialization, and atomic replacement through storage.update_ads. "
            "Tracemalloc excludes interpreter/native allocations and OS page cache. "
            "Does not measure Meta API/network buffering, Git commits, multiple "
            "accounts running together, the full workflow, or production data."
        ),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
