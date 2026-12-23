import hashlib
import json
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




class SyncCheckpointBatchingTests(unittest.TestCase):

    def _run(self, task_count, commit_every):
        tasks = [
            {
                "account_id": "123456",
                "level": "campaign",
                "since": "2026-12-01",
                "until": "2026-12-01",
            }
            for _ in range(task_count)
        ]
        state = {}
        events = []

        with (
            patch.object(main, "process_task"),
            patch.object(
                main,
                "save_sync_state",
                side_effect=lambda value: events.append(
                    ("save", value.get("task_index"))
                ),
            ),
            patch.object(
                main,
                "commit_progress",
                side_effect=lambda message: events.append(
                    ("commit", message)
                ),
            ),
            patch.object(main, "COMMIT_EVERY_TASKS", commit_every),
        ):
            completed = main.run_tasks(
                client=unittest.mock.Mock(),
                accounts_map={"123456": {"account_id": "123456"}},
                tasks=tasks,
                start_index=0,
                state=state,
                index_key="task_index",
                phase_name="test",
                started_at=time.monotonic(),
            )

        return completed, state, events

    def test_checkpoint_is_saved_once_per_batch_before_data_commit(self):
        completed, state, events = self._run(5, 2)

        self.assertTrue(completed)
        self.assertEqual(state["task_index"], 5)
        self.assertEqual(
            events,
            [
                ("save", 2),
                ("commit", "Meta Ads data sync - test"),
                ("save", 4),
                ("commit", "Meta Ads data sync - test"),
                ("save", 5),
            ],
        )

    def test_final_partial_batch_is_checkpointed_without_extra_commit(self):
        completed, state, events = self._run(3, 2)

        self.assertTrue(completed)
        self.assertEqual(state["task_index"], 3)
        self.assertEqual(
            events,
            [
                ("save", 2),
                ("commit", "Meta Ads data sync - test"),
                ("save", 3),
            ],
        )


class TaskFingerprintTests(unittest.TestCase):

    def test_streamed_fingerprint_matches_previous_canonical_json_hash(self):
        samples = [
            [],
            [
                {
                    "account_id": "123456",
                    "level": "campaign",
                    "since": "2026-12-01",
                    "until": "2026-12-07",
                },
                {
                    "extra": {"enabled": True, "labels": ["đã xử lý", None]},
                    "account_id": "654321",
                    "level": "ad",
                    "since": "2026-11-01",
                    "until": "2026-11-07",
                },
            ],
        ]

        for tasks in samples:
            with self.subTest(tasks=tasks):
                expected = hashlib.sha256(
                    json.dumps(
                        tasks,
                        sort_keys=True,
                        separators=(",", ":"),
                    ).encode("utf-8")
                ).hexdigest()

                self.assertEqual(
                    main.task_fingerprint(tasks),
                    expected,
                )


if __name__ == "__main__":
    unittest.main()
