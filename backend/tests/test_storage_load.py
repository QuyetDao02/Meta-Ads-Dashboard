import io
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



class MergeDictFastPathTests(unittest.TestCase):

    def test_empty_old_dict_skips_top_level_none_and_copies_nested_values(self):
        incoming = {
            "keep": {"value": 0, "nested_none": None},
            "skip": None,
        }

        merged = storage._merge_dict({}, incoming)
        merged["keep"]["value"] = 99

        self.assertEqual(merged, {
            "keep": {"value": 99, "nested_none": None},
        })
        self.assertEqual(incoming["keep"]["value"], 0)
        self.assertIn("skip", incoming)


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



class UpdateAdsStagedWriteCleanupTests(unittest.TestCase):

    def test_later_month_validation_error_cleans_earlier_staged_file(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_dir = os.path.join(temp_dir, "123456")
            os.makedirs(account_dir)
            january_path = os.path.join(account_dir, "2026-01.json")
            april_path = os.path.join(account_dir, "2026-04.json")

            january_payload = {
                "account_id": "123456",
                "month": "2026-01",
                "updated_at": "original",
                "data": [{
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "campaign-1",
                    "date_start": "2026-01-31",
                    "date_stop": "2026-01-31",
                    "spend": 10,
                }],
            }
            with open(january_path, "w", encoding="utf-8") as file:
                json.dump(january_payload, file)
            with open(april_path, "wb") as file:
                file.write(b"{invalid-json")

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with self.assertRaisesRegex(RuntimeError, "Corrupted JSON file"):
                    storage.update_ads(
                        account={"account_id": "123456"},
                        new_rows=[{
                            "account_id": "123456",
                            "level": "campaign",
                            "object_id": "campaign-1",
                            "date_start": "2026-01-31",
                            "date_stop": "2026-01-31",
                            "spend": 20,
                        }],
                        since="2026-01-31",
                        until="2026-04-01",
                        level="campaign",
                    )

            with open(january_path, "r", encoding="utf-8") as file:
                self.assertEqual(json.load(file), january_payload)
            with open(april_path, "rb") as file:
                self.assertEqual(file.read(), b"{invalid-json")

            leftovers = []
            for root, _directories, filenames in os.walk(temp_dir):
                leftovers.extend(
                    os.path.join(root, name)
                    for name in filenames
                    if name.startswith(".tmp_") or name.startswith(".bak_")
                )
            self.assertEqual(leftovers, [])


class UpdateAdsEmptyResponseTests(unittest.TestCase):

    def test_empty_meta_response_does_not_rewrite_existing_month(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")
            original = (
                b'{"account_id":"123456","month":"2026-12",'
                b'"updated_at":"keep-this-value","data":['
                b'{"account_id":"123456","level":"campaign",'
                b'"object_id":"campaign-1","date_start":"2026-12-02",'
                b'"date_stop":"2026-12-02","spend":0}]}'
            )
            with open(path, "wb") as file:
                file.write(original)

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "_atomic_replace_many") as write_many,
            ):
                stats = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[],
                    since="2026-12-01",
                    until="2026-12-07",
                    level="campaign",
                )

            write_many.assert_not_called()
            with open(path, "rb") as file:
                self.assertEqual(file.read(), original)

            self.assertEqual(stats["months_written"], 0)
            self.assertEqual(stats["received"], 0)
            self.assertEqual(stats["preserved"], 1)


class EmptyResponseValidationTests(unittest.TestCase):

    def test_empty_meta_response_still_rejects_duplicate_old_record_keys(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_dir = os.path.join(temp_dir, "123456")
            os.makedirs(account_dir)
            path = os.path.join(account_dir, "2026-12.json")
            duplicated = {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-1",
                "date_start": "2026-12-02",
                "date_stop": "2026-12-02",
                "spend": 0,
            }
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": "keep",
                    "data": [duplicated, dict(duplicated)],
                }, file)

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "_atomic_replace_many") as write_many,
            ):
                with self.assertRaisesRegex(
                    RuntimeError,
                    "Duplicate old record key",
                ):
                    storage.update_ads(
                        account={"account_id": "123456"},
                        new_rows=[],
                        since="2026-12-01",
                        until="2026-12-07",
                        level="campaign",
                    )

            write_many.assert_not_called()


