
import copy
import logging
import math
from datetime import date
from typing import Any, Dict, List, Optional

from config import PROCESSOR_VERSION

logger = logging.getLogger(__name__)


# =====================================
# CONSTANTS
# =====================================

VALID_LEVELS = {
    "campaign",
    "adset",
    "ad",
}

# Action types are ordered by preference. These are alternative Meta
# representations of a metric, not additive components of one metric.
MESSAGE_ACTION_TYPES = (
    "onsite_conversion.messaging_conversation_started_7d",
    "messaging_conversation_started_7d",
    "onsite_conversion.messaging_conversation_started",
    "messaging_conversation_started",
)

LEAD_ACTION_TYPES = (
    "lead",
    "onsite_conversion.lead_grouped",
    "onsite_conversion.lead",
    "offsite_conversion.fb_pixel_lead",
)

# Các trường số liệu chuẩn hóa.
# Chỉ chuẩn hóa khi Meta thực sự trả về trường đó.
NUMERIC_FIELDS = (
    "spend",
    "social_spend",
    "impressions",
    "reach",
    "frequency",
    "clicks",
    "unique_clicks",
    "inline_link_clicks",
    "unique_inline_link_clicks",
    "outbound_clicks",
    "unique_outbound_clicks",
    "ctr",
    "unique_ctr",
    "inline_link_click_ctr",
    "outbound_clicks_ctr",
    "cpm",
    "cpp",
    "cpc",
    "cost_per_inline_link_click",
    "cost_per_unique_click",
    "cost_per_outbound_click",
    "cost_per_thruplay",
)

INTEGER_FIELDS = {
    "impressions",
    "reach",
    "clicks",
    "unique_clicks",
    "inline_link_clicks",
    "unique_inline_link_clicks",
    "outbound_clicks",
    "unique_outbound_clicks",
}


# =====================================
# NUMBER CONVERSION
# =====================================

def to_number(value: Any) -> Optional[float]:
    """
    Chuyển giá trị sang float.

    Trả về None nếu:
    - Giá trị không tồn tại.
    - Giá trị rỗng.
    - Giá trị không hợp lệ.
    - Giá trị NaN hoặc vô cực.

    Giá trị 0 hợp lệ vẫn được giữ là 0.
    """

    if value is None or value == "":
        return None

    try:
        result = float(value)

        if not math.isfinite(result):
            return None

        return result

    except (TypeError, ValueError, OverflowError):
        return None


def to_integer(value: Any) -> Optional[int]:
    """
    Chuyển giá trị sang integer.
    Không tự đổi dữ liệu thiếu thành 0.
    """

    number = to_number(value)

    if number is None:
        return None

    try:
        return int(number)

    except (TypeError, ValueError, OverflowError):
        return None


# =====================================
# ACTION HELPERS
# =====================================

def _get_action_type(item: Any) -> Optional[str]:

    if not isinstance(item, dict):
        return None

    action_type = item.get("action_type")

    if not isinstance(action_type, str):
        return None

    action_type = action_type.strip()

    return action_type or None


def get_action_result(
    actions: Any,
    action_types: tuple,
) -> Optional[float]:
    """
    Chọn action_type đầu tiên có dữ liệu theo thứ tự ưu tiên.

    Meta có thể trả nhiều action_type mô tả cùng một kết quả
    (ví dụ lead và onsite_conversion.lead_grouped). Không cộng
    các biến thể này với nhau vì sẽ làm nhân đôi kết quả.
    """

    if not isinstance(actions, list):
        return None

    # Aggregate each action type once, then apply the same preference
    # order. This avoids rescanning the full actions list per candidate.
    return get_action_result_from_totals(
        sum_action_values(actions),
        action_types,
    )


def get_message_results(actions: Any) -> Optional[float]:
    """
    Lấy kết quả cuộc trò chuyện bắt đầu.

    Ưu tiên các action type phổ biến của Meta.
    """

    return get_action_result(
        actions,
        MESSAGE_ACTION_TYPES,
    )


def get_lead_results(actions: Any) -> Optional[float]:
    """
    Lấy số lượng Lead dạng chỉ số tổng hợp.

    Không lấy tên, số điện thoại, email hoặc
    thông tin cá nhân của người gửi biểu mẫu.
    """

    return get_action_result(
        actions,
        LEAD_ACTION_TYPES,
    )


def sum_action_values(actions: Any) -> Dict[str, float]:
    """
    Tổng hợp actions theo action_type.

    Chỉ giữ dữ liệu số tổng hợp.
    """

    result = {}

    if not isinstance(actions, list):
        return result

    for item in actions:

        if not isinstance(item, dict):
            continue

        action_type = _get_action_type(item)

        if not action_type:
            continue

        value = to_number(item.get("value"))

        if value is None:
            continue

        result[action_type] = (
            result.get(action_type, 0.0) + value
        )

    return result


def get_action_result_from_totals(
    totals: Dict[str, float],
    action_types: tuple,
) -> Optional[float]:
    """
    Chọn biến thể action ưu tiên từ bảng tổng hợp đã tính sẵn.
    Tránh quét lại danh sách actions nhiều lần trong normalize_insight.
    """
    for preferred_type in action_types:
        if preferred_type in totals:
            return totals[preferred_type]
    return None


