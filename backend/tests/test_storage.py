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


class StorageNoOpWriteTests(unittest.TestCase):
    def test_prepare_rows_groups_by_month_without_changing_duplicate_key_behavior(self):
        rows = [
            {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-1",
                "date_start": "2026-11-01",
                "spend": 10,
            },
            {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-1",
                "date_start": "2026-11-01",
                "spend": 12,
            },
            {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-2",
                "date_start": "2026-12-01",
                "spend": 5,
            },
        ]

        grouped = storage._prepare_rows(
            account_id="123456",
            new_rows=rows,
            level="campaign",
            since="2026-11-01",
            until="2026-12-31",
        )

        self.assertEqual(set(grouped), {"2026-11", "2026-12"})
        self.assertEqual(len(grouped["2026-11"]), 1)
        november_row = next(iter(grouped["2026-11"].values()))
        self.assertEqual(november_row["spend"], 12)
        self.assertEqual(len(grouped["2026-12"]), 1)

    def test_update_ads_skips_write_when_month_has_no_incoming_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_id = "123456"
            month = "2026-11"
            path = os.path.join(temp_dir, account_id, f"{month}.json")
            os.makedirs(os.path.dirname(path), exist_ok=True)

            original_payload = {
                "account_id": account_id,
                "month": month,
                "updated_at": "2026-11-30T00:00:00+00:00",
                "data": [],
            }
            with open(path, "w", encoding="utf-8") as file:
                json.dump(original_payload, file)

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with patch.object(storage, "_atomic_write_many") as write_many:
                    result = storage.update_ads(
                        account={"account_id": account_id},
                        new_rows=[],
                        since="2026-11-01",
                        until="2026-11-30",
                        level="campaign",
                    )

            write_many.assert_not_called()
            self.assertEqual(result["months_written"], 0)

            with open(path, "r", encoding="utf-8") as file:
                saved_payload = json.load(file)
            self.assertEqual(saved_payload, original_payload)


    def test_update_ads_counts_preserved_rows_without_changing_merge_results(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_id = "123456"
            month = "2026-11"
            path = os.path.join(temp_dir, account_id, f"{month}.json")
            os.makedirs(os.path.dirname(path), exist_ok=True)

            existing_rows = [
                {
                    "account_id": account_id,
                    "level": "campaign",
                    "object_id": "campaign-1",
                    "campaign_id": "campaign-1",
                    "date_start": "2026-11-01",
                    "date_stop": "2026-11-01",
                    "spend": 10,
                },
                {
                    "account_id": account_id,
                    "level": "campaign",
                    "object_id": "campaign-keep",
                    "campaign_id": "campaign-keep",
                    "date_start": "2026-11-02",
                    "date_stop": "2026-11-02",
                    "spend": 5,
                },
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": account_id,
                    "month": month,
                    "updated_at": "2026-11-30T00:00:00+00:00",
                    "data": existing_rows,
                }, file)

            incoming_rows = [
                {
                    "account_id": account_id,
                    "level": "campaign",
                    "object_id": "campaign-1",
                    "campaign_id": "campaign-1",
                    "date_start": "2026-11-01",
                    "date_stop": "2026-11-01",
                    "spend": 12,
                },
                {
                    "account_id": account_id,
                    "level": "campaign",
                    "object_id": "campaign-new",
                    "campaign_id": "campaign-new",
                    "date_start": "2026-11-03",
                    "date_stop": "2026-11-03",
                    "spend": 7,
                },
            ]

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                result = storage.update_ads(
                    account={"account_id": account_id},
                    new_rows=incoming_rows,
                    since="2026-11-01",
                    until="2026-11-30",
                    level="campaign",
                )

            self.assertEqual(result["inserted"], 1)
            self.assertEqual(result["updated"], 1)
            self.assertEqual(result["unchanged"], 0)
            self.assertEqual(result["preserved"], 1)
            self.assertEqual(result["months_written"], 1)

            with open(path, "r", encoding="utf-8") as file:
                saved_rows = json.load(file)["data"]

            self.assertEqual(len(saved_rows), 3)
            rows_by_id = {row["object_id"]: row for row in saved_rows}
            self.assertEqual(rows_by_id["campaign-1"]["spend"], 12)
            self.assertEqual(rows_by_id["campaign-keep"]["spend"], 5)
            self.assertEqual(rows_by_id["campaign-new"]["spend"], 7)


    def test_update_ads_skips_write_when_incoming_rows_are_unchanged(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_id = "123456"
            month = "2026-11"
            path = os.path.join(temp_dir, account_id, f"{month}.json")
            os.makedirs(os.path.dirname(path), exist_ok=True)

            existing_row = {
                "account_id": account_id,
                "level": "campaign",
                "object_id": "campaign-1",
                "campaign_id": "campaign-1",
                "date_start": "2026-11-01",
                "date_stop": "2026-11-01",
                "spend": 10,
            }
            original_payload = {
                "account_id": account_id,
                "month": month,
                "updated_at": "2026-11-30T00:00:00+00:00",
                "data": [existing_row],
            }
            with open(path, "w", encoding="utf-8") as file:
                json.dump(original_payload, file)

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with patch.object(storage, "_atomic_write_many") as write_many:
                    result = storage.update_ads(
                        account={"account_id": account_id},
                        new_rows=[dict(existing_row)],
                        since="2026-11-01",
                        until="2026-11-30",
                        level="campaign",
                    )

            write_many.assert_not_called()
            self.assertEqual(result["inserted"], 0)
            self.assertEqual(result["updated"], 0)
            self.assertEqual(result["unchanged"], 1)
            self.assertEqual(result["preserved"], 0)
            self.assertEqual(result["months_written"], 0)

            with open(path, "r", encoding="utf-8") as file:
                self.assertEqual(json.load(file), original_payload)



    def test_preflight_validation_prevents_partial_write_when_later_month_is_corrupt(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_id = "123456"
            november = os.path.join(temp_dir, account_id, "2026-11.json")
            december = os.path.join(temp_dir, account_id, "2026-12.json")
            os.makedirs(os.path.dirname(november), exist_ok=True)

            old_row = {
                "account_id": account_id,
                "level": "campaign",
                "object_id": "campaign-1",
                "campaign_id": "campaign-1",
                "date_start": "2026-11-10",
                "date_stop": "2026-11-10",
                "spend": 10,
            }
            original_payload = {
                "account_id": account_id,
                "month": "2026-11",
                "updated_at": "2026-11-30T00:00:00+00:00",
                "data": [old_row],
            }
            with open(november, "w", encoding="utf-8") as file:
                json.dump(original_payload, file)
            with open(december, "w", encoding="utf-8") as file:
                file.write("{corrupt json")

            incoming_row = dict(old_row)
            incoming_row["spend"] = 15

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with patch.object(storage, "_atomic_write_many") as write_many:
                    with self.assertRaisesRegex(RuntimeError, "Corrupted JSON file"):
                        storage.update_ads(
                            account={"account_id": account_id},
                            new_rows=[incoming_row],
                            since="2026-11-01",
                            until="2026-12-31",
                            level="campaign",
                        )

            write_many.assert_not_called()
            with open(november, "r", encoding="utf-8") as file:
                self.assertEqual(json.load(file), original_payload)


    def test_atomic_write_many_rolls_back_after_replace_failure(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            existing_path = os.path.join(temp_dir, "existing.json")
            new_path = os.path.join(temp_dir, "new.json")
            original_bytes = b'{"original":true}'
            with open(existing_path, "wb") as file:
                file.write(original_bytes)

            real_replace = os.replace
            replace_calls = 0

            def fail_second_replace(source, destination):
                nonlocal replace_calls
                replace_calls += 1
                if replace_calls == 2:
                    raise OSError("simulated replace failure")
                return real_replace(source, destination)

            with patch.object(storage.os, "replace", side_effect=fail_second_replace):
                with self.assertRaisesRegex(OSError, "simulated replace failure"):
                    storage._atomic_write_many([
                        (existing_path, {"updated": True}),
                        (new_path, {"created": True}),
                    ])

            with open(existing_path, "rb") as file:
                self.assertEqual(file.read(), original_bytes)

            self.assertFalse(os.path.exists(new_path))
            self.assertEqual(
                sorted(os.listdir(temp_dir)),
                ["existing.json"],
            )


if __name__ == "__main__":
    unittest.main()
