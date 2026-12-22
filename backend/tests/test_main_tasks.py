import os
import sys
import time
import unittest
from unittest.mock import patch

BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import main
from meta_api import MetaAPIError


class DeferredTaskIndexTests(unittest.TestCase):

    def test_repeated_transient_failure_updates_one_pending_entry(self):
        task = {
            "account_id": "123456",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-07",
        }
        client = unittest.mock.Mock()
        client._is_transient_meta_error.return_value = True
        state = {"pending": []}

        with (
            patch.object(
                main,
                "process_task",
                side_effect=MetaAPIError("temporary failure"),
            ),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
            patch.object(main, "COMMIT_EVERY_TASKS", 100),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={"123456": {"account_id": "123456"}},
                tasks=[task, task],
                start_index=0,
                state=state,
                index_key="task_index",
                phase_name="audit",
                started_at=time.monotonic(),
                defer_transient_errors=True,
                pending_key="pending",
            )

        self.assertTrue(completed)
        self.assertEqual(state["task_index"], 2)
        self.assertEqual(len(state["pending"]), 1)
        self.assertEqual(state["pending"][0]["attempts"], 2)
        self.assertEqual(
            state["pending"][0]["account_id"],
            "123456",
        )


if __name__ == "__main__":
    unittest.main()