class UpdateAdsOrderingTests(unittest.TestCase):

    def test_updates_keep_existing_sorted_order(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")
            rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": object_id,
                    "date_start": day,
                    "date_stop": day,
                    "spend": 1,
                }
                for object_id, day in [
                    ("first", "2026-12-01"),
                    ("second", "2026-12-02"),
                    ("third", "2026-12-03"),
                ]
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": rows,
                }, file)

            incoming = [dict(rows[1], spend=9)]
            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=incoming,
                    since="2026-12-01",
                    until="2026-12-03",
                    level="campaign",
                )
                saved = storage.load_month_data("123456", "2026-12")

            self.assertEqual(
                [row["object_id"] for row in saved],
                ["first", "second", "third"],
            )
            self.assertEqual(saved[1]["spend"], 9)

    def test_updates_sort_legacy_unsorted_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")
            rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": object_id,
                    "date_start": day,
                    "date_stop": day,
                    "spend": 1,
                }
                for object_id, day in [
                    ("later", "2026-12-03"),
                    ("earlier", "2026-12-01"),
                    ("middle", "2026-12-02"),
                ]
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": rows,
                }, file)

            incoming = [dict(rows[0], spend=9)]
            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=incoming,
                    since="2026-12-01",
                    until="2026-12-03",
                    level="campaign",
                )
                saved = storage.load_month_data("123456", "2026-12")

            self.assertEqual(
                [row["object_id"] for row in saved],
                ["earlier", "middle", "later"],
            )
            self.assertEqual(saved[-1]["spend"], 9)


class PruneExpiredDataTests(unittest.TestCase):

    def test_prune_preserves_payload_metadata_and_unexpired_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")
            payload = {
                "account_id": "123456",
                "month": "2026-12",
                "updated_at": "2026-12-01T00:00:00+00:00",
                "custom_metadata": {"source": "meta", "zero": 0},
                "data": [
                    {
                        "account_id": "123456",
                        "level": "campaign",
                        "object_id": "expired",
                        "date_start": "2026-12-01",
                    },
                    {
                        "account_id": "123456",
                        "level": "campaign",
                        "object_id": "retained",
                        "date_start": "2026-12-15",
                        "nested": {"value": 0},
                    },
                ],
            }
            with open(path, "w", encoding="utf-8") as file:
                json.dump(payload, file)

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "RETENTION_DAYS", 1),
                patch.object(storage, "retention_cutoff", return_value="2026-12-10"),
            ):
                stats = storage.prune_expired_data()

            with open(path, "r", encoding="utf-8") as file:
                saved = json.load(file)

            self.assertEqual(stats["records_deleted"], 1)
            self.assertEqual(stats["files_updated"], 1)
            self.assertEqual(saved["custom_metadata"], payload["custom_metadata"])
            self.assertEqual(len(saved["data"]), 1)
            self.assertEqual(saved["data"][0]["object_id"], "retained")
            self.assertEqual(saved["data"][0]["nested"]["value"], 0)




