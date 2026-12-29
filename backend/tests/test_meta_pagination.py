import os
import sys
import time
import unittest
from unittest.mock import Mock, patch


BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from meta_api import (
    MetaAPIClient,
    MetaAPIError,
    MetaAPIRequestBudgetExceeded,
    INSIGHTS_FIELD_SET_RETRIES,
)


class MetaPaginationTests(unittest.TestCase):

    def setUp(self):
        self.client = MetaAPIClient(access_token="test-token")
        self.addCleanup(self.client.session.close)

    def test_request_metrics_include_http_attempts_and_backoff(self):
        failed = Mock()
        failed.ok = False
        failed.status_code = 503
        failed.text = '{"error":{"message":"temporary service failure","code":1}}'
        failed.headers = {}
        failed.json.return_value = {
            "error": {
                "message": "temporary service failure",
                "code": 1,
            }
        }

        success = Mock()
        success.ok = True
        success.status_code = 200
        success.json.return_value = {"data": []}

        with (
            patch.object(
                self.client.session,
                "get",
                side_effect=[failed, success],
            ) as get,
            patch("meta_api.MAX_RETRIES", 1),
            patch("meta_api.random.uniform", return_value=0),
            patch("meta_api.time.sleep") as sleep,
        ):
            payload = self.client._request(
                "GET",
                "https://graph.facebook.com/v25.0/act_123/insights",
            )

        self.assertEqual(payload, {"data": []})
        self.assertEqual(get.call_count, 2)
        sleep.assert_called_once_with(1)
        metrics = self.client.request_metrics_snapshot()
        self.assertEqual(metrics["http_requests"], 2)
        self.assertEqual(metrics["retry_count"], 1)
        self.assertEqual(metrics["retry_sleep_seconds"], 1.0)
        self.assertGreaterEqual(metrics["http_seconds"], 0.0)

    def test_success_response_logs_rate_limit_headers_and_trace_id(self):
        response = Mock()
        response.ok = True
        response.status_code = 200
        response.headers = {
            "x-app-usage": '{"call_count": 18, "total_time": 7, "total_cputime": 5}',
            "x-ad-account-usage": '{"acc_id_util_pct": 9.5, "reset_time_duration": 60}',
            "x-business-use-case-usage": (
                '{"business-123":[{"type":"ads_insights","call_count":12,'
                '"total_cputime":8,"total_time":6,'
                '"estimated_time_to_regain_access":0}]}'
            ),
            "x-fb-trace-id": "trace-success-123",
        }
        response.json.return_value = {"data": []}

        with (
            patch.object(self.client.session, "get", return_value=response),
            self.assertLogs("meta_api", level="INFO") as captured,
        ):
            payload = self.client._request(
                "GET",
                "https://graph.facebook.com/v25.0/act_123/insights",
            )

        self.assertEqual(payload, {"data": []})
        log_output = "\\n".join(captured.output)
        self.assertIn("X-App-Usage", log_output)
        self.assertIn("X-Ad-Account-Usage", log_output)
        self.assertIn("X-Business-Use-Case-Usage", log_output)
        self.assertIn("estimated_time_to_regain_access", log_output)
        self.assertIn("trace-success-123", log_output)

    def test_error_response_attaches_rate_limit_headers_and_trace_id(self):
        response = Mock()
        response.ok = False
        response.status_code = 500
        response.text = (
            '{"error":{"message":"An unknown error occurred",'
            '"code":1,"error_subcode":99}}'
        )
        response.headers = {
            "x-business-use-case-usage": (
                '{"business-123":[{"type":"ads_insights","call_count":95,'
                '"total_cputime":20,"total_time":18,'
                '"estimated_time_to_regain_access":12}]}'
            ),
            "x-fb-trace-id": "trace-error-456",
        }
        response.json.return_value = {
            "error": {
                "message": "An unknown error occurred",
                "code": 1,
                "error_subcode": 99,
            }
        }

        with (
            patch.object(self.client.session, "get", return_value=response),
            patch("meta_api.MAX_RETRIES", 0),
            self.assertLogs("meta_api", level="INFO") as captured,
        ):
            with self.assertRaises(MetaAPIError) as raised:
                self.client._request(
                    "GET",
                    "https://graph.facebook.com/v25.0/act_123/insights",
                )

        self.assertEqual(
            raised.exception.details["fbtrace_id"],
            "trace-error-456",
        )
        self.assertEqual(
            raised.exception.details["rate_limit_usage"][
                "X-Business-Use-Case-Usage"
            ]["business-123"][0]["call_count"],
            95,
        )
        self.assertEqual(
            raised.exception.details["estimated_time_to_regain_access"],
            [12],
        )
        self.assertIn("trace-error-456", "\\n".join(captured.output))

    def test_expired_request_budget_stops_before_network_io(self):
        self.client.set_request_deadline(time.monotonic() - 1)

        with patch.object(self.client.session, "get") as get:
            with self.assertRaises(MetaAPIRequestBudgetExceeded):
                self.client._request(
                    "GET",
                    "https://graph.facebook.com/v25.0/act_123/insights",
                )

        get.assert_not_called()

    def test_retry_backoff_is_not_started_when_it_exceeds_phase_budget(self):
        response = Mock()
        response.ok = False
        response.status_code = 500
        response.text = (
            '{"error":{"message":"An unknown error occurred",'
            '"code":1,"error_subcode":99}}'
        )
        response.headers = {}
        response.json.return_value = {
            "error": {
                "message": "An unknown error occurred",
                "code": 1,
                "error_subcode": 99,
            }
        }
        self.client.set_request_deadline(time.monotonic() + 0.5)

        with (
            patch.object(self.client.session, "get", return_value=response) as get,
            patch("meta_api.time.sleep") as sleep,
        ):
            with self.assertRaises(MetaAPIRequestBudgetExceeded):
                self.client._request(
                    "GET",
                    "https://graph.facebook.com/v25.0/act_123/insights",
                )

        get.assert_called_once()
        sleep.assert_not_called()
        self.assertEqual(
            self.client.request_metrics_snapshot()["retry_count"],
            0,
        )

    def test_field_group_propagates_budget_pause_without_retrying(self):
        budget_error = MetaAPIRequestBudgetExceeded(
            "soft sync budget reached",
        )
        report = {
            "requested": [],
            "supported": [],
            "unsupported": [],
            "failed": [],
        }

        with (
            patch.object(
                self.client,
                "_paginate",
                side_effect=budget_error,
            ) as paginate,
            patch("meta_api.time.sleep") as sleep,
        ):
            with self.assertRaises(MetaAPIRequestBudgetExceeded):
                self.client._fetch_insight_field_set(
                    url="https://graph.facebook.com/v25.0/act_123/insights",
                    base_params={},
                    required_fields=("account_id", "campaign_id"),
                    optional_fields=("clicks", "actions"),
                    level="campaign",
                    report=report,
                )

        paginate.assert_called_once()
        sleep.assert_not_called()
        self.assertEqual(report["unsupported"], [])

    def test_paginate_follows_next_url_and_yields_all_rows(self):
        first_url = (
            "https://graph.facebook.com/v25.0/act_123/insights"
        )
        next_url = (
            "https://graph.facebook.com/v25.0/act_123/insights"
            "?after=cursor-2&access_token=test-token"
        )

        with patch.object(
            self.client,
            "_request",
            side_effect=[
                {
                    "data": [{"id": "one"}, {"id": "two"}],
                    "paging": {"next": next_url},
                },
                {
                    "data": [{"id": "three"}],
                    "paging": {},
                },
            ],
        ) as request:
            rows = list(
                self.client._paginate(
                    first_url,
                    {"fields": "id"},
                )
            )

        self.assertEqual(
            rows,
            [{"id": "one"}, {"id": "two"}, {"id": "three"}],
        )
        self.assertEqual(request.call_count, 2)
        self.assertEqual(
            request.call_args_list[1].args[1],
            next_url,
        )
        self.assertEqual(
            request.call_args_list[1].args[2],
            {},
        )

    def test_merge_insight_rows_reuses_first_row_and_merges_duplicates(self):
        first = {
            "account_id": "123",
            "campaign_id": "campaign-1",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": "10",
            "actions": [{"action_type": "lead", "value": "2"}],
        }
        other = {
            "account_id": "123",
            "campaign_id": "campaign-2",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": "20",
        }
        duplicate = {
            "account_id": "123",
            "campaign_id": "campaign-1",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "clicks": "7",
            "actions": [{"action_type": "purchase", "value": "1"}],
        }

        merged = self.client._merge_insight_rows(
            [first, other, duplicate],
            "campaign",
        )

        self.assertEqual(len(merged), 2)
        self.assertIs(merged[0], first)
        self.assertIs(merged[1], other)
        self.assertEqual(merged[0]["spend"], "10")
        self.assertEqual(merged[0]["clicks"], "7")
        self.assertEqual(
            merged[0]["actions"],
            [{"action_type": "purchase", "value": "1"}],
        )

    def test_get_insights_streams_paginated_rows_and_merges_duplicates(self):
        first = {
            "account_id": "123",
            "campaign_id": "campaign-1",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "spend": "10",
        }
        duplicate = {
            "account_id": "123",
            "campaign_id": "campaign-1",
            "date_start": "2026-12-01",
            "date_stop": "2026-12-01",
            "actions": [{"action_type": "lead", "value": "3"}],
        }
        report_rows = [first, duplicate]
        with (
            patch.object(self.client, "_paginate", return_value=iter(report_rows)),
            patch.object(self.client, "_required_insight_fields", return_value=("account_id", "campaign_id")),
            patch.object(self.client, "_optional_insight_fields", return_value=("actions",)),
        ):
            result = self.client.get_insights(
                "123",
                "campaign",
                "2026-12-01",
                "2026-12-01",
            )

        self.assertEqual(len(result), 1)
        self.assertIs(result[0], first)
        self.assertEqual(result[0]["spend"], "10")
        self.assertEqual(
            result[0]["actions"],
            [{"action_type": "lead", "value": "3"}],
        )

    def test_paginate_rejects_repeated_page_url(self):
        first_url = (
            "https://graph.facebook.com/v25.0/act_123/insights"
        )

        with patch.object(
            self.client,
            "_request",
            return_value={
                "data": [{"id": "one"}],
                "paging": {"next": first_url},
            },
        ):
            with self.assertRaisesRegex(
                MetaAPIError,
                "pagination loop detected",
            ):
                list(self.client._paginate(first_url))

    def test_transient_insights_failure_does_not_drop_optional_fields(self):
        error = MetaAPIError(
            "Meta service temporarily unavailable",
            status_code=503,
        )
        report = {
            "requested": [],
            "supported": [],
            "unsupported": [],
            "failed": [],
        }

        with (
            patch.object(
                self.client,
                "_paginate",
                side_effect=error,
            ) as paginate,
            patch("meta_api.time.sleep"),
        ):
            with self.assertRaises(MetaAPIError) as raised:
                self.client._fetch_insight_field_set(
                    url=(
                        "https://graph.facebook.com/v25.0/"
                        "act_123/insights"
                    ),
                    base_params={
                        "time_range": (
                            '{"since":"2026-12-01",'
                            '"until":"2026-12-07"}'
                        ),
                    },
                    required_fields=(
                        "account_id",
                        "campaign_id",
                        "date_start",
                    ),
                    optional_fields=("clicks", "actions"),
                    level="campaign",
                    report=report,
                    transient_retry=INSIGHTS_FIELD_SET_RETRIES,
                )

        self.assertIs(raised.exception, error)
        self.assertEqual(paginate.call_count, 1)
        self.assertEqual(report["unsupported"], [])
        self.assertEqual(report["supported"], [])

    def test_transient_failure_retries_same_insights_field_group(self):
        error = MetaAPIError(
            "Meta service temporarily unavailable",
            status_code=503,
        )
        row = {
            "account_id": "123",
            "campaign_id": "campaign-1",
            "date_start": "2026-12-01",
            "clicks": "7",
            "actions": [{"action_type": "lead", "value": "2"}],
        }
        report = {
            "requested": [],
            "supported": [],
            "unsupported": [],
            "failed": [],
        }

        with (
            patch.object(
                self.client,
                "_paginate",
                side_effect=[error, [row]],
            ) as paginate,
            patch("meta_api.time.sleep"),
            patch("meta_api.random.uniform", return_value=0),
        ):
            rows = self.client._fetch_insight_field_set(
                url="https://graph.facebook.com/v25.0/act_123/insights",
                base_params={},
                required_fields=("account_id", "campaign_id", "date_start"),
                optional_fields=("clicks", "actions"),
                level="campaign",
                report=report,
            )

        self.assertEqual(rows, [row])
        self.assertEqual(paginate.call_count, 2)
        metrics = self.client.request_metrics_snapshot()
        self.assertEqual(metrics["retry_count"], 1)
        self.assertEqual(metrics["retry_sleep_seconds"], 30.0)
        self.assertEqual(
            paginate.call_args_list[0].args[1]["fields"],
            paginate.call_args_list[1].args[1]["fields"],
        )
        self.assertEqual(report["unsupported"], [])

    def test_actual_invalid_optional_field_still_splits_and_merges(self):
        invalid_field = MetaAPIError(
            "Unknown field clicks",
            graph_code=100,
        )

        def paginate(url, params):
            fields = params["fields"].split(",")
            if "clicks" in fields:
                raise invalid_field

            row = {
                "account_id": "123",
                "campaign_id": "campaign-1",
                "date_start": "2026-12-01",
            }
            if "actions" in fields:
                row["actions"] = [
                    {"action_type": "lead", "value": "2"}
                ]
            return [row]

        report = {
            "requested": [],
            "supported": [],
            "unsupported": [],
            "failed": [],
        }

        with patch.object(self.client, "_paginate", side_effect=paginate):
            rows = self.client._fetch_insight_field_set(
                url="https://graph.facebook.com/v25.0/act_123/insights",
                base_params={},
                required_fields=("account_id", "campaign_id", "date_start"),
                optional_fields=("clicks", "actions"),
                level="campaign",
                report=report,
            )

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["actions"][0]["value"], "2")
        self.assertNotIn("clicks", rows[0])
        self.assertEqual(report["unsupported"], ["clicks"])
        self.assertEqual(report["supported"], ["actions"])

    def test_paginate_rejects_non_object_rows(self):
        first_url = (
            "https://graph.facebook.com/v25.0/act_123/insights"
        )

        with patch.object(
            self.client,
            "_request",
            return_value={
                "data": ["invalid-row"],
                "paging": {},
            },
        ):
            with self.assertRaisesRegex(
                MetaAPIError,
                "non-object row",
            ):
                list(self.client._paginate(first_url))


if __name__ == "__main__":
    unittest.main()
