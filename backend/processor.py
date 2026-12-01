
import copy
from datetime import date
from typing import Any, List, Optional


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
    if value is None or value == "":
        return None

    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def to_integer(value: Any) -> int:
    number = to_number(value)
    return int(number) if number is not None else 0


# =====================================
# ACTION HELPERS
# =====================================

def get_action_result(actions: Any, action_types: tuple):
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


def get_message_results(actions: Any):
    value, action_type = get_action_result(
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
    return str({
        "campaign": row.get("campaign_id"),
        "adset": row.get("adset_id"),
        "ad": row.get("ad_id"),
    }.get(level) or "")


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

    account_id = str(
        row.get("account_id")
        or account.get("account_id")
        or ""
    ).replace("act_", "")

    if not account_id.isdigit():
        raise ValueError(f"Account ID không hợp lệ: {account_id}")

    date_start = str(row.get("date_start") or "")

    try:
        date.fromisoformat(date_start)
    except ValueError as exc:
        raise ValueError(
            f"Ngày date_start không hợp lệ: {date_start}"
        ) from exc

    date_stop = str(row.get("date_stop") or "")

    if date_stop:
        try:
            date.fromisoformat(date_stop)
        except ValueError as exc:
            raise ValueError(
                f"Ngày date_stop không hợp lệ: {date_stop}"
            ) from exc

    object_id = str(row.get({
        "campaign": "campaign_id",
        "adset": "adset_id",
        "ad": "ad_id",
    }[level]) or "")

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

    # Giữ toàn bộ field Meta trả về.
    # Không tạo thêm bản sao raw_insights vì sẽ làm JSON phình to.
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

        # Các trường tương thích Dashboard hiện tại.
        "spend": to_number(row.get("spend")) or 0,
        "impressions": to_integer(row.get("impressions")),
        "reach": to_integer(row.get("reach")),
        "clicks": to_integer(row.get("clicks")),
        "ctr": to_number(row.get("ctr")),
        "cpc": to_number(row.get("cpc")),

        # Các chỉ số số học bổ sung.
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

        # Giữ tên trường cũ cho Dashboard.
        "results": message_results,
        "result_type": message_result_type,

        # Lead tổng hợp, không chứa thông tin cá nhân.
        "lead_results": lead_results,
        "lead_result_type": lead_result_type,
    })

    normalized["_collector"] = {
        "processor_version": "2.0.0",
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

    output = []
    skipped = 0

    for row in rows:
        try:
            item = normalize_insight(
                row=row,
                account=account,
                level=level,
            )

            # Không lưu bản ghi thiếu ID đối tượng.
            if not get_object_id(item, level):
                skipped += 1
                continue

            output.append(item)

        except (ValueError, TypeError) as exc:
            skipped += 1

            # Không để một bản ghi lỗi làm dừng
            # toàn bộ các bản ghi còn lại.
            import logging
            logging.getLogger(__name__).warning(
                "Bỏ qua insight không hợp lệ "
                "| level=%s | error=%s",
                level,
                exc,
            )

    import logging
    logging.getLogger(__name__).info(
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
    level = row.get("level", "")
    account_id = str(
        row.get("account_id", "")
    )
    date_start = str(
        row.get("date_start", "")
    )

    if level not in VALID_LEVELS:
        return ""

    if not account_id or not date_start:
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
