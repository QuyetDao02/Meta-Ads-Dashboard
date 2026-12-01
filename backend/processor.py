
import copy
import logging
from datetime import date

from config import PROCESSOR_VERSION

LOGGER = logging.getLogger(__name__)

# ============================================================
# ACTION TYPES
# ============================================================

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


# ============================================================
# NUMBER HELPERS
# ============================================================

def to_number(value):
    """
    Trả về None nếu Meta không cung cấp giá trị.
    Không biến dữ liệu thiếu thành 0.
    """
    if value is None or value == "":
        return None

    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def to_integer(value):
    number = to_number(value)

    if number is None:
        return None

    return int(number)


# ============================================================
# ACTION HELPERS
# ============================================================

def get_action_result(actions, action_types):
    if not isinstance(actions, list):
        return None, None

    action_map = {}

    for action in actions:
        if not isinstance(action, dict):
            continue

        action_type = action.get("action_type")
        value = to_number(action.get("value"))

        if action_type and value is not None:
            action_map[action_type] = value

    for action_type in action_types:
        if action_type in action_map:
            return action_map[action_type], action_type

    return None, None


def get_message_results(actions):
    value, action_type = get_action_result(
        actions,
        MESSAGE_ACTION_TYPES,
    )

    return value, action_type or "messaging_conversations_started"


def get_lead_results(actions):
    value, action_type = get_action_result(
        actions,
        LEAD_ACTION_TYPES,
    )

    return value, action_type or "lead"


def sum_action_values(actions):
    if not isinstance(actions, list):
        return None

    values = []

    for action in actions:
        if not isinstance(action, dict):
            continue

        value = to_number(action.get("value"))

        if value is not None:
            values.append(value)

    if not values:
        return None

    return sum(values)


# ============================================================
# OBJECT ID
# ============================================================

def get_object_id(row, level):
    fields = {
        "campaign": "campaign_id",
        "adset": "adset_id",
        "ad": "ad_id",
    }

    field = fields.get(level)

    if not field:
        return ""

    return str(row.get(field) or "").strip()


# ============================================================
# ARGUMENT COMPATIBILITY
# ============================================================

def _resolve_arguments(level, account):
    """
    Hỗ trợ cả hai kiểu gọi:

    normalize_insights(rows, level, account)
    normalize_insights(rows, account, level)

    Đồng thời hỗ trợ gọi bằng keyword arguments.
    """
    if isinstance(level, dict) and isinstance(account, str):
        level, account = account, level

    if level not in VALID_LEVELS:
        raise ValueError(f"Invalid level: {level!r}")

    if not isinstance(account, dict):
        raise ValueError("account must be a dictionary")

    return level, account


# ============================================================
# NORMALIZE ONE INSIGHT
# ============================================================

def normalize_insight(row, level=None, account=None):
    level, account = _resolve_arguments(level, account)

    if not isinstance(row, dict):
        raise ValueError("Insight row must be a dictionary")

    account_id = str(
        row.get("account_id")
        or account.get("account_id")
        or account.get("id")
        or ""
    ).strip()

    if account_id.startswith("act_"):
        account_id = account_id[4:]

    if not account_id.isdigit():
        raise ValueError(
            f"Invalid account ID: {account_id!r}"
        )

    date_start = str(row.get("date_start") or "").strip()

    try:
        date.fromisoformat(date_start)
    except ValueError as exc:
        raise ValueError(
            f"Invalid date_start: {date_start!r}"
        ) from exc

    date_stop = str(row.get("date_stop") or "").strip()

    if date_stop:
        try:
            date.fromisoformat(date_stop)
        except ValueError as exc:
            raise ValueError(
                f"Invalid date_stop: {date_stop!r}"
            ) from exc

    object_id = get_object_id(row, level)

    if not object_id:
        raise ValueError(
            f"Missing object ID for level={level}"
        )

    actions = row.get("actions")

    message_results, message_result_type = (
        get_message_results(actions)
    )

    lead_results, lead_result_type = (
        get_lead_results(actions)
    )

    # Giữ nguyên tất cả các trường Meta trả về.
    # Không nhân đôi raw_insights để tránh phình JSON.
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

        # Chỉ số chính.
        # Nếu Meta không trả về, giá trị vẫn là None.
        "spend": to_number(row.get("spend")),
        "impressions": to_integer(row.get("impressions")),
        "reach": to_integer(row.get("reach")),
        "clicks": to_integer(row.get("clicks")),

        "ctr": to_number(row.get("ctr")),
        "cpc": to_number(row.get("cpc")),
        "cpm": to_number(row.get("cpm")),
        "cpp": to_number(row.get("cpp")),
        "frequency": to_number(row.get("frequency")),
        "social_spend": to_number(row.get("social_spend")),

        # Traffic.
        "unique_clicks": to_integer(
            row.get("unique_clicks")
        ),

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

        "unique_ctr": to_number(
            row.get("unique_ctr")
        ),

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

        # Kết quả tin nhắn.
        "results": message_results,
        "message_results": message_results,
        "result_type": message_result_type,

        # Lead tổng hợp, không có dữ liệu cá nhân.
        "lead_results": lead_results,
        "lead_result_type": lead_result_type,
    })

    normalized["_collector"] = {
        "processor_version": PROCESSOR_VERSION,
        "raw_field_count": len(row),
        "action_count": (
            len(actions)
            if isinstance(actions, list)
            else 0
        ),
        "has_actions": isinstance(actions, list),
    }

    return normalized


# ============================================================
# NORMALIZE MANY INSIGHTS
# ============================================================

def normalize_insights(rows, level=None, account=None):
    level, account = _resolve_arguments(level, account)

    if not isinstance(rows, list):
        raise ValueError("rows must be a list")

    output = []
    skipped = 0

    for row in rows:
        try:
            item = normalize_insight(
                row=row,
                level=level,
                account=account,
            )

            if not get_object_id(item, level):
                skipped += 1
                continue

            output.append(item)

        except (ValueError, TypeError) as exc:
            skipped += 1

            LOGGER.warning(
                "Skipping invalid insight | level=%s | error=%s",
                level,
                exc,
            )

    LOGGER.info(
        "PROCESSOR | level=%s | input=%s | output=%s | skipped=%s",
        level,
        len(rows),
        len(output),
        skipped,
    )

    return output


# ============================================================
# RECORD KEY
# ============================================================

def make_record_key(row):
    if not isinstance(row, dict):
        return ""

    level = row.get("level", "")

    if level not in VALID_LEVELS:
        return ""

    account_id = str(
        row.get("account_id") or ""
    ).strip()

    date_start = str(
        row.get("date_start") or ""
    ).strip()

    if account_id.startswith("act_"):
        account_id = account_id[4:]

    if not account_id.isdigit():
        return ""

    try:
        date.fromisoformat(date_start)
    except ValueError:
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
