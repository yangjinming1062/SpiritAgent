"""已提交媒体成品的下载重试，不重新提交供应商任务。"""

import asyncio
from collections.abc import Awaitable, Callable
from functools import partial
from pathlib import Path

import httpx

from infrastructure.assets.asset_store import atomic_asset_writer
from infrastructure.async_io import run_blocking
from infrastructure.config import SETTINGS
from infrastructure.logger import get_logger
from infrastructure.network import download_capped, iter_capped_response, open_download

logger = get_logger(__name__)
VIDEO_DOWNLOAD_ATTEMPTS = 3


async def _retry_media_download[T](download: Callable[[], Awaitable[T]]) -> T:
    """仅重试传输失败与 5xx，超限、协议及 4xx 保持确定失败。"""
    for attempt in range(VIDEO_DOWNLOAD_ATTEMPTS - 1):
        try:
            return await download()
        except (httpx.TransportError, httpx.HTTPStatusError) as exc:
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500:
                raise
            logger.warning("media download retry", extra={"attempt": attempt + 1, "error_type": type(exc).__name__})
            await asyncio.sleep(SETTINGS.video_gen_poll_interval_seconds * 2**attempt)
    return await download()


async def download_media_result(
    url: str, *, max_bytes: int, service_base_url: str, timeout: float | None = None
) -> bytes:
    return await _retry_media_download(
        partial(download_capped, url, max_bytes=max_bytes, timeout=timeout, service_base_url=service_base_url)
    )


async def download_media_result_file(url: str, target: Path, *, max_bytes: int, service_base_url: str) -> None:
    """流式写入由调用方管理的临时文件，每次重试从头开始。"""

    async def download() -> None:
        with atomic_asset_writer(target) as dest:
            async with open_download(url, service_base_url=service_base_url) as response:
                async for chunk in iter_capped_response(
                    response,
                    max_bytes=max_bytes,
                    too_large=ValueError(f"download exceeded size limit of {max_bytes} bytes"),
                    chunk_size=512 * 1024,
                ):
                    await run_blocking(dest.write, chunk)

    await _retry_media_download(download)
