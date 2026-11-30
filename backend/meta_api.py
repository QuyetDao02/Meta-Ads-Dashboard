import json
import logging
import random
import re
import time

from typing import Iterator, List, Optional
from urllib.parse import parse_qs, urlsplit

import requests

from config import (
    API_PAGE_LIMIT,
    GRAPH_API_BASE,
    MAX_RETRIES,
    META_ACCESS_TOKEN,
    REQUEST_TIMEOUT,
)

logger = logging.getLogger(__name__)


class MetaAPIError(Exception):
    """Lỗi trả về từ Meta Graph API."""


class MetaAPIClient:

    def __init__(self):
        if not META_ACCESS_TOKEN:
            raise MetaAPIError(
                "META_ACCESS_TOKEN chưa được cấu hình."
            )

        self.session = requests.Session()

        self.session.headers.update({
            "Accept": "application/json",
            "User-Agent": "Meta-Ads-Dashboard/1.0",
        })

    # =====================================
    # REQUEST WITH RETRY
    # =====================================

    def _request(
        self,
        url: str,
        params: Optional[dict] = None,
    ) -> dict:

        request_params = dict(params or {})

        try:
            url_has_token = bool(
                parse_qs(
                    urlsplit(url).query
                ).get("access_token")
            )
        except ValueError as exc:
            raise MetaAPIError(
                "URL Meta API không hợp lệ."
            ) from exc
        
        if "access_token" not in request_params and not url_has_token:
            request_params["access_token"] = META_ACCESS_TOKEN

        permanent_codes = {
            10, 100, 190, 200
        }

        retryable_codes = {
            1, 2, 4, 17, 32, 613
        }

        retryable_subcodes = {
            1504044,
        }

        total_attempts = max(1, MAX_RETRIES)

        for attempt in range(total_attempts):

            try:
                response = self.session.get(
                    url,
                    params=request_params,
                    timeout=REQUEST_TIMEOUT,
                )

                try:
                    payload = response.json()
                except ValueError:
                    payload = {}

                if not isinstance(payload, dict):
                    payload = {}

                if response.ok and "error" not in payload:
                    return payload

                error = payload.get("error") or {}

                if not isinstance(error, dict):
                    error = {}

                code = error.get("code")
                subcode = error.get("error_subcode")

                try:
                    code = (
                        int(code)
                        if code is not None
                        else None
                    )
                except (TypeError, ValueError):
                    code = None

                try:
                    subcode = (
                        int(subcode)
                        if subcode is not None
                        else None
                    )
                except (TypeError, ValueError):
                    subcode = None

                message = error.get(
                    "message",
                    response.text[:500],
                )

                status = response.status_code

                retryable_http = (
                    status >= 500
                    or status in (408, 425, 429)
                )

                retryable_graph = (
                    code in retryable_codes
                    or subcode in retryable_subcodes
                )

                permanent_graph = (
                    code in permanent_codes
                )

                should_retry = (
                    retryable_http or retryable_graph
                ) and not permanent_graph

                if not should_retry:
                    raise MetaAPIError(
                        f"Meta API lỗi HTTP {status}, "
                        f"code={code}, subcode={subcode}: "
                        f"{message}"
                    )

                if attempt == total_attempts - 1:
                    raise MetaAPIError(
                        f"Meta API vẫn lỗi sau "
                        f"{total_attempts} lần thử. "
                        f"HTTP {status}, code={code}, "
                        f"subcode={subcode}: {message}"
                    )

                retry_after = response.headers.get(
                    "Retry-After"
                )

                try:
                    if retry_after:
                        wait_seconds = float(retry_after)
                    else:
                        wait_seconds = min(
                            5 * (2 ** attempt),
                            60,
                        )
                except (TypeError, ValueError):
                    wait_seconds = min(
                        5 * (2 ** attempt),
                        60,
                    )

                wait_seconds = min(
                    max(wait_seconds, 1),
                    120,
                )

                wait_seconds += random.uniform(0, 3)

                logger.warning(
                    "Meta API tạm lỗi: HTTP %s, "
                    "code=%s, subcode=%s. "
                    "Lần thử %s/%s. "
                    "Thử lại sau %.1f giây.",
                    status,
                    code,
                    subcode,
                    attempt + 1,
                    total_attempts,
                    wait_seconds,
                )

                time.sleep(wait_seconds)

            except requests.RequestException as exc:

                if attempt == total_attempts - 1:
                    raise MetaAPIError(
                        f"Không thể kết nối Meta API sau "
                        f"{total_attempts} lần thử: {exc}"
                    ) from exc

                wait_seconds = (
                    min(5 * (2 ** attempt), 60)
                    + random.uniform(0, 3)
                )

                logger.warning(
                    "Lỗi kết nối Meta API: %s. "
                    "Lần thử %s/%s. "
                    "Thử lại sau %.1f giây.",
                    exc,
                    attempt + 1,
                    total_attempts,
                    wait_seconds,
                )

                time.sleep(wait_seconds)

        raise MetaAPIError(
            "Meta API thất bại sau nhiều lần thử."
        )

        # =====================================
    # PAGINATION URL VALIDATION
    # =====================================

    @staticmethod
    def _validate_next_url(next_url: str) -> None:

        if not isinstance(next_url, str) or not next_url:
            raise MetaAPIError(
                "URL phân trang không hợp lệ."
            )

        try:
            parsed = urlsplit(next_url)
            expected = urlsplit(GRAPH_API_BASE)

            port = parsed.port

        except ValueError as exc:
            raise MetaAPIError(
                "Không phân tích được URL phân trang."
            ) from exc

        expected_path = expected.path.rstrip("/") + "/"

        if (
            parsed.scheme != "https"
            or parsed.hostname != "graph.facebook.com"
            or port not in (None, 443)
            or parsed.username is not None
            or parsed.password is not None
            or not parsed.path.startswith(expected_path)
            or parsed.fragment
        ):
            raise MetaAPIError(
                "Từ chối URL phân trang không thuộc "
                "Meta Graph API hợp lệ."
            )

    # =====================================
    # PAGINATION
    # =====================================

    def _paginate(
        self,
        url: str,
        params: Optional[dict] = None,
    ) -> Iterator[dict]:

        next_url = url
        next_params = params

        visited_urls = set()

        while next_url:

            self._validate_next_url(next_url)

            if next_url in visited_urls:
                raise MetaAPIError(
                    "Meta API trả về URL phân trang bị lặp."
                )

            visited_urls.add(next_url)

            payload = self._request(
                next_url,
                next_params,
            )

            data = payload.get("data")

            if not isinstance(data, list):
                raise MetaAPIError(
                    "Meta API trả về data không phải danh sách. "
                    "Không thể xác nhận dữ liệu đầy đủ."
                )

            for item in data:

                if not isinstance(item, dict):
                    raise MetaAPIError(
                        "Meta API trả về bản ghi không hợp lệ."
                    )

                yield item

            paging = payload.get("paging") or {}

            if not isinstance(paging, dict):
                raise MetaAPIError(
                    "Cấu trúc paging không hợp lệ."
                )

            next_url = paging.get("next")

            if next_url is not None:
                self._validate_next_url(next_url)

            next_params = None

    # =====================================
    # VALIDATE TOKEN
    # =====================================

    def validate_token(self) -> dict:

        payload = self._request(
            f"{GRAPH_API_BASE}/me",
            {
                "fields": "id,name"
            },
        )

        if not payload.get("id"):
            raise MetaAPIError(
                "Không thể xác thực Meta Access Token."
            )

        logger.info(
            "Xác thực token thành công: %s | %s",
            payload.get("id"),
            payload.get("name", ""),
        )

        return payload

    # =====================================
    # GET AD ACCOUNTS
    # =====================================

    
    def get_ad_accounts(self) -> List[dict]:

        fields = (
            "id,account_id,name,currency,"
            "account_status,timezone_name"
        )

        url = f"{GRAPH_API_BASE}/me/adaccounts"

        # Chỉ nhận kết quả sau khi phân trang hoàn tất.
        accounts = list(
            self._paginate(
                url,
                {
                    "fields": fields,
                    "limit": API_PAGE_LIMIT,
                },
            )
        )

        unique = {}

        for account in accounts:

            account_id = account.get("account_id")

            if account_id is None or account_id == "":
                raw_id = str(account.get("id") or "")

                if raw_id.startswith("act_"):
                    account_id = raw_id[4:]
                else:
                    account_id = raw_id

            account_id = str(account_id)

            # Kiểm tra Account ID phải là chuỗi số.
            if not re.fullmatch(r"[0-9]+", account_id):
                raise MetaAPIError(
                    "Meta trả về tài khoản có ID không hợp lệ. "
                    "Không cập nhật danh sách tài khoản để "
                    "tránh đánh dấu nhầm tài khoản mất quyền."
                )

            account["account_id"] = account_id
            account["id"] = f"act_{account_id}"

            unique[account_id] = account

        result = list(unique.values())

        logger.info(
            "Tìm thấy %s tài khoản quảng cáo hợp lệ.",
            len(result),
        )

        return result


        # =====================================
    # INSIGHT FIELDS - EXTENDED COLLECTOR
    # =====================================

    # Các trường tối thiểu phải có để Dashboard
    # và processor hiện tại tiếp tục hoạt động.
    @staticmethod
    def _required_insight_fields(level: str) -> List[str]:
        fields = [
            "account_id",
            "account_name",
            "date_start",
            "date_stop",
            "spend",
            "impressions",
            "actions",
        ]

        if level == "campaign":
            fields += [
                "campaign_id",
                "campaign_name",
            ]
        elif level == "adset":
            fields += [
                "campaign_id",
                "campaign_name",
                "adset_id",
                "adset_name",
            ]
        elif level == "ad":
            fields += [
                "campaign_id",
                "campaign_name",
                "adset_id",
                "adset_name",
                "ad_id",
                "ad_name",
            ]
        else:
            raise ValueError(f"Level không hợp lệ: {level}")

        return fields

    @staticmethod
    def _optional_insight_fields() -> List[str]:
        """
        Các trường Insights mở rộng.

        Meta có thể không hỗ trợ một số trường tùy loại
        tài khoản, mục tiêu, quyền và phiên bản API.
        Truy vấn sẽ tự chia nhỏ nếu Meta từ chối trường.
        """

        return [
            # Phân phối
            "reach",
            "frequency",
            "impressions",
            "social_spend",

            # Chi phí
            "cpm",
            "cpp",
            "cpc",
            "ctr",
            "cost_per_inline_link_click",
            "cost_per_unique_click",
            "cost_per_outbound_click",
            "cost_per_thruplay",

            # Click và traffic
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

            # Hành động và chuyển đổi
            "actions",
            "action_values",
            "cost_per_action_type",
            "cost_per_unique_action_type",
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
            "thruplay_watched_actions",

            # Xếp hạng quảng cáo
            "quality_ranking",
            "engagement_rate_ranking",
            "conversion_rate_ranking",

            # Tương tác
            "estimated_ad_recallers",
            "estimated_ad_recall_rate",
        ]

    @staticmethod
    def _insight_row_key(row: dict, level: str) -> str:
        """
        Ghép các kết quả truy vấn mở rộng thành một bản ghi.
        Không dùng tên chiến dịch làm khóa.
        """

        object_id = {
            "campaign": row.get("campaign_id"),
            "adset": row.get("adset_id"),
            "ad": row.get("ad_id"),
        }.get(level)

        return "|".join([
            str(row.get("account_id") or ""),
            level,
            str(object_id or ""),
            str(row.get("date_start") or ""),
            str(row.get("date_stop") or ""),
        ])

    
    def _fetch_insight_field_set(
        self,
        url: str,
        base_params: dict,
        fields: List[str],
        level: str,
    ) -> List[dict]:
        """
        Truy vấn bộ fields mở rộng.

        Khi Meta từ chối field:
        - Chia nhỏ nhóm field để xác định field lỗi.
        - Bỏ qua field không hỗ trợ.
        - Luôn truy vấn lại bộ field bắt buộc để không mất dữ liệu.
        """

        required = self._required_insight_fields(level)
        required = list(dict.fromkeys(required))

        fields = list(dict.fromkeys(fields))

        params = dict(base_params)
        params["fields"] = ",".join(fields)

        try:
            return list(self._paginate(url, params))

        except MetaAPIError as exc:
            error_text = str(exc).lower()

            field_error = (
                "code=100" in error_text
                or "unknown field" in error_text
                or "nonexisting field" in error_text
                or "non-existing field" in error_text
                or "unsupported get request" in error_text
            )

            optional = [
                field for field in fields
                if field not in required
            ]

            if not field_error or not optional:
                raise

            # Chỉ còn một field lỗi:
            # bỏ field đó và lấy lại dữ liệu bằng fields bắt buộc.
            if len(optional) == 1:

                invalid_field = optional[0]

                logger.warning(
                    "Meta không hỗ trợ field '%s' "
                    "| level=%s | Truy vấn lại fields bắt buộc.",
                    invalid_field,
                    level,
                )

                required_params = dict(base_params)
                required_params["fields"] = ",".join(required)

                return list(
                    self._paginate(url, required_params)
                )

            # Chia đôi danh sách fields mở rộng.
            middle = len(optional) // 2

            groups = [
                optional[:middle],
                optional[middle:],
            ]

            merged = {}

            for group in groups:

                sub_fields = list(dict.fromkeys(
                    required + group
                ))

                rows = self._fetch_insight_field_set(
                    url=url,
                    base_params=base_params,
                    fields=sub_fields,
                    level=level,
                )

                for row in rows:

                    key = self._insight_row_key(
                        row,
                        level,
                    )

                    if key not in merged:
                        merged[key] = dict(row)
                    else:
                        merged[key].update(row)

            # Nếu không có nhóm nào trả dữ liệu,
            # thử lại bằng bộ fields bắt buộc.
            if not merged:

                logger.warning(
                    "Không lấy được dữ liệu từ các nhóm fields mở rộng. "
                    "Đang truy vấn lại fields bắt buộc | level=%s",
                    level,
                )

                required_params = dict(base_params)
                required_params["fields"] = ",".join(required)

                return list(
                    self._paginate(url, required_params)
                )

            return list(merged.values())


    # =====================================
    # GET INSIGHTS
    # =====================================

    def get_insights(
        self,
        account_id: str,
        level: str,
        since: str,
        until: str,
    ) -> List[dict]:

        normalized_id = str(account_id).replace(
            "act_", ""
        )

        if not normalized_id.isdigit():
            raise MetaAPIError(
                f"Account ID không hợp lệ: {account_id}"
            )

        if level not in ("campaign", "adset", "ad"):
            raise ValueError(
                f"Level không hợp lệ: {level}"
            )

        url = (
            f"{GRAPH_API_BASE}/act_"
            f"{normalized_id}/insights"
        )

        base_params = {
            "level": level,
            "time_increment": 1,
            "time_range": json.dumps({
                "since": since,
                "until": until,
            }),
            "limit": API_PAGE_LIMIT,
        }

        required = self._required_insight_fields(level)
        optional = self._optional_insight_fields()

        fields = list(dict.fromkeys(required + optional))

        rows = self._fetch_insight_field_set(
            url=url,
            base_params=base_params,
            fields=fields,
            level=level,
        )

        logger.info(
            "META INSIGHTS | account=%s | level=%s | "
            "%s đến %s | rows=%s | fields_requested=%s",
            normalized_id,
            level,
            since,
            until,
            len(rows),
            len(fields),
        )

        if rows:
            sample_fields = sorted({
                key
                for row in rows[:20]
                for key in row.keys()
            })

            logger.info(
                "META FIELDS RECEIVED | account=%s | level=%s | %s",
                normalized_id,
                level,
                ",".join(sample_fields),
            )

        return rows
