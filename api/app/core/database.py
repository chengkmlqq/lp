from collections.abc import Generator
from datetime import datetime, timedelta, timezone
from functools import lru_cache
import logging
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import JSON, create_engine, inspect, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from .config import get_settings

settings = get_settings()
logger = logging.getLogger(__name__)

# LP-154：PG 的 ``timestamp without time zone`` 列存的是「会话时区本地墙上时间」，不是 UTC。
# 写入端 utcnow() 返回 aware UTC，psycopg 落 naive 列时按会话时区（33.2 为
# Asia/Shanghai +08）换算后丢弃 tzinfo；读出端若直接 replace(tzinfo=UTC)，前端按 +08
# 再解析就会快 8 小时（任务监控「开始时间」10:13 被显示成 18:13）。
_DEFAULT_LOCAL_TZ_NAME = "Asia/Shanghai"


@lru_cache(maxsize=16)
def _local_tz_from_name(name: str | None):
    """把 PG TimeZone 参数值解析为 tzinfo，解析不了时回退 Asia/Shanghai / 固定 +08。

    PG 会话时区由 ``conn.info.parameter_status("TimeZone")`` 给出（如 Asia/Shanghai、
    Etc/UTC），也可能是 POSIX 偏移写法（如 +08、-05:00），ZoneInfo 不认识后者，单独解析。
    """
    if name:
        try:
            return ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError, OSError):
            # PostgreSQL 的 +08 表示 UTC+8，与 Python timezone 的符号方向一致。
            match = re.fullmatch(r"([+-])(\d{1,2})(?::?(\d{2}))?", name.strip())
            if match:
                sign = 1 if match.group(1) == "+" else -1
                offset = timedelta(
                    hours=int(match.group(2)),
                    minutes=int(match.group(3) or 0),
                )
                return timezone(sign * offset)
    try:
        return ZoneInfo(_DEFAULT_LOCAL_TZ_NAME)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        # 容器缺 tzdata 时仍能按北京时间 +08 处理。
        return timezone(timedelta(hours=8))


def _naive_local_to_utc(dt: "datetime | None", local_tz) -> "datetime | None":
    """plain timestamp 读出：naive 值按会话时区还原后再转 UTC（LP-154）。

    已是 aware 的值只做 astimezone，绝不 replace——避免把本来正确的时区改错。
    """
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=local_tz).astimezone(timezone.utc)
    return dt.astimezone(timezone.utc)


def _aware_to_utc(dt: "datetime | None") -> "datetime | None":
    """timestamptz 读出：psycopg 返回会话时区的 aware 值，直接转 UTC（LP-154）。"""
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(timezone.utc)
    # 理论上不会发生；保守按 UTC 处理，保持 LP-21 对意外 naive 值的行为。
    return dt.replace(tzinfo=timezone.utc)

# 可移植 JSON 列类型：PostgreSQL 上保持 JSONB（与既有 schema / 迁移完全一致），
# 其他方言（如单元测试使用的 SQLite）自动回退为通用 JSON，使 Base.metadata.create_all
# 能建表。历史遗留问题：模型直接用 postgresql.JSONB，导致测试在 SQLite 上
# `create_all` 抛 `UnsupportedCompilationError: can't render element of type JSONB`，
# ~120 个测试因此长期无法执行（详见 LP 权限/回归治理）。
JsonColumn = JSON().with_variant(JSONB(), "postgresql")

database_url = settings.resolved_database_url

# 方言标识：MySQL 支持（LP mysql 化改造）。true 时各服务层对 PG 专属
# SQL 语法（::cast / RETURNING / ON CONFLICT 等）走 MySQL 兼容分支。
DIALECT_IS_MYSQL = database_url.startswith("mysql")


def mysqlize_sql(sql: str) -> str:
    """将 PG 方言 SQL 转换为 MySQL 兼容版本（legacy 管理服务专用）。

    仅处理本项目实际出现的 PG 语法点：
      - ``X::text`` → ``CAST(X AS CHAR)``
      - ``CAST(x AS INTEGER)`` → ``CAST(x AS SIGNED)``
      - ``INSERT ... ON CONFLICT DO NOTHING`` → ``INSERT IGNORE ...``（去除 ON CONFLICT 子句）
      - ``INSERT ... RETURNING ...`` → ``INSERT``（RETURNING 子句裁剪；调用方在 MySQL 下
        通过 lastrowid / LAST_INSERT_ID() 取值兜底）
    """
    if not sql:
        return sql
    # ON CONFLICT DO NOTHING → INSERT IGNORE
    if re.search(r"(?i)\bON CONFLICT DO NOTHING\b", sql):
        sql = re.sub(r"(?is)\s+ON CONFLICT DO NOTHING\s*$", "", sql)
        sql = re.sub(r"(?i)^\s*INSERT\b", "INSERT IGNORE", sql)
    # CAST(x AS INTEGER) → CAST(x AS SIGNED)
    sql = re.sub(r"(?i)CAST\(([^()]*?)\s+AS\s+INTEGER\)", r"CAST(\1 AS SIGNED)", sql)
    # X::text → CAST(X AS CHAR)（负向前瞻避免命中 :: 双冒号其它语义）
    sql = re.sub(r"(?<![:.\w])([a-z_][a-z0-9_.]*)::text\b", r"CAST(\1 AS CHAR)", sql)
    # INSERT ... RETURNING 子句裁剪（MySQL 无 RETURNING）
    sql = re.sub(r"(?is)\s+RETURNING\b.*$", "", sql)
    # SET LOCAL lock_timeout = 'Ns' → SET SESSION innodb_lock_wait_timeout = N（MySQL）
    sql = re.sub(
        r"(?is)SET\s+LOCAL\s+lock_timeout\s*=\s*'(\d+)s'\s*;?",
        lambda m: f"SET SESSION innodb_lock_wait_timeout = {m.group(1)}",
        sql,
    )
    return sql


def dialect_text(sql: str):
    """按方言构造 sqlalchemy.text：MySQL 下自动做 PG→MySQL SQL 转换。"""
    if DIALECT_IS_MYSQL:
        return text(mysqlize_sql(sql))
    return text(sql)

connect_args: dict[str, Any] = {}
if database_url.startswith("sqlite"):
    connect_args["check_same_thread"] = False
elif database_url.startswith("postgresql"):
    schema = settings.resolved_db_schema
    if schema:
        connect_args["options"] = f"-csearch_path={schema}"

# SQLite 的默认连接池（内存库为 SingletonThreadPool）不接受 pool_size/max_overflow，
# 传了会直接抛 `TypeError: Invalid argument(s) 'max_overflow'` —— 这也是长期没人跑得通
# 全量单测的原因之一（conftest 默认就是内存 SQLite）。仅在非 SQLite 方言下启用连接池参数。
pool_kwargs: dict[str, Any] = {}
if not database_url.startswith("sqlite"):
    pool_kwargs = {
        "pool_size": 10,
        "max_overflow": 20,
        "pool_recycle": 300,
    }


