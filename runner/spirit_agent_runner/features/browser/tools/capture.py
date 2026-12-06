import hashlib
import logging
import secrets
import threading
from typing import Any

from spirit_agent_runner.contracts.tooling import ToolDefinition, ToolOutcomeUnknown
from spirit_agent_runner.features.browser.camofox import is_camofox_mode
from spirit_agent_runner.features.browser.check import check_browser_cdp_requirements
from spirit_agent_runner.features.browser.helpers import (
    _get_downloads_dir,
    _safe_save_name,
    screenshot_multimodal_result,
)
from spirit_agent_runner.features.browser.schemas import (
    BROWSER_DOWNLOAD_SCHEMA,
    BROWSER_PDF_SCHEMA,
    BROWSER_SCREENSHOT_ELEMENT_SCHEMA,
)
from spirit_agent_runner.features.browser.tools._common import (
    browser_session,
    camofox_unsupported,
    guard_browser_url,
    no_supervisor,
)
from spirit_agent_runner.infrastructure.constants import get_spiritagent_dir

logger = logging.getLogger(__name__)


def browser_screenshot_element(ref: str, save_as: str | None = None) -> dict[str, Any]:
    """截取单个元素并把图片直接附到主对话上下文，同时保留本地文件。"""
    if is_camofox_mode():
        return camofox_unsupported("browser_screenshot_element")

    with browser_session() as supervisor:
        if supervisor is None:
            return no_supervisor()

        screenshots_dir = get_spiritagent_dir("cache/screenshots")
        screenshots_dir.mkdir(parents=True, exist_ok=True)
        out_path = screenshots_dir / _safe_save_name(save_as, f"element_{secrets.token_hex(4)}.png")

        res = supervisor.capture.screenshot_element(ref, path=out_path)
        if not res.get("ok"):
            return {"success": False, "error": res.get("error", "Failed to capture element screenshot")}
        return screenshot_multimodal_result(str(out_path))


def browser_pdf(
    save_as: str | None = None,
    landscape: bool = False,
    print_background: bool = True,
    paper_width: float = 8.5,
    paper_height: float = 11.0,
) -> dict[str, Any]:
    if is_camofox_mode():
        return camofox_unsupported("browser_pdf")

    with browser_session() as supervisor:
        if supervisor is None:
            return no_supervisor()

        pdf_dir = get_spiritagent_dir("cache/pdfs")
        pdf_dir.mkdir(parents=True, exist_ok=True)
        filename = _safe_save_name(save_as, f"page_{secrets.token_hex(4)}.pdf")
        out_path = pdf_dir / filename

        res = supervisor.capture.print_pdf(
            path=out_path,
            landscape=landscape,
            print_background=print_background,
            paper_width=paper_width,
            paper_height=paper_height,
        )
        if not res.get("ok"):
            return {"success": False, "error": res.get("error", "Failed to generate PDF")}

        with out_path.open("rb") as source:
            sha = hashlib.file_digest(source, "sha256").hexdigest()
        return {"success": True, "path": str(out_path), "sha256": sha}