# =====================================
# OBJECT IDENTIFICATION
# =====================================

def get_object_id(
    row: Dict[str, Any],
    level: str,
) -> Optional[str]:

    if not isinstance(row, dict):
        return None

    field_map = {
        "campaign": "campaign_id",
        "adset": "adset_id",
        "ad": "ad_id",
    }

    field = field_map.get(level)

    if not field:
        return None

    value = row.get(field)

    if value is None:
        return None

    value = str(value).strip()

    return value or None


def _validate_date(value: Any) -> Optional[str]:

    if value is None:
        return None

    value = str(value).strip()

    if not value:
        return None

    try:
        parsed = date.fromisoformat(value)

        return parsed.isoformat()

    except (TypeError, ValueError):
        return None


def _copy_meta_response_value(value: Any) -> Any:
    """
    Copy JSON-shaped Meta response values without deepcopy's per-object memo.

    Meta Graph response rows are decoded from JSON and therefore contain
    ordinary dict/list containers with immutable scalar leaves. Non-JSON
    values use deepcopy as a compatibility fallback.
    """
    value_type = type(value)

    if value is None or value_type in (str, int, float, bool):
        return value

    if value_type is list:
        return [_copy_meta_response_value(item) for item in value]

    if value_type is dict:
        return {
            key: _copy_meta_response_value(item)
            for key, item in value.items()
        }

    return copy.deepcopy(value)


# =====================================
# NORMALIZE ONE INSIGHT
# =====================================

def _normalize_insight(
    row: Dict[str, Any],
    level: str,
    account: Optional[Dict[str, Any]] = None,
    *,
    reuse_raw_row: bool = False,
) -> Optional[Dict[str, Any]]:
    """
    Chuẩn hóa một bản ghi Meta Insights.

    Nguyên tắc:
    1. Giữ lại toàn bộ trường gốc Meta trả về.
    2. Bổ sung các trường chuẩn hóa cho Dashboard.
    3. Không tự đổi trường thiếu thành 0.
    4. Không lấy thông tin cá nhân Lead.
    5. Giữ nguyên cấu trúc ID để storage chống trùng.
    """

    if not isinstance(row, dict):
        return None

    if level not in VALID_LEVELS:
        logger.warning(
            "Invalid insight level: %s",
            level,
        )
        return None

    account = account or {}

    # ---------------------------------
    # Validate identifiers
    # ---------------------------------

    account_id = (
        row.get("account_id")
        or account.get("account_id")
        or account.get("id")
    )

    if account_id is None:
        return None

    account_id = str(account_id).strip()

    if account_id.startswith("act_"):
        account_id = account_id[4:]

    if not account_id.isdigit():
        logger.warning(
            "Invalid account_id in insight: %s",
            account_id,
        )
        return None

    object_id = get_object_id(row, level)

    if not object_id:
        logger.warning(
            "Missing object ID: account=%s level=%s",
            account_id,
            level,
        )
        return None

    date_start = _validate_date(
        row.get("date_start")
    )

    date_stop = _validate_date(
        row.get("date_stop")
    )

    if not date_start or not date_stop:
        logger.warning(
            "Invalid insight date: account=%s level=%s",
            account_id,
            level,
        )
        return None

    # ---------------------------------
    # Preserve original Meta response
    # ---------------------------------

    # The standard public normalizer creates an independent raw snapshot.
    # The production task pipeline may transfer ownership of Meta's response
    # rows: those dictionaries are not reused or mutated after normalization,
    # so retaining them as raw_insights avoids a second full recursive copy.
    original_row = row if reuse_raw_row else copy.deepcopy(row)

    result = (
        _copy_meta_response_value(row)
        if reuse_raw_row
        else copy.deepcopy(row)
    )

    # ---------------------------------
    # Account information
    # ---------------------------------

    account_name = (
        row.get("account_name")
        or account.get("name")
        or account.get("account_name")
    )

    account_currency = (
        row.get("account_currency")
        or account.get("currency")
        or account.get("account_currency")
    )

    result.update({
        "level": level,
        "account_id": account_id,
        "account_name": account_name,
        "account_currency": account_currency,
        "object_id": object_id,
        "date_start": date_start,
        "date_stop": date_stop,
    })

    # ---------------------------------
    # Hierarchy IDs and names
    # ---------------------------------

    # The initial deepcopy already preserves every hierarchy field.
    # Reassigning them from the input would reintroduce nested aliases and
    # defeat the isolation guarantee, so only normalize the current-level ID.
    
    # Đảm bảo ID của cấp hiện tại được giữ.
    if level == "campaign":
        result["campaign_id"] = object_id

    elif level == "adset":
        result["adset_id"] = object_id

    elif level == "ad":
        result["ad_id"] = object_id

    # ---------------------------------
    # Numeric fields
    # ---------------------------------

    for field in NUMERIC_FIELDS:

        # Quan trọng:
        # Không tạo giá trị nếu Meta không trả trường.
        if field not in row:
            continue

        if field in INTEGER_FIELDS:
            result[field] = to_integer(row.get(field))

        else:
            result[field] = to_number(row.get(field))

    # ---------------------------------
    # Actions
    # ---------------------------------

    actions = row.get("actions")

    if isinstance(actions, list):

        # One pass over Meta actions supplies action_totals and both
        # preferred result metrics; avoid three independent list scans.
        action_totals = sum_action_values(actions)
        message_results = get_action_result_from_totals(
            action_totals,
            MESSAGE_ACTION_TYPES,
        )
        lead_results = get_action_result_from_totals(
            action_totals,
            LEAD_ACTION_TYPES,
        )

        result["message_results"] = message_results
        result["lead_results"] = lead_results

        # Tương thích Dashboard cũ.
        result["results"] = message_results

        result["result_type"] = (
            "messaging_conversations_started"
        )

        result["action_count"] = len(actions)
        result["action_totals"] = action_totals

    else:

        # Không tự tạo actions rỗng nếu Meta không trả.
        result["message_results"] = None
        result["lead_results"] = None
        result["results"] = None
        result["result_type"] = (
            "messaging_conversations_started"
        )

        result["action_count"] = None

    # ---------------------------------
    # Raw data
    # ---------------------------------

    # Giữ nguyên bản ghi gốc để có thể kiểm tra
    # các trường Meta trả về mà chưa chuẩn hóa.
    result["raw_insights"] = original_row

    # ---------------------------------
    # Collector metadata
    # ---------------------------------

    result["_collector"] = {
        "collector": "META_ADS_DATA_COLLECTOR",
        "processor_version": PROCESSOR_VERSION,
        "level": level,
        "received_fields": sorted(
            str(field) for field in row.keys()
        ),
        "raw_field_count": len(row),
        "has_actions": isinstance(actions, list),
        "action_count": (
            len(actions)
            if isinstance(actions, list)
            else 0
        ),
    }

    return result


