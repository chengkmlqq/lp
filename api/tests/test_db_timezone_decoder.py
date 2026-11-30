"""LP-154：PG 无时区列读出被误标 UTC，导致全库时间显示快 8 小时。

覆盖「库存 +08 naive → 读出端 decoder 转 UTC → API 输出 Z 字符串 → 前端 +08
显示为原始本地时间」的完整链路，并验证 plain timestamp 与 timestamptz 两类
loader 的差异化处理（aware 值不得被二次 replace）。
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest

from app.core.database import (
    _aware_to_utc,
    _local_tz_from_name,
    _make_utc_loaders,
    _naive_local_to_utc,
)
from app.schemas.task_monitor import TaskMonitorTaskItem

SHANGHAI = ZoneInfo("Asia/Shanghai")


def _fake_context(tz_name: str):
    """构造带 TimeZone / DateStyle 参数的假 psycopg 连接上下文。"""

    def _pg_parameter_status(name: bytes):
        if name == b"DateStyle":
            return b"ISO, MDY"
        if name == b"TimeZone":
            return tz_name.encode()
        return None

    pgconn = SimpleNamespace(parameter_status=_pg_parameter_status)
    connection = SimpleNamespace(
        pgconn=pgconn,
        info=SimpleNamespace(parameter_status=lambda name: tz_name),
    )
    return SimpleNamespace(connection=connection)


class TestLocalTimezoneResolution:
    def test_session_timezone_names_and_posix_offset(self):
        probe = datetime(2026, 11, 30)
        assert _local_tz_from_name("Asia/Shanghai").utcoffset(probe) == timedelta(hours=8)
        assert _local_tz_from_name("+08").utcoffset(probe) == timedelta(hours=8)
        assert _local_tz_from_name("Etc/UTC").utcoffset(probe) == timedelta(0)
        # 取不到会话时区时回退 Asia/Shanghai
        assert _local_tz_from_name(None).utcoffset(probe) == timedelta(hours=8)

    def test_naive_values_are_interpreted_in_session_timezone(self):
        stored = datetime(2026, 11, 30, 10, 13, 57, 473116)
        # 会话时区 +08：10:13 本地 → 02:13 UTC
        assert _naive_local_to_utc(stored, SHANGHAI) == datetime(
            2026, 11, 30, 2, 13, 57, 473116, tzinfo=timezone.utc
        )
        # 会话时区 UTC：值本来就是 UTC naive，保持原样
        assert _naive_local_to_utc(stored, timezone.utc) == stored.replace(
            tzinfo=timezone.utc
        )

    def test_aware_values_are_only_converted_not_replaced(self):
        aware = datetime(2026, 11, 30, 10, 13, 57, 473116, tzinfo=SHANGHAI)
        expected = datetime(2026, 11, 30, 2, 13, 57, 473116, tzinfo=timezone.utc)
        # plain timestamp loader 收到 aware 值也不能 replace
        assert _naive_local_to_utc(aware, SHANGHAI) == expected
        # timestamptz loader 保持 astimezone，aware 值不被二次 replace
        assert _aware_to_utc(aware) == expected
        assert _aware_to_utc(None) is None


class TestFullDisplayChain:
    def test_db_naive_to_api_z_to_frontend_local(self):
        """任务监控「开始时间」不再快 8 小时（LP-154 验收要点 1、4）。"""
        # 1) 库中 timestamp without time zone 的实际值：北京时间 10:13（naive）
        stored = datetime(2026, 11, 30, 10, 13, 57, 473116)

        # 2) 读出端按会话时区 +08 还原并转 UTC
        utc_value = _naive_local_to_utc(stored, _local_tz_from_name("Asia/Shanghai"))
        assert utc_value == datetime(
            2026, 11, 30, 2, 13, 57, 473116, tzinfo=timezone.utc
        )

        # 3) Pydantic 序列化：API 输出 UTC Z 字符串
        payload = TaskMonitorTaskItem(
            task_id="task-1",
            name="demo",
            state="SUCCESS",
            started_at=utc_value,
        ).model_dump_json()
        raw = json.loads(payload)["started_at"]
        assert raw == "2026-11-30T02:13:57.473116Z"

        # 4) 前端 dayjs(value) 按浏览器 +08 解析，回到原始本地墙上时间
        frontend_local = datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone(
            SHANGHAI
        )
        assert frontend_local.replace(tzinfo=None) == stored


class TestPsycopgUtcLoaders:
    def test_plain_timestamp_loader_uses_session_timezone(self):
        pytest.importorskip("psycopg")
        from psycopg import _oids
        from psycopg.types.datetime import TimestampLoader

        ts_loader_cls, _, _, _ = _make_utc_loaders()
        loader = ts_loader_cls(
            _oids.TIMESTAMP_OID, context=_fake_context("Asia/Shanghai")
        )
        stored = datetime(2026, 11, 30, 10, 13, 57, 473116)
        with patch.object(TimestampLoader, "load", return_value=stored):
            result = loader.load(b"unused")
        assert result == datetime(
            2026, 11, 30, 2, 13, 57, 473116, tzinfo=timezone.utc
        )

    def test_timestamptz_loader_converts_aware_without_replace(self):
        pytest.importorskip("psycopg")
        from psycopg import _oids
        from psycopg.types.datetime import TimestamptzLoader

        _, _, tstz_loader_cls, _ = _make_utc_loaders()
        loader = tstz_loader_cls(
            _oids.TIMESTAMPTZ_OID, context=_fake_context("Asia/Shanghai")
        )
        aware = datetime(2026, 11, 30, 10, 13, 57, 473116, tzinfo=SHANGHAI)
        with patch.object(TimestamptzLoader, "load", return_value=aware):
            result = loader.load(b"unused")
        assert result == datetime(
            2026, 11, 30, 2, 13, 57, 473116, tzinfo=timezone.utc
        )


class TestMysqlDecoderUnchanged:
    def test_mysql_datetime_is_still_labeled_utc(self):
        """MySQL 写 DATETIME 按 UTC 墙上时间，标注 UTC 的行为保持不变。"""
        pymysql = pytest.importorskip("pymysql")
        from pymysql.constants import FIELD_TYPE

        decoder = pymysql.converters.conversions[FIELD_TYPE.DATETIME]
        result = decoder("2026-11-30 02:13:57")
        assert result.tzinfo == timezone.utc
