import time
from dataclasses import dataclass
from typing import Any

_CAPACITY = 500
_TTL_SECONDS = 60.0


@dataclass(slots=True)
class BufferedFrame:
    seq: int
    timestamp: float
    frame: dict[str, Any]
    sent: bool = False

    @property
    def is_tool_cancel(self) -> bool:
        return self.frame["params"].get("type") == "tool.cancel"


class ReplayBuffer:
    """JSON-RPC 事件帧的滑动窗口重放缓冲：单调递增 seq 供短时断线续接，dict 插入顺序即发送顺序。"""

    def __init__(self) -> None:
        self._buffer: dict[int, BufferedFrame] = {}
        self._overflow_cancels: dict[int, BufferedFrame] = {}
        self._current_seq: int = 0

    @property
    def max_seq(self) -> int:
        return self._current_seq

    def get_unsent(self, after_seq: int = 0, *, replay_cancels: bool = False) -> list[BufferedFrame]:
        if self._overflow_cancels:
            self._prune_overflow(time.monotonic() - _TTL_SECONDS)
        return [
            f
            for frames in (self._overflow_cancels, self._buffer)
            for f in frames.values()
            if f.seq > after_seq and (not f.sent or (replay_cancels and f.is_tool_cancel))
        ]

    def is_sent(self, seq: int) -> bool:
        entry = self.get_frame(seq)
        return entry is not None and entry.sent

    def get_frame(self, seq: int) -> BufferedFrame | None:
        return self._buffer.get(seq) or self._overflow_cancels.get(seq)

    def mark_sent(self, seq: int) -> None:
        """将单帧标记为已发送（不删除：ack 是唯一删除路径，重放窗口内未确认帧仍可补发）。"""
        if (f := self.get_frame(seq)) is not None:
            f.sent = True

    def append(self, frame: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        """为事件帧分配单调递增的 seq（写入 ``params.seq``）并入缓冲。"""
        self._current_seq += 1
        seq = self._current_seq
        stamped_frame = {**frame, "params": {**frame["params"], "seq": seq}}
        now = time.monotonic()
        self._buffer[seq] = BufferedFrame(seq=seq, timestamp=now, frame=stamped_frame)
        self._prune(now)
        return seq, stamped_frame

    def ack(self, ack_seq: int) -> int:
        """裁剪 seq <= ack_seq 的所有帧，返回被裁剪的数量。"""
        count = 0
        for frames in (self._overflow_cancels, self._buffer):
            while frames:
                oldest_key = next(iter(frames))
                if oldest_key > ack_seq:
                    break
                del frames[oldest_key]
                count += 1
        return count

    def discard(self, seq: int) -> None:
        """删除未受理的帧；序号空洞要求客户端恢复完整状态。"""
        self._buffer.pop(seq, None)
        self._overflow_cancels.pop(seq, None)

    def replay_since(self, last_seq: int) -> list[BufferedFrame] | None:
        """返回 seq > last_seq 的所有帧；last_seq 之后已有帧被裁剪或序号失同步时返回 None，调用方走完整状态同步。"""
        self._prune(time.monotonic())
        # 客户端 seq 超过服务端（网关重建 / 服务重启后 seq 重置）→ 失同步
        if last_seq < 0 or last_seq > self._current_seq:
            return None
        if last_seq == self._current_seq:
            return []
        frames = [f for window in (self._overflow_cancels, self._buffer) for f in window.values() if f.seq > last_seq]
        if len(frames) != self._current_seq - last_seq:
            return None
        return frames

    def _prune(self, now: float) -> None:
        """裁剪超过 TTL 或超出容量的帧。"""
        cutoff = now - _TTL_SECONDS
        while self._buffer:
            oldest_key = next(iter(self._buffer))
            oldest = self._buffer[oldest_key]
            if oldest.timestamp >= cutoff and len(self._buffer) <= _CAPACITY:
                break
            del self._buffer[oldest_key]
            if oldest.timestamp >= cutoff and oldest.is_tool_cancel:
                # 完整恢复依赖各业务快照。取消没有快照，容量裁剪时保留原序号等待确认。
                self._overflow_cancels[oldest_key] = oldest
        self._prune_overflow(cutoff)

    def _prune_overflow(self, cutoff: float) -> None:
        while self._overflow_cancels:
            oldest_seq = next(iter(self._overflow_cancels))
            if self._overflow_cancels[oldest_seq].timestamp >= cutoff and len(self._overflow_cancels) <= _CAPACITY:
                break
            del self._overflow_cancels[oldest_seq]
