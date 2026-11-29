
import logging
import os
import subprocess
import sys
import time

from datetime import date, timedelta, datetime, timezone

from config import (
    AD_LEVELS,
    INITIAL_SYNC_DAYS,
    incremental_date_range,
    initial_date_range,
    today_local,
    validate_config,
)

from meta_api import MetaAPIClient
from processor import normalize_insights

from storage import (
    load_sync_state,
    save_sync_state,
    save_accounts,
    update_ads,
    upsert_audit_ads,
    prune_expired_data,
    get_storage_stats,
)


# =====================================
# CONFIG
# =====================================

PROCESS_BUDGET_SECONDS = int(
    os.getenv("PROCESS_BUDGET_SECONDS", "240")
)

CHUNK_DAYS = int(
    os.getenv("INITIAL_SYNC_CHUNK_DAYS", "7")
)

COMMIT_EVERY_TASKS = int(
    os.getenv("COMMIT_EVERY_TASKS", "50")
)

AUDIT_LOOKBACK_DAYS = int(
    os.getenv("AUDIT_LOOKBACK_DAYS", "5")
)


if PROCESS_BUDGET_SECONDS < 1:
    raise ValueError(
        "PROCESS_BUDGET_SECONDS phải lớn hơn 0."
    )

if CHUNK_DAYS < 1:
    raise ValueError(
        "INITIAL_SYNC_CHUNK_DAYS phải lớn hơn 0."
    )

if COMMIT_EVERY_TASKS < 1:
    raise ValueError(
        "COMMIT_EVERY_TASKS phải lớn hơn 0."
    )

if AUDIT_LOOKBACK_DAYS < 1:
    raise ValueError(
        "AUDIT_LOOKBACK_DAYS phải lớn hơn 0."
    )


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)

logger = logging.getLogger(__name__)


# =====================================
# GITHUB PERIODIC COMMIT
# =====================================

def commit_progress():
    """
    Commit và push dữ liệu JSON lên GitHub.

    Chỉ thực hiện khi chạy trong GitHub Actions.
    """

    if os.getenv("GITHUB_ACTIONS") != "true":
        logger.info(
            "Không chạy trong GitHub Actions. "
            "Bỏ qua Git commit."
        )
        return

    logger.info(
        "Bắt đầu commit dữ liệu lên GitHub..."
    )

    subprocess.run(
        [
            "git",
            "config",
            "user.name",
            "github-actions[bot]",
        ],
        check=True,
    )

    subprocess.run(
        [
            "git",
            "config",
            "user.email",
            "41898282+github-actions[bot]@users.noreply.github.com",
        ],
        check=True,
    )

    # Chỉ commit dữ liệu trong docs/data.
    subprocess.run(
        [
            "git",
            "add",
            "docs/data/",
        ],
        check=True,
    )

    # Kiểm tra có thay đổi hay không.
    result = subprocess.run(
        [
            "git",
            "diff",
            "--cached",
            "--quiet",
        ],
        check=False,
    )

    if result.returncode == 0:
        logger.info(
            "Không có thay đổi cần commit."
        )
        return

    if result.returncode != 1:
        raise RuntimeError(
            "Không thể kiểm tra thay đổi Git."
        )

    # Tạo commit.
    subprocess.run(
        [
            "git",
            "commit",
            "-m",
            "Periodic Meta Ads data checkpoint",
        ],
        check=True,
    )

    # Đồng bộ với GitHub trước khi push.
    subprocess.run(
        [
            "git",
            "pull",
            "--rebase",
            "origin",
            "main",
        ],
        check=True,
    )

    # Push dữ liệu.
    subprocess.run(
        [
            "git",
            "push",
            "origin",
            "HEAD:main",
        ],
        check=True,
    )

    logger.info(
        "Đã commit và push dữ liệu thành công."
    )


# =====================================
# CHECKPOINT VALIDATION
# =====================================

def validate_checkpoint_account_ids(
    account_ids,
    name,
):
    """
    Kiểm tra danh sách tài khoản trong checkpoint.
    """

    if not isinstance(account_ids, list):
        raise RuntimeError(
            f"Danh sách tài khoản trong checkpoint "
            f"{name} không hợp lệ."
        )

    for account_id in account_ids:

        if (
            not isinstance(account_id, str)
            or not account_id.isascii()
            or not account_id.isdigit()
        ):
            raise RuntimeError(
                f"Account ID trong checkpoint {name} "
                f"không hợp lệ: {account_id}"
            )

    if len(account_ids) != len(set(account_ids)):
        raise RuntimeError(
            f"Checkpoint {name} chứa Account ID bị trùng."
        )


