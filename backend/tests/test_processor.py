import os
import sys
import unittest

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from processor import (
    get_lead_results,
    get_message_results,
    get_object_id,
    normalize_insight,
    summarize_action_data,
    sum_action_values,
)


class ActionSummaryTests(unittest.TestCase):
    def test_get_object_id_uses_level_mapping_without_changing_behavior(self):
        self.assertEqual(get_object_id({"campaign_id": " c1 "}, "campaign"), "c1")
        self.assertEqual(get_object_id({"adset_id": "s1"}, "adset"), "s1")
        self.assertEqual(get_object_id({"ad_id": 123}, "ad"), "123")
        self.assertIsNone(get_object_id({"campaign_id": "c1"}, "unknown"))
        self.assertIsNone(get_object_id(None, "campaign"))

    def test_one_pass_summary_matches_existing_helpers(self):
        actions = [
            {"action_type": "messaging_conversation_started_7d", "value": "2"},
            {"action_type": " onsite_conversion.messaging_conversation_started_7d ", "value": "3"},
            {"action_type": "onsite_conversion.messaging_conversation_started_7d", "value": "4"},
            {"action_type": "lead", "value": "5"},
            {"action_type": "lead", "value": "2"},
            {"action_type": "onsite_conversion.lead_grouped", "value": "9"},
            {"action_type": "post_engagement", "value": "11"},
            {"action_type": "comment", "value": "invalid"},
            None,
            {"action_type": "", "value": "8"},
        ]

        message, lead, totals = summarize_action_data(actions)

        self.assertEqual(message, get_message_results(actions))
        self.assertEqual(lead, get_lead_results(actions))
        self.assertEqual(totals, sum_action_values(actions))
        self.assertEqual(message, 7)
        self.assertEqual(lead, 7)
        self.assertEqual(totals["post_engagement"], 11)
        self.assertNotIn("comment", totals)

    def test_normalize_insight_uses_combined_action_summary(self):
        row = {
            "account_id": "123456",
            "campaign_id": "campaign-1",
            "date_start": "2026-11-01",
            "date_stop": "2026-11-01",
            "actions": [
                {"action_type": "messaging_conversation_started_7d", "value": "2"},
                {"action_type": "messaging_conversation_started_7d", "value": "3"},
                {"action_type": "lead", "value": "4"},
                {"action_type": "post_engagement", "value": "10"},
            ],
        }

        result = normalize_insight(row, "campaign")

        self.assertIsNotNone(result)
        self.assertEqual(result["message_results"], 5)
        self.assertEqual(result["results"], 5)
        self.assertEqual(result["lead_results"], 4)
        self.assertEqual(result["action_totals"]["post_engagement"], 10)
        self.assertEqual(result["raw_insights"], row)


if __name__ == "__main__":
    unittest.main()
