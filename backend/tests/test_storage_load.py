import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch


BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import storage


class LoadMonthPayloadTests(unittest.TestCase):

    def test_load_existing_month_payload_preserves_contents(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")

            expected = {
                "account_id": "123456",
                "month": "2026-12",
                "updated_at": "2026-12-21T00:00:00+00:00",
                "data": [
                    {
                        "account_id": "123456",
                        "level": "campaign",
                        "object_id": "987",
                        "date_start": "2026-12-20",
                        "custom_nested": {"value": 0},
                    }
                ],
            }
            with open(path, "w", encoding="utf-8") as file:
                json.dump(expected, file)

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                actual = storage._load_month_payload(
                    "123456",
                    "2026-12",
                )

            self.assertEqual(actual, expected)
            self.assertEqual(actual["data"][0]["custom_nested"]["value"], 0)

    def test_load_missing_month_returns_empty_payload(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                actual = storage._load_month_payload(
                    "123456",
                    "2026-12",
                )

            self.assertEqual(
                actual,
                {
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": [],
                },
            )

    def test_load_rejects_invalid_month_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")

            with open(path, "w", encoding="utf-8") as file:
                json.dump(
                    {
                        "account_id": "123456",
                        "month": "2026-12",
                        "data": ["not-an-object"],
                    },
                    file,
                )

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with self.assertRaises(RuntimeError):
                    storage._load_month_payload(
                        "123456",
                        "2026-12",
                    )



class UpdateAdsCountingTests(unittest.TestCase):

    def test_preserved_count_excludes_updated_and_inserted_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")

            old_rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "old-1",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 10,
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "old-2",
                    "date_start": "2026-12-02",
                    "date_stop": "2026-12-02",
                    "spend": 20,
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "old-3",
                    "date_start": "2026-12-03",
                    "date_stop": "2026-12-03",
                    "spend": 30,
                },
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump(
                    {
                        "account_id": "123456",
                        "month": "2026-12",
                        "updated_at": None,
                        "data": old_rows,
                    },
                    file,
                )

            incoming = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "old-1",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 15,
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "new-1",
                    "date_start": "2026-12-04",
                    "date_stop": "2026-12-04",
                    "spend": 40,
                },
            ]

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                stats = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=incoming,
                    since="2026-12-01",
                    until="2026-12-04",
                    level="campaign",
                )
                saved = storage.load_month_data("123456", "2026-12")

            self.assertEqual(stats["inserted"], 1)
            self.assertEqual(stats["updated"], 1)
            self.assertEqual(stats["preserved"], 2)
            self.assertEqual(len(saved), 4)
            by_id = {row["object_id"]: row for row in saved}
            self.assertEqual(by_id["old-1"]["spend"], 15)
            self.assertEqual(by_id["old-2"]["spend"], 20)
            self.assertEqual(by_id["old-3"]["spend"], 30)
            self.assertEqual(by_id["new-1"]["spend"], 40)


if __name__ == "__main__":
    unittest.main()