def validate_checkpoint_task_index(
    task_index,
    total_tasks,
    name,
):
    """
    Kiểm tra vị trí tác vụ trong checkpoint.
    """

    if task_index < 0 or task_index > total_tasks:
        raise RuntimeError(
            f"Checkpoint {name} không hợp lệ."
        )


def validate_checkpoint_total(
    state,
    key,
    total_tasks,
    name,
):
    """
    Kiểm tra tổng số tác vụ đã lưu có thay đổi hay không.
    """

    saved_total = state.get(key)

    if saved_total is None:
        return

    try:
        saved_total = int(saved_total)

    except (TypeError, ValueError):
        raise RuntimeError(
            f"Tổng số tác vụ trong checkpoint {name} "
            f"không hợp lệ."
        )

    if saved_total != total_tasks:
        raise RuntimeError(
            f"Số lượng tác vụ {name} đã thay đổi. "
            f"Checkpoint cũ={saved_total}, "
            f"hiện tại={total_tasks}. "
            f"Không tự động tiếp tục để tránh sai tiến độ."
        )


# =====================================
# DATE HELPERS
# =====================================

def build_date_chunks(
    since,
    until,
    chunk_days=7,
):
    """
    Chia khoảng thời gian thành các đoạn ngày liên tiếp.
    """

    start = date.fromisoformat(since)
    end = date.fromisoformat(until)

    if chunk_days < 1:
        raise ValueError(
            "chunk_days phải lớn hơn 0."
        )

    if start > end:
        raise ValueError(
            "Ngày bắt đầu không được lớn hơn ngày kết thúc."
        )

    chunks = []

    current = start

    while current <= end:

        chunk_end = min(
            current + timedelta(days=chunk_days - 1),
            end,
        )

        chunks.append(
            (
                current.isoformat(),
                chunk_end.isoformat(),
            )
        )

        current = chunk_end + timedelta(days=1)

    return chunks


def get_account_map(accounts):
    """
    Tạo dictionary để tra cứu tài khoản nhanh.
    """

    return {
        str(account["account_id"]): account
        for account in accounts
    }


# =====================================
# PROCESS ONE TASK
# =====================================

def process_task(
    client,
    account,
    level,
    since,
    until,
):
    """
    Lấy dữ liệu Meta, chuẩn hóa và lưu JSON.
    """

    account_id = account["account_id"]

    logger.info(
        "Đang lấy dữ liệu: account=%s | level=%s | %s đến %s",
        account_id,
        level,
        since,
        until,
    )

    raw_rows = client.get_insights(
        account_id=account_id,
        level=level,
        since=since,
        until=until,
    )

    normalized_rows = normalize_insights(
        rows=raw_rows,
        account=account,
        level=level,
    )

    updated_at = update_ads(
        account=account,
        new_rows=normalized_rows,
        since=since,
        until=until,
        level=level,
    )

    logger.info(
        "Đã lưu: account=%s | level=%s | %s bản ghi",
        account_id,
        level,
        len(normalized_rows),
    )

    return len(normalized_rows), updated_at


# =====================================
# INITIAL SYNC
# =====================================