class SaveAccountsOwnershipTests(unittest.TestCase):

    def test_removed_account_result_isolated_from_loaded_payload(self):
        old_payload = {
            "accounts": [
                {
                    "account_id": "123456",
                    "id": "123456",
                    "name": "Retired account",
                    "status": "active",
                    "nested": {"value": 1},
                }
            ]
        }
        written = {}

        with (
            patch.object(storage, "_read_json", return_value=old_payload),
            patch.object(
                storage,
                "_atomic_write_json",
                side_effect=lambda _path, payload: written.update(payload=payload),
            ),
        ):
            result = storage.save_accounts([
                {"account_id": "654321", "name": "Current account"}
            ])

        retired = next(
            item for item in result["accounts"]
            if item["account_id"] == "123456"
        )
        retired["nested"]["value"] = 99

        self.assertEqual(
            old_payload["accounts"][0]["nested"]["value"],
            1,
        )
        written_retired = next(
            item for item in written["payload"]["accounts"]
            if item["account_id"] == "123456"
        )
        self.assertEqual(
            written_retired["nested"]["value"],
            99,
        )

    def test_save_accounts_isolates_nested_values_from_input_records(self):
        incoming = {
            "account_id": "654321",
            "name": "New account",
            "custom_metadata": {
                "nested": [{"value": 1}],
            },
        }

        with (
            patch.object(
                storage,
                "_read_json",
                return_value={"updated_at": None, "accounts": []},
            ),
            patch.object(storage, "_atomic_write_json"),
        ):
            result = storage.save_accounts([incoming])

        saved = next(
            item for item in result["accounts"]
            if item["account_id"] == "654321"
        )

        # Mutating the caller's input must not affect the saved result.
        incoming["custom_metadata"]["nested"][0]["value"] = 99
        self.assertEqual(
            saved["custom_metadata"]["nested"][0]["value"],
            1,
        )

        # Mutating the saved result must not affect the caller's input.
        saved["custom_metadata"]["nested"][0]["value"] = 7
        self.assertEqual(
            incoming["custom_metadata"]["nested"][0]["value"],
            99,
        )

    def test_save_accounts_does_not_mutate_loaded_payload(self):
        old_payload = {
            "updated_at": "2026-12-20T00:00:00+00:00",
            "accounts": [
                {
                    "account_id": "123456",
                    "id": "123456",
                    "name": "Old account",
                    "status": "active",
                    "nested": {"keep": 0},
                }
            ],
        }
        original_payload = json.loads(json.dumps(old_payload))
        written = {}

        def capture_write(_path, payload):
            written["payload"] = payload

        with (
            patch.object(storage, "_read_json", return_value=old_payload),
            patch.object(storage, "_atomic_write_json", side_effect=capture_write),
        ):
            result = storage.save_accounts([
                {
                    "account_id": "654321",
                    "name": "New account",
                }
            ])

        self.assertEqual(old_payload, original_payload)
        by_id = {
            account["account_id"]: account
            for account in result["accounts"]
        }
        self.assertEqual(by_id["123456"]["status"], "removed")
        self.assertEqual(by_id["123456"]["nested"]["keep"], 0)
        self.assertEqual(by_id["654321"]["status"], "active")
        self.assertEqual(written["payload"], result)


