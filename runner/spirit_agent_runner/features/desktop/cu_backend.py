import time
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any


@dataclass
class UIElement:
    index: int
    role: str
    label: str = ""
    # Win 为截图坐标；mac 取 driver frame。
    bounds: tuple[int, int, int, int] = (0, 0, 0, 0)

    def center(self) -> tuple[int, int]:
        x, y, w, h = self.bounds
        return x + w // 2, y + h // 2


@dataclass
class CaptureResult:
    mode: str
    width: int
    height: int
    png_b64: str | None = None
    elements: list[UIElement] = field(default_factory=list)
    app: str = ""
    window_title: str = ""
    image_mime_type: str = "image/png"
    # 不完整原因随结果交给模型。
    note: str = ""


@dataclass
class ActionResult:
    ok: bool
    action: str
    message: str = ""
    meta: dict[str, Any] = field(default_factory=dict)


# app= 哨兵指向桌面壳层（mac: Finder/Dock；Win: Progman/Shell_TrayWnd）。
DESKTOP_SENTINELS: frozenset[str] = frozenset({"screen", "desktop", "fullscreen", "all"})


class ComputerUseBackend(ABC):
    """坐标一律是最近一次截图内的像素（窗口左上角为原点）；key 与 modifiers 收到的是规范化后的键名。"""

    _last_capture_mode = "som"

    @abstractmethod
    def start(self) -> None: ...

    @abstractmethod
    def stop(self) -> None: ...

    @abstractmethod
    def is_available(self) -> bool: ...

    @abstractmethod
    def capture(self, mode: str, app: str | None) -> CaptureResult:
        """app 为空时截取前台窗口；截取对象成为后续输入动作的目标。"""

    @abstractmethod
    def recapture(self) -> CaptureResult:
        """用最近成功捕获的模式重新检查当前目标窗口。"""

    @abstractmethod
    def click(
        self,
        *,
        element: int | None,
        x: int | None,
        y: int | None,
        button: str,
        click_count: int,
        modifiers: list[str] | None,
    ) -> ActionResult: ...

    @abstractmethod
    def drag(
        self,
        *,
        from_element: int | None,
        to_element: int | None,
        from_xy: tuple[int, int] | None,
        to_xy: tuple[int, int] | None,
        button: str,
        modifiers: list[str] | None,
    ) -> ActionResult: ...

    @abstractmethod
    def scroll(
        self,
        *,
        direction: str,
        amount: int,
        element: int | None,
        x: int | None,
        y: int | None,
        modifiers: list[str] | None,
    ) -> ActionResult: ...

    @abstractmethod
    def type_text(self, text: str) -> ActionResult: ...

    @abstractmethod
    def key(self, keys: list[str]) -> ActionResult: ...

    @abstractmethod
    def list_apps(self) -> list[dict[str, Any]]: ...

    @abstractmethod
    def focus_app(self, app: str, bring_to_front: bool) -> ActionResult: ...

    @abstractmethod
    def set_value(self, value: str, element: int | None) -> ActionResult: ...

    def wait(self, seconds: float) -> ActionResult:
        # 上限与工具校验一致，防后端被直接调用时超长等待。
        time.sleep(max(0.0, min(seconds, 30.0)))
        return ActionResult(ok=True, action="wait", message=f"waited {seconds:.2f}s")