def run_initial_sync(
    client,
    accounts,
    state,
    start_time,
):
    """
    Đồng bộ dữ liệu lịch sử.

    - Chia nhỏ theo từng khoảng ngày.
    - Lưu checkpoint sau mỗi tác vụ.
    - Tạm dừng an toàn khi hết thời gian.
    - Không xóa dữ liệu cũ nếu tài khoản biến mất.
    """

    account_map = get_account_map(accounts)

    # Khởi tạo tiến độ lần đầu.
    if "initial_sync_account_ids" not in state:

        since, until = initial_date_range()

        account_ids = sorted(
            account_map.keys()
        )

        state["initial_sync_since"] = since
        state["initial_sync_until"] = until

        state["initial_sync_account_ids"] = account_ids
        state["initial_sync_task_index"] = 0

        state["initial_sync_completed"] = False

        save_sync_state(state)

        logger.info(
            "Bắt đầu tạo tiến độ đồng bộ lịch sử."
        )

    since = state["initial_sync_since"]
    until = state["initial_sync_until"]

    account_ids = state["initial_sync_account_ids"]

    validate_checkpoint_account_ids(
        account_ids,
        "đồng bộ lịch sử",
    )

    chunks = build_date_chunks(
        since,
        until,
        CHUNK_DAYS,
    )

    tasks = []

    # Giữ cố định thứ tự tác vụ trong chu kỳ.
    for account_id in account_ids:

        for level in AD_LEVELS:

            for chunk_since, chunk_until in chunks:

                tasks.append(
                    (
                        account_id,
                        level,
                        chunk_since,
                        chunk_until,
                    )
                )

    total_tasks = len(tasks)

    validate_checkpoint_total(
        state,
        "initial_sync_tasks_total",
        total_tasks,
        "đồng bộ lịch sử",
    )

    task_index = int(
        state.get("initial_sync_task_index", 0)
    )

    validate_checkpoint_task_index(
        task_index,
        total_tasks,
        "đồng bộ lịch sử",
    )

    logger.info(
        "Tiến độ lịch sử: %s/%s tác vụ.",
        task_index,
        total_tasks,
    )

    total_rows = 0
    completed_since_commit = 0

    while task_index < total_tasks:

        elapsed = time.monotonic() - start_time

        if elapsed >= PROCESS_BUDGET_SECONDS:
            break

        (
            account_id,
            level,
            task_since,
            task_until,
        ) = tasks[task_index]

        account = account_map.get(account_id)

        # Tài khoản không còn trong Token.
        if account is None:

            logger.warning(
                "Bỏ qua đồng bộ lịch sử: account=%s "
                "không còn trong Token. Giữ nguyên dữ liệu cũ.",
                account_id,
            )

            task_index += 1

            state["initial_sync_task_index"] = task_index
            state["initial_sync_tasks_total"] = total_tasks

            save_sync_state(state)

            continue

        rows_count, updated_at = process_task(
            client=client,
            account=account,
            level=level,
            since=task_since,
            until=task_until,
        )

        total_rows += rows_count

        # Chỉ tăng tiến độ sau khi dữ liệu đã lưu thành công.
        task_index += 1

        state["initial_sync_task_index"] = task_index
        state["initial_sync_tasks_total"] = total_tasks

        state["last_successful_sync"] = updated_at

        save_sync_state(state)

        completed_since_commit += 1

        logger.info(
            "Lịch sử: %s/%s tác vụ hoàn thành.",
            task_index,
            total_tasks,
        )

        # Commit định kỳ.
        if completed_since_commit >= COMMIT_EVERY_TASKS:

            commit_progress()

            completed_since_commit = 0

    # Hoàn thành toàn bộ đồng bộ lịch sử.
    if task_index >= total_tasks:

        state["initial_sync_completed"] = True

        state["last_successful_sync"] = (
            datetime.now(timezone.utc).isoformat()
        )

        state.pop("initial_sync_account_ids", None)
        state.pop("initial_sync_task_index", None)
        state.pop("initial_sync_tasks_total", None)

        state.pop("initial_sync_since", None)
        state.pop("initial_sync_until", None)

        save_sync_state(state)

        logger.info(
            "ĐÃ HOÀN THÀNH ĐỒNG BỘ LỊCH SỬ %s NGÀY.",
            INITIAL_SYNC_DAYS,
        )

    else:

        logger.info(
            "Tạm dừng an toàn. Đã hoàn thành %s/%s tác vụ. "
            "Lần chạy tiếp theo sẽ tiếp tục từ vị trí này.",
            task_index,
            total_tasks,
        )

    # Commit phần còn lại.
    commit_progress()

    return total_rows


# =====================================
# INCREMENTAL SYNC
# =====================================

