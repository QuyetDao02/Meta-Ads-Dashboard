
import copy
import logging
import math
from datetime import date
from typing import Any, List, Optional

logger = logging.getLogger(__name__)

# =====================================
# ACTION TYPES
# =====================================

MESSAGE_ACTION_TYPES = (
    "onsite_conversion.messaging_conversation_started_7d",
    "messaging_conversation_started_7d",
    "onsite_conversion.messaging_conversation_started",
    "messaging_conversation_started",
)

LEAD_ACTION_TYPES = (
    "onsite_conversion.lead_grouped",
    "lead",
    "offsite_conversion.fb_pixel_lead",
    "onsite_conversion.lead",
    "leadgen.other",
)

VALID_LEVELS = ("campaign", "adset", "ad")


# =====================================
# NUMBER HELPERS
# =====================================

def to_number(value: Any) -> Optional[float]:
    if value is None or value == "" or isinstance(value, bool):
        return None

    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None

    if not math.isfinite(number):
        return None

    return number


def to_integer(value: Any) -> int:
    number = to_number(value)
    return int(number) if number is not None else 0


# =====================================
# ACTION HELPERS
# =====================================

def get_action_result(actions: Any, action_types: tuple):
    """
    Chọn action_type theo thứ tự ưu tiên.

    Nếu Meta trả nhiều phần tử cùng action_type,
    cộng các giá trị cùng loại.
    Không cộng các action_type khác nhau với nhau.
    """

    if not isinstance(actions, list):
        return None, None

    action_map = {}

    for action in actions:
        if not isinstance(action, dict):
            continue

        action_type = action.get("action_type")
        value = to_number(action.get("value"))

        if not action_type or value is None:
            continue

        action_map[action_type] = (
            action_map.get(action_type, 0.0) + value
        )

    for action_type in action_types:
        if action_type in action_map:
            return action_map[action_type], action_type

    return None, None


def get_message_results(actions: Any):
    value, _ = get_action_result(
        actions,
        MESSAGE_ACTION_TYPES,
    )

    return value, "messaging_conversations_started"


def get_lead_results(actions: Any):
    value, action_type = get_action_result(
        actions,
        LEAD_ACTION_TYPES,
    )

    return value, action_type or "lead"


def sum_action_values(actions: Any) -> float:
    if not isinstance(actions, list):
        return 0.0

    total = 0.0

    for action in actions:
        if not isinstance(action, dict):
            continue

        value = to_number(action.get("value"))

        if value is not None:
            total += value

    return total


# =====================================
# RECORD ID
# =====================================

def get_object_id(row: dict, level: str) -> str:
    if not isinstance(row, dict):
        return ""

    field = {
        "campaign": "campaign_id",
        "adset": "adset_id",
        "ad": "ad_id",
    }.get(level)

    if not field:
        return ""

    return str(row.get(field) or "").strip()


# =====================================
# DATE VALIDATION
# =====================================

def _validate_date(value: Any, field_name: str) -> date:
    value = str(value or "").strip()

    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(
            f"{field_name} không hợp lệ: {value}"
        ) from exc


# =====================================
# NORMALIZE ONE INSIGHT
# =====================================

