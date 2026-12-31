
import hashlib
import json
import logging
import os
import subprocess
import time
from datetime import datetime, timedelta

from config import (
    AD_LEVELS,
    incremental_date_range,
    initial_date_range,
    today_local,
    validate_config,
)
from meta_api import (
    MetaAPIClient,
    MetaAPIError,
    MetaAPIRequestBudgetExceeded,
)
from processor import normalize_insights_owned
from storage import (
    get_storage_stats,
    load_sync_state,
    prune_expired_data,
    save_accounts,
    save_sync_state,
    update_ads,
    upsert_audit_ads,
)

# ============================================================
# SETTINGS
# ============================================================

PROCESS_BUDGET_SECONDS = int(
    os.getenv("PROCESS_BUDGET_SECONDS", "240")
)

# Reserve time inside the soft budget to persist sync_state.json and push data
# before GitHub Actions reaches its hard job timeout.
PROCESS_FINALIZE_RESERVE_SECONDS = int(
    os.getenv("PROCESS_FINALIZE_RESERVE_SECONDS", "180")
)

CHUNK_DAYS = int(
    os.getenv("INITIAL_SYNC_CHUNK_DAYS", "7")
)

COMMIT_EVERY_TASKS = int(
    os.getenv("COMMIT_EVERY_TASKS", "20")
)

AUDIT_LOOKBACK_DAYS = int(
    os.getenv("AUDIT_LOOKBACK_DAYS", "5")
)

LOGGER = logging.getLogger("meta_ads_dashboard")


# ============================================================
# LOGGING
# ============================================================