def _install_pymysql_utc_decoder() -> None:
    """MySQL DATETIME 列无时区：读回的是 naive datetime（值为 UTC）。

    全库时间一律以 models.base.utcnow()（aware UTC）写入 MySQL，PyMySQL 读回后
    tzinfo 丢失，Pydantic 序列化输出「无时区后缀」的 ISO 字符串，浏览器 new Date()
    会按本地时区（+8）解析 → 系统日志等页面时间显示比实际晚 8 小时（2026-11-07）。

    在引擎创建前把 PyMySQL 的 DATETIME/TIMESTAMP 解码结果统一标注 UTC，
    使所有 API 的 datetime 输出带 +00:00，前端自动正确转换本地时区。
    项目内此前逐点 replace(tzinfo=timezone.utc) 的补丁（task_history_signals /
    flower_monitor 等）行为不变；auth_service 唯一的 naive 比较点已同步改为 aware。
    仅影响 pymysql 驱动；SQLite（单测）不受影响。PostgreSQL/psycopg 路径的时区
    解码由 ``_install_psycopg_utc_decoder`` 单独补全（见 LP-21、LP-154）。

    LP-154 核对：MySQL 侧无需同比修改。PyMySQL 写入 DATETIME 时直接格式化 datetime
    的墙上时间（不做会话时区换算），而 ORM 的 DateTime(timezone=True) 在 MySQL DDL
    中编译为 DATETIME（非 TIMESTAMP），因此库里存的仍是 UTC naive，标注 UTC 正确。
    """
    try:
        import pymysql
        from pymysql.constants import FIELD_TYPE
    except ImportError:
        return

    original_convert_datetime = pymysql.converters.convert_datetime

    def convert_datetime_utc(value: object) -> "datetime":
        parsed = original_convert_datetime(value)
        if parsed is not None and parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed

    # ⚠️ PyMySQL 2.x 的 Connection(conv=None) 默认从 converters.conversions（encoder+decoder
    # 合并大表）按 int key 拷贝出连接级 decoders；converters.decoders 在 2.x 不被默认链路使用。
    # 两张表都 patch，兼容 1.x（连接直接引用 decoders）与 2.x。
    for decoder_table in (
        pymysql.converters.conversions,
        pymysql.converters.decoders,
    ):
        decoder_table[FIELD_TYPE.DATETIME] = convert_datetime_utc
        decoder_table[FIELD_TYPE.TIMESTAMP] = convert_datetime_utc
    pymysql.converters.convert_datetime = convert_datetime_utc


def _make_utc_loaders():
    """构造 PG timestamp / timestamptz 的 UTC 归一化 loader 类（psycopg3 专用）。

    抽成独立工厂便于单测直接实例化 loader，验证「+08 naive → UTC aware」的转换链路。
    """
    from psycopg.types.datetime import (
        TimestampBinaryLoader,
        TimestampLoader,
        TimestamptzBinaryLoader,
        TimestamptzLoader,
    )

    def _connection_local_tz(loader) -> Any:
        """取当前连接的会话时区；取不到时回退 Asia/Shanghai。"""
        connection = getattr(loader, "connection", None)
        name = None
        if connection is not None:
            try:
                name = connection.info.parameter_status("TimeZone")
            except Exception:  # noqa: BLE001
                name = None
        return _local_tz_from_name(name)

    class _LocalTimestampMixin:
        """plain timestamp：naive 值按会话时区还原为 UTC。"""

        def _to_utc(self, dt: "datetime | None") -> "datetime | None":
            return _naive_local_to_utc(dt, _connection_local_tz(self))

    class _UtcTimestampLoader(_LocalTimestampMixin, TimestampLoader):
        def load(self, data):  # type: ignore[override]
            return self._to_utc(super().load(data))

    class _UtcTimestampBinaryLoader(_LocalTimestampMixin, TimestampBinaryLoader):
        def load(self, data):  # type: ignore[override]
            return self._to_utc(super().load(data))

    class _UtcTimestamptzLoader(TimestamptzLoader):
        def load(self, data):  # type: ignore[override]
            return _aware_to_utc(super().load(data))

    class _UtcTimestamptzBinaryLoader(TimestamptzBinaryLoader):
        def load(self, data):  # type: ignore[override]
            return _aware_to_utc(super().load(data))

    return (
        _UtcTimestampLoader,
        _UtcTimestampBinaryLoader,
        _UtcTimestamptzLoader,
        _UtcTimestamptzBinaryLoader,
    )


def _install_psycopg_utc_decoder(engine) -> None:
    """补齐 PostgreSQL/psycopg3 的时间解码，按列类型分别归一到 aware UTC（LP-21、LP-154）。

    * ``TIMESTAMPTZ``：psycopg3 按「服务器会话时区」返回带 tz 的 datetime，直接
      ``astimezone(UTC)`` 即可，绝不能对 aware 值再做 ``replace(tzinfo=...)``。
    * plain ``TIMESTAMP``：psycopg3 返回 naive datetime。本项目写入端用 ``utcnow()``
      （aware UTC），但 PostgreSQL 对无时区列会按会话时区（33.2 为 Asia/Shanghai +08）
      换算后丢掉 tzinfo，所以库里存的是「+08 本地墙上时间」而非 UTC。读回时必须按
      **同一会话时区**标注后再转 UTC，否则前端按 +08 解析就会快 8 小时（LP-154）。
      这正是 LP-21 用 ``replace(tzinfo=UTC)`` 误判的方向，必须按 loader 类型区分处理。

    在每个 PG 连接上注册 ``timestamp`` / ``timestamptz`` 的 loader（覆盖 text 与 binary
    两种线格式）。仅作用于 psycopg 连接；SQLite / MySQL 路径（dbapi_conn 无
    ``.adapters``）不受任何影响。
    """
    try:
        from sqlalchemy import event

        from psycopg import _oids
    except ImportError:
        return

    (
        _UtcTimestampLoader,
        _UtcTimestampBinaryLoader,
        _UtcTimestamptzLoader,
        _UtcTimestamptzBinaryLoader,
    ) = _make_utc_loaders()

    @event.listens_for(engine, "connect")
    def _register_utc_loaders(dbapi_conn, _record) -> None:
        adapters = getattr(dbapi_conn, "adapters", None)
        if adapters is None:
            return
        adapters.register_loader(_oids.TIMESTAMP_OID, _UtcTimestampLoader)
        adapters.register_loader(_oids.TIMESTAMP_OID, _UtcTimestampBinaryLoader)
        adapters.register_loader(_oids.TIMESTAMPTZ_OID, _UtcTimestamptzLoader)
        adapters.register_loader(_oids.TIMESTAMPTZ_OID, _UtcTimestamptzBinaryLoader)


_install_pymysql_utc_decoder()

engine = create_engine(
    database_url,
    # 开启 pre_ping：长耗时任务（ATP 引擎单塔可达数分钟）跨越 pool_recycle=300s 时，
    # 连接可能已被服务端/网络层丢弃；无 pre_ping 时取到的是死连接，复用会偶发
    # `server closed the connection unexpectedly`，导致整任务被误标 failed（celery 层
    # 其实已 succeeded，2026-09-16 并发4 时分片1 实测）。pre_ping 每次取连先 SELECT 1
    # 探测，死连接自动重连，避免该偶发失败。代价 ~0.1s/请求，对长任务可接受。
    pool_pre_ping=True,
    connect_args=connect_args,
    **pool_kwargs,
)

SessionLocal = sessionmaker(
    bind=engine,
    autocommit=False,
    autoflush=False,
    expire_on_commit=False,
)

# PostgreSQL/psycopg 读出端时区解码补齐：plain timestamp 按会话时区还原后转 UTC，
# timestamptz 直接转 UTC，避免前端按本地时区解析时快/晚 8 小时（LP-21、LP-154）。
if database_url.startswith("postgresql"):
    _install_psycopg_utc_decoder(engine)


class Base(DeclarativeBase):
    pass


