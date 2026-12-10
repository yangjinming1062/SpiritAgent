import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

_CAPACITY = 500
_TTL_SECONDS = 60.0


@dataclass(slots=True)
class BufferedFrame:
    seq: int
    frame: dict[str, Any]
    event_id: int | None
    timestamp: float = 0.0
    attempted: bool = False


class ReplayBuffer:
    """保存已写出但未 ACK 的帧，待发送帧由 writer 队列持有。"""

    def __init__(self) -> None:
        self._frames: OrderedDict[int, BufferedFrame] = OrderedDict()
        self._overflow_cancels: OrderedDict[int, BufferedFrame] = OrderedDict()
        self.max_seq = 0
        self.sent_seq = 0

    def append(self, frame: dict[str, Any], event_id: int | None) -> BufferedFrame:
        self.max_seq += 1
        frame["params"]["seq"] = self.max_seq
        return BufferedFrame(self.max_seq, frame, event_id)

    def record_sent(self, entry: BufferedFrame) -> None:
        self.sent_seq = entry.seq
        entry.timestamp = time.monotonic()
        self._frames[entry.seq] = entry
        self._prune(entry.timestamp)

    def ack(self, seq: int) -> int:
        count = 0
        for window in (self._overflow_cancels, self._frames):
            while window and next(iter(window)) <= seq:
                window.popitem(last=False)
                count += 1
        return count

    def replay_since(self, last_seq: int) -> list[BufferedFrame] | None:
        self._prune(time.monotonic())
        if not 0 <= last_seq <= self.sent_seq:
            return None
        entries = []
        for window in (self._frames, self._overflow_cancels):
            for seq in reversed(window):
                if seq <= last_seq:
                    break
                entries.append(window[seq])
        if len(entries) != self.sent_seq - last_seq:
            return None
        entries.reverse()
        return entries

    def recent_cancels(self) -> list[BufferedFrame]:
        self._prune(time.monotonic())
        return [
            entry
            for window in (self._overflow_cancels, self._frames)
            for entry in window.values()
            if entry.frame["params"]["type"] == "tool.cancel"
        ]

    def _prune(self, now: float) -> None:
        cutoff = now - _TTL_SECONDS
        while self._frames:
            oldest = next(iter(self._frames.values()))
            if oldest.timestamp >= cutoff and len(self._frames) <= _CAPACITY:
                break
            self._frames.popitem(last=False)
            if oldest.timestamp >= cutoff and oldest.frame["params"]["type"] == "tool.cancel":
                # 完整恢复没有取消快照，容量裁剪时仍保留已发送的取消指令。
                self._overflow_cancels[oldest.seq] = oldest
        while self._overflow_cancels:
            if (
                next(iter(self._overflow_cancels.values())).timestamp >= cutoff
                and len(self._overflow_cancels) <= _CAPACITY
            ):
                break
            self._overflow_cancels.popitem(last=False)
