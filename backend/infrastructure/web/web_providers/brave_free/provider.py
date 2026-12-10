import json

import httpx

from infrastructure.logger import get_logger
from infrastructure.network import read_capped_response, trusted_service_async_client
from infrastructure.web.web_providers.base import WebSearchData, WebSearchItem, WebSearchProvider, WebSearchResult

logger = get_logger(__name__)

# 模块级客户端保持连接池预热——每次新建都要重新走 TLS 握手。
_HTTP_CLIENT = trusted_service_async_client("https://api.search.brave.com", timeout=15)


async def aclose_brave() -> None:
    await _HTTP_CLIENT.aclose()


class BraveFreeWebSearchProvider(WebSearchProvider):
    def __init__(self, *, api_key: str = "") -> None:
        self._api_key = api_key.strip()

    @property
    def name(self) -> str:
        return "brave-free"

    @property
    def display_name(self) -> str:
        return "Brave Search (Free)"

    def is_available(self) -> bool:
        return bool(self._api_key)

    async def search(self, query: str, limit: int = 5) -> WebSearchResult:
        # Brave 的 `count` 上限为 20。
        count = max(1, min(int(limit), 20))

        try:
            async with _HTTP_CLIENT.stream(
                "GET",
                "res/v1/web/search",
                params={"q": query, "count": count, "result_filter": "web"},
                headers={"X-Subscription-Token": self._api_key, "Accept": "application/json"},
            ) as resp:
                resp.raise_for_status()
                data = json.loads(
                    await read_capped_response(
                        resp, max_bytes=4 * 1024 * 1024, too_large=ValueError("Brave Search response too large")
                    )
                )
            if not isinstance(data, dict) or data.get("type") != "search" or not isinstance(data.get("query"), dict):
                raise ValueError("Invalid Brave Search response")
            web = data.get("web")
            raw_results = [] if web is None else web.get("results") if isinstance(web, dict) else None
            if not isinstance(raw_results, list):
                raise ValueError("Invalid Brave Search results")
            web_results = [
                WebSearchItem(
                    title=r.get("title", ""),
                    url=r["url"],
                    description=r.get("description", ""),
                    position=i + 1,
                )
                for i, r in enumerate(raw_results[:count])
            ]
        except httpx.HTTPStatusError as exc:
            logger.warning("Brave Search HTTP error", extra={"status_code": exc.response.status_code})
            return WebSearchResult(success=False, error=f"Brave Search returned HTTP {exc.response.status_code}")
        except httpx.RequestError as exc:
            logger.warning("Brave Search request error", extra={"error_type": type(exc).__name__})
            return WebSearchResult(success=False, error="Could not reach Brave Search")
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError) as exc:
            logger.warning("Brave Search response parse error", extra={"error_type": type(exc).__name__})
            return WebSearchResult(success=False, error="Invalid Brave Search response")

        # 查询词来自对话内容，不写入日志
        logger.debug(
            "Brave Search complete",
            extra={"result_count": len(web_results), "raw_count": len(raw_results), "limit": limit},
        )

        return WebSearchResult(success=True, data=WebSearchData(web=web_results))
