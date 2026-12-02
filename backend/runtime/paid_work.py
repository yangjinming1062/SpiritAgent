"""维护边界暂停尚未提交的模型调用；已有进度保持可恢复。"""

from infrastructure.ai.error_classifier import LlmCallBlockedError

from runtime.user_maintenance import is_user_in_maintenance


class GenerationWorkPaused(LlmCallBlockedError):
    """制作暂时失去执行资格，调用链保留进度并将暂停交回任务所有者。"""

    def __init__(self, reason: str = "账户正在维护，未继续制作") -> None:
        super().__init__(reason)


def require_new_generation_call(user_id: int) -> None:
    if is_user_in_maintenance(user_id):
        raise GenerationWorkPaused
