import os
import sys
import unittest
from unittest.mock import patch

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from meta_api import MetaAPIClient


class MetaInsightsMergeTests(unittest.TestCase):
    def test_insight_row_key_uses_level_specific_object_id_and_dates(self):
        self.assertEqual(
            MetaAPIClient._insight_row_key(
                {
                    "account_id": "123456",
                    "campaign_id": "campaign-1",
                    "date_start": "2026-11-01",
                    "date_stop": "2026-11-02",
                },
                "campaign",
            ),
            ("123456", "campaign-1", "2026-11-01", "2026-11-02"),
        )
        self.assertEqual(
            MetaAPIClient._insight_row_key(
                {
                    "account_id": "123456",
                    "adset_id": "adset-1",
                    "date_start": "2026-11-01",
                    "date_stop": "2026-11-01",
                },
                "adset",
            ),
            ("123456", "adset-1", "2026-11-01", "2026-11-01"),
        )
        self.assertEqual(
            MetaAPIClient._insight_row_key(
                {
                    "account_id": "123456",
                    "ad_id": "ad-1",
                    "date_start": "2026-11-01",
                    "date_stop": "2026-11-01",
                },
                "ad",
            ),
            ("123456", "ad-1", "2026-11-01", "2026-11-01"),
        )

    def test_get_insights_merges_duplicate_rows_without_losing_fields(self):
        client = MetaAPIClient(access_token="test-token")
        rows = [
            {"account_id": "123456", "campaign_id": "campaign-1", "date_start": "2026-11-01", "date_stop": "2026-11-01", "spend": "12.50"},
            {"account_id": "123456", "campaign_id": "campaign-1", "date_start": "2026-11-01", "date_stop": "2026-11-01", "impressions": "100"},
        ]
        with patch.object(client, "_fetch_insight_field_set", return_value=rows):
            result = client.get_insights(account_id="123456", level="campaign", since="2026-11-01", until="2026-11-01")
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["spend"], "12.50")
        self.assertEqual(result[0]["impressions"], "100")
        self.assertEqual(result[0]["campaign_id"], "campaign-1")

    def test_get_insights_keeps_distinct_dates_separate(self):
        client = MetaAPIClient(access_token="test-token")
        rows = [
            {"account_id": "123456", "campaign_id": "campaign-1", "date_start": "2026-11-01", "date_stop": "2026-11-01", "spend": "12.50"},
            {"account_id": "123456", "campaign_id": "campaign-1", "date_start": "2026-11-02", "date_stop": "2026-11-02", "spend": "9.00"},
        ]
        with patch.object(client, "_fetch_insight_field_set", return_value=rows):
            result = client.get_insights(account_id="123456", level="campaign", since="2026-11-01", until="2026-11-02")
        self.assertEqual(len(result), 2)
        self.assertEqual({item["date_start"] for item in result}, {"2026-11-01", "2026-11-02"})


if __name__ == "__main__":
    unittest.main()
