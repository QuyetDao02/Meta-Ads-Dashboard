import os
import sys
import unittest
from unittest.mock import patch

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import main


class RunTasksCheckpointTests(unittest.TestCase):
    def test_checkpoint_is_batched_and_final_index_is_always_saved(self):
        tasks = [
            {
                "account_id": "123456",
                "level": "campaign",
                "since": "2026-11-01",
                "until": "2026-11-01",
            }
            for _ in range(12)
        ]
        state = {}
        accounts = {"123456": {"account_id": "123456"}}
        save_calls = []

        with patch.object(main, "CHECKPOINT_EVERY_TASKS", 10), \
             patch.object(main, "COMMIT_EVERY_TASKS", 50), \
             patch.object(main, "PROCESS_BUDGET_SECONDS", 999999), \
             patch.object(main, "process_task") as process, \
             patch.object(main, "save_sync_state", side_effect=lambda value: save_calls.append(value["task_index"])):

            completed = main.run_tasks(
                client=object(),
                accounts_map=accounts,
                tasks=tasks,
                start_index=0,
                state=state,
                index_key="task_index",
                phase_name="test",
                started_at=main.time.monotonic(),
            )

        self.assertTrue(completed)
        self.assertEqual(process.call_count, 12)
        self.assertEqual(save_calls, [10, 12])
        self.assertEqual(state["task_index"], 12)

    def test_resume_starts_at_saved_index_without_replaying_prior_tasks(self):
        tasks = [
            {
                "account_id": "123456",
                "level": "campaign",
                "since": "2026-11-01",
                "until": "2026-11-01",
            }
            for _ in range(4)
        ]
        state = {"task_index": 2}
        accounts = {"123456": {"account_id": "123456"}}

        with patch.object(main, "CHECKPOINT_EVERY_TASKS", 10), \
             patch.object(main, "COMMIT_EVERY_TASKS", 50), \
             patch.object(main, "PROCESS_BUDGET_SECONDS", 999999), \
             patch.object(main, "process_task") as process, \
             patch.object(main, "save_sync_state"):

            completed = main.run_tasks(
                client=object(),
                accounts_map=accounts,
                tasks=tasks,
                start_index=2,
                state=state,
                index_key="task_index",
                phase_name="test",
                started_at=main.time.monotonic(),
            )

        self.assertTrue(completed)
        self.assertEqual(process.call_count, 2)
        self.assertEqual(state["task_index"], 4)


if __name__ == "__main__":
    unittest.main()
