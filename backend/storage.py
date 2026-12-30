
import copy
import json
import logging
import os
import re
import shutil
import tempfile

from datetime import date, datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from config import (
    ADS_DATA_DIR,
    ACCOUNTS_DATA_FILE,
    RETENTION_DAYS,
    SYNC_STATE_FILE,
    retention_cutoff,
)

from processor import make_record_key


logger = logging.getLogger(__name__)


# =====================================
# CONSTANTS
# =====================================

ACCOUNT_ID_PATTERN = re.compile(r"^\d+$")
MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
STREAM_MONTH_FILE_THRESHOLD_BYTES = 2 * 1024 * 1024

VALID_LEVELS = {
    "campaign",
    "adset",
    "ad",
}


# =====================================
# DATE HELPERS
# =====================================

def _parse_date(value: Any) -> date:

    if isinstance(value, date) and not isinstance(value, datetime):
        return value

    if not isinstance(value, str):
        raise ValueError(f"Invalid date: {value!r}")

    try:
        return date.fromisoformat(value)

    except ValueError as exc:
        raise ValueError(
            f"Invalid ISO date: {value!r}"
        ) from exc


def _month_string(value: date) -> str:
    return value.strftime("%Y-%m")


def _month_range(
    since: str,
    until: str,
) -> List[str]:
    """
    Trả về danh sách tháng nằm trong khoảng ngày.
    """

    start = _parse_date(since)
    end = _parse_date(until)

    if start > end:
        raise ValueError("since must not be after until")

    months = []

    current_year = start.year
    current_month = start.month

    while True:

        months.append(
            f"{current_year:04d}-{current_month:02d}"
        )

        if (
            current_year == end.year
            and current_month == end.month
        ):
            break

        current_month += 1

        if current_month > 12:
            current_month = 1
            current_year += 1

    return months


def _date_in_range(
    value: Any,
    since: date,
    until: date,
) -> bool:

    try:
        parsed = _parse_date(value)

    except ValueError:
        return False

    return since <= parsed <= until


# =====================================
# JSON HELPERS
# =====================================

def _read_json(
    path: str,
    default: Any = None,
) -> Any:
    """
    Đọc JSON.

    File không tồn tại: trả default.
    File tồn tại nhưng lỗi: báo lỗi, không âm thầm
    coi dữ liệu cũ là rỗng.
    """

    if not os.path.exists(path):
        return copy.deepcopy(default)

    try:
        with open(
            path,
            "r",
            encoding="utf-8",
        ) as file:
            return json.load(file)

    except json.JSONDecodeError as exc:
        raise RuntimeError(
            f"Corrupted JSON file: {path}"
        ) from exc

    except OSError as exc:
        raise RuntimeError(
            f"Cannot read JSON file: {path}"
        ) from exc


def _json_bytes(data: Any) -> bytes:

    content = json.dumps(
        data,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )

    return content.encode("utf-8")


def _write_temp_json(
    path: str,
    data: Any,
) -> str:
    """
    Serialize JSON directly to the temporary file.

    Avoids holding both a full JSON string and its UTF-8 byte copy
    in memory for large monthly Insights payloads.
    """

    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)

    fd, temp_path = tempfile.mkstemp(
        prefix=".tmp_",
        suffix=".json",
        dir=directory,
    )

    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as file:
            json.dump(
                data,
                file,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            )
            file.flush()
            os.fsync(file.fileno())

        return temp_path

    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def _atomic_write_json(
    path: str,
    data: Any,
) -> None:
    """
    Ghi JSON bằng file tạm và thay thế nguyên tử.
    """

    temp_path = _write_temp_json(
        path,
        data,
    )

    try:

        os.replace(
            temp_path,
            path,
        )

    except Exception:

        try:
            os.unlink(temp_path)
        except OSError:
            pass

        raise


def _copy_temp_file(source_path: str, target_path: str) -> str:
    """
    Sao lưu file theo luồng vào cùng thư mục, không nạp toàn bộ
    nội dung file cũ vào RAM.
    """

    directory = os.path.dirname(target_path)
    os.makedirs(directory, exist_ok=True)

    fd, backup_path = tempfile.mkstemp(
        prefix=".bak_",
        suffix=".json",
        dir=directory,
    )

    try:
        with open(source_path, "rb") as source:
            with os.fdopen(fd, "wb") as backup:
                shutil.copyfileobj(source, backup, length=1024 * 1024)
                backup.flush()
                os.fsync(backup.fileno())

        return backup_path

    except Exception:
        try:
            os.unlink(backup_path)
        except OSError:
            pass
        raise


def _cleanup_staged_writes(staged: List[Dict[str, Any]]) -> None:
    """Remove staged JSON and rollback files, retaining backups after failed rollback."""
    for item in staged:
        for temp_path in (item.get("temp"), item.get("backup")):
            if (
                not temp_path
                or item.get("keep_backup")
                and temp_path == item.get("backup")
            ):
                continue
            if os.path.exists(temp_path):
                try:
                    os.unlink(temp_path)
                except OSError:
                    logger.warning("Cannot remove temporary file: %s", temp_path)


def _atomic_replace_many(staged: List[Dict[str, Any]]) -> None:
    """Atomically replace a staged file set, rolling back earlier replacements on failure."""
    if not staged:
        return

    replaced = []
    try:
        # Create every rollback copy before replacing the first destination.
        # A single os.replace is atomic by itself and needs no backup copy.
        if len(staged) > 1:
            for item in staged:
                path = item["path"]
                item["existed"] = os.path.exists(path)
                item["backup"] = None
                item["keep_backup"] = False
                if item["existed"]:
                    item["backup"] = _copy_temp_file(path, path)

        for item in staged:
            os.replace(item["temp"], item["path"])
            replaced.append(item)

    except Exception:
        logger.exception("Multi-file write failed. Attempting rollback.")
        for item in reversed(replaced):
            path = item["path"]
            try:
                if item.get("existed"):
                    os.replace(item["backup"], path)
                    item["backup"] = None
                elif os.path.exists(path):
                    os.unlink(path)
            except Exception:
                item["keep_backup"] = True
                logger.exception(
                    "Rollback failed for %s; backup retained at %s",
                    path,
                    item.get("backup"),
                )
        raise
    finally:
        _cleanup_staged_writes(staged)