class AtomicWriteManyRollbackTests(unittest.TestCase):

    def test_failed_replace_restores_previous_files_without_memory_backups(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            first = os.path.join(temp_dir, "first.json")
            second = os.path.join(temp_dir, "second.json")

            with open(first, "wb") as file:
                file.write(b'{"old":1}')
            with open(second, "wb") as file:
                file.write(b'{"old":2}')

            real_replace = os.replace
            calls = {"count": 0}

            def fail_second_replace(source, destination):
                calls["count"] += 1
                if calls["count"] == 2:
                    raise OSError("simulated replace failure")
                return real_replace(source, destination)

            with patch.object(
                storage.os,
                "replace",
                side_effect=fail_second_replace,
            ):
                with self.assertRaises(OSError):
                    storage._atomic_write_many([
                        (first, {"new": 1}),
                        (second, {"new": 2}),
                    ])

            with open(first, "rb") as file:
                self.assertEqual(file.read(), b'{"old":1}')
            with open(second, "rb") as file:
                self.assertEqual(file.read(), b'{"old":2}')

            leftovers = [
                name for name in os.listdir(temp_dir)
                if name.startswith(".tmp_") or name.startswith(".bak_")
            ]
            self.assertEqual(leftovers, [])


class StreamingJsonWriteTests(unittest.TestCase):

    def test_atomic_write_json_preserves_compact_utf8_serialization(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, "payload.json")
            payload = {
                "name": "Chiến dịch",
                "nested": {"zero": 0, "enabled": True},
                "items": [1, 2, 3],
            }

            storage._atomic_write_json(path, payload)

            with open(path, "rb") as file:
                raw = file.read()

            self.assertEqual(
                raw,
                '{"name":"Chiến dịch","nested":{"zero":0,"enabled":true},"items":[1,2,3]}'.encode("utf-8"),
            )
            self.assertEqual(json.loads(raw.decode("utf-8")), payload)

    def test_invalid_json_value_does_not_replace_existing_file(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, "payload.json")
            original = b'{"keep":true}'
            with open(path, "wb") as file:
                file.write(original)

            with self.assertRaises(ValueError):
                storage._atomic_write_json(
                    path,
                    {"invalid_number": float("nan")},
                )

            with open(path, "rb") as file:
                self.assertEqual(file.read(), original)

            self.assertEqual(
                [name for name in os.listdir(temp_dir) if name.startswith(".tmp_")],
                [],
            )


    def test_multi_file_staging_error_leaves_all_existing_files_unchanged(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            first = os.path.join(temp_dir, "first.json")
            second = os.path.join(temp_dir, "second.json")
            originals = {
                first: b'{"old":1}',
                second: b'{"old":2}',
            }
            for path, content in originals.items():
                with open(path, "wb") as file:
                    file.write(content)

            with self.assertRaises(ValueError):
                storage._atomic_write_many([
                    (first, {"new": 1}),
                    (second, {"invalid_number": float("nan")}),
                ])

            for path, content in originals.items():
                with open(path, "rb") as file:
                    self.assertEqual(file.read(), content)

            leftovers = [
                name for name in os.listdir(temp_dir)
                if name.startswith(".tmp_") or name.startswith(".bak_")
            ]
            self.assertEqual(leftovers, [])


class SingleFileAtomicWriteTests(unittest.TestCase):

    def test_single_file_write_skips_rollback_backup(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, "month.json")
            original = b'{"old":true}'
            with open(path, "wb") as file:
                file.write(original)

            payload = {
                "account_id": "123456",
                "month": "2026-12",
                "data": [{"spend": 0}],
            }

            with patch.object(
                storage,
                "_copy_temp_file",
                side_effect=AssertionError("single-file writes need no backup"),
            ):
                storage._atomic_write_many([(path, payload)])

            with open(path, "r", encoding="utf-8") as file:
                self.assertEqual(json.load(file), payload)

            self.assertEqual(
                [
                    name for name in os.listdir(temp_dir)
                    if name.startswith(".tmp_") or name.startswith(".bak_")
                ],
                [],
            )

    def test_single_file_replace_failure_preserves_original(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = os.path.join(temp_dir, "month.json")
            original = b'{"old":true}'
            with open(path, "wb") as file:
                file.write(original)

            with patch.object(
                storage.os,
                "replace",
                side_effect=OSError("simulated replace failure"),
            ):
                with self.assertRaisesRegex(
                    OSError,
                    "simulated replace failure",
                ):
                    storage._atomic_write_many([(path, {"new": True})])

            with open(path, "rb") as file:
                self.assertEqual(file.read(), original)

            self.assertEqual(
                [
                    name for name in os.listdir(temp_dir)
                    if name.startswith(".tmp_") or name.startswith(".bak_")
                ],
                [],
            )


class UnchangedMonthNoWriteTests(unittest.TestCase):

    def test_identical_meta_rows_do_not_rewrite_monthly_file(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_dir = os.path.join(temp_dir, "123456")
            os.makedirs(account_dir)
            path = os.path.join(account_dir, "2026-12.json")
            original = (
                b'{"account_id":"123456","month":"2026-12",'
                b'"updated_at":"original-timestamp","data":['
                b'{"account_id":"123456","level":"campaign",'
                b'"object_id":"campaign-1","date_start":"2026-12-01",'
                b'"date_stop":"2026-12-01","spend":10}]}'
            )
            with open(path, "wb") as file:
                file.write(original)

            incoming = [{
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-1",
                "date_start": "2026-12-01",
                "date_stop": "2026-12-01",
                "spend": 10,
            }]

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "_atomic_replace_many") as write_many,
            ):
                stats = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=incoming,
                    since="2026-12-01",
                    until="2026-12-01",
                    level="campaign",
                )

            write_many.assert_not_called()
            with open(path, "rb") as file:
                self.assertEqual(file.read(), original)

            self.assertEqual(stats["months_written"], 0)
            self.assertEqual(stats["unchanged"], 1)
            self.assertEqual(stats["updated"], 0)
            self.assertEqual(stats["inserted"], 0)

    def test_identical_rows_still_repair_legacy_unsorted_month(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_dir = os.path.join(temp_dir, "123456")
            os.makedirs(account_dir)
            path = os.path.join(account_dir, "2026-12.json")
            rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "later",
                    "date_start": "2026-12-02",
                    "date_stop": "2026-12-02",
                    "spend": 20,
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "earlier",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 10,
                },
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": rows,
                }, file)

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                stats = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[dict(rows[0])],
                    since="2026-12-01",
                    until="2026-12-02",
                    level="campaign",
                )
                saved = storage.load_month_data("123456", "2026-12")

            self.assertEqual(stats["unchanged"], 1)
            self.assertEqual(stats["months_written"], 1)
            self.assertEqual(
                [row["object_id"] for row in saved],
                ["earlier", "later"],
            )


