import copy
import os
import sys
import unittest
from unittest.mock import patch


BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from processor import (
    get_action_result_from_totals,
    normalize_insight,
    normalize_insights,
    normalize_insights_owned,
    sum_action_values,
)


class ActionAggregationTests(unittest.TestCase):

    def test_sum_action_values_combines_duplicates_and_ignores_invalid_items(self):
        actions = [
            {"action_type": "lead", "value": "2"},
            {"action_type": "lead", "value": 3},
            {"action_type": "messaging_conversation_started_7d", "value": "4"},
            {"action_type": "lead", "value": "not-a-number"},
            {"action_type": "lead", "value": float("inf")},
            None,
            "invalid",
            {"action_type": "", "value": 9},
        ]

        self.assertEqual(
            sum_action_values(actions),
            {
                "lead": 5.0,
                "messaging_conversation_started_7d": 4.0,
            },
        )

    def test_preferred_action_uses_priority_and_preserves_zero(self):
        totals = {
            "onsite_conversion.messaging_conversation_started_7d": 0.0,
            "messaging_conversation_started_7d": 8.0,
            "lead": 3.0,
            "onsite_conversion.lead_grouped": 7.0,
        }

        self.assertEqual(
            get_action_result_from_totals(
                totals,
                (
                    "onsite_conversion.messaging_conversation_started_7d",
                    "messaging_conversation_started_7d",
                ),
            ),
            0.0,
        )
        self.assertEqual(
            get_action_result_from_totals(
                totals,
                ("lead", "onsite_conversion.lead_grouped"),
            ),
            3.0,
        )
        self.assertIsNone(
            get_action_result_from_totals({}, ("lead",))
        )


    def test_get_action_result_aggregates_once_and_preserves_priority(self):
        from processor import get_action_result

        actions = [
            {"action_type": "secondary", "value": "8"},
            {"action_type": "preferred", "value": "2"},
            {"action_type": "preferred", "value": "3"},
            {"action_type": "preferred", "value": "invalid"},
            {"action_type": "secondary", "value": "4"},
        ]

        with patch(
            "processor.sum_action_values",
            wraps=sum_action_values,
        ) as aggregate_actions:
            self.assertEqual(
                get_action_result(actions, ("preferred", "secondary")),
                5.0,
            )
            aggregate_actions.assert_called_once_with(actions)
        self.assertEqual(
            get_action_result(actions, ("secondary", "preferred")),
            12.0,
        )
        self.assertIsNone(
            get_action_result(
                [{"action_type": "preferred", "value": "nan"}],
                ("preferred",),
            )
        )

    def test_normalize_insight_aggregates_actions_without_mutating_raw_input(self):
        row = {
            "account_id": "123456",
            "campaign_id": "987654",
            "campaign_name": "Test campaign",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": "10.5",
            "actions": [
                {
                    "action_type": "messaging_conversation_started_7d",
                    "value": "5",
                },
                {
                    "action_type": "onsite_conversion.messaging_conversation_started_7d",
                    "value": "2",
                },
                {
                    "action_type": "onsite_conversion.messaging_conversation_started_7d",
                    "value": "3",
                },
                {"action_type": "lead", "value": "4"},
                {"action_type": "onsite_conversion.lead_grouped", "value": "9"},
            ],
        }
        original = copy.deepcopy(row)

        result = normalize_insight(
            row,
            "campaign",
            {"account_id": "123456", "name": "Test account"},
        )

        self.assertIsNotNone(result)
        self.assertEqual(row, original)
        self.assertEqual(result["message_results"], 5.0)
        self.assertEqual(result["results"], 5.0)
        self.assertEqual(result["lead_results"], 4.0)
        self.assertEqual(
            result["action_totals"],
            {
                "messaging_conversation_started_7d": 5.0,
                "onsite_conversion.messaging_conversation_started_7d": 5.0,
                "lead": 4.0,
                "onsite_conversion.lead_grouped": 9.0,
            },
        )
        self.assertEqual(result["raw_insights"], original)
        self.assertEqual(result["spend"], 10.5)

    def test_owned_normalization_reuses_raw_rows_without_mutating_source(self):
        row = {
            "account_id": "123456",
            "campaign_id": "987654",
            "campaign_name": {"label": "Original campaign"},
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": "10.5",
            "actions": [
                {"action_type": "lead", "value": "2"},
            ],
            "custom_metadata": {
                "nested": {"retained": True, "values": [0, 1, {"label": "raw"}]}
            },
        }
        original = copy.deepcopy(row)

        result = normalize_insights_owned([row], "campaign")[0]

        self.assertIs(result["raw_insights"], row)
        self.assertEqual(row, original)
        self.assertEqual(result["raw_insights"], original)
        self.assertEqual(result["spend"], 10.5)

        # The normalized graph is still isolated from the transferred raw row.
        result["campaign_name"]["label"] = "Changed normalized name"
        result["actions"][0]["value"] = "99"
        result["custom_metadata"]["nested"]["values"][2]["label"] = "changed"
        self.assertEqual(row, original)
        self.assertEqual(result["raw_insights"], original)

    def test_standard_bulk_normalization_keeps_raw_snapshot_independent(self):
        row = {
            "account_id": "123456",
            "campaign_id": "987654",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "custom": {"value": 1},
        }
        result = normalize_insights([row], "campaign")[0]

        self.assertIsNot(result["raw_insights"], row)
        result["raw_insights"]["custom"]["value"] = 2
        self.assertEqual(row["custom"]["value"], 1)

    def test_normalize_insight_keeps_nested_hierarchy_fields_isolated(self):
        row = {
            "account_id": "123456",
            "campaign_id": "987654",
            "campaign_name": {"label": "Original campaign"},
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
        }

        result = normalize_insight(row, "campaign")

        self.assertIsNotNone(result)
        result["campaign_name"]["label"] = "Changed result"
        self.assertEqual(row["campaign_name"]["label"], "Original campaign")
        self.assertEqual(
            result["raw_insights"]["campaign_name"]["label"],
            "Original campaign",
        )


    def test_normalize_insight_keeps_missing_actions_distinct_from_zero(self):
        row = {
            "account_id": "123456",
            "campaign_id": "987654",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
        }

        result = normalize_insight(row, "campaign")

        self.assertIsNotNone(result)
        self.assertIsNone(result["message_results"])
        self.assertIsNone(result["lead_results"])
        self.assertIsNone(result["results"])
        self.assertIsNone(result["action_count"])
        self.assertNotIn("action_totals", result)


if __name__ == "__main__":
    unittest.main()
