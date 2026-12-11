from __future__ import annotations

import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base
from app.models.audit_log import AuditLog
from app.models.scheduled_task import ScheduledTask
from app.schemas.scheduled_task import ScheduledTaskCreateRequest, ScheduledTaskUpdateRequest
from app.services.scheduled_task_service import (
    _run_task_handler,
    cleanup_audit_logs,
    cleanup_expired_atp_runs,
    cleanup_expired_raster_cache,
    compute_next_run_at,
    create_scheduled_task,
    get_scheduled_task_by_key,
    seed_default_scheduled_tasks,
    update_scheduled_task,
)


def _build_sessionmaker(*tables):
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine, tables=list(tables))
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


def _make_settings(audit_log_retain_days: int = 90) -> MagicMock:
    settings = MagicMock()
    settings.audit_log_retain_days = audit_log_retain_days
    settings.celery_timezone = "Asia/Shanghai"
    return settings


def test_seed_default_scheduled_tasks_creates_syslog_cleanup_task() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        with patch("app.services.scheduled_task_service.get_settings", return_value=_make_settings()):
            seed_default_scheduled_tasks(session)
        created = get_scheduled_task_by_key(session, "syslog.cleanup.default")
        assert created is not None
        assert created.task_type == "syslog_cleanup"
        assert created.enabled is True
        assert created.retain_days == 90
        assert created.next_run_at is not None
    finally:
        session.close()


def test_seed_default_scheduled_tasks_reads_config_retain_days() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        with patch(
            "app.services.scheduled_task_service.get_settings",
            return_value=_make_settings(audit_log_retain_days=120),
        ):
            seed_default_scheduled_tasks(session)
        created = get_scheduled_task_by_key(session, "syslog.cleanup.default")
        assert created is not None
        assert created.retain_days == 120
        assert created.enabled is True
    finally:
        session.close()


def test_seed_default_scheduled_tasks_disabled_when_retain_days_zero() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        with patch(
            "app.services.scheduled_task_service.get_settings",
            return_value=_make_settings(audit_log_retain_days=0),
        ):
            seed_default_scheduled_tasks(session)
        created = get_scheduled_task_by_key(session, "syslog.cleanup.default")
        assert created is not None
        assert created.retain_days == 0
        assert created.enabled is False
        assert created.next_run_at is None
    finally:
        session.close()


def test_syslog_cleanup_handler_skips_when_retain_days_zero() -> None:
    testing_session = _build_sessionmaker(AuditLog.__table__)
    session: Session = testing_session()
    try:
        expired = AuditLog(user_id=None, action="expired", detail="old")
        session.add(expired)
        session.flush()
        expired.created_at = expired.created_at - timedelta(days=45)
        session.commit()

        item = ScheduledTask(task_key="syslog.cleanup.default", name="t", task_type="syslog_cleanup", retain_days=0)
        result = _run_task_handler(session, item)

        assert result.payload["deleted_count"] == 0
        remaining = session.scalars(select(AuditLog.id)).all()
        assert len(remaining) == 1
    finally:
        session.close()


def test_create_and_update_scheduled_task_recomputes_next_run() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        created = create_scheduled_task(
            session,
            ScheduledTaskCreateRequest(
                task_key="syslog.cleanup.weekly",
                name="每周日志清理",
                task_type="syslog_cleanup",
                description="weekly cleanup",
                cron_expression="0 2 * * 1",
                timezone="Asia/Shanghai",
                retain_days=14,
                enabled=True,
            ),
            actor_user_id=None,
        )
        assert created is not None
        original_next_run = created.next_run_at
        assert original_next_run is not None

        updated = update_scheduled_task(
            session,
            created.id,
            ScheduledTaskUpdateRequest(cron_expression="0 4 * * 1", retain_days=21),
            actor_user_id=None,
        )
        assert updated is not None
        assert updated.retain_days == 21
        assert updated.next_run_at is not None
        assert updated.next_run_at != original_next_run
    finally:
        session.close()


