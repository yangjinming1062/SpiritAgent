"""refs/ref-cache；_lock 保护 _last_refs/_generation，禁止跨越 CDP I/O（锁内快照→释放→I/O→写回）。"""

import asyncio
import json
import logging
import re
import secrets
import threading
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from spirit_agent_runner.features.browser.dialog_manager import DialogBlockedError
from spirit_agent_runner.features.browser.engine.dom_snapshot import build_snapshot_text
from spirit_agent_runner.infrastructure.async_bridge import safe_schedule_threadsafe

logger = logging.getLogger(__name__)

COORD_REF_PATTERN = re.compile(r"^@?(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$")
_SCROLL_OFFSET_EXPR = "({x: window.pageXOffset||0, y: window.pageYOffset||0})"
# StaticText 无 scrollIntoView，滚其父元素。
_SCROLL_INTO_VIEW_FN = (
    "function() { const el = this.nodeType === 1 ? this : this.parentElement;"
    " if (el) el.scrollIntoView({block: 'center', inline: 'center'}); }"
)


@dataclass(frozen=True)
class SessionIds:
    active: str | None
    page: str | None
    root_frame: str


CdpSendAsync = Callable[..., Awaitable[dict[str, Any]]]
CdpSendSync = Callable[..., dict[str, Any]]
EvaluateRuntimeSync = Callable[..., dict[str, Any]]
LoopProvider = Callable[[], asyncio.AbstractEventLoop | None]
SessionIdsProvider = Callable[[], SessionIds]


