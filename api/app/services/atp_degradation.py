"""ATP 参数/规则降级路径的可观测记录（线程/协程隔离）。

配置路径失败、未知塔型回落、k0/几何覆写失败等过去被静默吞掉的路径，
除写 warning 日志外，统一在此登记，由任务结果 ``external_execution`` 与
``result_warnings`` 输出，避免结果偏差无从追溯。
"""

from __future__ import annotations

from contextvars import ContextVar

_DEGRADATIONS: ContextVar[list[str] | None] = ContextVar("atp_degradations", default=None)
_PARAM_PATH: ContextVar[str | None] = ContextVar("atp_param_path", default=None)


def record_degradation(reason: str) -> None:
    """记录一条降级原因（去重保序）。"""
    text = str(reason).strip()
    if not text:
        return
    items = _DEGRADATIONS.get()
    if items is None:
        items = []
        _DEGRADATIONS.set(items)
    if text not in items:
        items.append(text)


def collect_degradations() -> list[str]:
    return list(_DEGRADATIONS.get() or [])


def reset_degradations() -> None:
    _DEGRADATIONS.set(None)
    _PARAM_PATH.set(None)


def record_param_path(path: str) -> None:
    _PARAM_PATH.set(path)


def param_path() -> str | None:
    return _PARAM_PATH.get()


__all__ = [
    "collect_degradations",
    "param_path",
    "record_degradation",
    "record_param_path",
    "reset_degradations",
]
