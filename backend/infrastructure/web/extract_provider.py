from collections.abc import Awaitable, Callable

from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger
from infrastructure.network import validate_public_source_url
from infrastructure.web.web_providers.base import WebDocument, WebSearchProvider
from infrastructure.web.web_providers.brave_free.provider import BraveFreeWebSearchProvider, aclose_brave
from infrastructure.web.web_providers.ddgs.provider import DDGSWebSearchProvider
from infrastructure.web.web_providers.tavily.provider import TavilyWebSearchProvider, aclose_tavily

logger = get_logger(__name__)


async def aclose_web_providers() -> None:
    """lifespan 关闭时释放各供应商持有的长生命周期 ``httpx.AsyncClient`` 单例——``ddgs`` 不持有持久客户端。"""

    await aclose_brave()
    await aclose_tavily()


# 每个 dispatcher 种类的默认后端，也是配置了未知后端名时的回退目标。
_DEFAULT_BY_KIND: dict[str, str] = {"search": "ddgs", "extract": "tavily"}

# 凭据在调用时从 SETTINGS 读取，管理端热更新后下一次调用即生效。
_PROVIDER_FACTORIES: dict[str, Callable[[], WebSearchProvider]] = {
    "ddgs": DDGSWebSearchProvider,
    "brave-free": lambda: BraveFreeWebSearchProvider(api_key=SETTINGS.brave_search_api_key),
    "tavily": lambda: TavilyWebSearchProvider(api_key=SETTINGS.tavily_api_key, base_url=SETTINGS.tavily_base_url),
}


def _get_provider(name: str, *, kind: str) -> WebSearchProvider:
    """构造配置项中的供应商；未知名称回退到该 kind 的默认后端并记录错误，避免误配置静默失败。"""
    factory = _PROVIDER_FACTORIES.get(name)
    if factory is None:
        fallback = _DEFAULT_BY_KIND[kind]
        logger.error(
            "Unknown web provider, falling back", extra={"kind": kind, "provider_name": name, "fallback": fallback}
        )
        factory = _PROVIDER_FACTORIES[fallback]
    return factory()


def resolve_search_provider() -> WebSearchProvider:
    """解析配置中的搜索后端；不可用时回退到无需密钥的默认。仅搜索路径有此回退，extract 没有对应免密钥后端。"""
    provider = _get_provider(SETTINGS.web_search_backend or _DEFAULT_BY_KIND["search"], kind="search")
    if not provider.is_available() and provider.name != _DEFAULT_BY_KIND["search"]:
        logger.info(
            "Web search provider '%s' not configured; falling back to %s", provider.name, _DEFAULT_BY_KIND["search"]
        )
        provider = _get_provider(_DEFAULT_BY_KIND["search"], kind="search")
    return provider


def resolve_extract_provider() -> WebSearchProvider:
    # 与 web_extract 的 schema 可用性判定共用，统一走 web_extract_backend → web_search_backend → 默认 的链。
    selected = SETTINGS.web_extract_backend or SETTINGS.web_search_backend or _DEFAULT_BY_KIND["extract"]
    return _get_provider(selected, kind="extract")


def _source_error(url: str) -> str | None:
    try:
        validate_public_source_url(url)
    except ValueError as exc:
        return str(exc)
    return None


async def extract_public_documents(
    provider: WebSearchProvider, urls: list[str], *, before_extract: Callable[[], Awaitable[None]] | None = None
) -> list[WebDocument]:
    """逐项隔离不合规来源；只有实际转交的请求才触发提交前回调。"""
    accepted: dict[str, None] = {}
    results: list[WebDocument] = []
    for url in dict.fromkeys(urls):
        error = _source_error(url)
        if error is None:
            accepted[url] = None
        else:
            results.append(WebDocument(url=url, error=error))
    if not accepted:
        return results
    if before_extract is not None:
        await before_extract()
    unreported = set(accepted)
    extracted = await provider.extract(list(accepted))
    for doc in extracted:
        if not doc.error:
            if doc.url not in accepted and (error := _source_error(doc.url)) is not None:
                doc = WebDocument(url=doc.url, error=error)
            elif not doc.content or doc.content.isspace():
                doc = WebDocument(url=doc.url, error="The source did not return readable content")
        unreported.discard(doc.url)
        if len(accepted) == len(extracted) == 1 and not doc.error:
            # 单 URL 请求的有效重定向可以唯一归属。
            unreported.clear()
        results.append(doc)
    results.extend(
        WebDocument(url=url, error="The extraction provider did not report this URL")
        for url in accepted
        if url in unreported
    )
    return results
