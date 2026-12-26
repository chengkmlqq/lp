"""问答 SSE 事件缓冲（进程内实现，迁移自 kb-compilation 的 qa_stream_store）。

问答生成与 HTTP 响应解耦：请求启动后台线程执行生成并追加事件到缓冲区，
HTTP 响应只负责从指定偏移读取事件。页面切走/刷新后可用 stream_id + after
续传，不丢已生成内容。

lp 保持轻量架构，不依赖 Redis：缓冲区放在进程内存，带 TTL 清理。
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from collections import defaultdict
from typing import Any

STREAM_TTL_SECONDS = 3600
# 未标记 done 且缓冲区这么久没有新事件，视为后台生成线程已死
STREAM_DEAD_IDLE_SECONDS = 120

_lock = threading.Lock()
_mem: dict[str, list[dict]] = defaultdict(list)
_mem_meta: dict[str, dict] = {}
_mem_done: set[str] = set()
_mem_last_append: dict[str, float] = {}
_mem_created: dict[str, float] = {}


def _cleanup_expired_locked() -> None:
    now = time.time()
    expired = [
        sid
        for sid, created in _mem_created.items()
        if now - created > STREAM_TTL_SECONDS
    ]
    for sid in expired:
        _mem.pop(sid, None)
        _mem_meta.pop(sid, None)
        _mem_done.discard(sid)
        _mem_last_append.pop(sid, None)
        _mem_created.pop(sid, None)


def new_stream_id() -> str:
    return uuid.uuid4().hex


def start_stream(stream_id: str, meta: dict[str, Any]) -> None:
    with _lock:
        _cleanup_expired_locked()
        _mem_meta[stream_id] = {k: str(v) for k, v in meta.items()}
        _mem[stream_id] = []
        _mem_done.discard(stream_id)
        _mem_created[stream_id] = time.time()
        _mem_last_append[stream_id] = time.time()


def append_event(stream_id: str, event: dict) -> None:
    with _lock:
        _mem[stream_id].append(event)
        _mem_last_append[stream_id] = time.time()


def mark_done(stream_id: str) -> None:
    with _lock:
        _mem_done.add(stream_id)


def is_done(stream_id: str) -> bool:
    with _lock:
        return stream_id in _mem_done


def read_events(stream_id: str, after: int = 0) -> list[dict]:
    with _lock:
        return list(_mem.get(stream_id, [])[after:])


def stream_length(stream_id: str) -> int:
    with _lock:
        return len(_mem.get(stream_id, []))


def stream_idle_seconds(stream_id: str) -> float:
    with _lock:
        if stream_id not in _mem:
            return float("inf")
        last = _mem_last_append.get(stream_id)
        if last is None:
            return float("inf")
        return max(0.0, time.time() - last)


def get_meta(stream_id: str) -> dict:
    with _lock:
        return dict(_mem_meta.get(stream_id, {}))


def dump_events(stream_id: str) -> str:
    """调试用：把事件序列化为 JSON 字符串。"""
    return json.dumps(read_events(stream_id), ensure_ascii=False)


__all__ = [
    "STREAM_DEAD_IDLE_SECONDS",
    "STREAM_TTL_SECONDS",
    "append_event",
    "dump_events",
    "get_meta",
    "is_done",
    "mark_done",
    "new_stream_id",
    "read_events",
    "start_stream",
    "stream_idle_seconds",
    "stream_length",
]