# =====================================
# NORMALIZE MULTIPLE INSIGHTS
# =====================================

def normalize_insight(
    row: Dict[str, Any],
    level: str,
    account: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Normalize one row while keeping an independent raw snapshot."""
    return _normalize_insight(row, level, account, reuse_raw_row=False)


def _normalize_insights(
    rows: Any,
    level: str,
    account: Optional[Dict[str, Any]] = None,
    *,
    reuse_raw_rows: bool = False,
) -> List[Dict[str, Any]]:
    if not isinstance(rows, list):
        logger.warning(
            "Insights data is not a list: level=%s",
            level,
        )
        return []

    normalized = []
    invalid_count = 0

    for row in rows:
        item = _normalize_insight(
            row=row,
            level=level,
            account=account,
            reuse_raw_row=reuse_raw_rows,
        )
        if item is None:
            invalid_count += 1
            continue
        normalized.append(item)

    if invalid_count:
        logger.warning(
            "Skipped %s invalid rows at level=%s",
            invalid_count,
            level,
        )

    logger.info(
        "Normalized insights: level=%s received=%s valid=%s invalid=%s",
        level,
        len(rows),
        len(normalized),
        invalid_count,
    )
    return normalized


def normalize_insights(
    rows: Any,
    level: str,
    account: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Normalize rows and copy the original Meta payload for each result."""
    return _normalize_insights(
        rows,
        level,
        account,
        reuse_raw_rows=False,
    )


def normalize_insights_owned(
    rows: Any,
    level: str,
    account: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """
    Normalize a response whose row dictionaries are transferred to this call.

    The caller must not mutate or reuse the input rows after this call. Their
    original dictionaries are retained as each result's raw_insights payload,
    while normalized top-level/nested fields are independently deep-copied.
    This ownership-transfer path avoids a second recursive copy per row.
    """
    return _normalize_insights(
        rows,
        level,
        account,
        reuse_raw_rows=True,
    )


# =====================================
# STORAGE RECORD KEY
# =====================================


def make_record_key(
    row: Dict[str, Any],
) -> str:
    """
    Tạo khóa duy nhất cho một bản ghi.

    Hỗ trợ cả dữ liệu mới có object_id
    và dữ liệu cũ chỉ có campaign_id/adset_id/ad_id.
    """

    if not isinstance(row, dict):
        return ""

    account_id = row.get("account_id")
    level = row.get("level")
    date_start = row.get("date_start")

    if not all((account_id, level, date_start)):
        return ""

    account_id = str(account_id).strip()
    level = str(level).strip()

    # Ưu tiên object_id của dữ liệu mới.
    object_id = row.get("object_id")

    # Tương thích dữ liệu lịch sử chưa có object_id.
    if not object_id:
        object_id = get_object_id(row, level)

    if not object_id:
        return ""

    object_id = str(object_id).strip()
    date_start = _validate_date(date_start)

    if not account_id.isdigit():
        return ""

    if level not in VALID_LEVELS:
        return ""

    if not object_id or not date_start:
        return ""

    return "|".join((
        account_id,
        level,
        object_id,
        date_start,
    ))
