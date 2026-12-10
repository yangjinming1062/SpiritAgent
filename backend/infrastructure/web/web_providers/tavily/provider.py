import json
from contextlib import nullcontext
from typing import Any

from infrastructure.logger import get_logger
from infrastructure.network import read_capped_response, trusted_service_async_client
from infrastructure.web.web_providers.base import (
    WebDocument,
    WebSearchData,
    WebSearchItem,
    WebSearchProvider,
    WebSearchResult,
)

logger = get_logger(__name__)

TAVILY_TIMEOUT = 60
TAVILY_DEFAULT_BASE_URL = "https://api.tavily.com"
# 模块级客户端保持连接池预热——每次新建都要重新走 TLS 握手。
_HTTP_CLIENT = trusted_service_async_client(TAVILY_DEFAULT_BASE_URL, timeout=TAVILY_TIMEOUT)


async def aclose_tavily() -> None:
    await _HTTP_CLIENT.aclose()


def _normalize_tavily_search_results(response: dict[str, Any]) -> WebSearchResult:
    """将 Tavily ``/search`` 响应映射为 ``{success, data: {web: [...]}}`` 格式。"""
    results = response.get("results")
    if not isinstance(results, list):
        raise ValueError("Invalid Tavily search results")
    web_results = [
        WebSearchItem(
            title=result.get("title", ""),
            url=result["url"],
            description=result.get("content", ""),
            position=i + 1,
        )
        for i, result in enumerate(results)
    ]
    return WebSearchResult(success=True, data=WebSearchData(web=web_results))


def _failed_document(url: str, error: str) -> WebDocument:
    return WebDocument(url=url, title="", content="", error=error)


def _normalize_tavily_documents(response: dict[str, Any], fallback_url: str = "") -> list[WebDocument]:
    """将 Tavily ``/extract`` 响应映射为标准文档；失败项（``failed_results``、``failed_urls``）转为带 ``error`` 字段的条目而非抛错。"""
    results = response.get("results")
    if not isinstance(results, list):
        raise ValueError("Invalid Tavily extraction results")
    documents: list[WebDocument] = []
    for result in results:
        if not isinstance(result, dict):
            continue
        url = result.get("url", fallback_url)
        if not isinstance(url, str) or not url:
            continue
        try:
            documents.append(
                WebDocument(
                    url=url,
                    title=result.get("title", ""),
                    content=result.get("raw_content", "") or result.get("content", ""),
                )
            )
        except ValueError:
            documents.append(_failed_document(url, "Tavily returned invalid document fields"))
    documents.extend(
        _failed_document(url, str(fail.get("error") or "extraction failed"))
        for fail in response.get("failed_results") or []
        if isinstance(fail, dict) and isinstance((url := fail.get("url", fallback_url)), str) and url
    )
    documents.extend(
        _failed_document(url, "extraction failed")
        for url in response.get("failed_urls") or []
        if isinstance(url, str) and url
    )
    return documents


class TavilyWebSearchProvider(WebSearchProvider):
    def __init__(self, *, api_key: str = "", base_url: str = "") -> None:
        self._api_key = api_key.strip()
        self._base_url = base_url.strip().rstrip("/") or TAVILY_DEFAULT_BASE_URL

    @property
    def name(self) -> str:
        return "tavily"

    @property
    def display_name(self) -> str:
        return "Tavily"

    def is_available(self) -> bool:
        return bool(self._api_key)

    def supports_extract(self) -> bool:
        return True

    def missing_credential_message(self) -> str:
        # Tavily 是目前唯一支持 extract 的供应商，``web_extract`` 因缺凭据失败时模型看到的就是这条文案；配置由运维在管理后台完成。
        return "Web page extraction is not configured on this server, so web_extract is unavailable."

    async def _request(self, endpoint: str, payload: dict[str, Any]) -> dict[str, Any]:
        """调用方先经 is_available 确认密钥存在。"""
        client_context = (
            nullcontext(_HTTP_CLIENT)
            if self._base_url == TAVILY_DEFAULT_BASE_URL
            else trusted_service_async_client(self._base_url, timeout=TAVILY_TIMEOUT)
        )
        logger.info("Tavily request", extra={"endpoint": endpoint})
        async with (
            client_context as client,
            client.stream("POST", endpoint, json={**payload, "api_key": self._api_key}) as response,
        ):
            response.raise_for_status()
            body = await read_capped_response(
                response, max_bytes=16 * 1024 * 1024, too_large=ValueError("Tavily response too large")
            )
        result = json.loads(body)
        if not isinstance(result, dict):
            raise ValueError("Invalid Tavily response")
        return result

    async def search(self, query: str, limit: int = 5) -> WebSearchResult:
        try:
            logger.debug("Tavily search", extra={"limit": limit})
            raw = await self._request(
                "search",
                {"query": query, "max_results": min(limit, 20), "include_raw_content": False, "include_images": False},
            )
            return _normalize_tavily_search_results(raw)
        except Exception as exc:
            logger.warning("Tavily search error", extra={"error_type": type(exc).__name__})
            return WebSearchResult(success=False, error="Tavily search failed")

    async def extract(self, urls: list[str]) -> list[WebDocument]:
        try:
            logger.info("Tavily extract", extra={"url_count": len(urls)})
            raw = await self._request("extract", {"urls": urls, "include_images": False})
            return _normalize_tavily_documents(raw, fallback_url=urls[0] if len(urls) == 1 else "")
        except Exception as exc:
            logger.warning("Tavily extract error", extra={"error_type": type(exc).__name__})
            return [_failed_document(u, "Tavily extract failed") for u in urls]
