"""ATP / Wine 引擎执行并发闸门（LP-253）。

批量提交 74 个任务时，如果所有 celery worker 子进程同时拉起 wine/tpbig，
会把并发压力直接打到 Wine/ATP 与数据库上，触发引擎文件竞态与 DB 断连。
这里在**真正拉起引擎子进程之前**做全局并发上限（默认 3，可用
``ATP_ENGINE_MAX_CONCURRENCY`` 调整，设为 0 表示不限流）：

* 跨进程：在临时目录创建 N 个 slot 锁文件，使用 ``fcntl.flock`` 非阻塞争抢；
  celery prefork 的多个子进程、以及同进程内多个塔/绕击线程都共享同一组槽位。
* 锁随进程退出自动释放（flock 语义），不会因 worker 被 SIGKILL 留下死锁。
* 排队等待不占用引擎资源；等待期间定期打日志，便于定位积压。
"""

from __future__ import annotations

import contextlib
import logging
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Iterator

logger = logging.getLogger(__name__)

DEFAULT_ENGINE_MAX_CONCURRENCY = 3
_ENV_MAX_CONCURRENCY = "ATP_ENGINE_MAX_CONCURRENCY"
_ENV_SLOTS_DIR = "ATP_ENGINE_SLOTS_DIR"
_ENV_WAIT_TIMEOUT = "ATP_ENGINE_SLOT_WAIT_TIMEOUT"

_FALLBACK_SEMAPHORE: threading.BoundedSemaphore | None = None
_FALLBACK_LIMIT = 0
_FALLBACK_LOCK = threading.Lock()


def max_engine_concurrency() -> int:
    """引擎并发上限；<=0 表示不限流。"""
    raw = os.environ.get(_ENV_MAX_CONCURRENCY, "").strip()
    if not raw:
        return DEFAULT_ENGINE_MAX_CONCURRENCY
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_ENGINE_MAX_CONCURRENCY
    if value <= 0:
        return 0
    return min(value, 64)


def engine_slots_dir() -> Path:
    raw = os.environ.get(_ENV_SLOTS_DIR, "").strip()
    if raw:
        return Path(raw)
    return Path(tempfile.gettempdir()) / "lp-atp-engine-slots"


def _wait_timeout_seconds() -> float:
    raw = os.environ.get(_ENV_WAIT_TIMEOUT, "").strip()
    if not raw:
        return 0.0
    try:
        return max(0.0, float(raw))
    except ValueError:
        return 0.0


def _fallback_semaphore(limit: int) -> threading.BoundedSemaphore:
    global _FALLBACK_SEMAPHORE, _FALLBACK_LIMIT
    with _FALLBACK_LOCK:
        if _FALLBACK_SEMAPHORE is None or _FALLBACK_LIMIT != limit:
            _FALLBACK_SEMAPHORE = threading.BoundedSemaphore(limit)
            _FALLBACK_LIMIT = limit
        return _FALLBACK_SEMAPHORE


@contextlib.contextmanager
def engine_execution_slot(*, label: str = "") -> Iterator[None]:
    """占用一个全局引擎执行槽位；退出时释放。"""
    limit = max_engine_concurrency()
    if limit <= 0:
        yield
        return

    try:
        import fcntl
    except ImportError:  # pragma: no cover - 非 POSIX 开发环境兜底
        with _fallback_semaphore(limit):
            yield
        return

    slots_dir = engine_slots_dir()
    slots_dir.mkdir(parents=True, exist_ok=True)
    timeout = _wait_timeout_seconds()
    started = time.monotonic()
    last_log = started
    handle = None
    slot_index: int | None = None

    while handle is None:
        for idx in range(limit):
            slot_path = slots_dir / f"slot-{idx}.lock"
            try:
                candidate = open(slot_path, "a+")
            except OSError:
                continue
            try:
                fcntl.flock(candidate.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                candidate.close()
                continue
            handle = candidate
            slot_index = idx
            break
        if handle is not None:
            break
        now = time.monotonic()
        if timeout > 0 and (now - started) >= timeout:
            raise RuntimeError(
                f"等待 ATP 引擎并发槽位超时（{label or 'engine'}，上限={limit}，"
                f"已等待 {now - started:.0f}s）"
            )
        if now - last_log >= 15.0:
            logger.info(
                "[ATP引擎限流] %s 等待空闲槽位（上限=%d，已等待 %.0fs）",
                label or "engine",
                limit,
                now - started,
            )
            last_log = now
        time.sleep(0.1 + (threading.get_ident() % 7) * 0.02)

    if label:
        logger.debug("[ATP引擎限流] %s 获得槽位 slot-%s", label, slot_index)
    try:
        yield
    finally:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        finally:
            handle.close()
