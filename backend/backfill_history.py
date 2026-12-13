import logging
import os
import time
from datetime import datetime

from config import (
    today_local,
    retention_cutoff,
    validate_config,
)
from main import (
    CHUNK_DAYS,
    PROCESS_BUDGET_SECONDS,
    build_initial_tasks,
    commit_progress,
    get_account_map,
    merge_account_order,
    run_tasks,
    process_task,
    setup_logging,
    task_fingerprint,
)
from meta_api import MetaAPIClient, MetaAPIError
from storage import (
    load_sync_state,
    save_accounts,
    save_sync_state,
)

LOGGER = logging.getLogger("meta_ads_backfill")

STATE_KEYS = (
    "backfill_since",
    "backfill_until",
    "backfill_account_ids",
    "backfill_task_index",
    "backfill_total_tasks",
    "backfill_task_fingerprint",
)


def run_backfill():
    setup_logging()

    LOGGER.info("=" * 60)
    LOGGER.info("META ADS DASHBOARD - HISTORICAL BACKFILL")
    LOGGER.info("=" * 60)

    if CHUNK_DAYS < 1:
        raise ValueError("INITIAL_SYNC_CHUNK_DAYS must be >= 1")

    if PROCESS_BUDGET_SECONDS < 1:
        raise ValueError("PROCESS_BUDGET_SECONDS must be >= 1")

    validate_config()

    client = MetaAPIClient()

    # Validate credentials before touching account/data files.
    token_info = client.validate_token()
    LOGGER.info(
        "Meta token validated. User ID: %s",
        token_info.get("id", "unknown"),
    )

    accounts = client.get_ad_accounts()
    if not accounts:
        raise RuntimeError(
            "Meta returned zero accessible ad accounts. "
            "Backfill stopped without deleting existing data."
        )

    accounts_map = get_account_map(accounts)
    if not accounts_map:
        raise RuntimeError("No valid ad accounts were discovered.")

    LOGGER.info("Accessible accounts: %s", len(accounts_map))
    save_accounts(list(accounts_map.values()))

    state = load_sync_state()

    # Keep a running checkpoint stable across chained jobs/retries.
    since = state.get("backfill_since") or retention_cutoff()
    until = state.get("backfill_until") or today_local().isoformat()

    account_ids = merge_account_order(
        state.get("backfill_account_ids", []),
        sorted(accounts_map.keys()),
    )

    tasks = build_initial_tasks(
        account_ids,
        since,
        until,
    )
    fingerprint = task_fingerprint(tasks)

    old_fingerprint = state.get("backfill_task_fingerprint")
    index = int(state.get("backfill_task_index", 0) or 0)

    if old_fingerprint and old_fingerprint != fingerprint:
        LOGGER.warning(
            "Backfill task list changed; restarting this backfill "
            "from task 0. Existing records will be merged, not deleted."
        )
        index = 0

    if index < 0 or index > len(tasks):
        LOGGER.warning("Invalid backfill checkpoint; restarting at task 0.")
        index = 0

    state.update({
        "backfill_since": since,
        "backfill_until": until,
        "backfill_account_ids": account_ids,
        "backfill_task_index": index,
        "backfill_total_tasks": len(tasks),
        "backfill_task_fingerprint": fingerprint,
        "backfill_started_at": state.get("backfill_started_at")
        or datetime.now().astimezone().isoformat(),
    })
    save_sync_state(state)

    LOGGER.info(
        "Backfill range: %s..%s | accounts=%s | levels=campaign,adset,ad "
        "| chunk_days=%s | tasks=%s | resume_at=%s",
        since,
        until,
        len(account_ids),
        CHUNK_DAYS,
        len(tasks),
        index,
    )

    # Retry at most one deferred task per workflow part. A persistent
    # Meta outage must not prevent the main queue from making progress.
    pending_key = "backfill_pending_tasks"
    pending = list(state.get(pending_key, []))
    if pending:
        retry_task = pending[0]
        retry_account = accounts_map.get(retry_task.get("account_id"))
        if retry_account is None:
            LOGGER.warning(
                "Deferred task remains pending because account %s is not accessible.",
                retry_task.get("account_id"),
            )
        else:
            LOGGER.info(
                "Retrying one deferred task: account=%s level=%s date=%s..%s",
                retry_task.get("account_id"),
                retry_task.get("level"),
                retry_task.get("since"),
                retry_task.get("until"),
            )
            try:
                process_task(client, retry_account, retry_task, audit=False)
                state[pending_key] = pending[1:]
                LOGGER.info("Deferred task retry succeeded.")
            except MetaAPIError as exc:
                if not client._is_transient_meta_error(exc):
                    raise
                retry_task["attempts"] = int(retry_task.get("attempts", 0)) + 1
                retry_task["last_error"] = str(exc)[:500]
                retry_task["last_retry_at"] = datetime.now().astimezone().isoformat()
                # Rotate the failed item so the next workflow part
                # can retry a different deferred task instead of getting
                # stuck on the same account/date range forever.
                state[pending_key] = pending[1:] + [retry_task]
                LOGGER.warning(
                    "Deferred task still failing; it remains queued. "
                    "attempts=%s error=%s",
                    retry_task["attempts"],
                    str(exc)[:300],
                )
            save_sync_state(state)

    completed = run_tasks(
        client=client,
        accounts_map=accounts_map,
        tasks=tasks,
        start_index=index,
        state=state,
        index_key="backfill_task_index",
        phase_name="backfill",
        started_at=time.monotonic(),
        skip_missing_accounts=True,
        defer_transient_errors=True,
        pending_key=pending_key,
    )

    # A completed main queue is not a completed backfill while deferred
    # tasks still exist. Keep the checkpoint and retry queue for later runs.
    if completed and state.get(pending_key):
        LOGGER.warning(
            "Main backfill queue is complete, but %s deferred task(s) "
            "still need successful retrieval.",
            len(state[pending_key]),
        )
        completed = False

    if completed:
        for key in STATE_KEYS:
            state.pop(key, None)

        state["backfill_complete"] = True
        state["backfill_finished_at"] = (
            datetime.now().astimezone().isoformat()
        )
        LOGGER.info("Historical backfill completed for all tasks.")
    else:
        state["backfill_complete"] = False
        LOGGER.warning(
            "Backfill paused safely at task %s/%s. "
            "The next chained job/run will resume from this checkpoint.",
            state.get("backfill_task_index", 0),
            len(tasks),
        )

    save_sync_state(state)
    commit_progress("Meta Ads historical backfill checkpoint")

    return completed


if __name__ == "__main__":
    completed = run_backfill()

    output_path = os.getenv("GITHUB_OUTPUT")
    if output_path:
        with open(output_path, "a", encoding="utf-8") as output:
            output.write(
                "backfill_complete="
                + str(completed).lower()
                + "\n"
            )

    print("BACKFILL_COMPLETE=" + str(completed).lower())
