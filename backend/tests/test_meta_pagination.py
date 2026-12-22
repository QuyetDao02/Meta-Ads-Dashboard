import os
import sys
import unittest
from unittest.mock import patch


BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from meta_api import MetaAPIClient, MetaAPIError


class MetaPaginationTests(unittest.TestCase):

    def setUp(self):
        self.client = MetaAPIClient(access_token="test-token")
        self.addCleanup(self.client.session.close)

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
