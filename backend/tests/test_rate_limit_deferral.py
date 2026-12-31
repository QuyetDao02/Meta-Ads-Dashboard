import json
import os
import sys
import unittest
from unittest.mock import Mock, patch

BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from meta_api import MetaAPIClient, MetaAPIError


class MetaRegainAccessDeferralTests(unittest.TestCase):

    def test_long_regain_estimate_is_converted_from_minutes(self):
        estimates = [
            {"estimated_time_to_regain_access": 44},
            {"estimated_time_to_regain_access": "47"},
        ]
        self.assertEqual(
            MetaAPIClient._estimate_regain_access_wait_seconds(estimates),
            47 * 60,
        )

    def test_request_skips_immediate_retries_when_meta_advertises_long_lockout(self):
        client = MetaAPIClient(access_token="test-token")
        self.addCleanup(client.session.close)

        response = Mock()
        response.status_code = 500
        response.ok = False
        response.text = '{"error":{"message":"Temporary failure","code":1,"error_subcode":99}}'
        response.headers = {
            "X-Business-Use-Case-Usage": json.dumps([
                {
                    "type": "ads_insights",
                    "estimated_time_to_regain_access": 45,
                }
            ])
        }
        response.json.return_value = {
            "error": {
                "message": "Temporary failure",
                "code": 1,
                "error_subcode": 99,
            }
        }

        with patch.object(client.session, "get", return_value=response) as get:
            with self.assertRaises(MetaAPIError) as caught:
                client._request(
                    "GET",
                    "https://graph.facebook.com/v25.0/act_123456/insights",
                    {"level": "campaign"},
                )

        self.assertEqual(get.call_count, 1)
        self.assertEqual(caught.exception.graph_code, 1)
        self.assertEqual(caught.exception.graph_subcode, 99)
        self.assertEqual(caught.exception.details["defer_seconds"], 45 * 60)

    def test_repeated_known_outage_defers_after_three_requests_without_estimate(self):
        cases = [
            (
                500,
                {
                    "error": {
                        "message": "An unknown error occurred",
                        "code": 1,
                        "error_subcode": 99,
                    }
                },
            ),
            (
                400,
                {
                    "error": {
                        "message": "Service temporarily unavailable",
                        "code": 2,
                        "error_subcode": 1504044,
                    }
                },
            ),
        ]

        for status_code, payload in cases:
            with self.subTest(status_code=status_code, payload=payload):
                client = MetaAPIClient(access_token="test-token")
                self.addCleanup(client.session.close)

                response = Mock()
                response.status_code = status_code
                response.ok = False
                response.text = json.dumps(payload)
                response.headers = {
                    "X-Business-Use-Case-Usage": json.dumps([
                        {
                            "type": "ads_insights",
                            "estimated_time_to_regain_access": 0,
                        }
                    ])
                }
                response.json.return_value = payload

                with (
                    patch.object(
                        client.session,
                        "get",
                        side_effect=[response, response, response],
                    ) as get,
                    patch.object(client, "_sleep_for_retry") as sleep,
                ):
                    with self.assertRaises(MetaAPIError) as caught:
                        client._request(
                            "GET",
                            "https://graph.facebook.com/v25.0/act_123456/insights",
                            {"level": "ad"},
                        )

                self.assertEqual(get.call_count, 3)
                self.assertEqual(sleep.call_count, 2)
                self.assertEqual(
                    caught.exception.details["defer_seconds"],
                    5 * 60,
                )

    def test_field_group_does_not_repeat_a_deferred_lockout(self):
        client = MetaAPIClient(access_token="test-token")
        self.addCleanup(client.session.close)
        error = MetaAPIError(
            "Meta lockout",
            status_code=500,
            graph_code=1,
            graph_subcode=99,
            details={"defer_seconds": 2700},
        )

        with patch.object(client, "_paginate", side_effect=error) as paginate:
            with self.assertRaises(MetaAPIError) as caught:
                client._fetch_insight_field_set(
                    url="https://graph.facebook.com/v25.0/act_123456/insights",
                    base_params={"time_range": '{"since":"2026-12-01","until":"2026-12-07"}'},
                    required_fields=("account_id", "spend"),
                    optional_fields=("reach", "clicks"),
                    level="campaign",
                    report={"supported": [], "unsupported": [], "failed": []},
                )

        paginate.assert_called_once()
        self.assertEqual(caught.exception.details["defer_seconds"], 2700)


if __name__ == "__main__":
    unittest.main()