def setup_logging():
    logging.basicConfig(
        level=os.getenv("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s | %(levelname)s | %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )


# ============================================================
# ACCOUNT HELPERS
# ============================================================

def normalize_account_id(value):
    value = str(value or "").strip()

    if value.startswith("act_"):
        value = value[4:]

    if not value.isdigit():
        raise ValueError(
            f"Invalid Meta ad account ID: {value!r}"
        )

    return value


def get_account_map(accounts):
    result = {}

    for account in accounts:
        account_id = normalize_account_id(
            account.get("account_id") or account.get("id")
        )

        if account_id in result:
            LOGGER.warning(
                "Duplicate account ID ignored: %s",
                account_id,
            )
            continue

        normalized = dict(account)
        normalized["account_id"] = account_id
        result[account_id] = normalized

    return result


def merge_account_order(previous_ids, current_ids):
    """
    Keep the existing order so a resumed initial sync does not
    move old tasks. Newly discovered accounts are appended.
    """
    result = []
    seen = set()

    for account_id in list(previous_ids or []) + list(current_ids):
        account_id = normalize_account_id(account_id)

        if account_id not in seen:
            seen.add(account_id)
            result.append(account_id)

    return result


# ============================================================
# DATE TASKS
# ============================================================

def build_date_chunks(since, until, chunk_days=7):
    start = datetime.strptime(since, "%Y-%m-%d").date()
    end = datetime.strptime(until, "%Y-%m-%d").date()

    if start > end:
        raise ValueError("Invalid date range: since is after until")

    if chunk_days < 1:
        raise ValueError("CHUNK_DAYS must be >= 1")

    chunks = []
    cursor = start

    while cursor <= end:
        chunk_end = min(
            cursor + timedelta(days=chunk_days - 1),
            end,
        )

        chunks.append({
            "since": cursor.isoformat(),
            "until": chunk_end.isoformat(),
        })

        cursor = chunk_end + timedelta(days=1)

    return chunks


def build_initial_tasks(account_ids, since, until):
    chunks = build_date_chunks(
        since,
        until,
        CHUNK_DAYS,
    )

    tasks = []

    for account_id in account_ids:
        for level in AD_LEVELS:
            for chunk in chunks:
                tasks.append({
                    "account_id": account_id,
                    "level": level,
                    "since": chunk["since"],
                    "until": chunk["until"],
                })

    return tasks


def build_account_tasks(account_ids, since, until):
    tasks = []

    for account_id in account_ids:
        for level in AD_LEVELS:
            tasks.append({
                "account_id": account_id,
                "level": level,
                "since": since,
                "until": until,
            })

    return tasks


def task_fingerprint(tasks):
    raw = json.dumps(
        tasks,
        sort_keys=True,
        separators=(",", ":"),
    )

    return hashlib.sha256(
        raw.encode("utf-8")
    ).hexdigest()


# ============================================================
# GITHUB DATA COMMIT
# ============================================================

def commit_progress(message="Update Meta Ads data"):
    """
    Commit only generated dashboard data.
    Does not modify sync.yml or backend source files.
    """
    if os.getenv("GITHUB_ACTIONS", "").lower() != "true":
        return

    try:
        subprocess.run(
            ["git", "config", "user.name", "github-actions[bot]"],
            check=True,
            capture_output=True,
            text=True,
        )

        subprocess.run(
            [
                "git", "config", "user.email",
                "41898282+github-actions[bot]@users.noreply.github.com",
            ],
            check=True,
            capture_output=True,
            text=True,
        )

        subprocess.run(
            ["git", "add", "docs/data/"],
            check=True,
            capture_output=True,
            text=True,
        )

        staged = subprocess.run(
            ["git", "diff", "--cached", "--quiet"],
            capture_output=True,
        )

        if staged.returncode == 0:
            LOGGER.info("No data changes to commit.")
            return

        subprocess.run(
            ["git", "commit", "-m", message],
            check=True,
            capture_output=True,
            text=True,
        )

        subprocess.run(
            ["git", "pull", "--rebase", "origin", "main"],
            check=True,
            capture_output=True,
            text=True,
        )

        subprocess.run(
            ["git", "push", "origin", "HEAD:main"],
            check=True,
            capture_output=True,
            text=True,
        )

        LOGGER.info("Dashboard data committed successfully.")

    except subprocess.CalledProcessError as exc:
        LOGGER.error(
            "Git commit/push failed: %s",
            exc.stderr or exc.stdout or str(exc),
        )
        raise


# ============================================================
# TASK PROCESSING
# ============================================================

def process_task(client, account, task, audit=False):
    account_id = task["account_id"]
    level = task["level"]
    since = task["since"]
    until = task["until"]

    LOGGER.info(
        "Fetching account=%s level=%s date=%s..%s audit=%s",
        account_id,
        level,
        since,
        until,
        audit,
    )

    task_started_at = time.monotonic()
    metrics_before = (
        client.request_metrics_snapshot()
        if isinstance(client, MetaAPIClient)
        else None
    )
    outcome = "failed"

    try:
        rows = client.get_insights(
            account_id=account_id,
            level=level,
            since=since,
            until=until,
        )

        rows_received = len(rows)
        normalized = normalize_insights_owned(
            rows,
            level,
            account,
        )
        # The returned raw_insights entries now own the Meta row dictionaries.
        # Release the source list container before storage processing.
        del rows

        if audit:
            saved = upsert_audit_ads(
                account,
                normalized,
                since,
                until,
                level,
            )
        else:
            # normalize_insights_owned() produced a fresh row graph for this
            # task. Storage consumes it synchronously and the caller does not
            # reuse the normalized rows after persistence.
            saved = update_ads(
                account,
                normalized,
                since,
                until,
                level,
                _take_ownership=True,
            )

        LOGGER.info(
            "Completed account=%s level=%s rows_received=%s rows_saved=%s",
            account_id,
            level,
            rows_received,
            saved,
        )
        outcome = "success"
        return rows_received

    except MetaAPIRequestBudgetExceeded:
        outcome = "paused_for_budget"
        raise

    finally:
        elapsed = time.monotonic() - task_started_at
        if metrics_before is None:
            LOGGER.info(
                "Task telemetry: outcome=%s account=%s level=%s "
                "date=%s..%s elapsed=%.2fs",
                outcome,
                account_id,
                level,
                since,
                until,
                elapsed,
            )
        else:
            metrics_after = client.request_metrics_snapshot()
            LOGGER.info(
                "Task telemetry: outcome=%s account=%s level=%s "
                "date=%s..%s elapsed=%.2fs http_requests=%s "
                "http_seconds=%.2fs retries=%s retry_sleep_seconds=%.2fs",
                outcome,
                account_id,
                level,
                since,
                until,
                elapsed,
                metrics_after["http_requests"] - metrics_before["http_requests"],
                metrics_after["http_seconds"] - metrics_before["http_seconds"],
                metrics_after["retry_count"] - metrics_before["retry_count"],
                metrics_after["retry_sleep_seconds"] - metrics_before["retry_sleep_seconds"],
            )



def persist_interrupted_progress(state, phase_name):
    """Persist successful tasks before propagating a later task failure.

    The failing task is not checkpointed because run_tasks() advances its
    index only after process_task() returns successfully. This commits the
    state and data from earlier tasks in the current batch, preventing them
    from being needlessly replayed after an API/storage failure.
    """
    try:
        save_sync_state(state)
        commit_progress(
            f"Meta Ads data sync - {phase_name} interrupted"
        )
    except Exception:
        # Preserve the original task exception; a failed checkpoint attempt
        # should be visible in logs without masking the root cause.
        LOGGER.exception(
            "%s task failed and completed progress could not be persisted.",
            phase_name,
        )



def _pending_task_identity(task):
    return (
        str(task.get("account_id") or ""),
        str(task.get("level") or ""),
        str(task.get("since") or ""),
        str(task.get("until") or ""),
    )


def _deferred_retry_delay_seconds(error, attempts):
    """Use Meta's regain-access estimate, or a bounded 30m exponential fallback."""
    details = getattr(error, "details", None) or {}
    estimated = details.get("defer_seconds") if isinstance(details, dict) else None
    try:
        estimated = float(estimated)
    except (TypeError, ValueError):
        estimated = 0

    if estimated > 0:
        return max(60, int(estimated + 60))

    exponent = min(4, max(0, int(attempts) - 1))
    return min(6 * 60 * 60, 30 * 60 * (2 ** exponent))


def _refresh_deferred_task(item, error):
    attempts = max(0, int(item.get("attempts", 0))) + 1
    delay = _deferred_retry_delay_seconds(error, attempts)
    now = datetime.now().astimezone()
    item["attempts"] = attempts
    item["last_error"] = str(error)[:500]
    item["deferred_at"] = now.isoformat()
    item["not_before"] = (now + timedelta(seconds=delay)).isoformat()
    return item


def _upsert_deferred_task(state, pending_key, task, error, pending_index=None):
    pending = state.setdefault(pending_key, [])
    if not isinstance(pending, list):
        raise RuntimeError(f"Invalid deferred-task queue: {pending_key}")

    if pending_index is None:
        pending_index = {}
        for item in pending:
            if isinstance(item, dict):
                pending_index.setdefault(_pending_task_identity(item), item)

    task_key = _pending_task_identity(task)
    item = pending_index.get(task_key)
    if item is None:
        item = dict(task)
        pending.append(item)
        pending_index[task_key] = item

    _refresh_deferred_task(item, error)
    return pending_index


def _deferred_task_is_due(item, now):
    raw = item.get("not_before")
    if not raw:
        return True
    try:
        not_before = datetime.fromisoformat(raw)
    except (TypeError, ValueError):
        # Recover older/malformed queue entries rather than leaving them stuck forever.
        return True
    if not_before.tzinfo is None:
        not_before = not_before.astimezone()
    return not_before <= now


def _process_deferred_tasks(
    client,
    accounts_map,
    state,
    pending_key,
    phase_name,
    phase_deadline,
):
    """Replay eligible deferred tasks; retain every task until its data is saved."""
    pending = state.get(pending_key) or []
    if not isinstance(pending, list):
        raise RuntimeError(f"Invalid deferred-task queue: {pending_key}")
    if not pending:
        state.pop(pending_key, None)
        return

    remaining = []
    now = datetime.now().astimezone()

    for position, item in enumerate(pending):
        if time.monotonic() >= phase_deadline:
            remaining.extend(pending[position:])
            break

        if not isinstance(item, dict):
            remaining.extend(pending[position:])
            state[pending_key] = remaining
            raise RuntimeError(f"Invalid task entry in {pending_key}")

        if not _deferred_task_is_due(item, now):
            remaining.append(item)
            continue

        account_id = str(item.get("account_id") or "")
        account = accounts_map.get(account_id)
        if account is None:
            LOGGER.warning(
                "%s deferred task retained because account is not currently accessible: "
                "account=%s level=%s",
                phase_name,
                account_id,
                item.get("level"),
            )
            remaining.append(item)
            continue

        try:
            process_task(
                client,
                account,
                item,
                audit=(phase_name == "audit"),
            )
        except MetaAPIRequestBudgetExceeded:
            remaining.extend(pending[position:])
            break
        except MetaAPIError as exc:
            if not client._is_transient_meta_error(exc):
                remaining.extend(pending[position:])
                state[pending_key] = remaining
                raise
            _refresh_deferred_task(item, exc)
            remaining.append(item)
            LOGGER.warning(
                "%s deferred task remains queued for a later retry: "
                "account=%s level=%s not_before=%s error=%s",
                phase_name,
                account_id,
                item.get("level"),
                item.get("not_before"),
                str(exc)[:250],
            )
        except Exception:
            remaining.extend(pending[position:])
            state[pending_key] = remaining
            raise
        else:
            LOGGER.info(
                "%s deferred task recovered: account=%s level=%s "
                "date=%s..%s",
                phase_name,
                account_id,
                item.get("level"),
                item.get("since"),
                item.get("until"),
            )

    if remaining:
        state[pending_key] = remaining
    else:
        state.pop(pending_key, None)


def run_tasks(
    client,
    accounts_map,
    tasks,
    start_index,
    state,
    index_key,
    phase_name,
    started_at,
    skip_missing_accounts=False,
    defer_transient_errors=False,
    pending_key=None,
    allow_pending_queue_completion=False,
):
    total = len(tasks)
    completed = start_index
    processed_since_commit = 0
    # Build the deferred-task lookup only if a transient failure occurs.
    # Keep the first existing entry for duplicate keys, matching the
    # previous linear-search behavior while avoiding repeated full scans.
    pending_index = None

    finalize_reserve = min(
        PROCESS_FINALIZE_RESERVE_SECONDS,
        max(1, PROCESS_BUDGET_SECONDS // 10),
    )
    soft_budget_seconds = max(
        1,
        PROCESS_BUDGET_SECONDS - finalize_reserve,
    )
    phase_deadline = started_at + soft_budget_seconds
    manages_request_deadline = isinstance(client, MetaAPIClient)

    if manages_request_deadline:
        client.set_request_deadline(phase_deadline)

    try:
        if defer_transient_errors and pending_key:
            _process_deferred_tasks(
                client=client,
                accounts_map=accounts_map,
                state=state,
                pending_key=pending_key,
                phase_name=phase_name,
                phase_deadline=phase_deadline,
            )

        for index in range(start_index, total):
            if time.monotonic() >= phase_deadline:
                LOGGER.warning(
                    "%s reached its soft time budget. "
                    "Checkpoint will be saved at task %s/%s, leaving "
                    "%s seconds for final persistence.",
                    phase_name,
                    index,
                    total,
                    finalize_reserve,
                )
                break

            task = tasks[index]
            account_id = task["account_id"]
            account = accounts_map.get(account_id)

            if account is None:
                if not skip_missing_accounts:
                    raise RuntimeError(
                        f"Account {account_id} is not accessible. "
                        "Stopping sync without advancing checkpoint."
                    )
                LOGGER.warning(
                    "Skipping task for inaccessible/removed account=%s "
                    "level=%s since=%s until=%s; existing stored data is retained.",
                    account_id,
                    task.get("level"),
                    task.get("since"),
                    task.get("until"),
                )
            else:
                try:
                    process_task(
                        client,
                        account,
                        task,
                        audit=(phase_name == "audit"),
                    )
                except MetaAPIRequestBudgetExceeded as exc:
                    LOGGER.warning(
                        "%s paused before the GitHub Actions hard timeout; "
                        "current task remains uncommitted for the next run: "
                        "account=%s level=%s date=%s..%s reason=%s",
                        phase_name,
                        account_id,
                        task.get("level"),
                        task.get("since"),
                        task.get("until"),
                        str(exc)[:300],
                    )
                    break
                except MetaAPIError as exc:
                    if not (
                        defer_transient_errors
                        and pending_key
                        and client._is_transient_meta_error(exc)
                    ):
                        raise

                    pending_index = _upsert_deferred_task(
                        state=state,
                        pending_key=pending_key,
                        task=task,
                        error=exc,
                        pending_index=pending_index,
                    )
                    LOGGER.warning(
                        "%s task deferred for a later retry; its checkpoint "
                        "can advance because the exact task is durably queued: "
                        "account=%s level=%s date=%s..%s not_before=%s error=%s",
                        phase_name,
                        account_id,
                        task.get("level"),
                        task.get("since"),
                        task.get("until"),
                        next(
                            (
                                item.get("not_before")
                                for item in state.get(pending_key, [])
                                if _pending_task_identity(item) == _pending_task_identity(task)
                            ),
                            "unknown",
                        ),
                        str(exc)[:300],
                    )
                except Exception:
                    raise

            completed = index + 1
            state[index_key] = completed

            processed_since_commit += 1

            LOGGER.info(
                "%s progress: %s/%s (%.1f%%)",
                phase_name,
                completed,
                total,
                completed * 100 / total if total else 100,
            )

            if processed_since_commit >= COMMIT_EVERY_TASKS:
                # Persist the exact task checkpoint before committing data. If the
                # process stops between checkpoints, already completed tasks may
                # replay; storage merges are idempotent and retain existing rows.
                save_sync_state(state)
                commit_progress(
                    f"Meta Ads data sync - {phase_name}"
                )
                processed_since_commit = 0
    except Exception:
        # Persist successful work before propagating any task-level failure,
        # including missing-account and storage errors. The failing task's
        # index is not advanced until process_task() returns successfully.
        persist_interrupted_progress(state, phase_name)
        raise
    finally:
        if manages_request_deadline:
            client.clear_request_deadline()

    # Also persist progress when a phase ends or its soft budget is reached.
    save_sync_state(state)

    phase_tasks_complete = completed >= total
    has_deferred_tasks = bool(
        defer_transient_errors
        and pending_key
        and state.get(pending_key)
    )

    # Incremental sync and audit may move their date window forward while
    # retaining failed tasks in the durable retry queue. Initial sync and
    # historical backfill keep the default strict behavior and cannot be
    # marked complete while deferred tasks remain.
    if phase_tasks_complete and has_deferred_tasks:
        if not allow_pending_queue_completion:
            return False

        LOGGER.warning(
            "%s task list completed with %s deferred task(s) still queued; "
            "the date checkpoint can advance and the exact failed tasks "
            "will be retried in a later run.",
            phase_name,
            len(state[pending_key]),
        )

    return phase_tasks_complete


# ============================================================
# INITIAL SYNC
# ============================================================

def run_initial_sync(client, accounts_map, state):
    LOGGER.info("Starting/resuming initial historical sync.")

    since = state.get("initial_sync_since")
    until = state.get("initial_sync_until")

    if not since or not until:
        since, until = initial_date_range()
        state["initial_sync_since"] = since
        state["initial_sync_until"] = until

    previous_ids = state.get(
        "initial_sync_account_ids",
        [],
    )

    account_ids = merge_account_order(
        previous_ids,
        sorted(accounts_map.keys()),
    )

    state["initial_sync_account_ids"] = account_ids

    tasks = build_initial_tasks(
        account_ids,
        since,
        until,
    )

    fingerprint = task_fingerprint(tasks)
    old_fingerprint = state.get(
        "initial_sync_task_fingerprint"
    )

    index = int(
        state.get("initial_sync_task_index", 0)
    )

    if old_fingerprint and old_fingerprint != fingerprint:
        LOGGER.warning(
            "Initial task list changed. "
            "Restarting this phase from task 0. "
            "Existing historical data will be retained."
        )
        index = 0

    if index < 0 or index > len(tasks):
        LOGGER.warning(
            "Invalid initial checkpoint. Restarting this phase."
        )
        index = 0

    state["initial_sync_task_fingerprint"] = fingerprint
    state["initial_sync_total_tasks"] = len(tasks)
    state["initial_sync_task_index"] = index
    state["initial_sync_complete"] = False
    save_sync_state(state)

    started_at = time.monotonic()

    completed = run_tasks(
        client=client,
        accounts_map=accounts_map,
        tasks=tasks,
        start_index=index,
        state=state,
        index_key="initial_sync_task_index",
        phase_name="initial",
        started_at=started_at,
        defer_transient_errors=True,
        pending_key="initial_sync_pending_tasks",
    )

    if completed:
        state["initial_sync_complete"] = True
        state.pop("initial_sync_task_index", None)
        state.pop("initial_sync_total_tasks", None)
        state.pop("initial_sync_task_fingerprint", None)

        # Keep the account snapshot and date range for audit history.
        state["initial_sync_finished_at"] = (
            datetime.now().astimezone().isoformat()
        )

        # Schedule a recent audit on the next workflow run.
        state["audit_pending"] = True

        LOGGER.info("Initial historical sync completed.")

    save_sync_state(state)
    commit_progress("Meta Ads initial sync progress")

    return completed


# ============================================================
# INCREMENTAL SYNC
# ============================================================

def run_incremental_sync(client, accounts_map, state):
    LOGGER.info("Starting/resuming incremental sync.")

    since = state.get("incremental_sync_since")
    until = state.get("incremental_sync_until")

    if not since or not until:
        since, until = incremental_date_range()
        state["incremental_sync_since"] = since
        state["incremental_sync_until"] = until
        state["incremental_sync_account_ids"] = sorted(
            accounts_map.keys()
        )
        state["incremental_sync_task_index"] = 0

    account_ids = state.get(
        "incremental_sync_account_ids",
        sorted(accounts_map.keys()),
    )

    # Add accounts discovered since the checkpoint was created.
    account_ids = merge_account_order(
        account_ids,
        sorted(accounts_map.keys()),
    )

    state["incremental_sync_account_ids"] = account_ids

    tasks = build_account_tasks(
        account_ids,
        since,
        until,
    )

    fingerprint = task_fingerprint(tasks)
    old_fingerprint = state.get(
        "incremental_sync_task_fingerprint"
    )

    index = int(
        state.get("incremental_sync_task_index", 0)
    )

    if old_fingerprint and old_fingerprint != fingerprint:
        LOGGER.warning(
            "Incremental task list changed. Restarting this "
            "incremental phase; data updates are merged by record key."
        )
        index = 0

    if index < 0 or index > len(tasks):
        index = 0

    state["incremental_sync_task_fingerprint"] = fingerprint
    state["incremental_sync_total_tasks"] = len(tasks)
    state["incremental_sync_task_index"] = index
    save_sync_state(state)

    started_at = time.monotonic()

    completed = run_tasks(
        client=client,
        accounts_map=accounts_map,
        tasks=tasks,
        start_index=index,
        state=state,
        index_key="incremental_sync_task_index",
        phase_name="incremental",
        started_at=started_at,
        defer_transient_errors=True,
        pending_key="incremental_sync_pending_tasks",
        allow_pending_queue_completion=True,
    )

    if completed:
        state.pop("incremental_sync_since", None)
        state.pop("incremental_sync_until", None)
        state.pop("incremental_sync_account_ids", None)
        state.pop("incremental_sync_task_index", None)
        state.pop("incremental_sync_total_tasks", None)
        state.pop("incremental_sync_task_fingerprint", None)

        state["last_incremental_sync"] = (
            datetime.now().astimezone().isoformat()
        )

        LOGGER.info("Incremental sync completed.")

    save_sync_state(state)
    commit_progress("Meta Ads incremental sync")

    return completed


# ============================================================
# RECENT DATA AUDIT
# ============================================================

def run_recent_audit(client, accounts_map, state):
    LOGGER.info("Starting/resuming recent data audit.")

    since = state.get("audit_since")
    until = state.get("audit_until")

    if not since or not until:
        end = today_local()
        start = end - timedelta(
            days=AUDIT_LOOKBACK_DAYS - 1
        )

        since = start.isoformat()
        until = end.isoformat()

        state["audit_since"] = since
        state["audit_until"] = until
        state["audit_account_ids"] = sorted(
            accounts_map.keys()
        )
        state["audit_task_index"] = 0

    account_ids = state.get(
        "audit_account_ids",
        sorted(accounts_map.keys()),
    )

    account_ids = merge_account_order(
        account_ids,
        sorted(accounts_map.keys()),
    )

    state["audit_account_ids"] = account_ids

    tasks = build_account_tasks(
        account_ids,
        since,
        until,
    )

    fingerprint = task_fingerprint(tasks)
    old_fingerprint = state.get(
        "audit_task_fingerprint"
    )

    index = int(
        state.get("audit_task_index", 0)
    )

    if old_fingerprint and old_fingerprint != fingerprint:
        LOGGER.warning(
            "Audit task list changed. Restarting audit phase."
        )
        index = 0

    if index < 0 or index > len(tasks):
        index = 0

    state["audit_task_fingerprint"] = fingerprint
    state["audit_total_tasks"] = len(tasks)
    state["audit_task_index"] = index
    save_sync_state(state)

    started_at = time.monotonic()

    completed = run_tasks(
        client=client,
        accounts_map=accounts_map,
        tasks=tasks,
        start_index=index,
        state=state,
        index_key="audit_task_index",
        phase_name="audit",
        started_at=started_at,
        defer_transient_errors=True,
        pending_key="audit_pending_tasks",
        allow_pending_queue_completion=True,
    )

    if completed:
        state.pop("audit_since", None)
        state.pop("audit_until", None)
        state.pop("audit_account_ids", None)
        state.pop("audit_task_index", None)
        state.pop("audit_total_tasks", None)
        state.pop("audit_task_fingerprint", None)

        state["audit_pending"] = False
        state["last_audit"] = (
            datetime.now().astimezone().isoformat()
        )

        LOGGER.info("Recent data audit completed.")

    save_sync_state(state)
    commit_progress("Meta Ads recent audit")

    return completed


# ============================================================
# MAIN
# ============================================================

def run():
    setup_logging()

    LOGGER.info("========================================")
    LOGGER.info("META ADS DASHBOARD - START SYNC")
    LOGGER.info("========================================")

    if CHUNK_DAYS < 1:
        raise ValueError("INITIAL_SYNC_CHUNK_DAYS must be >= 1")

    if PROCESS_BUDGET_SECONDS < 1:
        raise ValueError("PROCESS_BUDGET_SECONDS must be >= 1")

    if PROCESS_FINALIZE_RESERVE_SECONDS < 0:
        raise ValueError("PROCESS_FINALIZE_RESERVE_SECONDS must be >= 0")

    if PROCESS_FINALIZE_RESERVE_SECONDS >= PROCESS_BUDGET_SECONDS:
        raise ValueError(
            "PROCESS_FINALIZE_RESERVE_SECONDS must be smaller than "
            "PROCESS_BUDGET_SECONDS"
        )

    if COMMIT_EVERY_TASKS < 1:
        raise ValueError("COMMIT_EVERY_TASKS must be >= 1")

    if AUDIT_LOOKBACK_DAYS < 1:
        raise ValueError("AUDIT_LOOKBACK_DAYS must be >= 1")

    validate_config()

    client = MetaAPIClient()

    # Validate token before modifying account or sync data.
    token_info = client.validate_token()

    LOGGER.info(
        "Meta token validated. User ID: %s",
        token_info.get("id", "unknown"),
    )

    accounts = client.get_ad_accounts()

    if not accounts:
        raise RuntimeError(
            "Meta API returned no accessible ad accounts. "
            "Existing account and historical data files were not cleared."
        )

    accounts_map = get_account_map(accounts)

    LOGGER.info(
        "Accessible ad accounts discovered: %s",
        len(accounts_map),
    )

    # Save/merge accounts without deleting historical account records.
    save_accounts(list(accounts_map.values()))

    # Remove data outside the configured retention window.
    pruned = prune_expired_data()

    if pruned:
        LOGGER.info("Expired historical data pruned: %s", pruned)

    
    state = load_sync_state()
    
    # ========================================================
    # MIGRATE LEGACY CHECKPOINT KEYS
    # Preserve existing progress; never reset the checkpoint.
    # ========================================================
    
    legacy_key_map = {
        "incremental_since": "incremental_sync_since",
        "incremental_until": "incremental_sync_until",
        "incremental_account_ids": "incremental_sync_account_ids",
        "incremental_task_index": "incremental_sync_task_index",
        "incremental_tasks_total": "incremental_sync_total_tasks",
    }
    
    checkpoint_migrated = False
    
    for old_key, new_key in legacy_key_map.items():
        if old_key in state:
            if new_key not in state:
                state[new_key] = state[old_key]
                checkpoint_migrated = True

        # Xóa khóa cũ sau khi đã chuyển hoặc khi khóa mới
        # đã tồn tại, tránh khôi phục checkpoint cũ ở lần sau.
        state.pop(old_key, None)
        checkpoint_migrated = True
    
    # Migrate the old initial-sync completion flag.
    if (
        "initial_sync_complete" not in state
        and "initial_sync_completed" in state
    ):
        state["initial_sync_complete"] = bool(
            state["initial_sync_completed"]
        )
        checkpoint_migrated = True
    
    if checkpoint_migrated:
        LOGGER.info(
            "Legacy checkpoint keys migrated. "
            "Existing task progress has been preserved."
        )
        save_sync_state(state)


    # Support older state files that used a different completion key.
    if "initial_sync_complete" in state:
        initial_complete = bool(
            state["initial_sync_complete"]
        )
    else:
        initial_complete = bool(
            state.get("initial_sync_completed")
            or state.get("initial_completed")
        )

    if not initial_complete:
        LOGGER.info("Initial sync is not complete.")
        run_initial_sync(
            client,
            accounts_map,
            state,
        )

    elif state.get("audit_since") or state.get("audit_pending"):
        # Do not select the audit phase solely because its deferred retry
        # queue is non-empty. Doing so would replay an ineligible task and
        # starve incremental sync on every scheduled workflow run.
        LOGGER.info("A recent audit is pending.")
        run_recent_audit(
            client,
            accounts_map,
            state,
        )

    else:
        if (
            state.get("incremental_sync_since")
            or state.get("incremental_sync_pending_tasks")
        ):
            LOGGER.info("Resuming incremental sync with retained retry tasks.")
        else:
            LOGGER.info("Starting normal incremental sync.")

        completed = run_incremental_sync(
            client,
            accounts_map,
            state,
        )

        if completed:
            # Schedule audit after every completed incremental window,
            # including runs that resumed from a deferred-task-only state.
            state["audit_pending"] = True
            save_sync_state(state)

    # Final attempt to persist data and checkpoint.
    commit_progress("Meta Ads sync final checkpoint")

    stats = get_storage_stats()

    LOGGER.info("========================================")
    LOGGER.info("META ADS DASHBOARD - SYNC FINISHED")
    LOGGER.info("Accounts: %s", len(accounts_map))
    LOGGER.info("Storage stats: %s", stats)
    LOGGER.info("========================================")


if __name__ == "__main__":
    run()
