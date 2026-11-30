
import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo


# =====================================
# COLLECTOR VERSION
# =====================================

BACKEND_VERSION = "2.0.0"
PROCESSOR_VERSION = "2.0.0"
COLLECTOR_NAME = "META_ADS_DATA_COLLECTOR"


# =====================================
# META API
# =====================================

API_VERSION = os.getenv(
    "META_API_VERSION",
    "v25.0",
)

GRAPH_API_BASE = (
    f"https://graph.facebook.com/{API_VERSION}"
)

META_ACCESS_TOKEN = os.getenv(
    "META_ACCESS_TOKEN",
    "",
).strip()


# =====================================
# SYNC CONFIGURATION
# =====================================

TIMEZONE = ZoneInfo("Asia/Ho_Chi_Minh")

# Thời gian lưu dữ liệu
RETENTION_DAYS = int(
    os.getenv("RETENTION_DAYS", "365")
)

# Đồng bộ định kỳ lấy lại 7 ngày gần nhất
LOOKBACK_DAYS = int(
    os.getenv("LOOKBACK_DAYS", "7")
)

# Lần chạy đầu lấy tối đa 365 ngày
INITIAL_SYNC_DAYS = int(
    os.getenv("INITIAL_SYNC_DAYS", "365")
)

# Phân trang API
API_PAGE_LIMIT = int(
    os.getenv("API_PAGE_LIMIT", "500")
)

# Retry
MAX_RETRIES = int(
    os.getenv("MAX_RETRIES", "10")
)

# Timeout
REQUEST_TIMEOUT = int(
    os.getenv("REQUEST_TIMEOUT", "90")
)


# =====================================
# INSIGHTS COLLECTOR
# =====================================

# Chỉ lấy dữ liệu tổng hợp ở cấp quảng cáo.
# Không lấy thông tin cá nhân của Lead.

AD_LEVELS = (
    "campaign",
    "adset",
    "ad",
)

# Lấy dữ liệu theo ngày để có thể lưu lịch sử
# và tính toán lại các chỉ số tổng hợp.
INSIGHTS_TIME_INCREMENT = 1

# Giữ nguyên dữ liệu gốc Meta trả về.
STORE_RAW_INSIGHTS = True

# Bật ghi nhận thống kê trường dữ liệu.
LOG_META_FIELDS = True

# Bật ghi nhận số lượng actions.
LOG_ACTION_COUNTS = True

# Không cộng Reach của từng ngày.
# Reach được truy vấn riêng theo khoảng ngày.
REACH_DIRECT_QUERY = True


# =====================================
# OPTIONAL DATA GROUPS
# =====================================

# Các nhóm trường dữ liệu cần theo dõi.
# Việc có dữ liệu hay không phụ thuộc vào
# quyền truy cập và khả năng hỗ trợ của Meta API.

INSIGHT_FIELD_GROUPS = {
    "delivery": (
        "reach",
        "frequency",
        "impressions",
        "spend",
        "social_spend",
    ),

    "traffic": (
        "clicks",
        "unique_clicks",
        "inline_link_clicks",
        "unique_inline_link_clicks",
        "outbound_clicks",
        "unique_outbound_clicks",
        "inline_link_click_ctr",
        "outbound_clicks_ctr",
        "website_ctr",
        "unique_ctr",
    ),

    "cost": (
        "cpm",
        "cpp",
        "cpc",
        "ctr",
        "cost_per_inline_link_click",
        "cost_per_unique_click",
        "cost_per_outbound_click",
        "cost_per_thruplay",
    ),

    "actions": (
        "actions",
        "action_values",
        "cost_per_action_type",
        "cost_per_unique_action_type",
    ),

    "conversions": (
        "conversions",
        "conversion_values",
        "cost_per_conversion",
        "purchase_roas",
        "website_purchase_roas",
    ),

    "video": (
        "video_play_actions",
        "video_30_sec_watched_actions",
        "video_p25_watched_actions",
        "video_p50_watched_actions",
        "video_p75_watched_actions",
        "video_p95_watched_actions",
        "video_p100_watched_actions",
        "video_avg_time_watched_actions",
        "thruplay_watched_actions",
    ),

    "rankings": (
        "quality_ranking",
        "engagement_rate_ranking",
        "conversion_rate_ranking",
    ),
}