def _ensure_user_pk_column_compatibility() -> None:
    """
    Keep legacy databases compatible with the current ORM mapping.

    Historical deployments may still use `users.id` as the primary key column.
    Current models and foreign keys uniformly target `users.user_id`.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("users", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("users", schema=schema)
        }
        if "user_id" in column_names or "id" not in column_names:
            return

        connection.execute(text("ALTER TABLE users RENAME COLUMN id TO user_id"))
        logger.warning(
            "Detected legacy users.id primary key; renamed to users.user_id for schema compatibility.",
        )


def _ensure_user_timestamp_column_compatibility() -> None:
    """
    Keep `users` timestamp columns aligned with the current ORM mapping.

    Legacy deployments may still use `create_date` / `update_date`,
    while current models expect `created_at` / `updated_at`.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("users", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("users", schema=schema)
        }

        if "created_at" not in column_names and "create_date" in column_names:
            connection.execute(text("ALTER TABLE users RENAME COLUMN create_date TO created_at"))
            logger.warning(
                "Detected legacy users.create_date; renamed to users.created_at for schema compatibility.",
            )
            column_names.remove("create_date")
            column_names.add("created_at")

        if "updated_at" not in column_names and "update_date" in column_names:
            connection.execute(text("ALTER TABLE users RENAME COLUMN update_date TO updated_at"))
            logger.warning(
                "Detected legacy users.update_date; renamed to users.updated_at for schema compatibility.",
            )

def _rename_user_column_if_needed(
    connection: Any,
    *,
    column_names: set[str],
    target_column: str,
    legacy_candidates: tuple[str, ...],
) -> set[str]:
    if target_column in column_names:
        return column_names

    legacy_column = next(
        (candidate for candidate in legacy_candidates if candidate in column_names),
        None,
    )
    if not legacy_column:
        return column_names

    connection.execute(
        text(f"ALTER TABLE users RENAME COLUMN {legacy_column} TO {target_column}"),
    )
    logger.warning(
        "Detected legacy users.%s; renamed to users.%s for schema compatibility.",
        legacy_column,
        target_column,
    )
    column_names.remove(legacy_column)
    column_names.add(target_column)
    return column_names


def _ensure_user_audit_column_compatibility() -> None:
    """
    Keep `users` audit columns aligned with the current ORM mapping.

    Some legacy deployments use `create_by` / `created_by` and
    `update_by` / `updated_by`, or may miss these nullable columns.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("users", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("users", schema=schema)
        }

        column_names = _rename_user_column_if_needed(
            connection,
            column_names=column_names,
            target_column="create_user",
            legacy_candidates=("create_by", "created_by"),
        )
        column_names = _rename_user_column_if_needed(
            connection,
            column_names=column_names,
            target_column="update_user",
            legacy_candidates=("update_by", "updated_by"),
        )

        if "create_user" not in column_names:
            connection.execute(
                text("ALTER TABLE users ADD COLUMN IF NOT EXISTS create_user VARCHAR(64)"),
            )
            logger.warning(
                "Detected missing users.create_user; added nullable create_user column for schema compatibility.",
            )
            column_names.add("create_user")

        if "update_user" not in column_names:
            connection.execute(
                text("ALTER TABLE users ADD COLUMN IF NOT EXISTS update_user VARCHAR(64)"),
            )
            logger.warning(
                "Detected missing users.update_user; added nullable update_user column for schema compatibility.",
            )


def _ensure_elevation_dataset_column_compatibility() -> None:
    """
    Keep `elevation_dataset` columns aligned with the current ORM mapping.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("elevation_dataset", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("elevation_dataset", schema=schema)
        }

        if "dataset_dir" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS dataset_dir VARCHAR(2048)"),
            )
            connection.execute(
                text("UPDATE elevation_dataset SET dataset_dir = '/elevation/datasets/' || code WHERE dataset_dir IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE elevation_dataset ALTER COLUMN dataset_dir SET NOT NULL"),
            )
            logger.warning(
                "Detected missing elevation_dataset.dataset_dir; added and backfilled from dataset code.",
            )

        if "usage_status" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS usage_status VARCHAR(32)"),
            )
            connection.execute(
                text("UPDATE elevation_dataset SET usage_status = 'idle' WHERE usage_status IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE elevation_dataset ALTER COLUMN usage_status SET NOT NULL"),
            )
            logger.warning(
                "Detected missing elevation_dataset.usage_status; added with default 'idle'.",
            )

        if "analysis_task_id" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS analysis_task_id VARCHAR(128)"),
            )
            logger.warning(
                "Detected missing elevation_dataset.analysis_task_id; added nullable analysis task id column.",
            )

        if "analysis_status" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS analysis_status VARCHAR(32)"),
            )
            connection.execute(
                text("UPDATE elevation_dataset SET analysis_status = 'not_started' WHERE analysis_status IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE elevation_dataset ALTER COLUMN analysis_status SET NOT NULL"),
            )
            logger.warning(
                "Detected missing elevation_dataset.analysis_status; added with default 'not_started'.",
            )

        if "analysis_error_message" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS analysis_error_message TEXT"),
            )
            logger.warning(
                "Detected missing elevation_dataset.analysis_error_message; added nullable analysis error column.",
            )

        if "analysis_started_at" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS analysis_started_at TIMESTAMPTZ"),
            )
            logger.warning(
                "Detected missing elevation_dataset.analysis_started_at; added nullable analysis start time column.",
            )

        if "analysis_finished_at" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS analysis_finished_at TIMESTAMPTZ"),
            )
            logger.warning(
                "Detected missing elevation_dataset.analysis_finished_at; added nullable analysis finish time column.",
            )

        if "terrain_status" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_status VARCHAR(32)"),
            )
            connection.execute(
                text(
                    """
                    UPDATE elevation_dataset
                    SET terrain_status = CASE
                        WHEN lower(coalesce(file_format, '')) IN ('img', 'tif', 'tiff') THEN 'pending'
                        ELSE 'not_supported'
                    END
                    WHERE terrain_status IS NULL
                    """
                ),
            )
            connection.execute(
                text("ALTER TABLE elevation_dataset ALTER COLUMN terrain_status SET NOT NULL"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_status; added and backfilled by file format.",
            )

        if "terrain_task_id" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_task_id VARCHAR(128)"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_task_id; added nullable terrain task id column.",
            )

        if "terrain_error_message" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_error_message TEXT"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_error_message; added nullable terrain error column.",
            )

        if "terrain_root_path" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_root_path VARCHAR(2048)"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_root_path; added nullable terrain root path column.",
            )

        if "terrain_url_template" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_url_template VARCHAR(2048)"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_url_template; added nullable terrain URL template column.",
            )

        if "terrain_min_zoom" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_min_zoom INTEGER"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_min_zoom; added nullable terrain min zoom column.",
            )

        if "terrain_max_zoom" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_max_zoom INTEGER"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_max_zoom; added nullable terrain max zoom column.",
            )

        if "terrain_bounds" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_bounds JSON"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_bounds; added nullable terrain bounds column.",
            )

        if "terrain_metadata" not in column_names:
            connection.execute(
                text("ALTER TABLE elevation_dataset ADD COLUMN IF NOT EXISTS terrain_metadata JSON"),
            )
            logger.warning(
                "Detected missing elevation_dataset.terrain_metadata; added nullable terrain metadata column.",
            )


def _ensure_atp_simulation_run_column_compatibility() -> None:
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("atp_simulation_run", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("atp_simulation_run", schema=schema)
        }
        if "task_id" in column_names:
            return

        connection.execute(
            text("ALTER TABLE atp_simulation_run ADD COLUMN IF NOT EXISTS task_id VARCHAR(128)"),
        )
        logger.warning(
            "Detected missing atp_simulation_run.task_id; added nullable task id column.",
        )


