import threading
from contextvars import ContextVar

from .operations import FileOperations
from .tracking import FileStateRegistry


class FileManager:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.operations: FileOperations | None = None
        self.state = FileStateRegistry()

    def clear(self) -> None:
        with self.lock:
            self.operations = None
            self.state.clear()

    def close(self) -> None:
        self.clear()


FILE_MANAGER: ContextVar[FileManager] = ContextVar("file_manager")
