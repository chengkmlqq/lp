"""数据库瞬断重试工具（LP-253）。

高并发批量任务下，长耗时计算期间连接可能被数据库/网络层丢弃，表现为
``OperationalError`` / ``InterfaceError``，典型消息：
- PostgreSQL/psycopg: ``server closed the connection unexpectedly``、
  ``insufficient data in "D" message``、``lost synchronization with server``；
- MySQL/PyMySQL: ``2006 server has gone away``、``2013 Lost connection``。

这些错误属于连接级瞬断，业务操作本身幂等时重试即可恢复。统一的错误判定
放在这里，避免收尾提交、塔结果落库、资产物化、资产解析等路径各自维护一套
关键字而漏判。
"""

from __future__ import annotations

import logging
import time
from typing import Callable, TypeVar

logger = logging.getLogger(__name__)

T = TypeVar("T")

# 各驱动/数据库的瞬断消息关键字（统一小写匹配）。
_CONN_MARKERS = (
    "2006",
    "2013",
    "server has gone away",
    "lost connection",
    "connection timed out",
    "connection reset",
    "can't connect",
    "cannot connect now",
    "broken pipe",
    "read timeout",
    "write timeout",
    "server closed the connection unexpectedly",
    "insufficient data in",
    "lost synchronization with server",
    "ssl syscall error",
    "terminating connection",
    "connection already closed",
    "the connection is closed",
    "consumed input failed",
    "could not receive data",
    "no connection to the server",
    "admin shutdown",
    "connection refused",
    "connection aborted",
    "protocol violation",
    "synchronous command",
)


def _is_db_exception(exc: BaseException) -> bool:
    """判断异常是否来自 SQLAlchemy 数据库连接层（含原生 DBAPI 驱动异常）。"""
    try:
        from sqlalchemy.exc import DBAPIError, DisconnectionError, InterfaceError, OperationalError
    except Exception:  # pragma: no cover - SQLAlchemy 总是存在
        OperationalError = InterfaceError = DisconnectionError = DBAPIError = ()  # type: ignore[assignment]
    if isinstance(exc, (OperationalError, InterfaceError, DisconnectionError, DBAPIError)):
        return True
    module = type(exc).__module__ or ""
    return module.startswith(("psycopg", "pymysql", "sqlalchemy"))


def is_transient_db_error(exc: BaseException) -> bool:
    """连接级瞬断（可重试）返回 True；普通 SQL/约束错误返回 False。"""
    if not _is_db_exception(exc):
        return False
    # 异常链里可能包着原始驱动错误，消息一并检查。
    messages = [str(exc)]
    cause = getattr(exc, "__cause__", None)
    if cause is not None:
        messages.append(str(cause))
    orig = getattr(exc, "orig", None)
    if orig is not None:
        messages.append(str(orig))
    text = " | ".join(messages).lower()
    return any(marker in text for marker in _CONN_MARKERS)


def retry_on_db_error(
    func: Callable[[], T],
    *,
    attempts: int = 3,
    base_delay: float = 1.5,
    label: str = "",
    on_retry: Callable[[BaseException], None] | None = None,
) -> T:
    """执行 ``func``，遇连接级瞬断按退避重试；其它异常原样抛出。"""
    attempts = max(1, int(attempts))
    last_exc: BaseException | None = None
    for attempt in range(1, attempts + 1):
        try:
            return func()
        except Exception as exc:  # noqa: BLE001 - 仅对可重试的 DB 瞬断继续重试
            last_exc = exc
            if attempt >= attempts or not is_transient_db_error(exc):
                raise
            logger.warning(
                "[db] %s 遇连接瞬断，重试 %d/%d：%s",
                label or "操作",
                attempt,
                attempts,
                str(exc)[:240],
            )
            if on_retry is not None:
                try:
                    on_retry(exc)
                except Exception:  # noqa: BLE001 - rollback 失败不阻断重试
                    logger.debug("[db] %s 重试前清理失败", label or "操作", exc_info=True)
            if base_delay > 0:
                time.sleep(base_delay * attempt)
    assert last_exc is not None
    raise last_exc