def _ensure_atp_asset_column_compatibility() -> None:
    """
    Keep `atp_asset_version` (旧 atp_asset，LP-11 改名) columns aligned with the ORM mapping.
    生产库改名后物理表为 atp_asset_version；atp_asset 为兼容视图，不能再对它发
    ALTER TABLE，故自愈列检查统一指向物理表。
    """
    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("atp_asset_version", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("atp_asset_version", schema=schema)
        }

        if "storage_mount_code" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN storage_mount_code VARCHAR(64)"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS storage_mount_code VARCHAR(64)"),
                )
            logger.warning(
                "Detected missing atp_asset_version.storage_mount_code; added nullable mount code column.",
            )

        if "storage_root_path" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN storage_root_path VARCHAR(2048)"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS storage_root_path VARCHAR(2048)"),
                )
            logger.warning(
                "Detected missing atp_asset_version.storage_root_path; added nullable storage root path column.",
            )

        # 槽位扫描缓存（改造目标1）：{"work_atp": {"slots": {...}, "count": N},
        # "geometry": {"long": {...}, ...}}——atp_slot_scanner 产出，供模型管理查看、
        # 参数模板下拉取并集（目标2）、覆盖检测（目标3）使用。
        if "slots_json" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN slots_json JSON NOT NULL DEFAULT (JSON_OBJECT())"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS slots_json JSON DEFAULT '{}'::json"),
                )
            logger.warning(
                "Detected missing atp_asset_version.slots_json; added slot scan cache column (target-1 refactor).",
            )

        # ===== 多版本 + 生效管理（2026-10-29 改造）=====
        # PG 与 MySQL 语法差异：PG 用 ADD COLUMN IF NOT EXISTS；MySQL 8 不支持
        # ADD COLUMN IF NOT EXISTS（8.0.29+ 语法不同），用 information_schema 判断后 ALTER。
        # version: 同维度组内版本号（默认 v1）
        if "version" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN version VARCHAR(32) NOT NULL DEFAULT 'v1'"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS version VARCHAR(32) NOT NULL DEFAULT 'v1'"),
                )
            logger.warning("Detected missing atp_asset_version.version; added version column (multi-version refactor).")

        # is_active: 生效标志（默认 False——存量数据由迁移脚本回填 True）
        if "is_active" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 0"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT FALSE"),
                )
            logger.warning("Detected missing atp_asset_version.is_active; added is_active column (multi-version refactor).")

        # ===== 模型形态识别（2026-11-02 改造）=====
        # model_format: legacy / insert / embed / plain —— 决定仿真走 dat→lib 还是 pch 随包。
        # 存量数据默认 legacy（改造前上传的都是 $INCLUDE 形态，eng=embed 已在入口拒收）。
        if "model_format" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN model_format VARCHAR(16) NOT NULL DEFAULT 'legacy'"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS "
                         "model_format VARCHAR(16) NOT NULL DEFAULT 'legacy'"),
                )
            logger.warning("Detected missing atp_asset_version.model_format; added ATPDraw form column.")

        # format_check_json: 上传预检报告（warning 清单 + 统计），供前端展示人工待办。
        if "format_check_json" not in column_names:
            if DIALECT_IS_MYSQL:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN format_check_json JSON NOT NULL DEFAULT (JSON_OBJECT())"),
                )
            else:
                connection.execute(
                    text("ALTER TABLE atp_asset_version ADD COLUMN IF NOT EXISTS "
                         "format_check_json JSON DEFAULT '{}'::json"),
                )
            logger.warning("Detected missing atp_asset_version.format_check_json; added upload check report column.")


def _ensure_atp_param_template_column_compatibility() -> None:
    """
    Keep `atp_param_template` columns aligned with the current ORM mapping.

    `defaults_json`（测试默认参数集，迁移 020）同样需要启动自愈，避免漏执行迁移
    导致参数模板接口 500。
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("atp_param_template", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("atp_param_template", schema=schema)
        }

        if "defaults_json" not in column_names:
            connection.execute(
                text(
                    "ALTER TABLE atp_param_template "
                    "ADD COLUMN IF NOT EXISTS defaults_json JSONB NOT NULL DEFAULT '{}'::jsonb"
                ),
            )
            logger.warning(
                "Detected missing atp_param_template.defaults_json; added JSONB defaults column.",
            )


def _ensure_tower_model_column_compatibility() -> None:
    """
    Keep `tower_model` columns aligned with the current ORM mapping.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("tower_model", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("tower_model", schema=schema)
        }

        if "source_tag" not in column_names:
            connection.execute(
                text("ALTER TABLE tower_model ADD COLUMN IF NOT EXISTS source_tag VARCHAR(64)"),
            )
            logger.warning(
                "Detected missing tower_model.source_tag; added nullable source tag column.",
            )

        if "sort_order" not in column_names:
            connection.execute(
                text("ALTER TABLE tower_model ADD COLUMN IF NOT EXISTS sort_order INTEGER"),
            )
            connection.execute(
                text("UPDATE tower_model SET sort_order = 0 WHERE sort_order IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE tower_model ALTER COLUMN sort_order SET NOT NULL"),
            )
            logger.warning(
                "Detected missing tower_model.sort_order; added with default 0.",
            )

        if "default_raw_json" not in column_names:
            connection.execute(
                text("ALTER TABLE tower_model ADD COLUMN IF NOT EXISTS default_raw_json JSON"),
            )
            connection.execute(
                text("UPDATE tower_model SET default_raw_json = '{}'::json WHERE default_raw_json IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE tower_model ALTER COLUMN default_raw_json SET NOT NULL"),
            )
            logger.warning(
                "Detected missing tower_model.default_raw_json; added with default empty JSON.",
            )


def _ensure_tower_profile_column_compatibility() -> None:
    """
    Keep `tower_profile` columns aligned with the current ORM mapping.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("tower_profile", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("tower_profile", schema=schema)
        }

        if "structure_kind" not in column_names:
            connection.execute(
                text("ALTER TABLE tower_profile ADD COLUMN IF NOT EXISTS structure_kind VARCHAR(64)"),
            )
            logger.warning(
                "Detected missing tower_profile.structure_kind; added nullable structure kind column.",
            )

        if "stroke_mode" not in column_names:
            connection.execute(
                text("ALTER TABLE tower_profile ADD COLUMN IF NOT EXISTS stroke_mode VARCHAR(32)"),
            )
            logger.warning(
                "Detected missing tower_profile.stroke_mode; added nullable stroke mode column.",
            )


def _ensure_user_login_lockout_column_compatibility() -> None:
    """
    Keep `users` login lockout columns aligned with the current ORM mapping.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("users", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("users", schema=schema)
        }

        if "failed_login_attempts" not in column_names:
            connection.execute(
                text("ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER"),
            )
            connection.execute(
                text("UPDATE users SET failed_login_attempts = 0 WHERE failed_login_attempts IS NULL"),
            )
            connection.execute(
                text("ALTER TABLE users ALTER COLUMN failed_login_attempts SET NOT NULL"),
            )
            logger.warning(
                "Detected missing users.failed_login_attempts; added with default 0.",
            )

        if "failed_login_locked_until" not in column_names:
            connection.execute(
                text("ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_locked_until TIMESTAMP"),
            )
            logger.warning(
                "Detected missing users.failed_login_locked_until; added nullable lockout time column.",
            )