class StreamedMonthUpdateTests(unittest.TestCase):

    def _seed_large_month(self, temp_dir):
        row = {
            "account_id": "123456",
            "level": "campaign",
            "object_id": "campaign-1",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": 100.0,
            "large_metadata": "x" * (2 * 1024 * 1024 + 32),
        }
        with patch.object(storage, "ADS_DATA_DIR", temp_dir):
            storage.update_ads(
                account={"account_id": "123456"},
                new_rows=[row],
                since="2026-12-01",
                until="2026-12-01",
                level="campaign",
            )
            path = storage._account_month_file("123456", "2026-12")
        with open(path, "r", encoding="utf-8") as file:
            before = json.load(file)
        return row, path, before["updated_at"]

    def test_stream_parser_reads_in_bounded_chunks_and_matches_standard_json(self):
        payload = {
            "account_id": "123456",
            "month": "2026-12",
            "updated_at": "2026-12-23T00:00:00+00:00",
            "custom_envelope": {"unicode": "Hà Nội 🚀"},
            "data": [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": f"campaign-{index}",
                    "date_start": "2026-12-01",
                    "nested": {"items": [index, {"value": "x" * 257}]},
                    "label": "Đồng bộ quảng cáo",
                }
                for index in range(40)
            ],
        }
        payload_text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

        class TrackingStringIO(io.StringIO):
            def __init__(self, value):
                super().__init__(value)
                self.requested_sizes = []

            def read(self, size=-1):
                self.requested_sizes.append(size)
                return super().read(size)

        source = TrackingStringIO(payload_text)
        actual_rows = list(
            storage._iter_month_payload_rows_from_stream(
                source,
                "123456",
                "2026-12",
                "synthetic.json",
                chunk_size=31,
            )
        )

        self.assertEqual(actual_rows, payload["data"])
        self.assertTrue(source.requested_sizes)
        self.assertTrue(all(size == 31 for size in source.requested_sizes))
        self.assertGreater(len(payload_text), 31 * 10)

    def test_stream_parser_rejects_trailing_garbage(self):
        payload = {
            "account_id": "123456",
            "month": "2026-12",
            "data": [],
        }
        source = io.StringIO(
            json.dumps(payload, separators=(",", ":")) + " garbage"
        )

        with self.assertRaisesRegex(RuntimeError, "Invalid monthly JSON structure"):
            list(
                storage._iter_month_payload_rows_from_stream(
                    source,
                    "123456",
                    "2026-12",
                    "synthetic.json",
                    chunk_size=8,
                )
            )

    def test_large_sorted_noop_uses_stream_path_and_does_not_rewrite(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            row, path, original_updated_at = self._seed_large_month(temp_dir)
            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "STREAM_MONTH_FILE_THRESHOLD_BYTES", 1),
                patch.object(
                    storage,
                    "_load_month_payload",
                    side_effect=AssertionError("stream path should not load a full payload"),
                ),
                patch.object(
                    storage.tempfile,
                    "mkstemp",
                    side_effect=AssertionError("no-op stream path must not create a temp file"),
                ),
            ):
                result = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[row],
                    since="2026-12-01",
                    until="2026-12-01",
                    level="campaign",
                )

            with open(path, "r", encoding="utf-8") as file:
                after = json.load(file)
            self.assertEqual(result["unchanged"], 1)
            self.assertEqual(result["months_written"], 0)
            self.assertEqual(after["updated_at"], original_updated_at)
            self.assertEqual(after["data"][0]["large_metadata"], row["large_metadata"])

    def test_large_sorted_metric_update_uses_streamed_atomic_replace(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            row, path, _original_updated_at = self._seed_large_month(temp_dir)
            changed_row = dict(row)
            changed_row["spend"] = 125.0

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "STREAM_MONTH_FILE_THRESHOLD_BYTES", 1),
                patch.object(storage, "_load_month_payload") as load_payload,
                patch.object(storage, "_atomic_replace_many", wraps=storage._atomic_replace_many) as replace_many,
            ):
                result = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[changed_row],
                    since="2026-12-01",
                    until="2026-12-01",
                    level="campaign",
                )
                load_payload.assert_not_called()
                with open(path, "r", encoding="utf-8") as file:
                    rows = json.load(file)["data"]

            replace_many.assert_called_once()
            self.assertEqual(result["updated"], 1)
            self.assertEqual(result["months_written"], 1)
            self.assertEqual(rows[0]["spend"], 125.0)
            self.assertEqual(rows[0]["large_metadata"], row["large_metadata"])

    def test_unsorted_large_month_falls_back_to_legacy_sort_repair(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            month_dir = os.path.join(temp_dir, "123456")
            os.makedirs(month_dir)
            path = os.path.join(month_dir, "2026-12.json")
            rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "campaign-2",
                    "date_start": "2026-12-02",
                    "date_stop": "2026-12-02",
                    "spend": 20.0,
                    "large_metadata": "y" * (2 * 1024 * 1024 + 32),
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "campaign-1",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 10.0,
                },
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": "before",
                    "data": rows,
                }, file)

            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(storage, "STREAM_MONTH_FILE_THRESHOLD_BYTES", 1),
                patch.object(storage, "_load_month_payload", wraps=storage._load_month_payload) as load_payload,
            ):
                result = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[{
                        "account_id": "123456",
                        "level": "campaign",
                        "object_id": "campaign-1",
                        "date_start": "2026-12-01",
                        "date_stop": "2026-12-01",
                        "spend": 11.0,
                    }],
                    since="2026-12-01",
                    until="2026-12-02",
                    level="campaign",
                )
                load_payload.assert_called_once()
                with open(path, "r", encoding="utf-8") as file:
                    saved = json.load(file)["data"]

            self.assertEqual(result["updated"], 1)
            self.assertEqual(
                [row["object_id"] for row in saved],
                ["campaign-1", "campaign-2"],
            )
            self.assertEqual(saved[0]["spend"], 11.0)

    def test_streamed_reader_validates_month_identity_and_cleans_temp(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            _row, path, _updated_at = self._seed_large_month(temp_dir)
            with open(path, "r", encoding="utf-8") as file:
                payload_text = file.read()

            # Corrupt the envelope identity before testing both the
            # parser and the production storage path.
            payload_text = payload_text.replace(
                '"account_id":"123456"',
                '"account_id":"999999"',
                1,
            )
            with self.assertRaisesRegex(RuntimeError, "Account mismatch"):
                list(
                    storage._iter_month_payload_rows_from_text(
                        payload_text,
                        "123456",
                        "2026-12",
                        path,
                    )
                )

            # The production storage path must reject the same mismatch
            # after decoding the data rows and clean its temporary output.
            with open(path, "w", encoding="utf-8") as file:
                file.write(payload_text)

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                with self.assertRaisesRegex(RuntimeError, "Account mismatch"):
                    storage.update_ads(
                        account={"account_id": "123456"},
                        new_rows=[{
                            "account_id": "123456",
                            "level": "campaign",
                            "object_id": "campaign-1",
                            "date_start": "2026-12-01",
                            "date_stop": "2026-12-01",
                            "spend": 101.0,
                        }],
                        since="2026-12-01",
                        until="2026-12-01",
                        level="campaign",
                    )

            leftovers = [
                name
                for name in os.listdir(os.path.dirname(path))
                if name.startswith(".tmp_") or name.startswith(".bak_")
            ]
            self.assertEqual(leftovers, [])


class UpdateAdsInputOwnershipTests(unittest.TestCase):

    def _capture_insert_payload(self, *, take_ownership):
        row = {
            "account_id": "123456",
            "level": "campaign",
            "object_id": "campaign-new",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": 12.0,
            "raw_insights": {
                "spend": "12",
                "actions": [{"action_type": "lead", "value": "1"}],
            },
        }
        captured = {}

        def capture_write(items):
            captured["payload"] = items[0][1]

        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch.object(storage, "ADS_DATA_DIR", temp_dir),
                patch.object(
                    storage,
                    "_atomic_write_many",
                    side_effect=capture_write,
                ),
            ):
                storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=[row],
                    since="2026-12-01",
                    until="2026-12-01",
                    level="campaign",
                    _take_ownership=take_ownership,
                )

        return row, captured["payload"]["data"][0]

    def test_public_update_ads_keeps_input_rows_independent(self):
        row, saved_row = self._capture_insert_payload(take_ownership=False)

        self.assertIsNot(saved_row, row)
        self.assertIsNot(saved_row["raw_insights"], row["raw_insights"])
        row["raw_insights"]["actions"][0]["value"] = "changed"
        self.assertEqual(
            saved_row["raw_insights"]["actions"][0]["value"],
            "1",
        )

    def test_internal_owned_update_ads_reuses_fresh_input_rows(self):
        row, saved_row = self._capture_insert_payload(take_ownership=True)

        self.assertIs(saved_row, row)
        self.assertIs(saved_row["raw_insights"], row["raw_insights"])


