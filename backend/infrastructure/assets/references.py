"""仅解析账户归属的资产引用，不读取业务状态。"""

import json
import re
from contextlib import suppress

from infrastructure.assets.asset_store import normalize_asset_reference

# 资产 token 尾随标点剥离集合；引用识别与回收共用同一取值。
ASSET_TOKEN_TRAILING_PUNCTUATION = ".!?，。；！"

_ASSET_TOKEN = re.compile(
    r"(?<![\w/-])(?:https?://[^\s<>\"'()\[\]{}]+)?(?:/api/companion/asset/|companion-assets/)[^\s<>\"'()\[\]{},;]+"
)


def asset_paths(value: object, user_id: int | None) -> set[str]:
    prefix = "companion-assets/" if user_id is None else f"companion-assets/{user_id}/"
    result: set[str] = set()

    def collect(reference: str) -> None:
        path = normalize_asset_reference(reference)
        if path.startswith(prefix):
            result.add(path)

    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, (list, tuple)):
            pending.extend(item)
        elif isinstance(item, str):
            # 无路径标识和转义的内联媒体不进入 URL 缓存，也不作全文正则匹配。
            if (
                "companion-assets/" not in item
                and "/api/companion/asset/" not in item
                and not any(ch in item for ch in "%\\\t\r\n")
            ):
                continue
            collect(item)
            for match in _ASSET_TOKEN.finditer(item):
                token = match.group(0).rstrip(ASSET_TOKEN_TRAILING_PUNCTUATION)
                if token != item:
                    collect(token)
            if item.lstrip().startswith(("{", "[", '"')):
                with suppress(ValueError, RecursionError):
                    pending.append(json.loads(item))
    return result