def _ensure_user_email_nullable() -> None:
    """
    Ensure `users.email` column is nullable to match the current ORM mapping.

    The email field is optional in the application layer but may have been
    created with NOT NULL constraint in legacy deployments.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("users", schema=schema):
            return

        columns = db_inspector.get_columns("users", schema=schema)
        email_column = next((col for col in columns if col["name"] == "email"), None)

        if email_column and not email_column.get("nullable", True):
            connection.execute(text("ALTER TABLE users ALTER COLUMN email DROP NOT NULL"))
            logger.warning(
                "Detected users.email with NOT NULL constraint; removed constraint to allow optional email.",
            )


def _ensure_dimension_item_type_id_column_compatibility() -> None:
    """
    Keep `dimension_item.type_id` column aligned with the current ORM mapping.

    The ORM expects a `type_id` FK column (LP-207: 维度类型管理), but legacy
    deployments created `dimension_item` before it existed and never ran the
    `add_dimension_type.sql` migration. Without it, every SELECT on
    `dimension_item` fails with "column dimension_item.type_id does not exist".
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("dimension_item", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("dimension_item", schema=schema)
        }
        if "type_id" in column_names:
            return

        # 依赖 dimension_type 表存在才能建 FK；若该表尚不存在（如首次从旧库升级时，
        # dimension_type 要等 create_all 创建），则先加无 FK 的列，避免引导失败。
        if db_inspector.has_table("dimension_type", schema=schema):
            connection.execute(
                text(
                    "ALTER TABLE dimension_item ADD COLUMN IF NOT EXISTS type_id VARCHAR(32) "
                    "REFERENCES dimension_type(id) ON DELETE RESTRICT"
                )
            )
        else:
            connection.execute(
                text("ALTER TABLE dimension_item ADD COLUMN IF NOT EXISTS type_id VARCHAR(32)")
            )
        connection.execute(
            text("CREATE INDEX IF NOT EXISTS idx_dimension_item_type_id ON dimension_item(type_id)")
        )
        logger.warning(
            "Detected missing dimension_item.type_id; added type_id FK column for ORM compatibility.",
        )


def _ensure_lightning_distribution_lp_image_column_compatibility() -> None:
    """
    Keep `lightning_distribution.lp_image_object_key` column aligned with the ORM mapping.

    The ORM expects a `lp_image_object_key` column (LP-224: LP 桌面端 Voronoi 分区密度图),
    but legacy deployments created `lightning_distribution` before it existed and never ran
    the `012_add_lp_image_object_key.sql` migration. Without it, every SELECT on
    `lightning_distribution` fails with "column lightning_distribution.lp_image_object_key does not exist".
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("lightning_distribution", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("lightning_distribution", schema=schema)
        }
        if "lp_image_object_key" in column_names:
            return

        connection.execute(
            text(
                "ALTER TABLE lightning_distribution "
                "ADD COLUMN IF NOT EXISTS lp_image_object_key VARCHAR(512)"
            )
        )
        logger.warning(
            "Detected missing lightning_distribution.lp_image_object_key; "
            "added column for ORM compatibility.",
        )


def _ensure_lightning_density_backfill_async_column_compatibility() -> None:
    """
    Keep `lightning_density_backfill_task` async/status + circle-image columns
    aligned with the ORM mapping.

    The ORM now expects status/progress/task_id/error_message/circle_image_object_key
    columns, but deployments created the table before they existed (migration 021).
    Without them, every SELECT on `lightning_density_backfill_task` fails.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("lightning_density_backfill_task", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("lightning_density_backfill_task", schema=schema)
        }
        additions: list[tuple[str, str]] = [
            ("status", "VARCHAR(32) NOT NULL DEFAULT 'completed'"),
            ("progress", "INTEGER NOT NULL DEFAULT 0"),
            ("task_id", "VARCHAR(255)"),
            ("error_message", "TEXT"),
            ("circle_image_object_key", "VARCHAR(512)"),
        ]
        pending = [(name, ddl) for name, ddl in additions if name not in column_names]
        if not pending:
            return

        for name, ddl in pending:
            connection.execute(
                text(
                    f"ALTER TABLE lightning_density_backfill_task "
                    f"ADD COLUMN IF NOT EXISTS {name} {ddl}"
                )
            )
        logger.warning(
            "Detected missing lightning_density_backfill_task columns (%s); "
            "added columns for ORM compatibility.",
            ", ".join(name for name, _ in pending),
        )


def _ensure_system_param_encrypted_column_compatibility() -> None:
    """
    Keep `system_params.is_encrypted` column aligned with the ORM mapping (LP-310).

    Legacy deployments created `system_params` before the encrypted-storage feature
    existed; without the column every SELECT on `system_params` fails with
    "column system_params.is_encrypted does not exist". Existing rows stay plaintext
    (default FALSE) — no data migration is performed by design.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("system_params", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("system_params", schema=schema)
        }
        if "is_encrypted" in column_names:
            return

        connection.execute(
            text(
                "ALTER TABLE system_params "
                "ADD COLUMN IF NOT EXISTS is_encrypted BOOLEAN NOT NULL DEFAULT FALSE"
            )
        )
        logger.warning(
            "Detected missing system_params.is_encrypted; added column with default FALSE.",
        )


def _ensure_fault_analysis_upload_files_column_compatibility() -> None:
    """
    Keep `fault_analysis.upload_files` column aligned with the ORM mapping (LP-316).

    Legacy deployments created `fault_analysis` before the discrimination-engine
    integration existed; without the column every INSERT/SELECT on the new JSON
    field fails. Existing rows default to `{}` (no uploaded inputs).
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("fault_analysis", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("fault_analysis", schema=schema)
        }
        if "upload_files" in column_names:
            return

        connection.execute(
            text(
                "ALTER TABLE fault_analysis "
                "ADD COLUMN IF NOT EXISTS upload_files JSONB NOT NULL DEFAULT '{}'::jsonb"
            )
        )
        logger.warning(
            "Detected missing fault_analysis.upload_files; added JSON column with default {}.",
        )