class ExistingRowListReuseTests(unittest.TestCase):

    def test_metric_only_update_reuses_loaded_month_row_list(self):
        old_rows = [
            {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-1",
                "date_start": "2026-12-01",
                "date_stop": "2026-12-01",
                "spend": 10,
            },
            {
                "account_id": "123456",
                "level": "campaign",
                "object_id": "campaign-2",
                "date_start": "2026-12-02",
                "date_stop": "2026-12-02",
                "spend": 20,
            },
        ]
        captured = {}

        def capture_write(items):
            captured["items"] = items

        with (
            patch.object(
                storage,
                "_load_month_payload",
                return_value={
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": old_rows,
                },
            ),
            patch.object(
                storage,
                "_atomic_write_many",
                side_effect=capture_write,
            ),
        ):
            stats = storage.update_ads(
                account={"account_id": "123456"},
                new_rows=[
                    {
                        "account_id": "123456",
                        "level": "campaign",
                        "object_id": "campaign-1",
                        "date_start": "2026-12-01",
                        "date_stop": "2026-12-01",
                        "spend": 0,
                    }
                ],
                since="2026-12-01",
                until="2026-12-02",
                level="campaign",
            )

        self.assertEqual(stats["updated"], 1)
        self.assertEqual(stats["inserted"], 0)
        self.assertIs(captured["items"][0][1]["data"], old_rows)
        self.assertEqual(old_rows[0]["spend"], 0)