def _atomic_write_many(items: List[Tuple[str, Any]]) -> None:
    """Serialize a set of payloads, then atomically replace them as one batch."""
    # A single os.replace is already atomic and does not need a rollback copy.
    if len(items) == 1:
        path, data = items[0]
        _atomic_write_json(path, data)
        return

    staged = []
    try:
        for path, data in items:
            temp_path = _write_temp_json(path, data)
            staged.append({
                "path": path,
                "temp": temp_path,
                "existed": False,
                "backup": None,
                "keep_backup": False,
            })
    except Exception:
        _cleanup_staged_writes(staged)
        raise

    _atomic_replace_many(staged)

# =====================================
# PATH VALIDATION
# =====================================

def _normalize_account_id(
    account_id: Any,
) -> str:

    if account_id is None:
        raise ValueError("Missing account_id")

    value = str(account_id).strip()

    if value.startswith("act_"):
        value = value[4:]

    if not ACCOUNT_ID_PATTERN.fullmatch(value):
        raise ValueError(
            f"Invalid account_id: {value!r}"
        )

    return value


def _account_month_file(
    account_id: str,
    month: str,
) -> str:
    """
    Tạo đường dẫn dữ liệu theo tài khoản và tháng.
    """

    account_id = _normalize_account_id(account_id)

    if not isinstance(month, str) or not MONTH_PATTERN.fullmatch(month):
        raise ValueError(
            f"Invalid month: {month!r}"
        )

    return os.path.join(
        ADS_DATA_DIR,
        account_id,
        f"{month}.json",
    )


# =====================================
# RECORD MERGE
# =====================================

def _merge_dict(
    old: Dict[str, Any],
    new: Dict[str, Any],
) -> Dict[str, Any]:

    # Fast path for first-time nested merges: preserve the same None-skipping
    # semantics while avoiding an empty deepcopy target and per-field copies.
    if not old:
        return {
            key: copy.deepcopy(value)
            for key, value in new.items()
            if value is not None
        }

    result = copy.deepcopy(old)

    for key, value in new.items():

        if value is None:
            continue

        if (
            isinstance(value, dict)
            and isinstance(result.get(key), dict)
        ):

            result[key] = _merge_dict(
                result[key],
                value,
            )

        else:

            result[key] = copy.deepcopy(value)

    return result


def _merge_dict_in_place(
    old: Dict[str, Any],
    new: Dict[str, Any],
) -> bool:
    """
    Merge into a freshly loaded, locally owned dictionary.

    Matches _merge_dict's None-skipping and empty-dictionary semantics,
    but avoids copying the complete existing nested dictionary.
    Returns whether any stored value changed.
    """

    changed = False

    # Preserve _merge_dict's first-merge fast path exactly: only top-level
    # None values are skipped; nested values are copied as supplied.
    if not old:
        for key, value in new.items():
            if value is None:
                continue
            old[key] = copy.deepcopy(value)
            changed = True
        return changed

    for key, value in new.items():
        if value is None:
            continue

        previous = old.get(key)

        if isinstance(value, dict) and isinstance(previous, dict):
            if _merge_dict_in_place(previous, value):
                changed = True
            continue

        # Most incremental sync rows repeat values already stored. Compare
        # before deepcopy so identical scalars/lists allocate nothing.
        if key in old and value == previous:
            continue

        old[key] = copy.deepcopy(value)
        changed = True

    return changed


def _merge_record_in_place(
    old_row: Dict[str, Any],
    new_row: Dict[str, Any],
) -> bool:
    """
    Merge into an existing row owned by the current monthly-file load.

    The caller may safely mutate old_row because it came from the freshly
    loaded JSON payload and is not shared with the incoming Meta rows.
    Incoming nested values are still deep-copied to preserve isolation.
    Returns whether the record changed.
    """

    changed = False

    for key, value in new_row.items():
        if value is None:
            continue

        previous = old_row.get(key)

        if key == "raw_insights":
            if isinstance(previous, dict) and isinstance(value, dict):
                if _merge_dict_in_place(previous, value):
                    changed = True
            else:
                if key not in old_row or value != previous:
                    old_row[key] = copy.deepcopy(value)
                    changed = True
            continue

        if key == "_collector":
            if key not in old_row or value != previous:
                old_row[key] = copy.deepcopy(value)
                changed = True
            continue

        if isinstance(value, dict) and isinstance(previous, dict):
            if _merge_dict_in_place(previous, value):
                changed = True
            continue

        if key in old_row and value == previous:
            continue

        old_row[key] = copy.deepcopy(value)
        changed = True

    return changed


# =====================================
# MONTH PAYLOAD VALIDATION
# =====================================

def _validate_month_payload(
    payload: Any,
    account_id: str,
    month: str,
) -> List[Dict[str, Any]]:

    if not isinstance(payload, dict):
        raise RuntimeError(
            f"Invalid monthly JSON structure: {account_id}/{month}"
        )

    payload_account = payload.get("account_id")

    if payload_account is not None:

        try:
            payload_account = _normalize_account_id(
                payload_account
            )
        except ValueError as exc:
            raise RuntimeError(
                f"Invalid account ID inside {account_id}/{month}"
            ) from exc

        if payload_account != account_id:
            raise RuntimeError(
                f"Account mismatch in {account_id}/{month}"
            )

    payload_month = payload.get("month")

    if payload_month is not None and payload_month != month:
        raise RuntimeError(
            f"Month mismatch in {account_id}/{month}"
        )

    rows = payload.get("data")

    if not isinstance(rows, list):
        raise RuntimeError(
            f"Missing or invalid data array in {account_id}/{month}"
        )

    for index, row in enumerate(rows):

        if not isinstance(row, dict):
            raise RuntimeError(
                f"Invalid row at {account_id}/{month}, index={index}"
            )

    return rows


