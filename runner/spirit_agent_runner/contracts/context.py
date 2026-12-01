from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager
from contextvars import ContextVar

from .tooling import ToolContext

_CURRENT: ContextVar[ToolContext | None] = ContextVar("runner_call", default=None)


def current_context() -> ToolContext:
    context = _CURRENT.get()
    return context if context is not None else ToolContext()


@contextmanager
def bind_context[T](variable: ContextVar[T], value: T) -> Iterator[None]:
    token = variable.set(value)
    try:
        yield
    finally:
        variable.reset(token)


def invocation_scope(context: ToolContext) -> AbstractContextManager[None]:
    return bind_context(_CURRENT, context)