# =====================================
# BREAKDOWNS CONFIGURATION
# =====================================

# Chưa bật breakdown trong truy vấn chính.
# Breakdown sẽ được triển khai riêng để tránh
# nhân bản dữ liệu hoặc làm sai tổng chi tiêu.

ENABLE_BREAKDOWNS = False

BREAKDOWN_GROUPS = {
    "demographics": (
        "age",
        "gender",
    ),

    "geography": (
        "country",
        "region",
    ),

    "placement": (
        "publisher_platform",
        "platform_position",
        "device_platform",
    ),
}


# =====================================
# STORAGE
# =====================================

ROOT_DIR = os.path.dirname(
    os.path.dirname(
        os.path.abspath(__file__)
    )
)

DATA_DIR = os.path.join(
    ROOT_DIR,
    "docs",
    "data",
)

ADS_DATA_DIR = os.path.join(
    DATA_DIR,
    "ads",
)

ACCOUNTS_DATA_FILE = os.path.join(
    DATA_DIR,
    "accounts.json",
)

# Đường dẫn cũ để phục vụ chuyển đổi.
ADS_DATA_FILE = os.path.join(
    DATA_DIR,
    "ads.json",
)

SYNC_STATE_FILE = os.path.join(
    DATA_DIR,
    "sync_state.json",
)


# =====================================
# DATE HELPERS
# =====================================

def today_local():
    return datetime.now(TIMEZONE).date()


def date_string(value):
    return value.strftime("%Y-%m-%d")


def initial_date_range():
    end = today_local()

    start = end - timedelta(
        days=INITIAL_SYNC_DAYS - 1
    )

    return (
        date_string(start),
        date_string(end),
    )


def incremental_date_range():
    end = today_local()

    start = end - timedelta(
        days=LOOKBACK_DAYS - 1
    )

    return (
        date_string(start),
        date_string(end),
    )


def retention_cutoff():
    return date_string(
        today_local()
        - timedelta(days=RETENTION_DAYS - 1)
    )


# =====================================
# CONFIG VALIDATION
# =====================================

def validate_config():

    if not META_ACCESS_TOKEN:
        raise RuntimeError(
            "Missing META_ACCESS_TOKEN. "
            "Please configure it in GitHub Actions Secrets."
        )

    if not API_VERSION.startswith("v"):
        raise ValueError(
            "META_API_VERSION must start with v."
        )

    if RETENTION_DAYS < 1:
        raise ValueError(
            "RETENTION_DAYS must be >= 1"
        )

    if LOOKBACK_DAYS < 1:
        raise ValueError(
            "LOOKBACK_DAYS must be >= 1"
        )

    if INITIAL_SYNC_DAYS < 1:
        raise ValueError(
            "INITIAL_SYNC_DAYS must be >= 1"
        )

    if API_PAGE_LIMIT < 1:
        raise ValueError(
            "API_PAGE_LIMIT must be >= 1"
        )

    if MAX_RETRIES < 0:
        raise ValueError(
            "MAX_RETRIES must be >= 0"
        )

    if REQUEST_TIMEOUT < 1:
        raise ValueError(
            "REQUEST_TIMEOUT must be >= 1"
        )

    if not AD_LEVELS:
        raise ValueError(
            "AD_LEVELS cannot be empty"
        )

    if any(
        level not in ("campaign", "adset", "ad")
        for level in AD_LEVELS
    ):
        raise ValueError(
            "AD_LEVELS contains an invalid level"
        )
