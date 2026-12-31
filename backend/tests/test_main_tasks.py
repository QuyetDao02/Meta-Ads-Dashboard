import os
import sys
import time
import unittest
from datetime import date, datetime, timedelta
from unittest.mock import patch

BACKEND_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..")
)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import main
import backfill_history
from meta_api import MetaAPIClient, MetaAPIError, MetaAPIRequestBudgetExceeded


class ProcessTaskOwnershipTests(unittest.TestCase):

    def test_regular_task_transfers_normalized_rows_to_storage(self):
        raw_rows = [{"campaign_id": "campaign-1"}]
        normalized_rows = [{"object_id": "campaign-1", "raw_insights": raw_rows[0]}]
        client = unittest.mock.Mock()
        client.get_insights.return_value = raw_rows

        with (
            patch.object(
                main,
                "normalize_insights_owned",
                return_value=normalized_rows,
            ),
            patch.object(main, "update_ads", return_value=1) as update_ads,
        ):
            received = main.process_task(
                client=client,
                account={"account_id": "123456"},
                task={
                    "account_id": "123456",
                    "level": "campaign",
                    "since": "2026-12-01",
                    "until": "2026-12-07",
                },
            )

        self.assertEqual(received, 1)
        update_ads.assert_called_once_with(
            {"account_id": "123456"},
            normalized_rows,
            "2026-12-01",
            "2026-12-07",
            "campaign",
            _take_ownership=True,
        )

    def test_failed_task_logs_elapsed_time_and_retry_deltas(self):
        client = MetaAPIClient(access_token="test-token")
        self.addCleanup(client.session.close)

        def fail_insights(**kwargs):
            client._record_request_attempt(0.5)
            client._record_retry(2.0)
            raise MetaAPIError("temporary Meta failure", status_code=503)

        with (
            patch.object(client, "get_insights", side_effect=fail_insights),
            self.assertLogs(main.LOGGER, level="INFO") as captured,
        ):
            with self.assertRaisesRegex(MetaAPIError, "temporary Meta failure"):
                main.process_task(
                    client=client,
                    account={"account_id": "123456"},
                    task={
                        "account_id": "123456",
                        "level": "campaign",
                        "since": "2026-12-01",
                        "until": "2026-12-07",
                    },
                )

        telemetry = "\n".join(captured.output)
        self.assertIn("Task telemetry: outcome=failed", telemetry)
        self.assertIn("http_requests=1", telemetry)
        self.assertIn("retries=1", telemetry)
        self.assertIn("retry_sleep_seconds=2.00s", telemetry)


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

        self.assertFalse(completed)
        self.assertEqual(state["task_index"], 2)
        self.assertEqual(len(state["pending"]), 1)
        self.assertIn("not_before", state["pending"][0])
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

    def test_budget_pause_saves_checkpoint_without_advancing_current_task(self):
        client = MetaAPIClient(access_token="test-token")
        self.addCleanup(client.session.close)
        tasks = [
            {
                "account_id": "123456",
                "level": "campaign",
                "since": "2026-12-01",
                "until": "2026-12-07",
            },
            {
                "account_id": "123456",
                "level": "adset",
                "since": "2026-12-01",
                "until": "2026-12-07",
            },
        ]
        state = {"task_index": 1}

        with (
            patch.object(main, "PROCESS_BUDGET_SECONDS", 30),
            patch.object(main, "PROCESS_FINALIZE_RESERVE_SECONDS", 5),
            patch.object(
                main,
                "process_task",
                side_effect=MetaAPIRequestBudgetExceeded(
                    "soft sync deadline reached",
                ),
            ) as process_task,
            patch.object(main, "save_sync_state") as save_state,
            patch.object(main, "COMMIT_EVERY_TASKS", 50),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={"123456": {"account_id": "123456"}},
                tasks=tasks,
                start_index=1,
                state=state,
                index_key="task_index",
                phase_name="incremental",
                started_at=time.monotonic(),
            )

        self.assertFalse(completed)
        self.assertEqual(state["task_index"], 1)
        process_task.assert_called_once()
        save_state.assert_called_once_with(state)
        self.assertIsNone(client._request_deadline)

    def test_incremental_sync_commits_checkpoint_after_budget_pause(self):
        tasks = main.build_account_tasks(
            ["123456"],
            "2026-12-01",
            "2026-12-07",
        )
        state = {
            "incremental_sync_since": "2026-12-01",
            "incremental_sync_until": "2026-12-07",
            "incremental_sync_account_ids": ["123456"],
            "incremental_sync_task_index": 1,
            "incremental_sync_task_fingerprint": main.task_fingerprint(tasks),
        }
        client = unittest.mock.Mock()

        with (
            patch.object(
                main,
                "process_task",
                side_effect=MetaAPIRequestBudgetExceeded(
                    "soft sync deadline reached",
                ),
            ),
            patch.object(main, "save_sync_state") as save_state,
            patch.object(main, "commit_progress") as commit,
        ):
            completed = main.run_incremental_sync(
                client,
                {"123456": {"account_id": "123456"}},
                state,
            )

        self.assertFalse(completed)
        self.assertEqual(state["incremental_sync_task_index"], 1)
        self.assertNotIn("last_incremental_sync", state)
        self.assertGreaterEqual(save_state.call_count, 2)
        commit.assert_called_once_with("Meta Ads incremental sync")

    def test_failed_meta_task_persists_prior_completed_checkpoint(self):
        task = {
            "account_id": "123456",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-01",
        }
        state = {}
        process_results = [
            None,
            MetaAPIError(
                "Meta API failed after retries",
                status_code=500,
            ),
        ]

        with (
            patch.object(
                main,
                "process_task",
                side_effect=process_results,
            ),
            patch.object(main, "save_sync_state") as save_state,
            patch.object(main, "commit_progress") as commit,
            patch.object(main, "COMMIT_EVERY_TASKS", 50),
        ):
            with self.assertRaisesRegex(
                MetaAPIError,
                "Meta API failed after retries",
            ):
                main.run_tasks(
                    client=unittest.mock.Mock(),
                    accounts_map={"123456": {"account_id": "123456"}},
                    tasks=[task, task],
                    start_index=0,
                    state=state,
                    index_key="task_index",
                    phase_name="incremental",
                    started_at=time.monotonic(),
                )

        self.assertEqual(state["task_index"], 1)
        save_state.assert_called_once_with(state)
        commit.assert_called_once_with(
            "Meta Ads data sync - incremental interrupted"
        )

    def test_missing_account_after_success_persists_prior_checkpoint(self):
        first = {
            "account_id": "123456",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-01",
        }
        missing = {
            "account_id": "987654",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-01",
        }
        state = {}

        with (
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state") as save_state,
            patch.object(main, "commit_progress") as commit,
            patch.object(main, "COMMIT_EVERY_TASKS", 50),
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "Account 987654 is not accessible",
            ):
                main.run_tasks(
                    client=unittest.mock.Mock(),
                    accounts_map={"123456": {"account_id": "123456"}},
                    tasks=[first, missing],
                    start_index=0,
                    state=state,
                    index_key="task_index",
                    phase_name="incremental",
                    started_at=time.monotonic(),
                )

        self.assertEqual(state["task_index"], 1)
        process_task.assert_called_once()
        save_state.assert_called_once_with(state)
        commit.assert_called_once_with(
            "Meta Ads data sync - incremental interrupted"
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




class DeferredTaskLifecycleTests(unittest.TestCase):

    def setUp(self):
        self.task = {
            "account_id": "123456",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-07",
        }
        self.account = {"account_id": "123456"}

    def test_transient_task_is_queued_and_other_accounts_continue(self):
        other_task = {
            "account_id": "987654",
            "level": "campaign",
            "since": "2026-12-01",
            "until": "2026-12-07",
        }
        client = unittest.mock.Mock()
        client._is_transient_meta_error.return_value = True
        state = {}

        with (
            patch.object(
                main,
                "process_task",
                side_effect=[MetaAPIError("temporary service issue"), None],
            ) as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
            patch.object(main, "COMMIT_EVERY_TASKS", 50),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={
                    "123456": self.account,
                    "987654": {"account_id": "987654"},
                },
                tasks=[self.task, other_task],
                start_index=0,
                state=state,
                index_key="task_index",
                phase_name="incremental",
                started_at=time.monotonic(),
                defer_transient_errors=True,
                pending_key="pending",
            )

        self.assertFalse(completed)
        self.assertEqual(state["task_index"], 2)
        self.assertEqual(len(state["pending"]), 1)
        self.assertEqual(state["pending"][0]["account_id"], "123456")
        self.assertEqual(process_task.call_count, 2)

    def test_deferred_task_is_not_retried_early_then_is_replayed_and_removed(self):
        client = unittest.mock.Mock()
        client._is_transient_meta_error.return_value = True
        state = {}

        with (
            patch.object(
                main,
                "process_task",
                side_effect=MetaAPIError(
                    "temporary lockout",
                    details={"defer_seconds": 3600},
                ),
            ),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={"123456": self.account},
                tasks=[self.task],
                start_index=0,
                state=state,
                index_key="task_index",
                phase_name="incremental",
                started_at=time.monotonic(),
                defer_transient_errors=True,
                pending_key="pending",
            )

        self.assertFalse(completed)
        self.assertEqual(state["task_index"], 1)
        self.assertEqual(len(state["pending"]), 1)
        self.assertGreaterEqual(
            (
                datetime.fromisoformat(state["pending"][0]["not_before"])
                - datetime.now().astimezone()
            ).total_seconds(),
            3500,
        )

        # A later scheduled run before not_before must not call Meta again.
        with (
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={"123456": self.account},
                tasks=[self.task],
                start_index=1,
                state=state,
                index_key="task_index",
                phase_name="incremental",
                started_at=time.monotonic(),
                defer_transient_errors=True,
                pending_key="pending",
            )

        self.assertFalse(completed)
        process_task.assert_not_called()
        self.assertEqual(len(state["pending"]), 1)

        # Once the retry window has passed, a successful replay clears the queue.
        state["pending"][0]["not_before"] = (
            datetime.now().astimezone() - timedelta(minutes=1)
        ).isoformat()
        with (
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_tasks(
                client=client,
                accounts_map={"123456": self.account},
                tasks=[self.task],
                start_index=1,
                state=state,
                index_key="task_index",
                phase_name="incremental",
                started_at=time.monotonic(),
                defer_transient_errors=True,
                pending_key="pending",
            )

        self.assertTrue(completed)
        process_task.assert_called_once()
        self.assertNotIn("pending", state)



class DeferredPhaseCheckpointTests(unittest.TestCase):

    def setUp(self):
        self.account_id = "123456"
        self.account = {"account_id": self.account_id}
        self.accounts = {self.account_id: self.account}
        self.client = unittest.mock.Mock()
        self.client._is_transient_meta_error.return_value = True

    def _make_due(self, state, key):
        for item in state.get(key, []):
            item["not_before"] = (
                datetime.now().astimezone() - timedelta(minutes=1)
            ).isoformat()

    def test_initial_sync_does_not_mark_complete_while_deferred_tasks_remain(self):
        state = {}
        transient = MetaAPIError("temporary Meta outage")

        with (
            patch.object(main, "CHUNK_DAYS", 365),
            patch.object(main, "initial_date_range", return_value=("2026-01-01", "2026-12-30")),
            patch.object(main, "process_task", side_effect=transient),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_initial_sync(
                self.client,
                self.accounts,
                state,
            )

        self.assertFalse(completed)
        self.assertFalse(state["initial_sync_complete"])
        self.assertEqual(state["initial_sync_task_index"], 3)
        self.assertEqual(len(state["initial_sync_pending_tasks"]), 3)

        self._make_due(state, "initial_sync_pending_tasks")
        with (
            patch.object(main, "CHUNK_DAYS", 365),
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_initial_sync(
                self.client,
                self.accounts,
                state,
            )

        self.assertTrue(completed)
        self.assertTrue(state["initial_sync_complete"])
        self.assertNotIn("initial_sync_pending_tasks", state)
        self.assertEqual(process_task.call_count, 3)

    def test_incremental_checkpoint_advances_while_deferred_task_remains_queued(self):
        state = {}
        transient = MetaAPIError("temporary Meta outage")
        date_ranges = [
            ("2026-12-24", "2026-12-30"),
            ("2026-12-25", "2026-12-31"),
            ("2026-12-25", "2026-12-31"),
        ]
        date_range = unittest.mock.Mock(side_effect=date_ranges)

        with (
            patch.object(main, "incremental_date_range", date_range),
            patch.object(main, "process_task", side_effect=[transient, None, None]),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_incremental_sync(
                self.client,
                self.accounts,
                state,
            )

        # The current window is complete even though its exact failed task
        # remains durably queued for a later retry.
        self.assertTrue(completed)
        self.assertNotIn("incremental_sync_since", state)
        self.assertNotIn("incremental_sync_task_index", state)
        self.assertEqual(len(state["incremental_sync_pending_tasks"]), 1)
        self.assertIn("last_incremental_sync", state)

        # A retry that is not due must not block fetching the next date window.
        with (
            patch.object(main, "incremental_date_range", date_range),
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_incremental_sync(
                self.client,
                self.accounts,
                state,
            )

        self.assertTrue(completed)
        self.assertEqual(process_task.call_count, 3)
        self.assertNotIn("incremental_sync_since", state)
        self.assertEqual(len(state["incremental_sync_pending_tasks"]), 1)
        self.assertEqual(date_range.call_count, 2)

        # Once due, the deferred task is replayed and removed without
        # preventing the same run from completing its current window.
        self._make_due(state, "incremental_sync_pending_tasks")
        with (
            patch.object(main, "incremental_date_range", date_range),
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_incremental_sync(
                self.client,
                self.accounts,
                state,
            )

        self.assertTrue(completed)
        self.assertEqual(process_task.call_count, 4)
        self.assertNotIn("incremental_sync_pending_tasks", state)
        self.assertNotIn("incremental_sync_since", state)
        self.assertEqual(date_range.call_count, 3)

    def test_audit_checkpoint_advances_while_deferred_task_remains_queued(self):
        state = {"audit_pending": True}
        transient = MetaAPIError("temporary Meta outage")

        with (
            patch.object(main, "today_local", return_value=date(2026, 12, 30)),
            patch.object(main, "process_task", side_effect=[transient, None, None]),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_recent_audit(
                self.client,
                self.accounts,
                state,
            )

        self.assertTrue(completed)
        self.assertFalse(state["audit_pending"])
        self.assertNotIn("audit_since", state)
        self.assertEqual(len(state["audit_pending_tasks"]), 1)
        self.assertIn("last_audit", state)

        # A later scheduled audit retries the retained task when it is due.
        state["audit_pending"] = True
        self._make_due(state, "audit_pending_tasks")
        with (
            patch.object(main, "today_local", return_value=date(2026, 12, 31)),
            patch.object(main, "process_task") as process_task,
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
        ):
            completed = main.run_recent_audit(
                self.client,
                self.accounts,
                state,
            )

        self.assertTrue(completed)
        self.assertFalse(state["audit_pending"])
        self.assertNotIn("audit_since", state)
        self.assertNotIn("audit_pending_tasks", state)
        self.assertIn("last_audit", state)
        self.assertEqual(process_task.call_count, 4)

    def test_run_does_not_let_deferred_audit_queue_starve_incremental_sync(self):
        future_retry = (
            datetime.now().astimezone() + timedelta(hours=1)
        ).isoformat()
        state = {
            "initial_sync_complete": True,
            "incremental_sync_pending_tasks": [{
                "account_id": self.account_id,
                "level": "ad",
                "since": "2026-12-24",
                "until": "2026-12-30",
                "attempts": 1,
                "not_before": future_retry,
            }],
            "audit_pending_tasks": [{
                "account_id": self.account_id,
                "level": "ad",
                "since": "2026-12-24",
                "until": "2026-12-30",
                "attempts": 1,
                "not_before": future_retry,
            }],
        }
        client = unittest.mock.Mock()
        client.validate_token.return_value = {"id": "test-user"}
        client.get_ad_accounts.return_value = [{"account_id": self.account_id}]

        with (
            patch.object(main, "validate_config"),
            patch.object(main, "MetaAPIClient", return_value=client),
            patch.object(main, "get_account_map", return_value=self.accounts),
            patch.object(main, "save_accounts"),
            patch.object(main, "prune_expired_data", return_value={}),
            patch.object(main, "load_sync_state", return_value=state),
            patch.object(main, "save_sync_state"),
            patch.object(main, "run_incremental_sync", return_value=True) as incremental,
            patch.object(main, "run_recent_audit") as audit,
            patch.object(main, "commit_progress"),
            patch.object(main, "get_storage_stats", return_value={}),
        ):
            main.run()

        incremental.assert_called_once_with(client, self.accounts, state)
        audit.assert_not_called()
        self.assertTrue(state["audit_pending"])


class BackfillDeferredQueueTests(unittest.TestCase):

    def test_backfill_respects_not_before_without_direct_pre_retry(self):
        account = {
            "account_id": "123456",
            "id": "123456",
            "name": "Test Account",
            "currency": "VND",
        }
        since = "2026-01-01"
        until = "2026-12-30"
        with patch.object(main, "CHUNK_DAYS", 365):
            tasks = main.build_initial_tasks(["123456"], since, until)

        pending_task = {
            "account_id": "123456",
            "level": "campaign",
            "since": "2026-12-24",
            "until": "2026-12-30",
            "attempts": 2,
            "not_before": (
                datetime.now().astimezone() + timedelta(hours=1)
            ).isoformat(),
            "last_error": "Meta temporary limit",
        }
        state = {
            "backfill_since": since,
            "backfill_until": until,
            "backfill_account_ids": ["123456"],
            "backfill_task_index": len(tasks),
            "backfill_total_tasks": len(tasks),
            "backfill_task_fingerprint": main.task_fingerprint(tasks),
            "backfill_pending_tasks": [pending_task],
            "backfill_complete": False,
        }
        client = unittest.mock.Mock()
        client.validate_token.return_value = {"id": "test-user"}
        client.get_ad_accounts.return_value = [account]

        with (
            patch.object(backfill_history, "setup_logging"),
            patch.object(backfill_history, "validate_config"),
            patch.object(backfill_history, "MetaAPIClient", return_value=client),
            patch.object(backfill_history, "save_accounts"),
            patch.object(backfill_history, "load_sync_state", return_value=state),
            patch.object(backfill_history, "save_sync_state"),
            patch.object(backfill_history, "commit_progress"),
            patch.object(backfill_history, "CHUNK_DAYS", 365),
            patch.object(main, "CHUNK_DAYS", 365),
            patch.object(main, "save_sync_state"),
            patch.object(main, "commit_progress"),
            patch.object(main, "process_task") as process_task,
        ):
            completed = backfill_history.run_backfill()

        self.assertFalse(completed)
        self.assertFalse(state["backfill_complete"])
        self.assertEqual(state["backfill_task_index"], len(tasks))
        self.assertEqual(len(state["backfill_pending_tasks"]), 1)
        process_task.assert_not_called()



if __name__ == "__main__":
    unittest.main()
