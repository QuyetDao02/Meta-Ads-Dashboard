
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

MESSAGE_ACTION_TYPE_SET = frozenset(MESSAGE_ACTION_TYPES)
LEAD_ACTION_TYPE_SET = frozenset(LEAD_ACTION_TYPES)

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

    for preferred_type in action_types:
        total = 0.0
        found = False

        for item in actions:
            if not isinstance(item, dict):
                continue

            if _get_action_type(item) != preferred_type:
                continue

            value = to_number(item.get("value"))
            if value is None:
                continue

            total += value
            found = True

        if found:
            return total

    return None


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

def summarize_action_data(
    actions: Any,
) -> tuple[Optional[float], Optional[float], Dict[str, float]]:
    """
    Tổng hợp action totals và hai chỉ số ưu tiên trong một lần duyệt.

    Giữ nguyên semantics của get_action_result: action_type được trim,
    giá trị không hợp lệ bị bỏ qua, các dòng cùng loại được cộng dồn,
    sau đó chọn loại đầu tiên theo thứ tự ưu tiên.
    """
    if not isinstance(actions, list):
        return None, None, {}

    totals: Dict[str, float] = {}
    for item in actions:
        action_type = _get_action_type(item)
        if not action_type:
            continue

        value = to_number(item.get("value"))
        if value is None:
            continue

        totals[action_type] = totals.get(action_type, 0.0) + value

    message_result = next(
        (totals[action_type] for action_type in MESSAGE_ACTION_TYPES
         if action_type in totals),
        None,
    )
    lead_result = next(
        (totals[action_type] for action_type in LEAD_ACTION_TYPES
         if action_type in totals),
        None,
    )

    return message_result, lead_result, totals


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


# =====================================
# NORMALIZE ONE INSIGHT
# =====================================

def normalize_insight(
    row: Dict[str, Any],
    level: str,
    account: Optional[Dict[str, Any]] = None,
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

    original_row = copy.deepcopy(row)

    result = copy.deepcopy(row)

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

    hierarchy_fields = (
        "campaign_id",
        "campaign_name",
        "adset_id",
        "adset_name",
        "ad_id",
        "ad_name",
    )

    for field in hierarchy_fields:

        if field in row:
            result[field] = row[field]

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

        (
            message_results,
            lead_results,
            action_totals,
        ) = summarize_action_data(actions)

        result["message_results"] = message_results
        result["lead_results"] = lead_results

        # Tương thích Dashboard cũ.
        result["results"] = message_results

        result["result_type"] = (
            "messaging_conversations_started"
        )

        result["action_count"] = len(actions)

        # Bản tổng hợp action theo loại, đã tính trong cùng lượt duyệt.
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

def normalize_insights(
    rows: Any,
    level: str,
    account: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """
    Chuẩn hóa danh sách Meta Insights.
    """

    if not isinstance(rows, list):
        logger.warning(
            "Insights data is not a list: level=%s",
            level,
        )
        return []

    normalized = []

    invalid_count = 0

    for row in rows:

        item = normalize_insight(
            row=row,
            level=level,
            account=account,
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