def browser_download(
    ref_or_url: str, save_as: str | None = None, timeout_s: float = 30.0, cancel_token: threading.Event | None = None
) -> dict[str, Any]:
    """通过点击 ref 链接或导航至下载 URL 触发并等待文件下载。"""
    if is_camofox_mode():
        return camofox_unsupported("browser_download")

    if cancel_token is not None and cancel_token.is_set():
        return {"success": False, "error": "Caller cancelled before download", "cancelled": True}

    with browser_session() as supervisor:
        if supervisor is None:
            return no_supervisor()

        sessions = supervisor.pages.current_session()
        sid = sessions.active or sessions.page
        if sid is None or not sessions.root_frame:
            return {"success": False, "error": "No active tab for the download"}
        direct_url = None
        if ref_or_url.startswith(("http://", "https://")):
            direct_url, url_error = guard_browser_url(ref_or_url)
            if url_error is not None:
                return url_error
            expected_url = direct_url
        else:
            try:
                expected_url = supervisor.download_link(ref_or_url, sid)
            except (RuntimeError, ValueError) as exc:
                return {"success": False, "error": str(exc)}

        destination = _get_downloads_dir()
        # 浏览器在调用结束后仍可能写入。保留按 GUID 命名的暂存文件供核对。
        folder = destination.parent / ".browser-downloads"
        folder.mkdir(mode=0o700, exist_ok=True)
        network = expected_url is not None and supervisor.send_cdp("Network.enable", session_id=sid).get("ok")
        try:
            configured = supervisor.send_cdp(
                "Browser.setDownloadBehavior",
                {"behavior": "allowAndName", "eventsEnabled": True, "downloadPath": str(folder)},
                browser_scope=True,
            )
            if not configured.get("ok"):
                error = configured.get("error", "Browser would not initialize the download")
                if configured.get("outcome_unknown"):
                    raise ToolOutcomeUnknown(error)
                return {"success": False, "error": error}

            if cancel_token is not None and cancel_token.is_set():
                return {"success": False, "error": "Caller cancelled before download", "cancelled": True}

            with supervisor.downloads.track(
                lambda frame_id: supervisor.pages.is_frame_in_selected_tab(frame_id, sid), expected_url
            ):
                if direct_url is not None:
                    trigger = supervisor.send_cdp("Page.navigate", {"url": direct_url}, session_id=sid, timeout=5)
                else:
                    trigger = supervisor.click_ref(ref_or_url, wait_stable=False)
                    if not trigger.get("ok") and not trigger.get("outcome_unknown"):
                        return {"success": False, "error": trigger.get("error", "Could not click the download link")}
                result = supervisor.downloads.wait(timeout_s, cancel_token)
            if not result.get("ok"):
                error = result["error"]
                navigation = trigger.get("result", {})
                trigger_error = trigger.get("error") or navigation.get("errorText")
                if trigger_error and not (navigation.get("isDownload") and trigger_error == "net::ERR_ABORTED"):
                    error = f"{error}; browser reported: {trigger_error}"
                if result.get("outcome_unknown"):
                    staging = ", ".join(str(folder / guid) for guid in result["guids"]) or str(folder)
                    raise ToolOutcomeUnknown(f"{error}. Check browser downloads and staging at {staging}")
                return {"success": False, "error": error}
            target_name = _safe_save_name(save_as, result["filename"])
            path = destination / target_name
            staged_path = folder / result["guid"]
            try:
                staged_path.replace(path)
            except OSError as exc:
                return {
                    "success": False,
                    "error": f"Browser completed download but could not move {staged_path}: {exc}",
                }
            return {
                "success": True,
                "filename": target_name,
                "path": str(path),
                "guid": result["guid"],
                "source_url_verified": expected_url is not None,
            }
        finally:
            reset = supervisor.send_cdp("Browser.setDownloadBehavior", {"behavior": "default"}, browser_scope=True)
            if not reset.get("ok"):
                logger.warning("Could not restore browser download behavior: %s", reset.get("error"))
            if network:
                supervisor.send_cdp("Network.disable", session_id=sid)


def get_tool_definitions() -> list[ToolDefinition]:
    return [
        ToolDefinition(
            name="browser_screenshot_element",
            toolset_id="browser_automation",
            schema=BROWSER_SCREENSHOT_ELEMENT_SCHEMA,
            handler=lambda _context, args: browser_screenshot_element(
                ref=args.get("ref", ""), save_as=args.get("save_as")
            ),
            check_fn=check_browser_cdp_requirements,
            is_async=False,
        ),
        ToolDefinition(
            name="browser_pdf",
            toolset_id="browser_automation",
            schema=BROWSER_PDF_SCHEMA,
            handler=lambda _context, args: browser_pdf(
                save_as=args.get("save_as"),
                landscape=args.get("landscape", False),
                print_background=args.get("print_background", True),
                paper_width=args.get("paper_width", 8.5),
                paper_height=args.get("paper_height", 11.0),
            ),
            check_fn=check_browser_cdp_requirements,
            is_async=False,
        ),
        ToolDefinition(
            name="browser_download",
            toolset_id="browser_automation",
            schema=BROWSER_DOWNLOAD_SCHEMA,
            handler=lambda context, args: browser_download(
                ref_or_url=args.get("ref_or_url", ""),
                save_as=args.get("save_as"),
                timeout_s=args.get("timeout_s", 30.0),
                cancel_token=context.cancel_event,
            ),
            check_fn=check_browser_cdp_requirements,
            is_async=False,
        ),
    ]