def _load_month_payload(
    account_id: str,
    month: str,
) -> Dict[str, Any]:

    path = _account_month_file(
        account_id,
        month,
    )

    if not os.path.exists(path):

        return {
            "account_id": account_id,
            "month": month,
            "updated_at": None,
            "data": [],
        }

    payload = _read_json(path)

    rows = _validate_month_payload(
        payload,
        account_id,
        month,
    )

    # _read_json returns a fresh, locally-owned object. Reuse it instead
    # of deep-copying the complete monthly payload (which can be large).
    # Validation above is read-only, and assigning the already-loaded rows
    # preserves the exact payload contents and ownership semantics.
    payload["data"] = rows
    return payload


# =====================================
# ACCOUNT STORAGE
# =====================================

def save_accounts(
    accounts: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """
    Cập nhật danh sách tài khoản.

    Không xóa tài khoản cũ khỏi file.
    Tài khoản không còn truy cập được sẽ được
    đánh dấu removed để giữ lịch sử.
    """

    if not isinstance(accounts, list):
        raise ValueError("accounts must be a list")

    old_payload = _read_json(
        ACCOUNTS_DATA_FILE,
        default={
            "updated_at": None,
            "accounts": [],
        },
    )

    if not isinstance(old_payload, dict):
        raise RuntimeError(
            "Invalid accounts.json structure"
        )

    old_accounts = old_payload.get("accounts", [])

    if not isinstance(old_accounts, list):
        raise RuntimeError(
            "Invalid accounts list in accounts.json"
        )

    old_map = {}

    for item in old_accounts:

        if not isinstance(item, dict):
            raise RuntimeError(
                "Invalid account record in accounts.json"
            )

        account_id = _normalize_account_id(
            item.get("account_id") or item.get("id")
        )

        if account_id in old_map:
            raise RuntimeError(
                f"Duplicate account in accounts.json: {account_id}"
            )

        # _read_json returned a fresh local payload. _merge_dict and the
        # final_map copy below provide the required isolation, so this
        # intermediate per-account deep copy is redundant.
        old_map[account_id] = item

    current_map = {}

    for item in accounts:

        if not isinstance(item, dict):
            raise ValueError(
                "Invalid account returned by Meta"
            )

        account_id = _normalize_account_id(
            item.get("account_id") or item.get("id")
        )

        if account_id in current_map:
            raise ValueError(
                f"Duplicate account returned by Meta: {account_id}"
            )

        # _merge_dict deep-copies every value into the merged output.
        # A shallow top-level copy is sufficient to normalize this record
        # without recursively copying its nested payload a second time.
        current = dict(item)

        current["account_id"] = account_id
        current["id"] = account_id
        current["status"] = "active"

        previous = old_map.get(account_id, {})

        merged = _merge_dict(
            previous,
            current,
        )

        merged["account_id"] = account_id
        merged["id"] = account_id
        merged["status"] = "active"

        current_map[account_id] = merged

    # Không cho phép một lỗi API trả danh sách rỗng
    # làm thay đổi trạng thái toàn bộ tài khoản.
    if not current_map and old_map:

        raise RuntimeError(
            "Meta returned zero accounts while stored accounts exist. "
            "Refusing to overwrite accounts.json."
        )

    # Active accounts are replaced by independently merged records below.
    # Shallow-copy the index, then deep-copy only retired records before
    # changing their status; this avoids copying active records twice.
    final_map = dict(old_map)

    for account_id, account in current_map.items():
        final_map[account_id] = account

    for account_id, account in old_map.items():

        if account_id not in current_map:

            retired = copy.deepcopy(account)
            retired["status"] = "removed"
            final_map[account_id] = retired

    final_accounts = sorted(
        final_map.values(),
        key=lambda item: str(item.get("name", "")).lower(),
    )

    payload = {
        "updated_at": datetime.now(
            timezone.utc
        ).isoformat(),
        "accounts": final_accounts,
        "active_count": len(current_map),
        "total_count": len(final_accounts),
    }

    _atomic_write_json(
        ACCOUNTS_DATA_FILE,
        payload,
    )

    logger.info(
        "Accounts saved: active=%s total=%s",
        len(current_map),
        len(final_accounts),
    )

    return payload


def load_accounts() -> List[Dict[str, Any]]:

    payload = _read_json(
        ACCOUNTS_DATA_FILE,
        default={
            "accounts": [],
        },
    )

    if not isinstance(payload, dict):
        raise RuntimeError(
            "Invalid accounts.json structure"
        )

    accounts = payload.get("accounts", [])

    if not isinstance(accounts, list):
        raise RuntimeError(
            "Invalid accounts list"
        )

    return accounts


# =====================================
# SYNC STATE
# =====================================

def load_sync_state() -> Dict[str, Any]:
    """
    Đọc checkpoint.

    Không tự tạo lại hoặc xóa các trường checkpoint
    cũ nếu file đang tồn tại.
    """

    state = _read_json(
        SYNC_STATE_FILE,
        default={},
    )

    if not isinstance(state, dict):
        raise RuntimeError(
            "Invalid sync_state.json structure"
        )

    return state


def save_sync_state(
    state: Dict[str, Any],
) -> None:
    """
    Ghi checkpoint nguyên trạng các trường được truyền vào.
    """

    if not isinstance(state, dict):
        raise ValueError(
            "sync state must be a dictionary"
        )

    _atomic_write_json(
        SYNC_STATE_FILE,
        state,
    )


# =====================================
# LOAD MONTH DATA
# =====================================

def load_month_data(
    account_id: str,
    month: str,
) -> List[Dict[str, Any]]:

    payload = _load_month_payload(
        account_id,
        month,
    )

    return payload["data"]


# =====================================
# PREPARE NEW ROWS
# =====================================

def _prepare_rows(
    account_id: str,
    new_rows: List[Dict[str, Any]],
    level: str,
    since: str,
    until: str,
) -> Dict[str, List[Dict[str, Any]]]:
    """
    Kiểm tra và phân nhóm bản ghi mới theo tháng.
    """

    if level not in VALID_LEVELS:
        raise ValueError(
            f"Invalid level: {level}"
        )

    start = _parse_date(since)
    end = _parse_date(until)

    if start > end:
        raise ValueError(
            "since must not be after until"
        )

    if not isinstance(new_rows, list):
        raise ValueError(
            "new_rows must be a list"
        )

    grouped = {}

    for row in new_rows:

        if not isinstance(row, dict):
            raise ValueError(
                "Invalid insight row"
            )

        row_account = _normalize_account_id(
            row.get("account_id")
        )

        if row_account != account_id:
            raise ValueError(
                f"Row account mismatch: expected={account_id}, "
                f"received={row_account}"
            )

        if row.get("level") != level:
            raise ValueError(
                f"Row level mismatch: expected={level}, "
                f"received={row.get('level')}"
            )

        row_date = _parse_date(
            row.get("date_start")
        )

        if not start <= row_date <= end:
            raise ValueError(
                f"Row date outside requested range: {row_date}"
            )

        key = make_record_key(row)

        if not key:
            raise ValueError(
                "Cannot create record key for insight row"
            )

        month = _month_string(row_date)

        grouped.setdefault(
            month,
            {},
        )

        grouped[month][key] = row

    return grouped


class _UnsortedMonthRows(Exception):
    """Signal that a legacy month needs the standard sort/repair path."""


class _StreamSerializationFallback(Exception):
    """Signal that strict JSON serialization needs the existing writer path."""


def _iter_month_payload_rows_from_text(
    text: str,
    account_id: str,
    month: str,
    path: str,
):
    """Decode a monthly data array one row at a time from its JSON text."""
    decoder = json.JSONDecoder()

    def skip_whitespace(position: int) -> int:
        while position < len(text) and text[position] in " \t\r\n":
            position += 1
        return position

    def expect_character(position: int, expected: str) -> int:
        position = skip_whitespace(position)
        if position >= len(text) or text[position] != expected:
            raise RuntimeError(
                f"Invalid monthly JSON structure: {account_id}/{month}"
            )
        return position + 1

    try:
        position = skip_whitespace(0)
        position = expect_character(position, "{")
        payload_account = None
        payload_month = None
        data_seen = False

        while True:
            position = skip_whitespace(position)
            if position >= len(text):
                raise RuntimeError(
                    f"Invalid monthly JSON structure: {account_id}/{month}"
                )
            if text[position] == "}":
                position += 1
                break

            key, position = decoder.raw_decode(text, position)
            if not isinstance(key, str):
                raise RuntimeError(
                    f"Invalid monthly JSON structure: {account_id}/{month}"
                )

            position = expect_character(position, ":")
            position = skip_whitespace(position)

            if key == "data":
                if data_seen or position >= len(text) or text[position] != "[":
                    raise RuntimeError(
                        f"Missing or invalid data array in {account_id}/{month}"
                    )
                data_seen = True
                position += 1

                while True:
                    position = skip_whitespace(position)
                    if position >= len(text):
                        raise RuntimeError(
                            f"Invalid monthly JSON structure: {account_id}/{month}"
                        )
                    if text[position] == "]":
                        position += 1
                        break

                    row, position = decoder.raw_decode(text, position)
                    if not isinstance(row, dict):
                        raise RuntimeError(
                            f"Invalid row at {account_id}/{month}"
                        )
                    yield row

                    position = skip_whitespace(position)
                    if position >= len(text):
                        raise RuntimeError(
                            f"Invalid monthly JSON structure: {account_id}/{month}"
                        )
                    if text[position] == ",":
                        position += 1
                        continue
                    if text[position] == "]":
                        position += 1
                        break
                    raise RuntimeError(
                        f"Invalid monthly JSON structure: {account_id}/{month}"
                    )
            else:
                value, position = decoder.raw_decode(text, position)
                if key == "account_id":
                    payload_account = value
                elif key == "month":
                    payload_month = value

            position = skip_whitespace(position)
            if position >= len(text):
                raise RuntimeError(
                    f"Invalid monthly JSON structure: {account_id}/{month}"
                )
            if text[position] == ",":
                position += 1
                continue
            if text[position] == "}":
                position += 1
                break
            raise RuntimeError(
                f"Invalid monthly JSON structure: {account_id}/{month}"
            )

        if skip_whitespace(position) != len(text):
            raise RuntimeError(
                f"Invalid monthly JSON structure: {account_id}/{month}"
            )
        if not data_seen:
            raise RuntimeError(
                f"Missing or invalid data array in {account_id}/{month}"
            )

        if payload_account is not None:
            try:
                payload_account = _normalize_account_id(payload_account)
            except ValueError as exc:
                raise RuntimeError(
                    f"Invalid account ID inside {account_id}/{month}"
                ) from exc
            if payload_account != account_id:
                raise RuntimeError(f"Account mismatch in {account_id}/{month}")

        if payload_month is not None and payload_month != month:
            raise RuntimeError(f"Month mismatch in {account_id}/{month}")

    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Corrupted JSON file: {path}") from exc


class _JSONStreamReader:
    """Incremental JSON decoder that retains only a bounded input buffer."""

    def __init__(self, source_file, chunk_size=64 * 1024):
        if chunk_size < 1:
            raise ValueError("chunk_size must be >= 1")
        self.source_file = source_file
        self.chunk_size = chunk_size
        self.decoder = json.JSONDecoder()
        self.buffer = ""
        self.position = 0
        self.eof = False

    def _read_more(self):
        # Discard already-decoded input before appending the next chunk.
        if self.position:
            self.buffer = self.buffer[self.position:]
            self.position = 0

        if self.eof:
            return False

        chunk = self.source_file.read(self.chunk_size)
        if not chunk:
            self.eof = True
            return False

        self.buffer += chunk
        return True

    def skip_whitespace(self):
        while True:
            while (
                self.position < len(self.buffer)
                and self.buffer[self.position] in " \\t\\r\\n"
            ):
                self.position += 1

            if self.position < len(self.buffer):
                return

            if not self._read_more():
                return

    def peek(self):
        self.skip_whitespace()
        if self.position >= len(self.buffer):
            return None
        return self.buffer[self.position]

    def consume(self, expected):
        if self.peek() != expected:
            raise ValueError(f"Expected JSON character {expected!r}")
        self.position += 1

    def decode(self):
        self.skip_whitespace()

        while True:
            try:
                value, end_position = self.decoder.raw_decode(
                    self.buffer,
                    self.position,
                )
            except json.JSONDecodeError:
                if self._read_more():
                    continue
                raise

            self.position = end_position
            return value


def _iter_month_payload_rows_from_stream(
    source_file,
    account_id: str,
    month: str,
    path: str,
    chunk_size: int = 64 * 1024,
):
    """Decode a monthly payload's data array using bounded file-read chunks."""
    reader = _JSONStreamReader(source_file, chunk_size=chunk_size)

    try:
        reader.consume("{")
        payload_account = None
        payload_month = None
        data_seen = False

        while reader.peek() != "}":
            if reader.peek() is None:
                raise RuntimeError(
                    f"Invalid monthly JSON structure: {account_id}/{month}"
                )

            key = reader.decode()
            if not isinstance(key, str):
                raise RuntimeError(
                    f"Invalid monthly JSON structure: {account_id}/{month}"
                )

            reader.consume(":")
            if key == "data":
                if data_seen or reader.peek() != "[":
                    raise RuntimeError(
                        f"Missing or invalid data array in {account_id}/{month}"
                    )
                data_seen = True
                reader.consume("[")

                if reader.peek() != "]":
                    while True:
                        row = reader.decode()
                        if not isinstance(row, dict):
                            raise RuntimeError(
                                f"Invalid row at {account_id}/{month}"
                            )
                        yield row

                        separator = reader.peek()
                        if separator == ",":
                            reader.consume(",")
                            continue
                        if separator == "]":
                            break
                        raise RuntimeError(
                            f"Invalid monthly JSON structure: {account_id}/{month}"
                        )

                reader.consume("]")
            else:
                value = reader.decode()
                if key == "account_id":
                    payload_account = value
                elif key == "month":
                    payload_month = value

            separator = reader.peek()
            if separator == ",":
                reader.consume(",")
                continue
            if separator == "}":
                break
            raise RuntimeError(
                f"Invalid monthly JSON structure: {account_id}/{month}"
            )

        reader.consume("}")
        if reader.peek() is not None:
            raise RuntimeError(
                f"Invalid monthly JSON structure: {account_id}/{month}"
            )
        if not data_seen:
            raise RuntimeError(
                f"Missing or invalid data array in {account_id}/{month}"
            )

        if payload_account is not None:
            try:
                payload_account = _normalize_account_id(payload_account)
            except ValueError as exc:
                raise RuntimeError(
                    f"Invalid account ID inside {account_id}/{month}"
                ) from exc
            if payload_account != account_id:
                raise RuntimeError(f"Account mismatch in {account_id}/{month}")

        if payload_month is not None and payload_month != month:
            raise RuntimeError(f"Month mismatch in {account_id}/{month}")

    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise RuntimeError(f"Corrupted JSON file: {path}") from exc


def _iter_month_payload_rows_from_file(
    path: str,
    account_id: str,
    month: str,
    chunk_size: int = 64 * 1024,
):
    try:
        with open(path, "r", encoding="utf-8") as source_file:
            yield from _iter_month_payload_rows_from_stream(
                source_file,
                account_id,
                month,
                path,
                chunk_size=chunk_size,
            )
    except OSError as exc:
        raise RuntimeError(f"Cannot read JSON file: {path}") from exc


def _record_sort_key(row: Dict[str, Any]) -> Tuple[Any, Any, Any]:
    return (
        row.get("date_start", ""),
        row.get("level", ""),
        row.get("object_id", ""),
    )


def _stage_streamed_month_update(
    account_id: str,
    month: str,
    incoming: Dict[str, Dict[str, Any]],
    now: str,
) -> Optional[Dict[str, Any]]:
    """Stream a large sorted month through a temp file without retaining old rows."""
    path = _account_month_file(account_id, month)

    # Keep only a sorted list of incoming row references. The previous
    # tuple list also retained a sort-key tuple and a duplicate record-key
    # string for every row throughout both merge passes.
    incoming_rows = sorted(
        incoming.values(),
        key=_record_sort_key,
    )

    # First scan without creating an output file. The common incremental
    # case is an identical Meta response; avoid serializing an entire large
    # month to a temp file only to delete it after discovering there are no
    # changes. If the first difference is found, the write pass below reopens
    # the source and decodes it again using bounded input chunks.
    scan_unchanged = 0
    scan_preserved = 0
    scan_incoming_index = 0
    scan_previous_sort_key = None
    needs_write = False

    try:
        for old_row in _iter_month_payload_rows_from_file(
            path,
            account_id,
            month,
        ):
            old_key = make_record_key(old_row)
            if not old_key:
                raise RuntimeError(
                    f"Invalid old record key: {account_id}/{month}"
                )

            old_sort_key = _record_sort_key(old_row)
            if scan_previous_sort_key is not None:
                if old_sort_key < scan_previous_sort_key:
                    raise _UnsortedMonthRows
                if old_sort_key == scan_previous_sort_key:
                    raise RuntimeError(
                        f"Duplicate old record key: {old_key}"
                    )
            scan_previous_sort_key = old_sort_key

            matched = False
            while scan_incoming_index < len(incoming_rows):
                new_row = incoming_rows[scan_incoming_index]
                new_sort_key = _record_sort_key(new_row)
                new_key = make_record_key(new_row)

                if new_sort_key < old_sort_key:
                    # An incoming row must be inserted before this old row.
                    needs_write = True
                    break
                if new_sort_key == old_sort_key:
                    if new_key != old_key:
                        raise RuntimeError(
                            f"Record key/order mismatch: {old_key}"
                        )
                    if _merge_record_in_place(old_row, new_row):
                        # A real update is needed. Continue with the write pass.
                        needs_write = True
                        break
                    scan_unchanged += 1
                    scan_incoming_index += 1
                    matched = True
                break

            if needs_write:
                break
            if not matched:
                scan_preserved += 1

        if scan_incoming_index < len(incoming_rows):
            # There are incoming rows after the final old record, or the first
            # change was found before the scan reached the end.
            needs_write = True

        if not needs_write:
            return {
                "staged": None,
                "inserted": 0,
                "updated": 0,
                "unchanged": scan_unchanged,
                "preserved": scan_preserved,
            }

    except _UnsortedMonthRows:
        return None

    directory = os.path.dirname(path)
    fd, temp_path = tempfile.mkstemp(
        prefix=".tmp_",
        suffix=".json",
        dir=directory,
    )

    inserted = 0
    updated = 0
    unchanged = 0
    preserved = 0
    incoming_index = 0
    previous_old_sort_key = None
    first_output_row = True

    def write_json_value(file, value) -> None:
        try:
            json.dump(
                value,
                file,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            )
        except ValueError as exc:
            raise _StreamSerializationFallback from exc

    def write_output_row(file, row) -> None:
        nonlocal first_output_row
        if not first_output_row:
            file.write(",")
        write_json_value(file, row)
        first_output_row = False

    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as output_file:
            output_file.write('{"account_id":')
            write_json_value(output_file, account_id)
            output_file.write(',"month":')
            write_json_value(output_file, month)
            output_file.write(',"updated_at":')
            write_json_value(output_file, now)
            output_file.write(',"data":[')

            for old_row in _iter_month_payload_rows_from_file(
                path,
                account_id,
                month,
            ):
                old_key = make_record_key(old_row)
                if not old_key:
                    raise RuntimeError(
                        f"Invalid old record key: {account_id}/{month}"
                    )

                old_sort_key = _record_sort_key(old_row)
                if previous_old_sort_key is not None:
                    if old_sort_key < previous_old_sort_key:
                        raise _UnsortedMonthRows
                    if old_sort_key == previous_old_sort_key:
                        raise RuntimeError(
                            f"Duplicate old record key: {old_key}"
                        )

                previous_old_sort_key = old_sort_key

                matched = False
                while incoming_index < len(incoming_rows):
                    new_row = incoming_rows[incoming_index]
                    new_sort_key = _record_sort_key(new_row)
                    new_key = make_record_key(new_row)

                    if new_sort_key < old_sort_key:
                        write_output_row(output_file, new_row)
                        inserted += 1
                        incoming_index += 1
                        continue

                    if new_sort_key == old_sort_key:
                        if new_key != old_key:
                            raise RuntimeError(
                                f"Record key/order mismatch: {old_key}"
                            )
                        if _merge_record_in_place(old_row, new_row):
                            updated += 1
                        else:
                            unchanged += 1
                        incoming_index += 1
                        matched = True
                    break

                if not matched:
                    preserved += 1
                write_output_row(output_file, old_row)

            while incoming_index < len(incoming_rows):
                new_row = incoming_rows[incoming_index]
                write_output_row(output_file, new_row)
                inserted += 1
                incoming_index += 1

            output_file.write("]}")
            output_file.flush()
            os.fsync(output_file.fileno())

        # Do not replace a monthly file when every identity and value matched.
        if not inserted and not updated:
            os.unlink(temp_path)
            return {
                "staged": None,
                "inserted": inserted,
                "updated": updated,
                "unchanged": unchanged,
                "preserved": preserved,
            }

        return {
            "staged": {
                "path": path,
                "temp": temp_path,
                "existed": False,
                "backup": None,
                "keep_backup": False,
            },
            "inserted": inserted,
            "updated": updated,
            "unchanged": unchanged,
            "preserved": preserved,
        }

    except (_UnsortedMonthRows, _StreamSerializationFallback):
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        return None
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def _prepare_month_writes(
    account_id: str,
    months: List[str],
    grouped: Dict[str, Dict[str, Dict[str, Any]]],
    now: str,
    stream_staged_writes: bool,
    take_ownership: bool = False,
) -> Tuple[List[Any], int, int, int, int]:
    """Merge requested months, optionally taking ownership of fresh input rows."""
    prepared_writes = []
    inserted = 0
    updated = 0
    unchanged = 0
    preserved = 0

    try:
        for month in months:
            incoming = grouped.pop(month, {})
            path = _account_month_file(account_id, month)

            # Large canonical month files can be processed one old row at a
            # time. Small files, missing files, and unsorted legacy files keep
            # using the established in-memory merge/repair implementation.
            if (
                incoming
                and os.path.exists(path)
                and os.path.getsize(path) >= STREAM_MONTH_FILE_THRESHOLD_BYTES
            ):
                streamed = _stage_streamed_month_update(
                    account_id=account_id,
                    month=month,
                    incoming=incoming,
                    now=now,
                )
                if streamed is not None:
                    inserted += streamed["inserted"]
                    updated += streamed["updated"]
                    unchanged += streamed["unchanged"]
                    preserved += streamed["preserved"]
                    if streamed["staged"] is not None:
                        prepared_writes.append(streamed["staged"])
                    del incoming
                    continue

            payload = _load_month_payload(account_id, month)
            old_rows = payload["data"]

            # Empty API responses are common for paused/removed objects and
            # date ranges with no delivery. Validate old identities with a set
            # rather than building a full key -> row lookup table.
            if not incoming:
                seen_old_keys = set()
                for old_row in old_rows:
                    key = make_record_key(old_row)
                    if not key:
                        raise RuntimeError(
                            f"Invalid old record key: {account_id}/{month}"
                        )
                    if key in seen_old_keys:
                        raise RuntimeError(f"Duplicate old record key: {key}")
                    seen_old_keys.add(key)

                preserved += len(old_rows)
                del seen_old_keys, incoming, old_rows, payload
                continue

            # A newly created month has no existing identities to merge.
            # In the internal owned-row path, sort the incoming values directly
            # instead of allocating a second key -> row dictionary with the
            # same keys already held by incoming.
            if not old_rows and take_ownership:
                final_rows = sorted(
                    incoming.values(),
                    key=_record_sort_key,
                )
                inserted += len(final_rows)
                final_payload = {
                    "account_id": account_id,
                    "month": month,
                    "updated_at": now,
                    "data": final_rows,
                }

                if stream_staged_writes:
                    temp_path = _write_temp_json(path, final_payload)
                    prepared_writes.append({
                        "path": path,
                        "temp": temp_path,
                        "existed": False,
                        "backup": None,
                        "keep_backup": False,
                    })
                else:
                    prepared_writes.append((path, final_payload))

                del incoming, old_rows, payload, final_rows, final_payload
                continue

            merged = {}
            for old_row in old_rows:
                key = make_record_key(old_row)
                if not key:
                    raise RuntimeError(
                        f"Invalid old record key: {account_id}/{month}"
                    )
                if key in merged:
                    raise RuntimeError(f"Duplicate old record key: {key}")
                merged[key] = old_row

            month_inserted = 0
            month_updated = 0

            for key, new_row in incoming.items():
                old_row = merged.get(key)
                if old_row is None:
                    merged[key] = (
                        new_row
                        if take_ownership
                        else copy.deepcopy(new_row)
                    )
                    inserted += 1
                    month_inserted += 1
                else:
                    changed = _merge_record_in_place(old_row, new_row)
                    if changed:
                        updated += 1
                        month_updated += 1
                    else:
                        unchanged += 1

            preserved += len(merged) - len(incoming)

            final_rows = (
                list(merged.values())
                if month_inserted
                else old_rows
            )
            needs_sort = bool(month_inserted) or any(
                _record_sort_key(previous) > _record_sort_key(current)
                for previous, current in zip(final_rows, final_rows[1:])
            )
            if needs_sort:
                final_rows.sort(key=_record_sort_key)

            if not month_inserted and not month_updated and not needs_sort:
                del merged, incoming, old_rows, payload, final_rows
                continue

            final_payload = {
                "account_id": account_id,
                "month": month,
                "updated_at": now,
                "data": final_rows,
            }

            if stream_staged_writes:
                temp_path = _write_temp_json(path, final_payload)
                prepared_writes.append({
                    "path": path,
                    "temp": temp_path,
                    "existed": False,
                    "backup": None,
                    "keep_backup": False,
                })
            else:
                prepared_writes.append((path, final_payload))

            del merged, incoming, old_rows, payload, final_rows, final_payload

        return prepared_writes, inserted, updated, unchanged, preserved

    except Exception:
        _cleanup_staged_writes(
            [item for item in prepared_writes if isinstance(item, dict)]
        )
        raise


# =====================================
# UPDATE ADS
# =====================================

def update_ads(
    account: Dict[str, Any],
    new_rows: List[Dict[str, Any]],
    since: str,
    until: str,
    level: str,
    *,
    _take_ownership: bool = False,
) -> Dict[str, Any]:
    """
    Cập nhật dữ liệu quảng cáo theo tài khoản,
    cấp đối tượng và khoảng ngày.

    Không xóa các bản ghi cũ chỉ vì API không
    trả chúng trong lần truy vấn hiện tại.

    Chỉ gộp các bản ghi có cùng record key.

    Internal callers may set _take_ownership=True only when new_rows contains
    freshly normalized rows that are no longer needed after this call.
    """

    if not isinstance(account, dict):
        raise ValueError(
            "account must be a dictionary"
        )

    account_id = _normalize_account_id(
        account.get("account_id") or account.get("id")
    )

    start = _parse_date(since)
    end = _parse_date(until)

    grouped = _prepare_rows(
        account_id=account_id,
        new_rows=new_rows,
        level=level,
        since=since,
        until=until,
    )

    months = _month_range(
        since,
        until,
    )

    now = datetime.now(
        timezone.utc
    ).isoformat()

    # Initial sync tasks are normally 7 days long and can touch at most two
    # monthly files. Preserve the existing batch-write path for those common
    # tasks; stream wider requests to cap retained payload memory.
    stream_staged_writes = len(months) > 2
    prepared_writes, inserted, updated, unchanged, preserved = (
        _prepare_month_writes(
            account_id=account_id,
            months=months,
            grouped=grouped,
            now=now,
            stream_staged_writes=stream_staged_writes,
            take_ownership=_take_ownership,
        )
    )
    del grouped

    # ---------------------------------
    # Commit: chỉ ghi sau khi preflight
    # tất cả các tháng thành công.
    # ---------------------------------

    if prepared_writes:
        if any(isinstance(item, dict) for item in prepared_writes):
            # A large month may already be row-streamed while another month in
            # the same task still uses the standard in-memory payload. Stage
            # the latter before replacing any destination so rollback remains
            # transactional across the full set.
            staged_writes = []
            try:
                for item in prepared_writes:
                    if isinstance(item, dict):
                        staged_writes.append(item)
                    else:
                        path, payload = item
                        temp_path = _write_temp_json(path, payload)
                        staged_writes.append({
                            "path": path,
                            "temp": temp_path,
                            "existed": False,
                            "backup": None,
                            "keep_backup": False,
                        })
            except Exception:
                already_staged = {
                    item.get("temp")
                    for item in staged_writes
                    if isinstance(item, dict)
                }
                not_yet_collected = [
                    item
                    for item in prepared_writes
                    if isinstance(item, dict)
                    and item.get("temp") not in already_staged
                ]
                _cleanup_staged_writes(staged_writes + not_yet_collected)
                raise
            _atomic_replace_many(staged_writes)
        elif stream_staged_writes:
            _atomic_replace_many(prepared_writes)
        else:
            _atomic_write_many(prepared_writes)

    result = {
        "account_id": account_id,
        "level": level,
        "since": start.isoformat(),
        "until": end.isoformat(),
        "months_written": len(prepared_writes),
        "received": len(new_rows),
        "inserted": inserted,
        "updated": updated,
        "unchanged": unchanged,
        "preserved": preserved,
    }

    logger.info(
        "Ads storage updated: %s",
        result,
    )

    return result


# =====================================
# RECENT AUDIT UPSERT
# =====================================

def upsert_audit_ads(
    account: Dict[str, Any],
    new_rows: List[Dict[str, Any]],
    since: str,
    until: str,
    level: str,
) -> Dict[str, Any]:
    """
    Cập nhật dữ liệu kiểm tra gần đây.

    Sử dụng chung cơ chế merge an toàn với update_ads.
    Không xóa dữ liệu lịch sử.
    """

    return update_ads(
        account=account,
        new_rows=new_rows,
        since=since,
        until=until,
        level=level,
    )


# =====================================
# RETENTION
# =====================================

def prune_expired_data() -> Dict[str, Any]:
    """
    Xóa dữ liệu cũ hơn thời hạn lưu trữ.

    Trước khi thực hiện bất kỳ thao tác xóa nào:
    - Kiểm tra toàn bộ file tháng.
    - Kiểm tra cấu trúc JSON.
    - Kiểm tra từng bản ghi.
    - Chuẩn bị danh sách file cần sửa/xóa.

    Nếu phát hiện file lỗi, dừng và không xóa.
    """

    cutoff = _parse_date(
        retention_cutoff()
    )

    if RETENTION_DAYS < 1:
        raise ValueError(
            "RETENTION_DAYS must be >= 1"
        )

    if not os.path.isdir(ADS_DATA_DIR):

        return {
            "cutoff": cutoff.isoformat(),
            "files_checked": 0,
            "files_updated": 0,
            "files_deleted": 0,
            "records_deleted": 0,
        }

    staged_updates = []
    delete_paths = []

    files_checked = 0
    records_deleted = 0

    # ---------------------------------
    # Giai đoạn 1: kiểm tra tất cả file.
    # ---------------------------------

    for account_id in sorted(
        os.listdir(ADS_DATA_DIR)
    ):

        account_dir = os.path.join(
            ADS_DATA_DIR,
            account_id,
        )

        if not os.path.isdir(account_dir):
            continue

        try:
            normalized_id = _normalize_account_id(
                account_id
            )
        except ValueError:
            raise RuntimeError(
                f"Invalid account directory: {account_dir}"
            )

        for filename in sorted(
            os.listdir(account_dir)
        ):

            if not filename.endswith(".json"):
                continue

            month = filename[:-5]

            if not MONTH_PATTERN.fullmatch(month):
                raise RuntimeError(
                    f"Invalid monthly filename: {filename}"
                )

            path = _account_month_file(
                normalized_id,
                month,
            )

            payload = _read_json(path)

            rows = _validate_month_payload(
                payload,
                normalized_id,
                month,
            )

            files_checked += 1

            kept_rows = []
            removed_count = 0

            for row in rows:

                row_date_value = row.get("date_start")

                if row_date_value is None:
                    raise RuntimeError(
                        f"Missing date_start in {path}"
                    )

                row_date = _parse_date(
                    row_date_value
                )

                if row_date < cutoff:
                    removed_count += 1
                else:
                    kept_rows.append(row)

            records_deleted += removed_count

            if removed_count == 0:
                continue

            if not kept_rows:

                delete_paths.append(path)

            else:

                # The JSON payload is freshly loaded and locally owned.
                # Reuse it instead of deep-copying every retained insight row.
                payload["data"] = kept_rows
                payload["updated_at"] = datetime.now(
                    timezone.utc
                ).isoformat()

                new_payload = payload

                staged_updates.append((
                    path,
                    new_payload,
                ))

    # ---------------------------------
    # Giai đoạn 2: ghi các file đã lọc.
    # ---------------------------------

    if staged_updates:

        _atomic_write_many(
            staged_updates
        )

    # ---------------------------------
    # Giai đoạn 3: xóa file hoàn toàn hết hạn.
    # Chỉ xóa sau khi toàn bộ file đã được kiểm tra.
    # ---------------------------------

    files_deleted = 0

    for path in delete_paths:

        if os.path.exists(path):

            os.unlink(path)
            files_deleted += 1

    # Xóa thư mục tài khoản rỗng.
    for account_id in os.listdir(ADS_DATA_DIR):

        account_dir = os.path.join(
            ADS_DATA_DIR,
            account_id,
        )

        if not os.path.isdir(account_dir):
            continue

        if not os.listdir(account_dir):

            try:
                os.rmdir(account_dir)
            except OSError:
                pass

    result = {
        "cutoff": cutoff.isoformat(),
        "files_checked": files_checked,
        "files_updated": len(staged_updates),
        "files_deleted": files_deleted,
        "records_deleted": records_deleted,
    }

    logger.info(
        "Retention completed: %s",
        result,
    )

    return result


# =====================================
# STORAGE STATISTICS
# =====================================

def get_storage_stats() -> Dict[str, Any]:
    """
    Thống kê dữ liệu trong kho.

    Không sửa hoặc xóa bất kỳ dữ liệu nào.
    """

    stats = {
        "accounts": 0,
        "months": 0,
        "files": 0,
        "records": 0,
        "levels": {
            "campaign": 0,
            "adset": 0,
            "ad": 0,
        },
        "size_bytes": 0,
        "retention_days": RETENTION_DAYS,
    }

    accounts = load_accounts()

    stats["accounts"] = sum(
        1
        for account in accounts
        if isinstance(account, dict)
        and account.get("status", "active") == "active"
    )

    if not os.path.isdir(ADS_DATA_DIR):
        return stats

    for account_id in sorted(
        os.listdir(ADS_DATA_DIR)
    ):

        account_dir = os.path.join(
            ADS_DATA_DIR,
            account_id,
        )

        if not os.path.isdir(account_dir):
            continue

        normalized_id = _normalize_account_id(
            account_id
        )

        for filename in sorted(
            os.listdir(account_dir)
        ):

            if not filename.endswith(".json"):
                continue

            month = filename[:-5]

            if not MONTH_PATTERN.fullmatch(month):
                raise RuntimeError(
                    f"Invalid monthly filename: {filename}"
                )

            path = _account_month_file(
                normalized_id,
                month,
            )

            payload = _read_json(path)

            rows = _validate_month_payload(
                payload,
                normalized_id,
                month,
            )

            stats["files"] += 1
            stats["months"] += 1
            stats["records"] += len(rows)

            stats["size_bytes"] += os.path.getsize(
                path
            )

            for row in rows:

                level = row.get("level")

                if level in stats["levels"]:
                    stats["levels"][level] += 1

    return stats