def normalize_insight(
    row: dict,
    account: dict,
    level: str,
) -> dict:

    if level not in VALID_LEVELS:
        raise ValueError(f"Level không hợp lệ: {level}")

    if not isinstance(row, dict):
        raise ValueError("Insight row không hợp lệ")

    if not isinstance(account, dict):
        raise ValueError("Account không hợp lệ")

    account_id = str(
        row.get("account_id")
        or account.get("account_id")
        or ""
    ).strip().replace("act_", "")

    if not account_id.isdigit():
        raise ValueError(
            f"Account ID không hợp lệ: {account_id}"
        )

    start_date = _validate_date(
        row.get("date_start"),
        "date_start",
    )

    date_start = start_date.isoformat()

    raw_date_stop = row.get("date_stop")

    if raw_date_stop:
        end_date = _validate_date(
            raw_date_stop,
            "date_stop",
        )

        if end_date < start_date:
            raise ValueError(
                "date_stop không được nhỏ hơn date_start"
            )

        date_stop = end_date.isoformat()
    else:
        date_stop = ""

    object_id = get_object_id(row, level)

    if not object_id:
        raise ValueError(
            f"Thiếu ID đối tượng ở cấp {level}"
        )

    actions = row.get("actions")

    message_results, message_result_type = (
        get_message_results(actions)
    )

    lead_results, lead_result_type = (
        get_lead_results(actions)
    )

    # Giữ toàn bộ trường Meta trả về.
    # Không tạo bản sao raw_insights để tránh phình JSON.
    normalized = copy.deepcopy(row)

    normalized.update({
        "level": level,

        "account_id": account_id,
        "account_name": (
            row.get("account_name")
            or account.get("name")
            or ""
        ),
        "account_currency": (
            account.get("currency")
            or row.get("account_currency")
            or ""
        ),

        "campaign_id": str(row.get("campaign_id") or ""),
        "campaign_name": row.get("campaign_name") or "",

        "adset_id": str(row.get("adset_id") or ""),
        "adset_name": row.get("adset_name") or "",

        "ad_id": str(row.get("ad_id") or ""),
        "ad_name": row.get("ad_name") or "",

        "date_start": date_start,
        "date_stop": date_stop,

        # Các trường tương thích Dashboard.
        "spend": to_number(row.get("spend")) or 0,
        "impressions": to_integer(row.get("impressions")),
        "reach": to_integer(row.get("reach")),
        "clicks": to_integer(row.get("clicks")),
        "ctr": to_number(row.get("ctr")),
        "cpc": to_number(row.get("cpc")),

        # Các chỉ số bổ sung.
        "frequency": to_number(row.get("frequency")),
        "social_spend": to_number(row.get("social_spend")),
        "cpm": to_number(row.get("cpm")),
        "cpp": to_number(row.get("cpp")),

        "cost_per_inline_link_click": to_number(
            row.get("cost_per_inline_link_click")
        ),
        "cost_per_unique_click": to_number(
            row.get("cost_per_unique_click")
        ),
        "cost_per_outbound_click": to_number(
            row.get("cost_per_outbound_click")
        ),
        "cost_per_thruplay": to_number(
            row.get("cost_per_thruplay")
        ),

        "unique_clicks": to_integer(row.get("unique_clicks")),
        "inline_link_clicks": to_integer(
            row.get("inline_link_clicks")
        ),
        "unique_inline_link_clicks": to_integer(
            row.get("unique_inline_link_clicks")
        ),

        "inline_link_click_ctr": to_number(
            row.get("inline_link_click_ctr")
        ),
        "outbound_clicks_ctr": to_number(
            row.get("outbound_clicks_ctr")
        ),
        "unique_ctr": to_number(row.get("unique_ctr")),

        # Tương thích Dashboard hiện tại.
        "results": message_results,
        "result_type": message_result_type,

        # Lead tổng hợp, không chứa thông tin cá nhân.
        "lead_results": lead_results,
        "lead_result_type": lead_result_type,
    })

    normalized["_collector"] = {
        "processor_version": "2.1.0",
        "raw_field_count": len(row),
        "action_count": (
            len(actions)
            if isinstance(actions, list)
            else 0
        ),
        "has_actions": isinstance(actions, list),
    }

    return normalized


# =====================================
# NORMALIZE MANY INSIGHTS
# =====================================

def normalize_insights(
    rows: List[dict],
    account: dict,
    level: str,
) -> List[dict]:

    if level not in VALID_LEVELS:
        raise ValueError(
            f"Level không hợp lệ: {level}"
        )

    if not isinstance(rows, list):
        raise ValueError("rows phải là danh sách")

    output = []
    skipped = 0

    for row in rows:
        try:
            item = normalize_insight(
                row=row,
                account=account,
                level=level,
            )

            if not get_object_id(item, level):
                skipped += 1
                continue

            output.append(item)

        except (ValueError, TypeError, KeyError) as exc:
            skipped += 1

            logger.warning(
                "Bỏ qua insight không hợp lệ "
                "| level=%s | error=%s",
                level,
                exc,
            )

    logger.info(
        "PROCESSOR | level=%s | input=%s | "
        "output=%s | skipped=%s",
        level,
        len(rows),
        len(output),
        skipped,
    )

    return output


# =====================================
# RECORD KEY
# =====================================

def make_record_key(row: dict) -> str:
    if not isinstance(row, dict):
        return ""

    level = row.get("level", "")

    if level not in VALID_LEVELS:
        return ""

    account_id = str(
        row.get("account_id", "")
    ).strip().replace("act_", "")

    if not account_id.isdigit():
        return ""

    date_start = str(
        row.get("date_start", "")
    ).strip()

    try:
        date.fromisoformat(date_start)
    except (TypeError, ValueError):
        return ""

    object_id = get_object_id(row, level)

    if not object_id:
        return ""

    return "|".join([
        account_id,
        level,
        object_id,
        date_start,
    ])
