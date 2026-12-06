"""调用日志在独立线程中原子发布认领与终态。"""

import asyncio
import hashlib
import json
import logging
import os
import re
import sqlite3
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import partial
from typing import Any, Literal

import psutil

from spirit_agent_runner.infrastructure.constants import get_spiritagent_home

logger = logging.getLogger(__name__)
_CALL_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}")
_RETENTION_SECONDS = 7 * 86400
_OWNER_LOST = "Runner stopped before confirming completion; side effects are unverified"
_SCHEMA = """
CREATE TABLE IF NOT EXISTS calls (
    call_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_started REAL NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('claimed','completed','failed','unknown')),
    claimed_at REAL NOT NULL, finished_at REAL, result TEXT, error TEXT
);
CREATE INDEX IF NOT EXISTS calls_finished ON calls(finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS calls_owner ON calls(owner_pid, owner_started) WHERE status = 'claimed';
"""

type TerminalStatus = Literal["completed", "failed", "unknown"]


class JournalUnavailable(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Claim:
    disposition: str
    result: Any = None
    error: str | None = None


def validate_call_id(call_id: str) -> None:
    if not _CALL_ID.fullmatch(call_id):
        raise ValueError("call_id contains unsupported characters")


def _owner_alive(pid: int, started: float) -> bool:
    try:
        return psutil.Process(pid).create_time() == started
    except psutil.NoSuchProcess:
        return False
    except (psutil.Error, OSError):
        # 暂时无法查询进程时保留认领。
        return True


class CallJournal:
    def __init__(self) -> None:
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="call-journal")
        self._db: sqlite3.Connection | None = None
        self._owner = (os.getpid(), psutil.Process().create_time())
        self._pending: dict[str, tuple[TerminalStatus, float, str | None, str | None]] = {}
        self._closed = False

    async def run[T](self, operation: Callable[..., T], *args: Any) -> T:
        if self._closed:
            raise JournalUnavailable("Call journal is closed")
        try:
            return await asyncio.get_running_loop().run_in_executor(self._pool, partial(operation, *args))
        except (sqlite3.Error, OSError) as error:
            logger.warning("Call journal operation failed: %s", error)
            raise JournalUnavailable("Call journal is temporarily unavailable") from error

    def open(self) -> sqlite3.Connection:
        if self._db is not None:
            return self._db
        directory = get_spiritagent_home() / "call-journal"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = directory / "calls.sqlite3"
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
        db = sqlite3.connect(path, timeout=0.05)
        try:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("PRAGMA synchronous = FULL")
            db.executescript(_SCHEMA)
            with db:
                now = time.time()
                db.execute(
                    "DELETE FROM calls WHERE finished_at IS NOT NULL AND finished_at < ?", (now - _RETENTION_SECONDS,)
                )
                owners = db.execute("SELECT DISTINCT owner_pid, owner_started FROM calls WHERE status = 'claimed'")
                for pid, started in owners.fetchall():
                    if not _owner_alive(pid, started):
                        db.execute(
                            "UPDATE calls SET status = 'unknown', finished_at = ?, error = ? "
                            "WHERE status = 'claimed' AND owner_pid = ? AND owner_started = ?",
                            (now, _OWNER_LOST, pid, started),
                        )
        except BaseException:
            db.close()
            raise
        self._db = db
        return db

    def claim(self, call_id: str, name: str, args: dict[str, Any]) -> Claim:
        validate_call_id(call_id)
        canonical = json.dumps([name, args], sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        fingerprint = hashlib.sha256(canonical.encode()).hexdigest()
        db = self.open()
        self._retry_pending(db)
        row = self._get(call_id)
        if row is None:
            if self._pending:
                raise JournalUnavailable("Call journal is waiting to persist previous results")
            with db:
                added = db.execute(
                    "INSERT INTO calls (call_id, fingerprint, owner_pid, owner_started, status, claimed_at) "
                    "VALUES (?, ?, ?, ?, 'claimed', ?) ON CONFLICT(call_id) DO NOTHING",
                    (call_id, fingerprint, *self._owner, time.time()),
                ).rowcount
            if added:
                return Claim("claimed")
            row = self._get(call_id)
            if row is None:
                raise JournalUnavailable("Call journal record disappeared during claim")
        if row["fingerprint"] != fingerprint:
            return Claim("conflict", error="This call_id already has a different tool or arguments")
        if row["status"] == "claimed":
            return Claim("claimed_elsewhere", error="The original call is still awaiting a terminal result")
        return Claim(row["status"], json.loads(row["result"]) if row["result"] is not None else None, row["error"])

    def _get(self, call_id: str) -> sqlite3.Row | None:
        db = self.open()
        row = db.execute("SELECT * FROM calls WHERE call_id = ?", (call_id,)).fetchone()
        if row is not None and row["status"] == "claimed":
            owner = (row["owner_pid"], row["owner_started"])
            if owner != self._owner and not _owner_alive(*owner):
                with db:
                    db.execute(
                        "UPDATE calls SET status = 'unknown', finished_at = ?, error = ? "
                        "WHERE call_id = ? AND status = 'claimed' AND owner_pid = ? AND owner_started = ?",
                        (time.time(), _OWNER_LOST, call_id, *owner),
                    )
                return db.execute("SELECT * FROM calls WHERE call_id = ?", (call_id,)).fetchone()
        return row

    def lookup(self, call_id: str) -> dict[str, Any]:
        validate_call_id(call_id)
        self._retry_pending(self.open(), call_id)
        row = self._get(call_id)
        if row is None:
            return {"call_id": call_id, "status": "not_found"}
        return {
            "call_id": call_id,
            "status": row["status"],
            "result": json.loads(row["result"]) if row["result"] is not None else None,
            "error": row["error"],
            "claimed_at": row["claimed_at"],
            "finished_at": row["finished_at"],
        }

    def _commit(self, db: sqlite3.Connection, call_id: str) -> None:
        receipt = self._pending[call_id]
        with db:
            updated = db.execute(
                "UPDATE calls SET status = ?, finished_at = ?, result = ?, error = ? "
                "WHERE call_id = ? AND status = 'claimed' AND owner_pid = ? AND owner_started = ?",
                (*receipt, call_id, *self._owner),
            ).rowcount
        if not updated:
            row = db.execute(
                "SELECT status, finished_at, result, error FROM calls WHERE call_id = ?", (call_id,)
            ).fetchone()
            if row is None or tuple(row) != receipt:
                del self._pending[call_id]
                raise JournalUnavailable("The original call no longer owns its journal record")
        del self._pending[call_id]

    def _retry_pending(self, db: sqlite3.Connection, call_id: str | None = None) -> None:
        pending = (call_id,) if call_id is not None else tuple(self._pending)
        for key in pending:
            if key in self._pending:
                try:
                    self._commit(db, key)
                except (sqlite3.Error, OSError, JournalUnavailable):
                    # 保留结果，并在下次查询或关闭时尝试提交。
                    break

    def finish(self, call_id: str, status: TerminalStatus, result: Any, error: str | None) -> None:
        encoded = (
            json.dumps(result, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
            if status == "completed"
            else None
        )
        self._pending[call_id] = (status, time.time(), encoded, error)
        self._commit(self.open(), call_id)

    def _close(self) -> None:
        if self._db is not None:
            try:
                self._retry_pending(self._db)
            finally:
                self._db.close()
        if self._pending:
            logger.error("Call journal closed with %d results awaiting persistence", len(self._pending))

    async def close(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                await asyncio.shield(asyncio.get_running_loop().run_in_executor(self._pool, self._close))
            finally:
                self._pool.shutdown(wait=False)