def run_incremental_sync(
    client,
    accounts,
    state,
    start_time,
):
    """
    Đồng bộ dữ liệu định kỳ.

    - Sử dụng khoảng ngày do config.py xác định.
    - Snapshot danh sách tài khoản đầu chu kỳ.
    - Lưu checkpoint sau từng tác vụ.
    - Tiếp tục đúng vị trí nếu lần chạy trước bị dừng.
    """

    account_map = get_account_map(accounts)

    # Khởi tạo chu kỳ mới nếu chưa có checkpoint.
    if "incremental_account_ids" not in state:

        since, until = incremental_date_range()

        state["incremental_since"] = since
        state["incremental_until"] = until

        state["incremental_account_ids"] = sorted(
            account_map.keys()
        )

        state["incremental_task_index"] = 0

        save_sync_state(state)

    since = state["incremental_since"]
    until = state["incremental_until"]

    account_ids = state["incremental_account_ids"]

    validate_checkpoint_account_ids(
        account_ids,
        "đồng bộ định kỳ",
    )

    tasks = [
        (account_id, level)
        for account_id in account_ids
        for level in AD_LEVELS
    ]

    total_tasks = len(tasks)

    validate_checkpoint_total(
        state,
        "incremental_tasks_total",
        total_tasks,
        "đồng bộ định kỳ",
    )

    task_index = int(
        state.get("incremental_task_index", 0)
    )

    validate_checkpoint_task_index(
        task_index,
        total_tasks,
        "đồng bộ định kỳ",
    )

    logger.info(
        "Đồng bộ định kỳ: %s đến %s",
        since,
        until,
    )

    logger.info(
        "Tiến độ định kỳ: %s/%s tác vụ.",
        task_index,
        total_tasks,
    )

    total_rows = 0
    completed_since_commit = 0

    while task_index < total_tasks:

        elapsed = time.monotonic() - start_time

        if elapsed >= PROCESS_BUDGET_SECONDS:
            break

        account_id, level = tasks[task_index]

        account = account_map.get(account_id)

        # Tài khoản không còn trong Token.
        if account is None:

            logger.warning(
                "Bỏ qua đồng bộ định kỳ: account=%s "
                "không còn trong Token. Giữ nguyên dữ liệu cũ.",
                account_id,
            )

            task_index += 1

            state["incremental_task_index"] = task_index
            state["incremental_tasks_total"] = total_tasks

            save_sync_state(state)

            continue

        rows_count, updated_at = process_task(
            client=client,
            account=account,
            level=level,
            since=since,
            until=until,
        )

        total_rows += rows_count

        task_index += 1

        state["incremental_task_index"] = task_index
        state["incremental_tasks_total"] = total_tasks

        state["last_successful_sync"] = updated_at

        save_sync_state(state)

        completed_since_commit += 1

        logger.info(
            "Đồng bộ định kỳ: %s/%s tác vụ hoàn thành.",
            task_index,
            total_tasks,
        )

        if completed_since_commit >= COMMIT_EVERY_TASKS:

            commit_progress()

            completed_since_commit = 0

    # Hoàn thành chu kỳ định kỳ.
    if task_index >= total_tasks:

        state["last_successful_sync"] = (
            datetime.now(timezone.utc).isoformat()
        )

        state["last_sync_since"] = since
        state["last_sync_until"] = until

        state.pop("incremental_account_ids", None)
        state.pop("incremental_task_index", None)
        state.pop("incremental_tasks_total", None)

        state.pop("incremental_since", None)
        state.pop("incremental_until", None)

        save_sync_state(state)

        logger.info(
            "ĐÃ HOÀN THÀNH ĐỒNG BỘ ĐỊNH KỲ."
        )

    else:

        logger.info(
            "Đồng bộ định kỳ tạm dừng: %s/%s tác vụ. "
            "Lần chạy sau sẽ tiếp tục.",
            task_index,
            total_tasks,
        )

    commit_progress()

    return total_rows


# =====================================
# RECENT DATA AUDIT
# =====================================

