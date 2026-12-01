from contextvars import ContextVar
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from spirit_agent_runner.features.browser.session import BrowserManager

BROWSER_MANAGER: ContextVar["BrowserManager"] = ContextVar("browser_manager")