class InPlaceRecordMergeTests(unittest.TestCase):

    def test_merge_updates_existing_owned_row_without_aliasing_incoming_values(self):
        old_row = {
            "spend": 12,
            "raw_insights": {
                "spend": "12",
                "actions": [{"action_type": "lead", "value": "1"}],
                "legacy": "keep",
            },
            "custom": {"zero": 0, "keep": "yes"},
            "_collector": {"processor_version": "old"},
        }
        incoming = {
            "spend": 0,
            "raw_insights": {
                "spend": "0",
                "actions": [{"action_type": "lead", "value": "2"}],
                "new_field": "added",
                "ignored_none": None,
            },
            "custom": {"zero": 0, "new_nested": {"value": 0}},
            "_collector": {"processor_version": "new"},
        }

        changed = storage._merge_record_in_place(old_row, incoming)

        self.assertTrue(changed)
        self.assertEqual(old_row["spend"], 0)
        self.assertEqual(old_row["raw_insights"]["spend"], "0")
        self.assertEqual(
            old_row["raw_insights"]["actions"][0]["value"],
            "2",
        )
        self.assertEqual(old_row["raw_insights"]["legacy"], "keep")
        self.assertEqual(old_row["raw_insights"]["new_field"], "added")
        self.assertNotIn("ignored_none", old_row["raw_insights"])
        self.assertEqual(old_row["custom"]["zero"], 0)
        self.assertEqual(old_row["custom"]["keep"], "yes")
        self.assertEqual(old_row["custom"]["new_nested"]["value"], 0)
        self.assertEqual(old_row["_collector"]["processor_version"], "new")

        incoming["raw_insights"]["actions"][0]["value"] = "999"
        incoming["custom"]["new_nested"]["value"] = 999
        self.assertEqual(old_row["raw_insights"]["actions"][0]["value"], "2")
        self.assertEqual(old_row["custom"]["new_nested"]["value"], 0)

    def test_equivalent_nested_values_are_not_deep_copied(self):
        old_row = {
            "spend": 12,
            "actions": [{"action_type": "lead", "value": "3"}],
            "raw_insights": {
                "spend": "12",
                "actions": [{"action_type": "lead", "value": "3"}],
            },
            "_collector": {"processor_version": "v1"},
        }
        incoming = {
            "spend": 12,
            "actions": [{"action_type": "lead", "value": "3"}],
            "raw_insights": {
                "spend": "12",
                "actions": [{"action_type": "lead", "value": "3"}],
            },
            "_collector": {"processor_version": "v1"},
        }
        original_actions = old_row["actions"]
        original_raw_actions = old_row["raw_insights"]["actions"]
        original_collector = old_row["_collector"]

        with patch.object(
            storage.copy,
            "deepcopy",
            side_effect=AssertionError(
                "identical incoming values should not be copied"
            ),
        ):
            changed = storage._merge_record_in_place(old_row, incoming)

        self.assertFalse(changed)
        self.assertIs(old_row["actions"], original_actions)
        self.assertIs(
            old_row["raw_insights"]["actions"],
            original_raw_actions,
        )
        self.assertIs(old_row["_collector"], original_collector)


    def test_merge_returns_false_for_equivalent_record(self):
        old_row = {
            "spend": 0,
            "raw_insights": {"spend": "0", "actions": []},
            "_collector": {"processor_version": "v1"},
        }
        incoming = {
            "spend": 0,
            "raw_insights": {"spend": "0", "actions": []},
            "_collector": {"processor_version": "v1"},
        }

        self.assertFalse(
            storage._merge_record_in_place(old_row, incoming)
        )
        self.assertEqual(
            old_row,
            {
                "spend": 0,
                "raw_insights": {"spend": "0", "actions": []},
                "_collector": {"processor_version": "v1"},
            },
        )

    def test_update_ads_reports_changed_and_unchanged_after_in_place_merge(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            account_dir = os.path.join(temp_dir, "123456")
            os.makedirs(account_dir)
            path = os.path.join(account_dir, "2026-12.json")
            old_rows = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "changed",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 10,
                    "raw_insights": {"spend": "10", "legacy": "keep"},
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "same",
                    "date_start": "2026-12-02",
                    "date_stop": "2026-12-02",
                    "spend": 20,
                },
            ]
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "account_id": "123456",
                    "month": "2026-12",
                    "updated_at": None,
                    "data": old_rows,
                }, file)

            incoming = [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "changed",
                    "date_start": "2026-12-01",
                    "date_stop": "2026-12-01",
                    "spend": 0,
                    "raw_insights": {"spend": "0", "new": "value"},
                },
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "object_id": "same",
                    "date_start": "2026-12-02",
                    "date_stop": "2026-12-02",
                    "spend": 20,
                },
            ]

            with patch.object(storage, "ADS_DATA_DIR", temp_dir):
                stats = storage.update_ads(
                    account={"account_id": "123456"},
                    new_rows=incoming,
                    since="2026-12-01",
                    until="2026-12-02",
                    level="campaign",
                )
                saved = storage.load_month_data("123456", "2026-12")

            self.assertEqual(stats["updated"], 1)
            self.assertEqual(stats["unchanged"], 1)
            self.assertEqual(stats["inserted"], 0)
            by_id = {row["object_id"]: row for row in saved}
            self.assertEqual(by_id["changed"]["spend"], 0)
            self.assertEqual(by_id["changed"]["raw_insights"]["legacy"], "keep")
            self.assertEqual(by_id["changed"]["raw_insights"]["new"], "value")


if __name__ == "__main__":
    unittest.main()