def run_recent_audit(
    client,
    accounts,
    state,
    start_time,
):
    """
    Kiểm tra và cập nhật lại dữ liệu gần nhất.

    Audit không xóa các bản ghi cũ chỉ vì Meta
    không trả về chúng trong lần truy vấn hiện tại.
    """

    account_map = get_account_map(accounts)

    # Khởi tạo audit nếu chưa có checkpoint.
    if "audit_account_ids" not in state:

        until = today_local()

        since = until - timedelta(
            days=AUDIT_LOOKBACK_DAYS - 1
        )

        state["audit_since"] = since.isoformat()
        state["audit_until"] = until.isoformat()

        state["audit_account_ids"] = sorted(
            account_map.keys()
        )

        state["audit_task_index"] = 0

        state["audit_tasks_total"] = (
            len(account_map) * len(AD_LEVELS)
        )

        save_sync_state(state)

        logger.info(
            "Bắt đầu audit %s ngày gần nhất: %s đến %s",
            AUDIT_LOOKBACK_DAYS,
            state["audit_since"],
            state["audit_until"],
        )

    since = state["audit_since"]
    until = state["audit_until"]

    account_ids = state["audit_account_ids"]

    validate_checkpoint_account_ids(
        account_ids,
        "audit",
    )

    tasks = [
        (account_id, level)
        for account_id in account_ids
        for level in AD_LEVELS
    ]

    total_tasks = len(tasks)

    validate_checkpoint_total(
        state,
        "audit_tasks_total",
        total_tasks,
        "audit",
    )

    task_index = int(
        state.get("audit_task_index", 0)
    )

    validate_checkpoint_task_index(
        task_index,
        total_tasks,
        "audit",
    )

    logger.info(
        "Tiến độ audit: %s/%s",
        task_index,
        total_tasks,
    )

    total_stats = {
        "checked": 0,
        "unchanged": 0,
        "updated": 0,
        "added": 0,
        "files_changed": 0,
    }

    completed_since_commit = 0

    while task_index < total_tasks:

        elapsed = time.monotonic() - start_time

        if elapsed >= PROCESS_BUDGET_SECONDS:
            break

        account_id, level = tasks[task_index]

        account = account_map.get(account_id)

        # Tài khoản không còn trong Token.
        if account is None:

            logger.warning(
                "Bỏ qua audit: account=%s | level=%s "
                "không còn trong Token. Giữ nguyên dữ liệu cũ.",
                account_id,
                level,
            )

            task_index += 1

            state["audit_task_index"] = task_index

            save_sync_state(state)

            continue

        logger.info(
            "Đang audit: account=%s | level=%s | %s đến %s",
            account_id,
            level,
            since,
            until,
        )

        # Lấy dữ liệu mới từ Meta.
        raw_rows = client.get_insights(
            account_id=account_id,
            level=level,
            since=since,
            until=until,
        )

        normalized_rows = normalize_insights(
            rows=raw_rows,
            account=account,
            level=level,
        )

        # Đối chiếu và cập nhật JSON.
        stats = upsert_audit_ads(
            account=account,
            new_rows=normalized_rows,
            since=since,
            until=until,
            level=level,
        )

        for key in total_stats:

            total_stats[key] += stats[key]

        # Chỉ tăng tiến độ sau khi API và storage thành công.
        task_index += 1

        state["audit_task_index"] = task_index

        save_sync_state(state)

        completed_since_commit += 1

        logger.info(
            "Audit %s/%s | checked=%s | unchanged=%s | "
            "updated=%s | added=%s | files_changed=%s",
            task_index,
            total_tasks,
            stats["checked"],
            stats["unchanged"],
            stats["updated"],
            stats["added"],
            stats["files_changed"],
        )

        if completed_since_commit >= COMMIT_EVERY_TASKS:

            commit_progress()

            completed_since_commit = 0

    # Hoàn thành toàn bộ audit.
    if task_index >= total_tasks:

        state["last_audit_since"] = since
        state["last_audit_until"] = until

        state["last_audit_completed_at"] = (
            datetime.now(timezone.utc).isoformat()
        )

        state.pop("audit_account_ids", None)
        state.pop("audit_task_index", None)
        state.pop("audit_tasks_total", None)

        state.pop("audit_since", None)
        state.pop("audit_until", None)

        save_sync_state(state)

        logger.info(
            "ĐÃ HOÀN THÀNH AUDIT %s NGÀY.",
            AUDIT_LOOKBACK_DAYS,
        )

    else:

        logger.info(
            "Audit tạm dừng: %s/%s tác vụ. "
            "Lần chạy sau tiếp tục từ checkpoint.",
            task_index,
            total_tasks,
        )

    commit_progress()

    logger.info(
        "AUDIT SUMMARY | checked=%s | unchanged=%s | "
        "updated=%s | added=%s | files_changed=%s",
        total_stats["checked"],
        total_stats["unchanged"],
        total_stats["updated"],
        total_stats["added"],
        total_stats["files_changed"],
    )

    return total_stats