def test_cleanup_audit_logs_only_removes_expired_rows() -> None:
    testing_session = _build_sessionmaker(AuditLog.__table__)
    session: Session = testing_session()
    try:
        expired = AuditLog(user_id=None, action="expired", detail="old")
        fresh = AuditLog(user_id=None, action="fresh", detail="new")
        session.add_all([expired, fresh])
        session.flush()
        expired.created_at = expired.created_at - timedelta(days=45)
        fresh.created_at = fresh.created_at - timedelta(days=5)
        session.commit()

        deleted_count = cleanup_audit_logs(session, retain_days=30)
        session.commit()

        assert deleted_count == 1
        remaining_actions = session.scalars(select(AuditLog.action).order_by(AuditLog.id.asc())).all()
        assert remaining_actions == ["fresh"]
    finally:
        session.close()


def test_compute_next_run_at_returns_future_utc_timestamp() -> None:
    next_run = compute_next_run_at("0 3 * * *", "Asia/Shanghai", from_time=None)
    assert next_run.tzinfo is not None
    assert next_run > datetime.now(timezone.utc)


def test_seed_default_scheduled_tasks_creates_cleanup_tasks_without_overwriting() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        with patch("app.services.scheduled_task_service.get_settings", return_value=_make_settings()):
            seed_default_scheduled_tasks(session)
            # 再次 seed 不应覆盖用户调整过的配置
            atp = get_scheduled_task_by_key(session, "atp.runs.cleanup.default")
            assert atp is not None
            atp.cron_expression = "10 5 * * *"
            atp.retain_days = 30
            session.commit()
            seed_default_scheduled_tasks(session)

        session.expire_all()
        atp = get_scheduled_task_by_key(session, "atp.runs.cleanup.default")
        raster = get_scheduled_task_by_key(session, "raster.cache.cleanup.default")
        assert atp is not None
        assert atp.task_type == "atp_runs_cleanup"
        assert atp.cron_expression == "10 5 * * *"
        assert atp.retain_days == 30
        assert atp.enabled is True
        assert raster is not None
        assert raster.task_type == "raster_cache_cleanup"
        assert raster.cron_expression == "30 4 * * *"
        assert raster.retain_days == 7
        assert raster.enabled is True
        assert len(session.scalars(select(ScheduledTask.id)).all()) == 4
    finally:
        session.close()


def test_cleanup_expired_atp_runs_deletes_only_expired_dirs_and_is_idempotent(tmp_path: Path) -> None:
    atp_root = tmp_path / "wine" / "ATP"
    runs_root = atp_root / ".runs"
    runs_root.mkdir(parents=True)
    old_dir = runs_root / "oldsnapshot"
    fresh_dir = runs_root / "freshsnapshot"
    old_dir.mkdir()
    fresh_dir.mkdir()
    loose_file = runs_root / "loose.txt"
    loose_file.write_text("keep", encoding="utf-8")

    old_ts = time.time() - 8 * 86400
    os.utime(old_dir, (old_ts, old_ts))

    settings = MagicMock()
    settings.atp_legacy_root = str(atp_root)
    with patch("app.services.scheduled_task_service.get_settings", return_value=settings):
        first = cleanup_expired_atp_runs(retain_days=7)
        second = cleanup_expired_atp_runs(retain_days=7)

    assert first["scanned"] == 2
    assert first["deleted_count"] == 1
    assert first["retain_days"] == 7
    assert not old_dir.exists()
    assert fresh_dir.exists()
    assert loose_file.exists()
    assert second["scanned"] == 1
    assert second["deleted_count"] == 0


