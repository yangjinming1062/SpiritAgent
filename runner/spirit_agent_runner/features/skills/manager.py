import threading
from contextvars import ContextVar


class SkillManager:
    def __init__(self) -> None:
        self.mutation_lock = threading.RLock()


SKILL_MANAGER: ContextVar[SkillManager] = ContextVar("skill_manager")