# =====================================
# MAIN
# =====================================

def run():

    start_time = time.monotonic()

    logger.info("====================================")
    logger.info("META ADS DASHBOARD - START SYNC")
    logger.info("====================================")

    logger.info(
        "Commit checkpoint: mỗi %s tác vụ.",
        COMMIT_EVERY_TASKS,
    )

    # Kiểm tra cấu hình.
    validate_config()

    # Khởi tạo Meta API.
    client = MetaAPIClient()

    # Kiểm tra Token.
    profile = client.validate_token()

    logger.info(
        "Token hợp lệ. Người dùng/API identity: %s",
        profile.get(
            "name",
            profile.get("id", "Unknown"),
        ),
    )

    # Lấy toàn bộ tài khoản từ Token.
    # Hàm get_ad_accounts phải hoàn thành toàn bộ phân trang.
    accounts = client.get_ad_accounts()

    if not accounts:

        raise RuntimeError(
            "Token không tìm thấy tài khoản quảng cáo nào. "
            "Không cập nhật danh sách tài khoản."
        )

    logger.info(
        "Tìm thấy %s tài khoản quảng cáo.",
        len(accounts),
    )

    # Chỉ cập nhật danh sách sau khi API trả về thành công.
    save_accounts(accounts)

    # Dọn dữ liệu quá thời hạn lưu trữ.
    prune_expired_data()

    # Đọc checkpoint.
    state = load_sync_state()

    initial_completed = state.get(
        "initial_sync_completed",
        False,
    )

    total_rows = 0

    try:

        # ---------------------------------
        # INITIAL SYNC
        # ---------------------------------

        if not initial_completed:

            total_rows = run_initial_sync(
                client=client,
                accounts=accounts,
                state=state,
                start_time=start_time,
            )

        # ---------------------------------
        # RESUME AUDIT
        # ---------------------------------

        elif "audit_account_ids" in state:

            logger.info(
                "Phát hiện audit chưa hoàn tất. "
                "Tiếp tục từ checkpoint."
            )

            run_recent_audit(
                client=client,
                accounts=accounts,
                state=state,
                start_time=start_time,
            )

        # ---------------------------------
        # INCREMENTAL SYNC
        # ---------------------------------

        else:

            total_rows = run_incremental_sync(
                client=client,
                accounts=accounts,
                state=state,
                start_time=start_time,
            )

            # Chỉ audit sau khi incremental hoàn tất.
            if "incremental_account_ids" not in state:

                logger.info(
                    "Đồng bộ định kỳ hoàn tất. "
                    "Bắt đầu kiểm tra dữ liệu gần nhất."
                )

                run_recent_audit(
                    client=client,
                    accounts=accounts,
                    state=state,
                    start_time=start_time,
                )

            else:

                logger.info(
                    "Đồng bộ định kỳ chưa hoàn tất. "
                    "Chưa bắt đầu audit."
                )

    finally:

        # Bảo vệ dữ liệu đã xử lý nếu tác vụ gặp lỗi.
        commit_progress()

    # ---------------------------------
    # STORAGE STATISTICS
    # ---------------------------------

    stats = get_storage_stats()

    logger.info("====================================")
    logger.info("SYNC RUN FINISHED")
    logger.info("Accounts available: %s", len(accounts))

    logger.info(
        "Rows processed this run: %s",
        total_rows,
    )

    logger.info(
        "Total stored rows: %s",
        stats["rows"],
    )

    logger.info(
        "Total JSON files: %s",
        stats["files"],
    )

    logger.info(
        "Total storage size: %.2f MB",
        stats["bytes"] / (1024 * 1024),
    )

    logger.info(
        "Initial sync completed: %s",
        state.get("initial_sync_completed", False),
    )

    logger.info(
        "Audit completed: %s",
        "audit_account_ids" not in state,
    )

    logger.info("====================================")


# =====================================
# ENTRY POINT
# =====================================

if __name__ == "__main__":

    try:

        run()

    except Exception:

        logger.exception(
            "META ADS SYNC FAILED"
        )

        sys.exit(1)