def test_cleanup_expired_raster_cache_ttl_preserves_original_records(tmp_path: Path) -> None:
    cache_root = tmp_path / "raster_cache"
    cache_root.mkdir(parents=True)
    old_cache = cache_root / "rec-old_100.img"
    fresh_cache = cache_root / "rec-fresh_100.img"
    old_cache.write_bytes(b"x" * 100)
    fresh_cache.write_bytes(b"y" * 200)
    old_ts = time.time() - 8 * 86400
    os.utime(old_cache, (old_ts, old_ts))

    original_root = tmp_path / "vfs"
    original_root.mkdir()
    original = original_root / "dem.tif"
    original.write_bytes(b"z" * 50)

    settings = MagicMock()
    settings.raster_cache_dir = str(cache_root)
    settings.raster_cache_max_size_gb = 5.0
    with patch("app.services.scheduled_task_service.get_settings", return_value=settings):
        first = cleanup_expired_raster_cache(retain_days=7)
        second = cleanup_expired_raster_cache(retain_days=7)

    assert first["scanned"] == 2
    assert first["deleted_count"] == 1
    assert first["freed_bytes"] == 100
    assert not old_cache.exists()
    assert fresh_cache.exists()
    assert original.read_bytes() == b"z" * 50
    assert second["deleted_count"] == 0
    assert second["freed_bytes"] == 0


def test_cleanup_expired_raster_cache_lru_enforces_size_cap(tmp_path: Path) -> None:
    cache_root = tmp_path / "raster_cache"
    cache_root.mkdir(parents=True)
    one_mb = 1024 * 1024
    cache_files: list[Path] = []
    for index, age_days in enumerate((3, 2, 1)):
        cache_file = cache_root / f"cache-{index}_{one_mb}.img"
        cache_file.write_bytes(b"a" * one_mb)
        ts = time.time() - age_days * 86400
        os.utime(cache_file, (ts, ts))
        cache_files.append(cache_file)

    settings = MagicMock()
    settings.raster_cache_dir = str(cache_root)
    settings.raster_cache_max_size_gb = 2 / 1024  # 2MB 上限；retain_days=0 关闭 TTL，只验证 LRU
    with patch("app.services.scheduled_task_service.get_settings", return_value=settings):
        result = cleanup_expired_raster_cache(retain_days=0)

    assert result["deleted_count"] == 1
    assert result["freed_bytes"] == one_mb
    assert not cache_files[0].exists()
    assert cache_files[1].exists()
    assert cache_files[2].exists()


def test_cleanup_handlers_skip_when_retain_days_zero() -> None:
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        for task_type in ("atp_runs_cleanup", "raster_cache_cleanup"):
            item = ScheduledTask(
                task_key=f"{task_type}.default", name="t", task_type=task_type, retain_days=0,
            )
            result = _run_task_handler(session, item)
            assert result.payload["deleted_count"] == 0
            assert result.payload["scanned"] == 0
            if task_type == "raster_cache_cleanup":
                assert result.payload["freed_bytes"] == 0
    finally:
        session.close()


def test_raster_cache_handler_reports_summary_in_detail(tmp_path: Path) -> None:
    cache_root = tmp_path / "raster_cache"
    cache_root.mkdir(parents=True)
    old_cache = cache_root / "old_10.img"
    old_cache.write_bytes(b"x" * 10)
    old_ts = time.time() - 8 * 86400
    os.utime(old_cache, (old_ts, old_ts))

    settings = MagicMock()
    settings.raster_cache_dir = str(cache_root)
    settings.raster_cache_max_size_gb = 5.0
    testing_session = _build_sessionmaker(ScheduledTask.__table__)
    session: Session = testing_session()
    try:
        item = ScheduledTask(
            task_key="raster.cache.cleanup.default",
            name="DEM 栅格缓存清理",
            task_type="raster_cache_cleanup",
            retain_days=7,
        )
        with patch("app.services.scheduled_task_service.get_settings", return_value=settings):
            result = _run_task_handler(session, item)
        assert result.payload["deleted_count"] == 1
        assert "释放" in result.detail
        assert "扫描" in result.detail
    finally:
        session.close()
