import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import storage


def row(day, spend, extra=None):
    item = {
        "account_id": "123456",
        "level": "campaign",
        "object_id": "cmp-1",
        "campaign_id": "cmp-1",
        "date_start": day,
        "date_stop": day,
        "spend": spend,
        "raw_insights": {"spend": str(spend)},
    }
    if extra:
        item.update(extra)
    return item


class StorageMergeTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.ads_dir = os.path.join(self.temp_dir.name, "ads")
        os.makedirs(self.ads_dir)
        self.patch_ads_dir = patch.object(storage, "ADS_DATA_DIR", self.ads_dir)
        self.patch_ads_dir.start()
        self.addCleanup(self.patch_ads_dir.stop)

    def path(self, month):
        return os.path.join(self.ads_dir, "123456", month + ".json")

    def read_month(self, month):
        with open(self.path(month), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def test_update_is_idempotent_and_preserves_existing_rows(self):
        account = {"account_id": "123456", "name": "Test"}
        storage.update_ads(
            account,
            [row("2026-11-01", 100), row("2026-11-02", 50)],
            "2026-11-01",
            "2026-11-02",
            "campaign",
        )

        result = storage.update_ads(
            account,
            [row("2026-11-01", 0, {"new_metric": 7})],
            "2026-11-01",
            "2026-11-01",
            "campaign",
        )
        payload = self.read_month("2026-11")
        by_date = {item["date_start"]: item for item in payload["data"]}

        self.assertEqual(len(payload["data"]), 2)
        self.assertEqual(by_date["2026-11-01"]["spend"], 0)
        self.assertEqual(by_date["2026-11-01"]["new_metric"], 7)
        self.assertEqual(by_date["2026-11-02"]["spend"], 50)
        self.assertEqual(result["updated"], 1)

        second = storage.update_ads(
            account,
            [row("2026-11-01", 0, {"new_metric": 7})],
            "2026-11-01",
            "2026-11-01",
            "campaign",
        )
        self.assertEqual(second["unchanged"], 1)
        self.assertEqual(len(self.read_month("2026-11")["data"]), 2)

    def test_unchanged_or_empty_month_is_not_rewritten(self):
        account = {"account_id": "123456"}
        first = storage.update_ads(
            account,
            [row("2026-11-01", 100)],
            "2026-11-01",
            "2026-11-01",
            "campaign",
        )
        before = self.read_month("2026-11")
        self.assertEqual(first["months_written"], 1)

        result = storage.update_ads(
            account,
            [],
            "2026-11-01",
            "2026-11-01",
            "campaign",
        )
        after = self.read_month("2026-11")

        self.assertEqual(result["months_written"], 0)
        self.assertEqual(after, before)

        unchanged = storage.update_ads(
            account,
            [row("2026-11-01", 100)],
            "2026-11-01",
            "2026-11-01",
            "campaign",
        )
        self.assertEqual(unchanged["unchanged"], 1)
        self.assertEqual(unchanged["months_written"], 0)
        self.assertEqual(self.read_month("2026-11"), before)

    def test_preflight_error_does_not_partially_write_months(self):
        account = {"account_id": "123456"}
        storage.update_ads(
            account,
            [row("2026-11-30", 12)],
            "2026-11-30",
            "2026-11-30",
            "campaign",
        )
        before = self.read_month("2026-11")
        os.makedirs(os.path.dirname(self.path("2026-12")), exist_ok=True)
        with open(self.path("2026-12"), "w", encoding="utf-8") as handle:
            handle.write("{broken json")

        with self.assertRaises(RuntimeError):
            storage.update_ads(
                account,
                [row("2026-11-30", 99), row("2026-12-01", 20)],
                "2026-11-30",
                "2026-12-01",
                "campaign",
            )

        self.assertEqual(self.read_month("2026-11"), before)


if __name__ == "__main__":
    unittest.main()
