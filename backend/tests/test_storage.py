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


if __name__ == "__main__":
    unittest.main()
