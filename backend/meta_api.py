
import json
import logging
import math
import random
import time
from itertools import chain

from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import parse_qs, urlparse

import requests

from config import (
    API_PAGE_LIMIT,
    GRAPH_API_BASE,
    MAX_RETRIES,
    META_ACCESS_TOKEN,
    REQUEST_TIMEOUT,
    INSIGHTS_TIME_INCREMENT,
)

logger = logging.getLogger(__name__)


# =====================================
# CONSTANTS
# =====================================

VALID_LEVELS = {
    "campaign",
    "adset",
    "ad",
}

RETRYABLE_GRAPH_CODES = {
    1,
    2,
    4,
    17,
    32,
    613,
}

PERMANENT_GRAPH_CODES = {
    10,
    100,
    190,
    200,
}

RETRYABLE_SUBCODES = {
    99,
    1504044,
}

# Retry the same Insights field group after the lower-level HTTP retry
# budget is exhausted. This protects Backfill from transient Meta failures
# without advancing its task checkpoint or dropping requested fields.
INSIGHTS_FIELD_SET_RETRIES = 3
INSIGHTS_FIELD_SET_RETRY_BASE_SECONDS = 30

# Repeated Insights service failures are not useful to hammer with the full
# request retry budget. Defer known Meta outage signatures after a few tries.
META_REPEAT_OUTAGE_DEFERRAL_ATTEMPTS = 3
META_REPEAT_OUTAGE_MIN_DEFER_SECONDS = 5 * 60

# Meta đôi khi trả HTTP 200 nhưng payload thiếu data trong lúc dịch vụ
# Insights đang lỗi. Retry riêng trang hiện tại trước khi báo lỗi lên tầng field.
PAGINATION_EMPTY_DATA_RETRIES = 3
PAGINATION_RETRY_BASE_SECONDS = 5

CORE_INSIGHT_FIELDS = (
    "account_id",
    "account_name",
    "date_start",
    "date_stop",
    "spend",
    "impressions",
)

LEVEL_FIELDS = {
    "campaign": (
        "campaign_id",
        "campaign_name",
    ),
    "adset": (
        "campaign_id",
        "campaign_name",
        "adset_id",
        "adset_name",
    ),
    "ad": (
        "campaign_id",
        "campaign_name",
        "adset_id",
        "adset_name",
        "ad_id",
        "ad_name",
    ),
}

OPTIONAL_INSIGHT_FIELDS = (
    # Delivery
    "reach",
    "frequency",
    "social_spend",

    # Traffic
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

    # Cost
    "cpm",
    "cpp",
    "cpc",
    "ctr",
    "cost_per_inline_link_click",
    "cost_per_unique_click",
    "cost_per_outbound_click",
    "cost_per_thruplay",

    # Actions
    "actions",
    "action_values",
    "cost_per_action_type",
    "cost_per_unique_action_type",

    # Conversion
    "conversions",
    "conversion_values",
    "cost_per_conversion",
    "purchase_roas",
    "website_purchase_roas",

    # Video
    "video_play_actions",
    "video_30_sec_watched_actions",
    "video_p25_watched_actions",
    "video_p50_watched_actions",
    "video_p75_watched_actions",
    "video_p95_watched_actions",
    "video_p100_watched_actions",
    "video_avg_time_watched_actions",
    # "thruplay_watched_actions",  # Meta v25.0 rejects this field in Insights fields.

    # Quality ranking
    "quality_ranking",
    "engagement_rate_ranking",
    "conversion_rate_ranking",
)


# =====================================
# EXCEPTIONS
# =====================================

class MetaAPIError(RuntimeError):

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        graph_code: Optional[int] = None,
        graph_subcode: Optional[int] = None,
        error_type: Optional[str] = None,
        details: Optional[Dict[str, Any]] = None,
    ):

        super().__init__(message)

        self.status_code = status_code
        self.graph_code = graph_code
        self.graph_subcode = graph_subcode
        self.error_type = error_type
        self.details = details or {}


class MetaAPIRequestBudgetExceeded(MetaAPIError):
    """Stop a task cleanly before the workflow's hard timeout is reached."""


# =====================================
# CLIENT
# =====================================