def _ensure_fault_analysis_progress_column_compatibility() -> None:
    """
    Add `fault_analysis.progress` column if missing (for existing deployments).

    The progress field tracks async diagnosis task completion percentage (0-100).
    Existing rows default to 0 (no progress information).
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("fault_analysis", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("fault_analysis", schema=schema)
        }
        if "progress" in column_names:
            return

        connection.execute(
            text(
                "ALTER TABLE fault_analysis "
                "ADD COLUMN IF NOT EXISTS progress FLOAT NOT NULL DEFAULT 0"
            )
        )
        logger.warning(
            "Detected missing fault_analysis.progress; added FLOAT column with default 0.",
        )


def _ensure_fault_analysis_task_id_column_compatibility() -> None:
    """
    Add `fault_analysis.task_id` column if missing (for existing deployments).

    The task_id stores the Celery task id of the async diagnosis task, so the
    frontend can trace the execution log for a given analysis.
    """
    if not database_url.startswith("postgresql"):
        return

    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        db_inspector = inspect(connection)
        if not db_inspector.has_table("fault_analysis", schema=schema):
            return

        column_names = {
            column["name"]
            for column in db_inspector.get_columns("fault_analysis", schema=schema)
        }
        if "task_id" in column_names:
            return

        connection.execute(
            text(
                "ALTER TABLE fault_analysis "
                "ADD COLUMN IF NOT EXISTS task_id VARCHAR(128)"
            )
        )
        logger.warning(
            "Detected missing fault_analysis.task_id; added nullable task id column.",
        )


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _ensure_system_message_link_url_column_compatibility() -> None:
    """2026-10-02：system_messages.link_url（消息点击跳转目标）。"""
    if not database_url.startswith("postgresql"):
        return
    schema = settings.resolved_db_schema
    with engine.begin() as connection:
        inspector = inspect(connection)
        if not inspector.has_table("system_messages", schema=schema):
            return
        columns = {c["name"] for c in inspector.get_columns("system_messages", schema=schema)}
        if "link_url" not in columns:
            connection.execute(
                text("ALTER TABLE system_messages ADD COLUMN IF NOT EXISTS link_url VARCHAR(255)"),
            )
            logger.info("system_messages.link_url column added")


def _sync_missing_columns() -> None:
    """Startup self-heal: add ORM columns that are missing from already-existing tables.

    这是「字段新增部署不生效」根因的通用兜底：``Base.metadata.create_all`` 只建
    **不存在**的表，对已存在表**绝不 ALTER**；而历史遗留的 19 个 ``_ensure_*_column_*
    compatibility`` 函数一律 ``if not postgresql: return``，在 MySQL（33.2 现网）
    下整体跳过，导致模型里新增的字段永远不会落到库里（实测 ``atp_asset.slots_json``
    在 33.2 MySQL 缺失即此因）。

    本函数遍历 ORM metadata，对每一个**已存在**的表，比对实际列，把差集（纯新增、
    可安全追加的列）通过 ``ALTER TABLE ADD COLUMN`` 补齐。特点：

    * 覆盖全部方言（PG / MySQL / SQLite），借助 ``dialect_text`` + ``mysqlize_sql``
      做 PG→MySQL 语法转译，不再硬 ``return``。
    * **只自动加「nullable 或带标量默认值」的列**。NOT NULL 且无默认值的列意味着
      老行无可填充值，自动 ALTER 会把现网数据卡死——这类交给既有 ``_ensure_*``
      （它们手写带默认/带 FK 的复杂列），本函数不碰，避免破坏现网。
    * 列类型、nullable、默认值全部从 ORM ``Column`` 对象取，保证与模型一致。
    * 幂等：差集为空时不发任何 DDL。
    """
    from ..models import (  # noqa: F401  (same import set as init_db, populates metadata)
        atp_asset,
        atp_param_definition,
        audit_log,
        auth_session,
        dimension_item,
        elevation,
        fault_analysis,
        file_storage,
        fl_analysis,
        fl_test_set,
        lightning_amplitude,
        lightning_distribution,
        line,
        line_tower,
        menu,
        object_group,
        param_category,
        rbac,
        scheduled_task,
        system_param,
        task_history,
        tower_analysis,
        tower_circuit,
        tower_lightning_result,
        tower_model,
        tower_profile,
        user,
        worker_registry,
    )

    schema = settings.resolved_db_schema if database_url.startswith("postgresql") else None
    with engine.begin() as connection:
        db_inspector = inspect(connection)

        for table_name, table in Base.metadata.tables.items():
            if not db_inspector.has_table(table_name, schema=schema):
                continue  # 建表交给 create_all，本函数只处理已存在表

            existing_cols = {
                c["name"] for c in db_inspector.get_columns(table_name, schema=schema)
            }

            for column in table.columns:
                col_name = column.name
                if col_name in existing_cols:
                    continue

                # 安全约束：NOT NULL 且无默认值的新列会破坏老行，跳过，交 _ensure_* 处理。
                # 注意 callable default（如 utcnow / dict / list）是应用层填值，无法直接落到 DDL。
                # JSON 列 + dict/list 工厂是常见例外（ORM default=dict/list 语义即空结构），
                # 显式补 DEFAULT '{}' / '[]'，与既有 PG 迁移（slots_json DEFAULT '{}'::json）一致。
                has_server_default = column.server_default is not None
                has_scalar_default = column.default is not None and getattr(
                    column.default, "is_scalar", False
                )
                json_empty_default = None
                if column.default is not None and not getattr(
                    column.default, "is_scalar", False
                ):
                    fn = getattr(column.default, "arg", None)
                    if fn is dict or (callable(fn) and getattr(fn, "__qualname__", "") == "dict"):
                        json_empty_default = "{}"
                    elif fn is list or (
                        callable(fn) and getattr(fn, "__qualname__", "") == "list"
                    ):
                        json_empty_default = "[]"
                is_json_col = isinstance(column.type, (JSON, JSONB))
                if not column.nullable and not (
                    has_server_default or has_scalar_default or json_empty_default
                ):
                    logger.warning(
                        "Skipping auto ALTER for %s.%s: NOT NULL without a DB-defaultable value "
                        "(would break existing rows or fail on MySQL); "
                        "add it via a migration/_ensure_* instead.",
                        table_name,
                        col_name,
                    )
                    continue

                # 列类型按当前方言编译（MySQL 下 JSONB 无对应编译器，历史模型直用 postgresql.JSONB，
                # 兜底降级为通用 JSON，避免 UnsupportedCompilationError 卡死整个 init_db）
                if isinstance(column.type, JSONB) and not database_url.startswith("postgresql"):
                    col_type = "JSON"
                else:
                    col_type = column.type.compile(dialect=engine.dialect)

                # 默认值：server_default > ORM 标量默认 > JSON 空结构字面量。
                default_clause = ""
                if has_server_default:
                    default_clause = f" DEFAULT {column.server_default.arg}"
                elif has_scalar_default:
                    default_clause = f" DEFAULT {column.default.arg!r}"
                elif json_empty_default and is_json_col:
                    if database_url.startswith("postgresql"):
                        # PG: JSON 默认值用显式 ::json 转换，与既有迁移写法一致
                        default_clause = f" DEFAULT '{json_empty_default}'::json"
                    else:
                        # MySQL/SQLite: JSON 用表达式默认 / 直接字面量
                        default_clause = f" DEFAULT ('{json_empty_default}')"

                nullable_clause = "" if column.nullable else " NOT NULL"

                ddl = (
                    f"ALTER TABLE {table_name} "
                    f"ADD COLUMN {col_name} {col_type}{nullable_clause}{default_clause}"
                )
                connection.execute(dialect_text(ddl))
                logger.warning(
                    "Auto-added missing column %s.%s (%s) for ORM compatibility.",
                    table_name,
                    col_name,
                    col_type,
                )


def init_db() -> None:
    # Import models so metadata includes every table before create_all.
    from ..models import (
        ai_chat,
        ai_model,
        atp_asset,
        atp_param_definition,
        audit_log,
        auth_session,
        dimension_item,
        elevation,
        fault_analysis,
        file_storage,
        fl_analysis,
        fl_test_set,
        lightning_amplitude,
        lightning_distribution,
        line,
        line_tower,
        menu,
        object_group,
        param_category,
        rbac,
        scheduled_task,
        system_param,
        task_history,
        tower_analysis,
        tower_circuit,
        tower_lightning_result,
        tower_model,
        tower_profile,
        user,
        worker_registry,
    )  # noqa: F401
    _ensure_user_pk_column_compatibility()
    _ensure_user_timestamp_column_compatibility()
    _ensure_user_audit_column_compatibility()
    _ensure_user_login_lockout_column_compatibility()
    _ensure_user_email_nullable()
    _ensure_elevation_dataset_column_compatibility()
    _ensure_atp_simulation_run_column_compatibility()
    _ensure_atp_asset_column_compatibility()
    _ensure_atp_param_template_column_compatibility()
    _ensure_tower_model_column_compatibility()
    _ensure_tower_profile_column_compatibility()
    _ensure_dimension_item_type_id_column_compatibility()
    _ensure_lightning_distribution_lp_image_column_compatibility()
    _ensure_lightning_density_backfill_async_column_compatibility()
    _ensure_system_param_encrypted_column_compatibility()
    _ensure_fault_analysis_upload_files_column_compatibility()
    _ensure_fault_analysis_progress_column_compatibility()
    _ensure_fault_analysis_task_id_column_compatibility()
    _ensure_system_message_link_url_column_compatibility()

    # 通用兜底：把 ORM 新增、已存在表缺失的 nullable/带默认值列自动 ALTER 补齐
    # （覆盖 MySQL/PG/SQLite；历史 _ensure_* 大多 PG-only，在 MySQL 下会被跳过——
    # 这就是 33.2 上 atp_asset.slots_json 缺失的根因）。先补老表列，再建新表。
    _sync_missing_columns()

    Base.metadata.create_all(bind=engine)

    # 自动播种：维度种子 + 参数分类（幂等缺失补齐，不覆盖手动改动；表缺失时静默跳过）。
    # 挂启动链路，保证新部署/重启后枚举与分类自动就位（与 seed-defaults 端点同源）。
    _auto_seed_baseline()
    try:
        with SessionLocal() as db:
            ensure_ai_models_menu(db)
            ensure_icons_menu(db)
    except Exception:  # noqa: BLE001 —— 菜单补齐失败不阻断启动
        pass


def ensure_ai_models_menu(db) -> bool:  # noqa: ANN001
    """幂等补齐「模型配置」菜单并授权给 admin 角色（存量库升级后无需手工加菜单）。"""
    from sqlalchemy import select  # noqa: PLC0415

    from ..models.menu import Menu  # noqa: PLC0415
    from ..models.rbac import Role  # noqa: PLC0415

    row = db.execute(select(Menu).where(Menu.code == "admin.ai_models")).scalars().first()
    if row is None:
        row = Menu(
            code="admin.ai_models",
            name="模型配置",
            path="/admin/ai-models",
            icon="RobotOutlined",
            type="menu",
            sort_order=97,
            status="enabled",
            visible=True,
            cacheable=False,
            permission_code="ai_chat.read",
        )
        db.add(row)
        db.flush()
    admin_role = db.execute(select(Role).where(Role.code == "admin")).scalars().first()
    if admin_role is not None and row not in admin_role.menus:
        admin_role.menus.append(row)
    db.commit()
    return True


def ensure_icons_menu(db) -> bool:  # noqa: ANN001
    """幂等补齐「图标总览」菜单并授权给 admin 角色（LP-313）。

    存量库（如 33.2）已有菜单时直接挂到现有「系统调试」目录（admin.debug），
    否则挂到「系统管理」（admin.system）；空库由 seed_defaults 按默认种子创建。
    """
    from sqlalchemy import func, select  # noqa: PLC0415

    from ..models.menu import Menu  # noqa: PLC0415
    from ..models.rbac import Role  # noqa: PLC0415

    # 空库尚未 seed，交给 seed_defaults 创建，避免默认父级/排序与种子不一致。
    if not db.scalar(select(func.count()).select_from(Menu)):
        return False

    def _find_parent() -> Menu | None:
        for parent_code in ("admin.debug", "admin.system"):
            parent = db.execute(
                select(Menu)
                .where(Menu.code == parent_code)
                .where(Menu.status == "enabled")
                .where(Menu.visible.is_(True))
            ).scalars().first()
            if parent is not None:
                return parent
        return None

    row = db.execute(select(Menu).where(Menu.code == "admin.icons")).scalars().first()
    if row is None:
        parent = _find_parent()
        row = Menu(
            code="admin.icons",
            name="图标总览",
            path="/admin/icons",
            icon="AppstoreOutlined",
            parent_id=parent.id if parent is not None else None,
            type="menu",
            sort_order=32,
            status="enabled",
            visible=True,
            cacheable=False,
            permission_code="menu.read",
        )
        db.add(row)
        db.flush()
    elif row.parent_id is None:
        parent = _find_parent()
        if parent is not None:
            row.parent_id = parent.id
            db.flush()
    admin_role = db.execute(select(Role).where(Role.code == "admin")).scalars().first()
    if admin_role is not None and row not in admin_role.menus:
        admin_role.menus.append(row)
    db.commit()
    return True


def purge_legacy_app_language_param(db) -> bool:  # noqa: ANN001
    """删除历史遗留的 ``app.language`` 系统参数行（LP-34 已迁到 ``APP_LANGUAGE``）。

    幂等：行不存在返回 False。表缺失/库未就绪等异常由调用方守卫，不阻断启动。
    不用数据库迁移写死这一步——多环境手动迁移容易漏，启动清理天然幂等。
    """
    from sqlalchemy import delete  # noqa: PLC0415

    from ..models.system_param import SystemParam  # noqa: PLC0415

    result = db.execute(delete(SystemParam).where(SystemParam.param_key == "app.language"))
    return bool(result.rowcount)


def rename_wind_lightning_density_menu(db) -> bool:  # noqa: ANN001
    """把存量菜单「风电场地闪密度统计」改名为「地闪密度统计」（LP-50）。

    幂等：仅更新 code 命中且仍为旧名的行；已是新名或被手工改名则不触碰。
    与迁移 046_rename_wind_lightning_density_menu.sql 等价，挂在启动链路保证
    已部署环境（如 33.2）升级后无需手工执行 SQL 也能生效。
    """
    from sqlalchemy import update  # noqa: PLC0415

    from ..models.menu import Menu  # noqa: PLC0415

    result = db.execute(
        update(Menu)
        .where(Menu.code == "admin.wind_lightning_density")
        .where(Menu.name == "风电场地闪密度统计")
        .values(name="地闪密度统计")
    )
    return bool(result.rowcount)


def rename_wind_data_prep_menu(db) -> bool:  # noqa: ANN001
    """把存量菜单「风电场数据准备」改名为「数据导入」（LP-152）。

    幂等：仅更新 code 命中且仍为旧名的行；已是新名或被手工改名则不触碰。
    与迁移 051_rename_wind_data_prep_menu.sql 等价，挂在启动链路保证
    已部署环境升级后无需手工执行 SQL 也能生效。该菜单不在 seed_service
    DEFAULT_MENUS 中，不会被重新 seed 还原。
    """
    from sqlalchemy import update  # noqa: PLC0415

    from ..models.menu import Menu  # noqa: PLC0415

    result = db.execute(
        update(Menu)
        .where(Menu.code == "admin.wind_data_prep")
        .where(Menu.name == "风电场数据准备")
        .values(name="数据导入")
    )
    return bool(result.rowcount)


# 2026-12-21：风电两个计算菜单展示名对齐需求方口径（code / 权限码 / 路由不变）。
_WIND_CALC_MENU_RENAMES: dict[str, tuple[str, str]] = {
    "admin.wind_farm_calc": ("风电场计算", "风电场机组雷击风险评估"),
    "admin.wind_turbine_calc": ("单风机计算", "单机叶片雷击防护失效概率评估"),
}


def rename_wind_calc_menus(db) -> bool:  # noqa: ANN001
    """把「风电场计算」「单风机计算」菜单改名为新的评估口径名称。

    幂等：仅更新 code 命中且仍为旧名的行；已是新名或已被手工改名则不触碰。
    与迁移 054/055 等价，挂在启动链路保证已部署环境升级后无需手工执行 SQL 也能生效。
    模块内部标识（code / 权限码 / API 前缀 / 表名 / 任务名）保持不变。
    """
    from sqlalchemy import update  # noqa: PLC0415

    from ..models.menu import Menu  # noqa: PLC0415

    changed = False
    for code, (old_name, new_name) in _WIND_CALC_MENU_RENAMES.items():
        result = db.execute(
            update(Menu)
            .where(Menu.code == code)
            .where(Menu.name == old_name)
            .values(name=new_name)
        )
        changed = bool(result.rowcount) or changed
    return changed


# LP-146：ZV 四参数中三段波阻抗的展示名对齐文档/需求方口径（code 与绑定不变）。
_ZV_PARAM_NAME_RENAMES: dict[str, tuple[str, str]] = {
    "tower_z_1": ("塔材波阻抗1", "主材波阻抗"),
    "tower_z_2": ("塔材波阻抗2", "横材波阻抗"),
    "tower_z_3": ("塔材波阻抗3", "斜材波阻抗"),
}


def rename_zv_impedance_param_definitions(db) -> bool:  # noqa: ANN001
    """把存量 ZV 波阻抗参数定义改名为「主材/横材/斜材波阻抗」（LP-146）。

    幂等：仅更新 code 命中且 name 仍为旧名的行；已被手工改名则不触碰。
    与迁移 050_rename_zv_impedance_param_names.sql 等价，挂在启动链路保证
    已部署环境升级后无需手工执行 SQL。只改展示名与描述，code/绑定/单位/默认值不动。
    """
    from sqlalchemy import select  # noqa: PLC0415

    from ..models.atp_param_definition import AtpParamDefinition  # noqa: PLC0415

    changed = False
    for code, (old_name, new_name) in _ZV_PARAM_NAME_RENAMES.items():
        row = db.execute(
            select(AtpParamDefinition).where(AtpParamDefinition.code == code)
        ).scalar_one_or_none()
        if row is None or row.name != old_name:
            continue
        row.name = new_name
        if row.description and old_name in row.description:
            row.description = row.description.replace(old_name, new_name)
        changed = True
    return changed


def _auto_seed_baseline() -> None:
    """启动时自动播种基线数据（维度枚举 + 参数分类）并清理废弃参数。

    幂等、守卫异常，不阻断服务启动。多 uvicorn worker 并发启动时各自跑
    lifespan，会同时读到"缺失"而各插一条（2026-11-09 线上 voltage_level
    115/230 双写重复的根因）。用 advisory lock 抢进程级互斥：抢到的
    worker 执行播种，其余直接跳过（幂等，缺失由下次启动或 seed-defaults 端点兜底）。
    legacy ``app.language`` 参数行的删除也放在同一把锁内。

    PostgreSQL 下必须用 pg_advisory_xact_lock：MySQL 的 GET_LOCK 在 PG 不存在，
    抛错后会把事务置为 aborted 且未 rollback，导致后续 seed 全部
    ``InFailedSqlTransaction`` 失败（2026-12-03 全新空库首次启动暴露）。
    """
    from ..services.dimension_seed import seed_dimensions  # noqa: PLC0415
    from ..services.param_category_seed import seed_param_categories  # noqa: PLC0415

    try:
        with SessionLocal() as db:
            lock_acquired: bool | None = None
            try:
                from sqlalchemy import text

                dialect = db.bind.dialect.name if db.bind is not None else ""
                if dialect == "postgresql":
                    # 事务级 advisory lock：随 commit/rollback 自动释放；
                    # try_lock 非阻塞，抢不到就跳过（另一个 worker 正在播种）。
                    # key 取 'lp-seed' 的固定散列，需落在 bigint 范围内。
                    lock_acquired = bool(
                        db.execute(
                            text("SELECT pg_try_advisory_xact_lock(:key)"),
                            {"key": 0x4C5053454544},  # 0x4C50 'LP' + 'SEED' ASCII
                        ).scalar()
                    )
                elif dialect == "mysql":
                    lock_acquired = bool(
                        db.execute(text("SELECT GET_LOCK('lp:seed_baseline', 0)")).scalar()
                    )
                else:
                    # SQLite 等无 advisory lock：无锁直跑（幂等种子本身可容忍）
                    lock_acquired = None
            except Exception:
                # 方言探测失败：先回滚脏事务，再无锁直跑
                db.rollback()
                lock_acquired = None
            if lock_acquired is False:
                logger.info("seed baseline lock busy, another worker is seeding; skip")
                return
            try:
                seed_dimensions(db, force=False, operator="system")
                seed_param_categories(db, force=False, operator="system")
                db.commit()
                # 系统知识文档种子（幂等补齐，不覆盖人工编辑）
                try:
                    from ..services.knowledge_seed import seed_knowledge_documents  # noqa: PLC0415

                    created, updated, _ = seed_knowledge_documents(db, force=False)
                    if created or updated:
                        db.commit()
                        logger.info(
                            "seeded system knowledge documents: created=%d updated=%d",
                            created,
                            updated,
                        )
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("knowledge documents seed skipped", exc_info=True)
                # 存量 app.language 行清理：表缺失/库未就绪时静默跳过，不阻断启动。
                try:
                    if purge_legacy_app_language_param(db):
                        db.commit()
                        logger.info(
                            "removed legacy system param 'app.language'; "
                            "language is now configured by APP_LANGUAGE and requires a restart"
                        )
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("purge legacy app.language param skipped", exc_info=True)
                # LP-50：存量菜单改名（幂等），保证已部署环境升级后显示新名称。
                try:
                    if rename_wind_lightning_density_menu(db):
                        db.commit()
                        logger.info("renamed menu '风电场地闪密度统计' to '地闪密度统计' (LP-50)")
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("wind lightning density menu rename skipped", exc_info=True)
                # LP-152：存量菜单改名（幂等），保证已部署环境升级后显示新名称。
                try:
                    if rename_wind_data_prep_menu(db):
                        db.commit()
                        logger.info("renamed menu '风电场数据准备' to '数据导入' (LP-152)")
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("wind data prep menu rename skipped", exc_info=True)
                # 2026-12-21：风电计算菜单改名（幂等），保证已部署环境升级后显示新名称。
                try:
                    if rename_wind_calc_menus(db):
                        db.commit()
                        logger.info(
                            "renamed wind calc menus to "
                            "'风电场机组雷击风险评估' / '单机叶片雷击防护失效概率评估'"
                        )
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("wind calc menu rename skipped", exc_info=True)
                # LP-146：存量 ZV 波阻抗参数定义改名（幂等），保证已部署库显示新名称。
                try:
                    if rename_zv_impedance_param_definitions(db):
                        db.commit()
                        logger.info("renamed ZV impedance param definitions to 主材/横材/斜材波阻抗 (LP-146)")
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("ZV impedance param rename skipped", exc_info=True)
                # LP-296：清理参数模板/全局参数里的 14XXSS* / electric_angle 存量相角配置，
                # 并删除已下线的 electric_angle 参数定义（幂等，防止缺定义时报错）。
                try:
                    from ..services.atp_param_definition_seed import purge_legacy_electric_angle_config

                    stats = purge_legacy_electric_angle_config(db)
                    if any(stats.values()):
                        db.commit()
                        logger.info("purged legacy electric-angle param config (LP-296): %s", stats)
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("legacy electric-angle config cleanup skipped", exc_info=True)
                # LP-290：幂等回填存量 documents.content 中的 [[双链]] 到 document_links。
                try:
                    from ..services.document_link_service import backfill_document_links

                    stats = backfill_document_links(db)
                    db.commit()
                    if stats["links"]:
                        logger.info("backfilled document_links: %s", stats)
                except Exception:  # noqa: BLE001
                    db.rollback()
                    logger.debug("document_links backfill skipped", exc_info=True)
            finally:
                # PG 用事务级 advisory lock，随 commit/rollback 自动释放，无需显式 RELEASE。
                # MySQL 需显式释放 GET_LOCK。
                if lock_acquired and (db.bind is not None and db.bind.dialect.name == "mysql"):
                    try:
                        from sqlalchemy import text

                        db.execute(text("SELECT RELEASE_LOCK('lp:seed_baseline')"))
                    except Exception:
                        pass
    except Exception:  # noqa: BLE001
        # 表缺失/DB 未就绪等场景：不阻断启动，由 seed-defaults 端点或下次启动补
        logger.exception("auto seed baseline failed, will retry on next startup")
