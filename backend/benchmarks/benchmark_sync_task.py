#!/usr/bin/env python3
"""Measure one complete synthetic seven-day production task.

The benchmark calls main.process_task() with a deterministic fake Meta client,
while using the real Insights normalizer and monthly JSON storage implementation.
All persistent files are created in a TemporaryDirectory.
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
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import main  # noqa: E402
import storage  # noqa: E402

ACCOUNT_ID = "123456789"
LEVEL = "campaign"
SINCE = "2026-12-01"
UNTIL = "2026-12-07"


class SyntheticMetaClient:
    """Return pre-materialized API response rows without network access."""

    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    def get_insights(
        self,
        account_id: str,
        level: str,
        since: str,
        until: str,
    ) -> list[dict[str, Any]]:
        if (
            account_id != ACCOUNT_ID
            or level != LEVEL
            or since != SINCE
            or until != UNTIL
        ):
            raise AssertionError("process_task called the fake client with an unexpected scope")
        rows = self.rows
        # Ownership of the returned rows transfers to process_task; the client
        # should not retain a second list container after returning the payload.
        self.rows = []
        return rows


def make_rows(count: int, *, metric_delta: int = 0) -> list[dict[str, Any]]:
    start = date.fromisoformat(SINCE)
    rows: list[dict[str, Any]] = []

    for index in range(count):
        day = start + timedelta(days=index % 7)
        campaign_number = index // 7
        spend = 125000 + (index % 1000) + metric_delta
        clicks = 143 + (index % 40) + metric_delta
        actions = [
            {"action_type": "lead", "value": str(index % 5)},
            {
                "action_type": (
                    "onsite_conversion.messaging_conversation_started_7d"
                ),
                "value": str(index % 7),
            },
            {"action_type": "video_view", "value": "120"},
        ]
        rows.append({
            "account_id": ACCOUNT_ID,
            "campaign_id": f"campaign-{campaign_number:07d}",
            "campaign_name": f"Synthetic campaign {campaign_number:07d}",
            "date_start": day.isoformat(),
            "date_stop": day.isoformat(),
            "spend": str(spend),
            "impressions": str(5200 + index % 500),
            "reach": str(4100 + index % 300),
            "clicks": str(clicks),
            "ctr": "2.75",
            "cpc": "874.12",
            "actions": actions,
            "video_play_actions": [
                {"action_type": "video_view", "value": "120"}
            ],
            "quality_ranking": "AVERAGE",
            "custom_metadata": {
                "delivery": "ACTIVE",
                "nested": {"retained": True, "zero": 0},
                "labels": ["synthetic", "seven-day", "insights"],
            },
        })

    return rows


def read_month_payload(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as file:
        payload = json.load(file)
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        raise RuntimeError(f"Invalid persisted monthly payload: {path}")
    return payload


def measure_case(
    name: str,
    rows: list[dict[str, Any]],
    account: dict[str, Any],
    month_path: Path,
    expected_updated_at: str | None = None,
) -> dict[str, Any]:
    client = SyntheticMetaClient(rows)
    phase_metrics: dict[str, int] = {}
    original_normalizer = main.normalize_insights_owned
    original_update = main.update_ads

    def measured_normalizer(*args, **kwargs):
        normalized = original_normalizer(*args, **kwargs)
        current_bytes, peak_bytes = tracemalloc.get_traced_memory()
        phase_metrics["normalization_peak_bytes"] = peak_bytes
        phase_metrics["bytes_after_normalization"] = current_bytes
        # Start a fresh high-water window for the storage phase. The caller's
        # normalized rows remain live and form the baseline for its incremental
        # storage allocation measurement.
        tracemalloc.reset_peak()
        return normalized

    def measured_update(*args, **kwargs):
        baseline_bytes, _ = tracemalloc.get_traced_memory()
        result = original_update(*args, **kwargs)
        current_bytes, peak_bytes = tracemalloc.get_traced_memory()
        phase_metrics["storage_peak_bytes"] = peak_bytes
        phase_metrics["storage_incremental_peak_bytes"] = max(
            0,
            peak_bytes - baseline_bytes,
        )
        phase_metrics["bytes_after_storage"] = current_bytes
        return result

    tracemalloc.start()
    started = time.perf_counter()
    with (
        patch.object(main, "normalize_insights_owned", side_effect=measured_normalizer),
        patch.object(main, "update_ads", side_effect=measured_update),
    ):
        received = main.process_task(
            client=client,
            account=account,
            task={
                "account_id": ACCOUNT_ID,
                "level": LEVEL,
                "since": SINCE,
                "until": UNTIL,
            },
            audit=False,
        )
    elapsed_seconds = time.perf_counter() - started
    _, final_peak_bytes = tracemalloc.get_traced_memory()
    peak_traced_bytes = max(
        final_peak_bytes,
        phase_metrics.get("normalization_peak_bytes", 0),
    )
    tracemalloc.stop()

    if received != len(rows):
        raise RuntimeError(
            f"{name}: received {received} rows, expected {len(rows)}"
        )

    payload = read_month_payload(month_path)
    saved_rows = payload["data"]
    if len(saved_rows) != len(rows):
        raise RuntimeError(
            f"{name}: persisted {len(saved_rows)} rows, expected {len(rows)}"
        )

    sample_indexes = sorted({0, len(rows) // 2, len(rows) - 1})
    for index in sample_indexes:
        source = rows[index]
        key = (
            source["campaign_id"],
            source["date_start"],
        )
        match = next(
            (
                item for item in saved_rows
                if (item.get("object_id"), item.get("date_start")) == key
            ),
            None,
        )
        if match is None:
            raise RuntimeError(f"{name}: missing persisted sample {key}")
        expected_row_spend = float(source["spend"])
        if match.get("spend") != expected_row_spend:
            raise RuntimeError(
                f"{name}: spend mismatch for campaign/date {key}"
            )

    if expected_updated_at is not None and payload.get("updated_at") != expected_updated_at:
        raise RuntimeError(
            f"{name}: no-op task changed updated_at unexpectedly"
        )

    return {
        "case": name,
        "rows_received": received,
        "rows_persisted": len(saved_rows),
        "months_present": 1,
        "file_bytes": month_path.stat().st_size,
        "elapsed_seconds": round(elapsed_seconds, 4),
        "peak_traced_bytes": peak_traced_bytes,
        "normalization_peak_bytes": phase_metrics.get("normalization_peak_bytes"),
        "storage_incremental_peak_bytes": phase_metrics.get(
            "storage_incremental_peak_bytes"
        ),
        "storage_peak_bytes": phase_metrics.get("storage_peak_bytes"),
        "bytes_after_storage": phase_metrics.get("bytes_after_storage"),
        "outputs_validated": True,
        "updated_at": payload.get("updated_at"),
    }


def main_benchmark() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--rows",
        type=int,
        default=10000,
        help="Synthetic daily Insights rows (default: 10000).",
    )
    args = parser.parse_args()
    if args.rows < 7:
        parser.error("--rows must be >= 7")

    original_rows = make_rows(args.rows)
    changed_rows = make_rows(args.rows, metric_delta=1)
    account = {
        "account_id": ACCOUNT_ID,
        "name": "Synthetic account",
        "currency": "VND",
    }

    with tempfile.TemporaryDirectory(prefix="meta-ads-sync-task-bench-") as temp_dir:
        with patch.object(storage, "ADS_DATA_DIR", temp_dir):
            month_path = Path(
                storage._account_month_file(ACCOUNT_ID, "2026-12")
            )

            initial = measure_case(
                "initial_seven_day_ingest",
                original_rows,
                account,
                month_path,
            )
            payload_after_initial = read_month_payload(month_path)
            initial_timestamp = payload_after_initial["updated_at"]

            unchanged = measure_case(
                "unchanged_seven_day_repeat",
                original_rows,
                account,
                month_path,
                expected_updated_at=initial_timestamp,
            )
            changed = measure_case(
                "metric_only_seven_day_update",
                changed_rows,
                account,
                month_path,
            )

            final_payload = read_month_payload(month_path)
            sample = next(
                (
                    row for row in final_payload["data"]
                    if row.get("object_id") == changed_rows[0]["campaign_id"]
                    and row.get("date_start") == changed_rows[0]["date_start"]
                ),
                None,
            )
            if sample is None or sample.get("spend") != float(changed_rows[0]["spend"]):
                raise RuntimeError("Final metric update was not persisted.")

            leftovers = [
                path.name
                for path in Path(temp_dir).rglob("*")
                if path.is_file()
                and (
                    path.name.startswith(".tmp_")
                    or path.name.startswith(".bak_")
                )
            ]
            if leftovers:
                raise RuntimeError(f"Temporary storage files remain: {leftovers}")

            report = {
                "benchmark": "end_to_end_seven_day_sync_task",
                "python": platform.python_version(),
                "platform": platform.platform(),
                "account_scope": "one synthetic account",
                "level": LEVEL,
                "date_range": f"{SINCE}..{UNTIL}",
                "rows_per_case": args.rows,
                "cases": [initial, unchanged, changed],
                "final_rows_validated": len(final_payload["data"]) == args.rows,
                "scope_note": (
                    "Calls the real main.process_task(), normalize_insights_owned(), "
                    "and storage.update_ads() with pre-materialized fake Meta rows. "
                    "Persistent JSON is written only under a TemporaryDirectory. "
                    "Tracemalloc excludes interpreter/native allocations and OS "
                    "page cache. Does not measure Graph API HTTP response buffers, "
                    "network latency, concurrent accounts, Git commits, a full "
                    "365-day sync, or production data."
                ),
            }
            print(json.dumps(report, ensure_ascii=False, indent=2))

    return 0


if __name__ == "__main__":
    raise SystemExit(main_benchmark())