class MetaAPIClient:

    def __init__(
        self,
        access_token: Optional[str] = None,
    ):

        self.access_token = (
            access_token or META_ACCESS_TOKEN
        ).strip()

        if not self.access_token:
            raise MetaAPIError(
                "Missing Meta access token."
            )

        self.session = requests.Session()

        self.session.headers.update({
            "Accept": "application/json",
            "User-Agent": "MetaAdsDataCollector/2.0",
        })

        self.last_field_report = {
            "requested": [],
            "supported": [],
            "unsupported": [],
            "failed": [],
        }
        # Cumulative per-client telemetry. Task-level snapshots are differenced
        # by process_task(), so metrics never need to be reset between tasks.
        self._request_metrics = {
            "http_requests": 0,
            "http_seconds": 0.0,
            "retry_count": 0,
            "retry_sleep_seconds": 0.0,
        }
        self._request_deadline: Optional[float] = None

    def set_request_deadline(self, deadline: Optional[float]) -> None:
        """Set a monotonic deadline shared by all API requests in one sync phase."""
        self._request_deadline = (
            float(deadline) if deadline is not None else None
        )

    def clear_request_deadline(self) -> None:
        """Remove the current phase deadline before another phase starts."""
        self._request_deadline = None

    def _remaining_request_seconds(self) -> Optional[float]:
        if self._request_deadline is None:
            return None

        remaining = self._request_deadline - time.monotonic()
        if remaining <= 0:
            raise MetaAPIRequestBudgetExceeded(
                "Sync phase time budget reached; leaving the current task "
                "uncommitted so the next workflow run can retry it.",
                details={
                    "reason": "process_time_budget",
                    "remaining_seconds": round(remaining, 3),
                },
            )
        return remaining

    def _sleep_for_retry(self, delay_seconds: float) -> None:
        """Only sleep when the full backoff fits before the phase deadline."""
        remaining = self._remaining_request_seconds()
        if remaining is not None and delay_seconds >= remaining:
            raise MetaAPIRequestBudgetExceeded(
                "Retry backoff would exceed the sync phase time budget; "
                "leaving the current task uncommitted for the next run.",
                details={
                    "reason": "process_time_budget",
                    "remaining_seconds": round(remaining, 3),
                    "retry_delay_seconds": round(delay_seconds, 3),
                },
            )

        self._record_retry(delay_seconds)
        time.sleep(delay_seconds)

    def request_metrics_snapshot(self) -> Dict[str, Any]:
        """Return a detached snapshot of cumulative HTTP/retry metrics."""
        return dict(self._request_metrics)

    def _record_request_attempt(self, elapsed_seconds: float) -> None:
        metrics = self._request_metrics
        metrics["http_requests"] += 1
        metrics["http_seconds"] += max(0.0, elapsed_seconds)

    def _record_retry(self, delay_seconds: float) -> None:
        metrics = self._request_metrics
        metrics["retry_count"] += 1
        metrics["retry_sleep_seconds"] += max(0.0, delay_seconds)

    @staticmethod
    def _decode_usage_header(value: Any) -> Any:
        """Decode a JSON usage header while safely retaining unknown formats."""
        # requests exposes HTTP headers as strings. Ignore non-string
        # placeholders from mocks/adapters rather than logging arbitrary objects.
        if not isinstance(value, str) or not value.strip():
            return None
        try:
            return json.loads(value)
        except (TypeError, ValueError):
            return value[:2000]

    @classmethod
    def _extract_response_telemetry(
        cls,
        response: Any,
        payload: Any,
    ) -> Dict[str, Any]:
        """Extract rate-limit usage and Meta trace identifiers from one response."""
        headers = getattr(response, "headers", None) or {}
        usage_headers = {}

        for header_name in (
            "X-App-Usage",
            "X-Ad-Account-Usage",
            "X-Business-Use-Case-Usage",
        ):
            value = headers.get(header_name)
            if value is None:
                value = headers.get(header_name.lower())
            if isinstance(value, str) and value.strip():
                usage_headers[header_name] = cls._decode_usage_header(value)

        graph_error = cls._extract_graph_error(payload)
        payload_trace_id = (
            payload.get("fbtrace_id")
            if isinstance(payload, dict)
            else None
        ) or graph_error.get("fbtrace_id")
        header_trace_id = headers.get("x-fb-trace-id")
        if header_trace_id is None:
            header_trace_id = headers.get("X-FB-Trace-ID")
        if not isinstance(header_trace_id, str) or not header_trace_id.strip():
            header_trace_id = None

        regain_access_estimates = []

        def collect_regain_estimates(value: Any) -> None:
            if isinstance(value, dict):
                for key, nested in value.items():
                    if key == "estimated_time_to_regain_access":
                        regain_access_estimates.append(nested)
                    else:
                        collect_regain_estimates(nested)
            elif isinstance(value, list):
                for nested in value:
                    collect_regain_estimates(nested)

        collect_regain_estimates(usage_headers)

        return {
            "rate_limit_usage": usage_headers,
            "estimated_time_to_regain_access": regain_access_estimates,
            "fbtrace_id": payload_trace_id or header_trace_id,
            "x_fb_trace_id": header_trace_id,
        }


    @staticmethod
    def _estimate_regain_access_wait_seconds(estimates: Any) -> Optional[int]:
        """Return the largest valid Meta regain-access estimate (header values are minutes)."""
        minutes = []

        def collect(value: Any) -> None:
            if isinstance(value, dict):
                for nested in value.values():
                    collect(nested)
            elif isinstance(value, list):
                for nested in value:
                    collect(nested)
            elif isinstance(value, bool) or value is None:
                return
            else:
                try:
                    parsed = float(value.strip() if isinstance(value, str) else value)
                except (TypeError, ValueError):
                    return
                if math.isfinite(parsed) and parsed > 0:
                    minutes.append(parsed)

        collect(estimates)
        if not minutes:
            return None
        return int(math.ceil(max(minutes) * 60))

    def _log_response_telemetry(
        self,
        url: str,
        response: Any,
        elapsed_seconds: float,
        payload: Any,
    ) -> Dict[str, Any]:
        telemetry = self._extract_response_telemetry(
            response,
            payload,
        )
        usage_headers = telemetry["rate_limit_usage"]
        fbtrace_id = telemetry["fbtrace_id"]

        # Log all error responses, including those without usage headers, so
        # missing rate-limit telemetry is visible beside Meta's error/trace ID.
        if usage_headers or fbtrace_id or not response.ok:
            logger.info(
                "Meta response telemetry: endpoint=%s HTTP=%s elapsed_ms=%.1f "
                "usage_headers=%s estimated_time_to_regain_access_min=%s "
                "fbtrace_id=%s",
                urlparse(url).path,
                response.status_code,
                elapsed_seconds * 1000,
                json.dumps(
                    usage_headers,
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ) if usage_headers else "{}",
                telemetry["estimated_time_to_regain_access"] or "unavailable",
                fbtrace_id or "unavailable",
            )

        return telemetry

    # =================================
    # URL HELPERS
    # =================================

    def _validate_next_url(
        self,
        url: str,
    ) -> str:
        """
        Chỉ cho phép tiếp tục phân trang trên
        đúng Graph API host và đúng API version.

        Không gửi access token đến host ngoài Meta.
        """

        if not isinstance(url, str) or not url:
            raise MetaAPIError(
                "Invalid pagination URL."
            )

        parsed = urlparse(url)

        if parsed.scheme != "https":
            raise MetaAPIError(
                "Pagination URL must use HTTPS."
            )

        if parsed.hostname != "graph.facebook.com":
            raise MetaAPIError(
                "Pagination URL uses an unexpected host."
            )

        if parsed.port not in (None, 443):
            raise MetaAPIError(
                "Pagination URL uses an unexpected port."
            )

        if parsed.username or parsed.password:
            raise MetaAPIError(
                "Pagination URL must not contain credentials."
            )

        if parsed.fragment:
            raise MetaAPIError(
                "Pagination URL must not contain a fragment."
            )

        expected_prefix = urlparse(
            GRAPH_API_BASE
        ).path.rstrip("/") + "/"

        if not parsed.path.startswith(expected_prefix):
            raise MetaAPIError(
                "Pagination URL uses an unexpected API path."
            )

        query = parse_qs(parsed.query)

        # Meta next URL thường chứa access_token.
        # Không cho phép token bị chuyển đến host khác
        # vì host đã được kiểm tra ở trên.
        if "access_token" in query:
            token_values = query["access_token"]

            if (
                not token_values
                or token_values[0] != self.access_token
            ):
                raise MetaAPIError(
                    "Pagination URL contains an unexpected token."
                )

        return url

    # =================================
    # ERROR PARSING
    # =================================

    @staticmethod
    def _extract_graph_error(
        payload: Any,
    ) -> Dict[str, Any]:

        if not isinstance(payload, dict):
            return {}

        error = payload.get("error")

        if not isinstance(error, dict):
            return {}

        return error

    
    @staticmethod
    def _is_transient_meta_error(
        error: MetaAPIError,
    ) -> bool:
        """
        Nhận diện lỗi dịch vụ Meta tạm thời kể cả khi response
        không phải JSON hợp lệ hoặc chứa nhiều JSON nối tiếp.
        """
        message = str(error).lower()

        text_indicators = (
            "service temporarily unavailable",
            "an unknown error occurred",
            "pagination response has no valid data list",
            '"error_subcode":1504044',
            '"error_subcode": 1504044',
            '"subcode":1504044',
            '"subcode": 1504044',
            '"error_subcode":99',
            '"error_subcode": 99',
            '"subcode":99',
            '"subcode": 99',
        )

        return (
            error.status_code in (408, 425, 429)
            or (
                error.status_code is not None
                and error.status_code >= 500
            )
            or error.graph_code in RETRYABLE_GRAPH_CODES
            or error.graph_subcode in RETRYABLE_SUBCODES
            or any(marker in message for marker in text_indicators)
        )

    @staticmethod
    def _is_field_error(
        error: MetaAPIError,
    ) -> bool:
        """
        Nhận diện lỗi khi Meta từ chối một hoặc nhiều
        trường Insights không hợp lệ hoặc không được hỗ trợ.
        """

        if error.graph_code != 100:
            return False

        message = str(error).lower()

        field_indicators = (
            "unknown field",
            "nonexisting field",
            "non-existent field",
            "invalid field",
            "unsupported get request",
            "does not exist",
            "not a valid field",
            "cannot be used",
            "is not supported",
            "is not valid",
            "not valid for fields param",
        )

        return any(
            indicator in message
            for indicator in field_indicators
        )


    # =================================
    # REQUEST
    # =================================

    def _request(
        self,
        method: str,
        url: str,
        params: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Gửi request đến Meta Graph API.

        Có retry với lỗi tạm thời và rate limit.
        Không retry lỗi token hoặc quyền truy cập.
        """

        method = method.upper()

        if method != "GET":
            raise MetaAPIError(
                "Only GET requests are allowed by this collector."
            )

        if not url.startswith("https://graph.facebook.com/"):
            raise MetaAPIError(
                "Request URL is outside Meta Graph API."
            )

        request_params = dict(params or {})

        request_params["access_token"] = self.access_token

        last_error = None

        for attempt in range(MAX_RETRIES + 1):

            remaining = self._remaining_request_seconds()
            request_timeout = (
                REQUEST_TIMEOUT
                if remaining is None
                else min(float(REQUEST_TIMEOUT), remaining)
            )
            request_started = time.monotonic()
            try:

                response = self.session.get(
                    url,
                    params=request_params,
                    timeout=request_timeout,
                )

            except requests.RequestException as exc:

                self._record_request_attempt(
                    time.monotonic() - request_started
                )
                self._remaining_request_seconds()
                last_error = MetaAPIError(
                    f"Meta network request failed: {exc}"
                )

                if attempt >= MAX_RETRIES:
                    raise last_error from exc

                delay = min(
                    60,
                    (2 ** attempt) + random.uniform(0, 1),
                )

                logger.warning(
                    "Meta network retry %s/%s after %.1fs: %s",
                    attempt + 1,
                    MAX_RETRIES,
                    delay,
                    exc,
                )

                self._sleep_for_retry(delay)
                continue

            request_elapsed_seconds = time.monotonic() - request_started
            self._record_request_attempt(request_elapsed_seconds)

            try:
                payload = response.json()

            except ValueError:

                payload = {}

            response_telemetry = self._log_response_telemetry(
                url,
                response,
                request_elapsed_seconds,
                payload,
            )
            self._remaining_request_seconds()

            graph_error = self._extract_graph_error(
                payload
            )

            if response.ok and not graph_error:

                if not isinstance(payload, dict):
                    raise MetaAPIError(
                        "Meta returned an invalid JSON response.",
                        status_code=response.status_code,
                    )

                return payload

            graph_code = graph_error.get("code")
            graph_subcode = graph_error.get("error_subcode")
            error_type = graph_error.get("type")

            message = (
                graph_error.get("message")
                or response.text[:1000]
                or f"HTTP {response.status_code}"
            )

            error_details = dict(graph_error)
            if response_telemetry["fbtrace_id"]:
                error_details["fbtrace_id"] = response_telemetry["fbtrace_id"]
            if response_telemetry["rate_limit_usage"]:
                error_details["rate_limit_usage"] = (
                    response_telemetry["rate_limit_usage"]
                )
            if response_telemetry["estimated_time_to_regain_access"]:
                error_details["estimated_time_to_regain_access"] = (
                    response_telemetry["estimated_time_to_regain_access"]
                )

            error = MetaAPIError(
                message=message,
                status_code=response.status_code,
                graph_code=graph_code,
                graph_subcode=graph_subcode,
                error_type=error_type,
                details=error_details,
            )

            response_text_lower = response.text.lower()

            transient_text = any(
                marker in response_text_lower
                for marker in (
                    "service temporarily unavailable",
                    "an unknown error occurred",
                    "pagination response has no valid data list",
                    '"error_subcode":1504044',
                    '"error_subcode": 1504044',
                    '"subcode":1504044',
                    '"subcode": 1504044',
                    '"error_subcode":99',
                    '"error_subcode": 99',
                    '"subcode":99',
                    '"subcode": 99',
                )
            )

            retryable = (
                response.status_code in (
                    408,
                    425,
                    429,
                )
                or response.status_code >= 500
                or graph_code in RETRYABLE_GRAPH_CODES
                or graph_subcode in RETRYABLE_SUBCODES
                or transient_text
            )

            permanent = (
                graph_code in PERMANENT_GRAPH_CODES
                and graph_subcode not in RETRYABLE_SUBCODES
            )

            if permanent or not retryable:
                raise error

            regain_wait_seconds = self._estimate_regain_access_wait_seconds(
                response_telemetry["estimated_time_to_regain_access"]
            )
            if regain_wait_seconds is not None and regain_wait_seconds >= 300:
                error.details["defer_seconds"] = regain_wait_seconds
                logger.warning(
                    "Meta signaled access recovery in approximately %.1f minutes; "
                    "skipping futile immediate retries and deferring this task. "
                    "HTTP=%s code=%s subcode=%s fbtrace_id=%s",
                    regain_wait_seconds / 60,
                    response.status_code,
                    graph_code,
                    graph_subcode,
                    response_telemetry["fbtrace_id"] or "unavailable",
                )
                raise error

            # Meta commonly reports a zero regain estimate throughout a sustained
            # code 1/subcode 99 or subcode 1504044 outage, then exposes the actual
            # lockout window only after many timed-out retries. Stop early once
            # the same known outage has repeated; the task layer will persist it
            # and retry on a later workflow run without dropping any fields.
            repeated_meta_outage = (
                (graph_code == 1 and graph_subcode == 99)
                or graph_subcode == 1504044
            )
            if (
                repeated_meta_outage
                and attempt + 1 >= META_REPEAT_OUTAGE_DEFERRAL_ATTEMPTS
            ):
                error.details["defer_seconds"] = max(
                    META_REPEAT_OUTAGE_MIN_DEFER_SECONDS,
                    regain_wait_seconds or 0,
                )
                logger.warning(
                    "Meta repeated a known transient outage for %s consecutive "
                    "requests; deferring this task for at least %.1f minutes. "
                    "HTTP=%s code=%s subcode=%s fbtrace_id=%s",
                    attempt + 1,
                    error.details["defer_seconds"] / 60,
                    response.status_code,
                    graph_code,
                    graph_subcode,
                    response_telemetry["fbtrace_id"] or "unavailable",
                )
                raise error

            if attempt >= MAX_RETRIES:
                raise error

            retry_after = response.headers.get(
                "Retry-After"
            )

            try:
                delay = float(retry_after)
            except (TypeError, ValueError):
                delay = min(
                    60,
                    (2 ** attempt) + random.uniform(0, 1),
                )

            delay = max(
                1,
                min(delay, 120),
            )

            logger.warning(
                "Meta API retry %s/%s: HTTP=%s code=%s subcode=%s wait=%.1fs "
                "message=%s fbtrace_id=%s usage_headers=%s "
                "estimated_time_to_regain_access_min=%s",
                attempt + 1,
                MAX_RETRIES,
                response.status_code,
                graph_code,
                graph_subcode,
                delay,
                message[:300],
                response_telemetry["fbtrace_id"] or "unavailable",
                json.dumps(
                    response_telemetry["rate_limit_usage"],
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ) if response_telemetry["rate_limit_usage"] else "{}",
                response_telemetry["estimated_time_to_regain_access"] or "unavailable",
            )

            self._sleep_for_retry(delay)

        if last_error:
            raise last_error

        raise MetaAPIError(
            "Meta API request failed after retries."
        )

    # =================================
    # PAGINATION
    # =================================

    def _paginate(
        self,
        url: str,
        params: Optional[Dict[str, Any]] = None,
    ):
        """
        Đọc toàn bộ trang dữ liệu.

        Kiểm tra next URL và tránh lặp URL vô hạn.
        """

        current_url = url
        current_params = dict(params or {})

        current_params.setdefault(
            "limit",
            API_PAGE_LIMIT,
        )

        visited = set()

        while current_url:

            if current_url in visited:
                raise MetaAPIError(
                    "Meta pagination loop detected."
                )

            visited.add(current_url)

            if len(visited) > 10000:
                raise MetaAPIError(
                    "Meta pagination exceeded safety limit."
                )

            if current_url != url:
                current_url = self._validate_next_url(
                    current_url
                )

            payload = None
            data = None
            last_page_error = None

            for page_attempt in range(PAGINATION_EMPTY_DATA_RETRIES + 1):
                try:
                    payload = self._request(
                        "GET",
                        current_url,
                        current_params,
                    )
                except MetaAPIError:
                    # Lỗi Graph API thực đã được _request retry theo code/subcode.
                    # Không biến lỗi quyền/token thành lỗi phân trang.
                    raise

                if isinstance(payload, dict):
                    data = payload.get("data")
                else:
                    data = None

                if isinstance(data, list):
                    last_page_error = None
                    break

                last_page_error = MetaAPIError(
                    "Meta pagination response has no valid data list "
                    "(HTTP 200 with missing/non-list data).",
                    status_code=503,
                )

                if page_attempt >= PAGINATION_EMPTY_DATA_RETRIES:
                    break

                delay = min(
                    60,
                    PAGINATION_RETRY_BASE_SECONDS * (2 ** page_attempt)
                    + random.uniform(0, 3),
                )

                logger.warning(
                    "Meta pagination returned malformed page; retry %s/%s "
                    "after %.1fs. URL=%s",
                    page_attempt + 1,
                    PAGINATION_EMPTY_DATA_RETRIES,
                    delay,
                    current_url.split("?")[0],
                )
                self._sleep_for_retry(delay)

            if not isinstance(data, list):
                raise last_page_error or MetaAPIError(
                    "Meta pagination response has no valid data list.",
                    status_code=503,
                )

            for item in data:

                if not isinstance(item, dict):
                    raise MetaAPIError(
                        "Meta pagination returned a non-object row."
                    )

                yield item

            paging = payload.get("paging") or {}

            if not isinstance(paging, dict):
                raise MetaAPIError(
                    "Invalid Meta pagination metadata."
                )

            next_url = paging.get("next")

            if next_url:

                current_url = self._validate_next_url(
                    next_url
                )

                # next URL đã chứa query parameters.
                current_params = {}

            else:

                current_url = None

    # =================================
    # TOKEN VALIDATION
    # =================================

    def validate_token(self) -> Dict[str, Any]:

        payload = self._request(
            "GET",
            f"{GRAPH_API_BASE}/me",
            {
                "fields": "id,name",
            },
        )

        if not payload.get("id"):
            raise MetaAPIError(
                "Meta token validation returned no user ID."
            )

        logger.info(
            "Meta token valid. User ID=%s",
            payload.get("id"),
        )

        return payload

    # =================================
    # AD ACCOUNTS
    # =================================

    def get_ad_accounts(self) -> List[Dict[str, Any]]:
        """
        Lấy tất cả tài khoản quảng cáo mà token
        hiện tại có quyền truy cập.
        """

        url = f"{GRAPH_API_BASE}/me/adaccounts"

        params = {
            "fields": (
                "id,"
                "account_id,"
                "name,"
                "currency,"
                "account_status,"
                "timezone_name"
            ),
            "limit": API_PAGE_LIMIT,
        }

        accounts = []
        seen = set()

        for row in self._paginate(
            url,
            params,
        ):

            account_id = (
                row.get("account_id")
                or row.get("id")
            )

            if account_id is None:
                logger.warning(
                    "Skipping ad account without ID."
                )
                continue

            account_id = str(account_id).strip()

            if account_id.startswith("act_"):
                account_id = account_id[4:]

            if not account_id.isdigit():
                logger.warning(
                    "Skipping invalid account ID: %s",
                    account_id,
                )
                continue

            if account_id in seen:
                continue

            seen.add(account_id)

            account = dict(row)

            account["account_id"] = account_id
            account["id"] = account_id

            accounts.append(account)

        logger.info(
            "Meta ad accounts retrieved: %s",
            len(accounts),
        )

        return accounts

    # =================================
    # INSIGHT FIELD HELPERS
    # =================================

    def _required_insight_fields(
        self,
        level: str,
    ) -> Tuple[str, ...]:

        if level not in VALID_LEVELS:
            raise ValueError(
                f"Invalid insight level: {level}"
            )

        return tuple(dict.fromkeys(
            CORE_INSIGHT_FIELDS
            + LEVEL_FIELDS[level]
        ))

    def _optional_insight_fields(self) -> Tuple[str, ...]:

        return tuple(dict.fromkeys(
            OPTIONAL_INSIGHT_FIELDS
        ))

    @staticmethod
    def _insight_row_key(
        row: Dict[str, Any],
        level: str,
    ) -> Tuple[str, str, str, str]:
        """
        Khóa ghép để hợp nhất các nhóm field.

        Giữ cả date_stop nhằm tránh gộp nhầm
        những bản ghi có khoảng thời gian khác nhau.
        """

        object_field = {
            "campaign": "campaign_id",
            "adset": "adset_id",
            "ad": "ad_id",
        }[level]

        return (
            str(row.get("account_id", "")),
            str(row.get(object_field, "")),
            str(row.get("date_start", "")),
            str(row.get("date_stop", "")),
        )

    @staticmethod
    def _merge_insight_rows(rows, level: str) -> List[Dict[str, Any]]:
        """
        Merge duplicate rows returned by Insights field-splitting requests.

        The row dictionaries come from this client's private API response
        buffers. Reuse the first dictionary for each identity and merge later
        fields into it instead of making another shallow dict copy per row.
        The returned list takes ownership of those dictionaries.
        """
        merged = {}

        for row in rows:
            key = MetaAPIClient._insight_row_key(row, level)
            existing = merged.get(key)

            if existing is None:
                merged[key] = row
            else:
                existing.update(row)

        return list(merged.values())

    # =================================
    # INSIGHT REQUEST
    # =================================

    def _fetch_insight_field_set(
        self,
        url: str,
        base_params: Dict[str, Any],
        required_fields: Tuple[str, ...],
        optional_fields: Tuple[str, ...],
        level: str,
        report: Dict[str, Any],
        transient_retry: int = 0,
    ) -> List[Dict[str, Any]]:
        """
        Thử truy vấn nhóm trường.

        Nếu Meta báo lỗi trường:
        - Chia đôi nhóm optional.
        - Truy vấn lại từng nửa.
        - Nếu một trường đơn lẻ bị từ chối,
          ghi nhận và bỏ qua trường đó.
        - Nếu nhóm core bị lỗi, dừng vì không
          thể tạo bản ghi đáng tin cậy.
        """

        requested = tuple(dict.fromkeys(
            required_fields + optional_fields
        ))

        params = dict(base_params)

        params["fields"] = ",".join(requested)

        try:

            # Merge directly from the page iterator. This avoids materializing
            # a second full list of response-row references before the identity
            # map is built; only the current API page and merged result are held.
            rows = self._merge_insight_rows(
                self._paginate(url, params),
                level,
            )

            report["supported"].extend(
                optional_fields
            )

            return rows

        except MetaAPIError as exc:

            if isinstance(exc, MetaAPIRequestBudgetExceeded):
                raise

            # A transient Meta service error is not a field validation
            # failure. Retry this exact field group before giving up.
            # In particular, do not let a temporary outage during recursive
            # field splitting terminate the entire Backfill task immediately.
            transient = self._is_transient_meta_error(exc)

            if transient:
                if (getattr(exc, "details", None) or {}).get("defer_seconds"):
                    raise

                if transient_retry >= INSIGHTS_FIELD_SET_RETRIES:
                    # A service failure does not identify an unsupported
                    # field. Keep every requested field and fail the task so
                    # its checkpoint cannot advance with silently incomplete
                    # metrics. The next workflow run can retry the full group.
                    time_range = base_params.get("time_range", "")
                    logger.error(
                        "Meta Insights field group failed after %s extra retries "
                        "at level=%s optional_count=%s optional_fields=%s "
                        "time_range=%s error=%s",
                        transient_retry,
                        level,
                        len(optional_fields),
                        ",".join(optional_fields) or "(none)",
                        time_range,
                        str(exc)[:300],
                    )
                    raise

                delay = min(
                    120,
                    INSIGHTS_FIELD_SET_RETRY_BASE_SECONDS
                    * (2 ** transient_retry)
                    + random.uniform(0, 5),
                )

                logger.warning(
                    "Retrying Meta Insights field group %s/%s at level=%s "
                    "optional_count=%s after %.1fs: %s",
                    transient_retry + 1,
                    INSIGHTS_FIELD_SET_RETRIES,
                    level,
                    len(optional_fields),
                    delay,
                    str(exc)[:300],
                )
                self._sleep_for_retry(delay)

                return self._fetch_insight_field_set(
                    url=url,
                    base_params=base_params,
                    required_fields=required_fields,
                    optional_fields=optional_fields,
                    level=level,
                    report=report,
                    transient_retry=transient_retry + 1,
                )

            if not self._is_field_error(exc):
                raise

            if not optional_fields:

                logger.error(
                    "Meta rejected core insight fields at level=%s: %s",
                    level,
                    exc,
                )

                report["failed"].extend(
                    required_fields
                )

                raise

            if len(optional_fields) == 1:

                field = optional_fields[0]

                report["unsupported"].append(
                    field
                )

                logger.warning(
                    "Meta does not support insight field '%s' at level=%s",
                    field,
                    level,
                )

                return self._fetch_insight_field_set(
                    url=url,
                    base_params=base_params,
                    required_fields=required_fields,
                    optional_fields=(),
                    level=level,
                    report=report,
                    transient_retry=0,
                )

            middle = len(optional_fields) // 2

            left_fields = optional_fields[:middle]
            right_fields = optional_fields[middle:]

            logger.warning(
                "Meta rejected field group at level=%s. "
                "Splitting %s optional fields into %s and %s.",
                level,
                len(optional_fields),
                len(left_fields),
                len(right_fields),
            )

            left_rows = self._fetch_insight_field_set(
                url=url,
                base_params=base_params,
                required_fields=required_fields,
                optional_fields=left_fields,
                level=level,
                report=report,
            )

            right_rows = self._fetch_insight_field_set(
                url=url,
                base_params=base_params,
                required_fields=required_fields,
                optional_fields=right_fields,
                level=level,
                report=report,
            )

            # Merge with ownership of the private response rows; do not
            # allocate another dictionary for every row in each field group.
            return self._merge_insight_rows(
                chain(left_rows, right_rows),
                level,
            )

    # =================================
    # GET INSIGHTS
    # =================================

    def get_insights(
        self,
        account_id: str,
        level: str,
        since: str,
        until: str,
    ) -> List[Dict[str, Any]]:
        """
        Lấy Insights theo ngày cho một tài khoản
        ở cấp campaign, adset hoặc ad.

        Dữ liệu chỉ là thống kê quảng cáo tổng hợp.
        Không gọi Lead Ads forms hoặc lead records.
        """

        if level not in VALID_LEVELS:
            raise ValueError(
                f"Invalid insight level: {level}"
            )

        account_id = str(
            account_id
        ).strip()

        if account_id.startswith("act_"):
            account_id = account_id[4:]

        if not account_id.isdigit():
            raise ValueError(
                f"Invalid account ID: {account_id}"
            )

        try:
            start_date = time.strptime(
                since,
                "%Y-%m-%d",
            )
            end_date = time.strptime(
                until,
                "%Y-%m-%d",
            )
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "since and until must use YYYY-MM-DD format."
            ) from exc

        if start_date > end_date:
            raise ValueError(
                "since must not be after until."
            )

        if INSIGHTS_TIME_INCREMENT < 1:
            raise ValueError(
                "INSIGHTS_TIME_INCREMENT must be >= 1."
            )

        url = (
            f"{GRAPH_API_BASE}/act_{account_id}/insights"
        )

        required_fields = self._required_insight_fields(
            level
        )

        optional_fields = self._optional_insight_fields()

        report = {
            "requested": list(
                required_fields + optional_fields
            ),
            "supported": [],
            "unsupported": [],
            "failed": [],
        }

        base_params = {
            "level": level,
            "time_increment": INSIGHTS_TIME_INCREMENT,
            "time_range": json.dumps({
                "since": since,
                "until": until,
            }),
            "limit": API_PAGE_LIMIT,
        }

        logger.info(
            "Requesting Meta Insights: account=%s level=%s since=%s until=%s "
            "time_increment=%s fields=%s",
            account_id,
            level,
            since,
            until,
            INSIGHTS_TIME_INCREMENT,
            len(report["requested"]),
        )

        result = self._fetch_insight_field_set(
            url=url,
            base_params=base_params,
            required_fields=required_fields,
            optional_fields=optional_fields,
            level=level,
            report=report,
        )

        report["supported"] = sorted(
            set(report["supported"])
        )

        report["unsupported"] = sorted(
            set(report["unsupported"])
        )

        self.last_field_report = report

        logger.info(
            "Meta Insights completed: account=%s level=%s rows=%s "
            "supported_optional=%s unsupported_optional=%s",
            account_id,
            level,
            len(result),
            len(report["supported"]),
            len(report["unsupported"]),
        )

        if report["unsupported"]:
            logger.warning(
                "Unsupported Meta fields for account=%s level=%s: %s",
                account_id,
                level,
                ", ".join(report["unsupported"]),
            )

        return result