class Refs:
    def __init__(
        self,
        *,
        cdp_send_async: CdpSendAsync,
        send_cdp_sync: CdpSendSync,
        evaluate_runtime: EvaluateRuntimeSync,
        loop_provider: LoopProvider,
        session_ids_provider: SessionIdsProvider,
    ) -> None:
        self._cdp_async = cdp_send_async
        self._send_cdp = send_cdp_sync
        self._evaluate_runtime = evaluate_runtime
        self._loop_provider = loop_provider
        self._session_ids_provider = session_ids_provider

        self._lock = threading.Lock()
        self._last_refs: dict[str, dict[str, Any]] = {}
        # 导航自增代次；写回时代次已变则丢弃。
        self._generation = 0

    def note_root_navigation(self) -> None:
        """主帧导航（含 reload）清空 ref 缓存；旧 DOM 已销毁，须重新快照。"""
        with self._lock:
            self._generation += 1
            self._last_refs.clear()

    def generation(self) -> int:
        with self._lock:
            return self._generation

    def record_som(self, elements: list[dict[str, Any]], generation: int) -> bool:
        with self._lock:
            if generation != self._generation:
                return False
            self._last_refs = {key: entry for key, entry in self._last_refs.items() if not entry.get("is_visual")}
            for el in elements:
                if isinstance(key := el.get("ref_raw"), str):
                    self._last_refs[key] = el | {"is_visual": True}
            return True

    def require_current_ref(self, ref: str) -> None:
        normalized = str(ref).strip().removeprefix("@")
        with self._lock:
            if normalized not in self._last_refs:
                raise ValueError(f"Element {ref} is not in the current page snapshot; take a new snapshot first.")

    def snapshot_axtree(self, *, interactive_only: bool = False, max_depth: int = 50) -> dict[str, Any]:
        loop = self._loop_provider()
        if loop is None or not loop.is_running():
            return {"ok": False, "error": "Supervisor loop is not running"}

        async def _do_snapshot() -> dict[str, Any]:
            # 导航冲突重抓一次，仍冲突则报错。
            for _ in range(2):
                sids = self._session_ids_provider()
                sid = sids.active or sids.page
                if sid is None:
                    return {"ok": False, "error": "No active browser tab"}
                generation = self.generation()
                ax_resp = await self._cdp_async("Accessibility.getFullAXTree", {}, session_id=sid, timeout=15.0)
                if not isinstance(nodes := ax_resp.get("result", {}).get("nodes"), list):
                    return {"ok": False, "error": "Browser did not return an accessibility tree"}
                text, refs = build_snapshot_text(
                    nodes,
                    interactive_only=interactive_only,
                    max_depth=max_depth,
                    ref_prefix=f"e{secrets.token_hex(4)}-",
                )
                await self._inject_aria_refs_async(refs, session_id=sid)
                with self._lock:
                    current = self._session_ids_provider()
                    if generation == self._generation and sid == (current.active or current.page):
                        self._last_refs = {
                            key: entry for key, entry in self._last_refs.items() if entry.get("is_visual")
                        }
                        self._last_refs.update(refs)
                        return {"ok": True, "snapshot": text, "element_count": len(refs)}
            return {"ok": False, "error": "Page kept navigating while taking the snapshot; try again."}

        fut = safe_schedule_threadsafe(_do_snapshot(), loop)
        if fut is None:
            return {"ok": False, "error": "Supervisor loop unavailable"}
        try:
            return fut.result(timeout=20.0)
        except DialogBlockedError as exc:
            return {"ok": False, "error": str(exc), "dialog": exc.dialog.to_dict()}
        except Exception as exc:
            fut.cancel()
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    async def _inject_aria_refs_async(self, refs: dict[str, dict[str, Any]], session_id: str) -> None:
        """把 AX 节点批量映射到 DOM，定位动作时按需计算坐标。"""
        by_backend: dict[int, str] = {}
        for key, ref in refs.items():
            if isinstance(backend_id := ref.get("backendNodeId"), int) and backend_id > 0:
                by_backend.setdefault(backend_id, key)
        if not by_backend:
            return

        node_ids = [0] * len(by_backend)
        try:
            await self._cdp_async("DOM.getDocument", {"depth": 0}, session_id=session_id, timeout=2.0)
            response = await self._cdp_async(
                "DOM.pushNodesByBackendIdsToFrontend",
                {"backendNodeIds": list(by_backend)},
                session_id=session_id,
                timeout=2.0,
            )
            pushed = response.get("result", {}).get("nodeIds", [])
            if len(pushed) == len(by_backend):
                node_ids = pushed
        except Exception as exc:
            logger.debug("Bulk AX node mapping unavailable: %s", exc)

        semaphore = asyncio.Semaphore(16)

        async def mark(node_id: int, backend_id: int, key: str) -> None:
            async with semaphore:
                try:
                    if node_id:
                        await self._cdp_async(
                            "DOM.setAttributeValue",
                            {"nodeId": node_id, "name": "aria-ref", "value": key},
                            session_id=session_id,
                            timeout=2.0,
                        )
                    else:
                        obj = await self._cdp_async(
                            "DOM.resolveNode",
                            {"backendNodeId": backend_id},
                            session_id=session_id,
                            timeout=2.0,
                        )
                        if object_id := obj.get("result", {}).get("object", {}).get("objectId"):
                            await self._cdp_async(
                                "Runtime.callFunctionOn",
                                {
                                    "objectId": object_id,
                                    "functionDeclaration": f"function() {{ this.setAttribute('aria-ref', {json.dumps(key)}); }}",
                                },
                                session_id=session_id,
                                timeout=2.0,
                            )
                except Exception as exc:
                    logger.debug("aria-ref injection failed for %s: %s", key, exc)

        await asyncio.gather(
            *(
                mark(node_id, backend_id, key)
                for node_id, (backend_id, key) in zip(node_ids, by_backend.items(), strict=True)
            )
        )

    @staticmethod
    def _raise_if_blocked(res: dict[str, Any]) -> None:
        """待决弹窗阻塞页面时直接报出弹窗，而不是继续走坐标兜底得到无关错误。"""
        if res.get("dialog"):
            raise ValueError(res.get("error", "The page is blocked by a JavaScript dialog"))

    def _object_center(self, obj_id: str, sid: str | None, *, scroll_into_view: bool) -> tuple[float, float] | None:
        if scroll_into_view:
            self._send_cdp(
                "Runtime.callFunctionOn",
                {"objectId": obj_id, "functionDeclaration": _SCROLL_INTO_VIEW_FN, "returnByValue": True},
                session_id=sid,
            )
        box = self._send_cdp("DOM.getBoxModel", {"objectId": obj_id}, session_id=sid)
        self._raise_if_blocked(box)
        if not box.get("ok"):
            return None
        content = box["result"].get("model", {}).get("content", [])
        if len(content) < 8:
            return None
        return (content[0] + content[2]) / 2.0, (content[1] + content[5]) / 2.0

    def resolve_ref_center(
        self, ref: str, *, scroll_into_view: bool = True, session_id: str | None = None
    ) -> tuple[float, float, str | None]:
        """解析当前标签页的 ref；AX 节点消失时要求重新检查页面。"""
        ref_str = str(ref).strip()
        if not ref_str:
            raise ValueError("Empty ref string")
        sids = self._session_ids_provider()
        sid = sids.active or sids.page
        if sid is None or (session_id is not None and session_id != sid):
            raise ValueError("The selected browser tab changed; take a new snapshot first")

        coord_m = COORD_REF_PATTERN.match(ref_str)
        if coord_m:
            return max(0.0, float(coord_m.group(1))), max(0.0, float(coord_m.group(2))), None

        normalized = ref_str[1:] if ref_str.startswith("@") else ref_str
        with self._lock:
            info = self._last_refs.get(normalized)
            generation = self._generation
        if info is None:
            raise ValueError(f"Element {ref} is not in the current page snapshot; take a new snapshot first.")

        def current_center(center: tuple[float, float], object_id: str | None) -> tuple[float, float, str | None]:
            current = self._session_ids_provider()
            if generation != self.generation() or (current.active or current.page) != sid:
                raise ValueError("The browser page changed while resolving the element; take a new snapshot first")
            return *center, object_id

        if backend_id := info.get("backendNodeId"):
            res = self._send_cdp("DOM.resolveNode", {"backendNodeId": backend_id}, session_id=sid, timeout=3.0)
            self._raise_if_blocked(res)
            obj_id = res["result"].get("object", {}).get("objectId") if res.get("ok") else None
            if obj_id and (center := self._object_center(obj_id, sid, scroll_into_view=scroll_into_view)):
                return current_center(center, obj_id)

        safe_ref = json.dumps(normalized)
        eval_res = self._send_cdp(
            "Runtime.evaluate",
            {
                "expression": f"document.querySelector('[aria-ref=' + {safe_ref} + ']') || document.querySelector('[data-spiritagent-som=' + {safe_ref} + ']')",
                "returnByValue": False,
            },
            session_id=sid,
            timeout=3.0,
        )
        self._raise_if_blocked(eval_res)
        if eval_res.get("ok"):
            res_val = eval_res.get("result", {}).get("result", {})
            obj_id = res_val.get("objectId")
            if (
                obj_id
                and res_val.get("subtype") != "null"
                and (center := self._object_center(obj_id, sid, scroll_into_view=scroll_into_view))
            ):
                return current_center(center, obj_id)

        if info.get("is_visual") and "page_cx" in info and "page_cy" in info:
            scroll_res = self._evaluate_runtime(_SCROLL_OFFSET_EXPR, session_id=sid)
            if not (scroll_res.get("ok") and isinstance(scroll_res.get("result"), dict)):
                raise ValueError(f"Element '{ref}' coordinate fallback failed: unable to evaluate page scroll offset")
            cur_sx, cur_sy = float(scroll_res["result"].get("x", 0)), float(scroll_res["result"].get("y", 0))
            adj_cx, adj_cy = float(info["page_cx"]) - cur_sx, float(info["page_cy"]) - cur_sy
            return current_center((adj_cx, adj_cy), None)

        raise ValueError(f"Element {ref} is no longer in the DOM; take a new snapshot first")

    def find_by_text(self, query: str, *, ref_only: bool = True, cap: int = 200) -> dict[str, Any]:
        safe_q = json.dumps(query.lower())
        # getBoundingClientRect 覆盖 fixed/in-flow；offsetParent 对 fixed/hidden 返回 null。
        js = (
            "(function(){"
            f"const q = {safe_q};"
            "const results = [];"
            "const treeWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);"
            "while(treeWalker.nextNode()) {"
            "  const el = treeWalker.currentNode;"
            "  const r = el.getBoundingClientRect();"
            "  if (r.width > 0 && r.height > 0 && (el.textContent || '').toLowerCase().includes(q)) {"
            "    const ref = el.getAttribute('aria-ref') || '';"
            "    results.push({ref: ref, tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 100)});"
            f"   if (results.length >= {cap}) break;"
            "  }"
            "}"
            "return results;"
            "})()"
        )
        res = self._evaluate_runtime(js)
        if not res.get("ok"):
            return {"ok": False, "error": res.get("error", "DOM search failed")}
        items = res.get("result", [])
        if not isinstance(items, list):
            return {"ok": False, "error": "Browser did not return search results"}
        with self._lock:
            for item in items:
                if isinstance(item, dict) and item.get("ref") not in self._last_refs:
                    item["ref"] = ""
        if ref_only:
            items = [item["ref"] for item in items if isinstance(item, dict) and item.get("ref")]
        return {"ok": True, "matches": items}

    def get_images(self) -> dict[str, Any]:
        return self._evaluate_runtime(
            "(function(){"
            "return Array.from(document.querySelectorAll('img')).map(img => ({"
            "  src: img.src || '', alt: img.alt || '',"
            "  width: img.naturalWidth || img.width || 0, height: img.naturalHeight || img.height || 0,"
            "  ref: img.getAttribute('aria-ref') || ''"
            "}));"
            "})()"
        )
