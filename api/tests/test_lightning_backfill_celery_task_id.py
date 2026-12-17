"""LP-262 回归：幅值模式回填记录须携带真实 celery task id。

日志按 celery task id 存取（logs/{celery_task_id}.log），而幅值模式回填行的
task_id 是数据库主键 id，点「日志」会拿 DB id 去查日志，永远查不到 →
SSE 一直显示「任务运行中」。本模块锁定修复后的口径：

- 幅值模式（get_backfill_lines_for_amplitude）：task_id 仍是 DB 主键（删除/详情/
  进度轮询都按它），新增 celery_task_id = task.task_id 供日志查看。
- 线路模式（_serialize_backfill_task）：task_id 本来就是 celery id，保持不变。
"""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1.lightning import router as lightning_router
from app.core.database import Base, get_db
from app.models.audit_log import AuditLog
from app.core.dependencies import CurrentUser, get_current_user
from app.models.line import Line
from app.models.line_amplitude_backfill import LineAmplitudeBackfill
from app.models.line_tower import LineTower
from app.models.lightning_amplitude import LightningAmplitude
from app.models.lightning_current_backfill import (
    LightningCurrentBackfillTask,
    LightningCurrentBackfillTower,
)
from app.models.tower_analysis import TowerAnalysis
from app.models.tower_circuit import TowerCircuit
from app.models.tower_lightning_result import TowerLightningResult
from app.models.tower_profile import TowerProfile
from app.models.user import User
from app.services import lightning_service


def _build_app(session_factory, *, permission_codes: set[str] | None = None) -> TestClient:
    app = FastAPI()
    app.include_router(lightning_router, prefix="/api/v1")

    def override_get_db():
        db = session_factory()
        try:
            yield db
        finally:
            db.close()

    current_user = CurrentUser(
        user=User(
            id="tester",
            email="tester@example.com",
            username="tester",
            password_hash="secret",
            status="ENABLED",
        ),
        role_codes=set(),
        permission_codes=permission_codes or {"lightning.manage"},
    )
    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = lambda: current_user
    return TestClient(app)


def _build_session_factory() -> sessionmaker:
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(
        bind=engine,
        tables=[
            Line.__table__,
            LineTower.__table__,
            TowerProfile.__table__,
            TowerCircuit.__table__,
            TowerLightningResult.__table__,
            TowerAnalysis.__table__,
            LightningAmplitude.__table__,
            LineAmplitudeBackfill.__table__,
            LightningCurrentBackfillTask.__table__,
            LightningCurrentBackfillTower.__table__,
            AuditLog.__table__,
        ],
    )
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


def _seed(session, *, db_id: str, celery_id: str) -> tuple[LightningAmplitude, LightningCurrentBackfillTask]:
    line = Line(code="L-LP262", name="线路-LP262", voltage_kv=220, lightning_param_json={})
    session.add(line)
    session.flush()
    amp = LightningAmplitude(
        event_id="LC-LP262",
        source_file_name="wave.csv",
        source_object_key="lightning/amplitude/source/wave.csv",
        status="completed",
        progress=100,
        sample_count=3,
        peak_abs_current_ka=10.5,
        polarity="positive",
    )
    session.add(amp)
    session.flush()
    task = LightningCurrentBackfillTask(
        id=db_id,
        line_id=line.id,
        source_amplitude_ids=[amp.id],
        task_id=celery_id,
        status="completed",
        progress=100,
        prepared_at=datetime(2025, 1, 1, tzinfo=timezone.utc),
    )
    session.add(task)
    session.commit()
    return amp, task


def test_amplitude_backfill_line_carries_both_db_id_and_celery_id() -> None:
    """幅值模式回填行：task_id 保留 DB 主键，celery_task_id 为真实 celery id。"""
    session_factory = _build_session_factory()
    session = session_factory()
    try:
        amp, task = _seed(session, db_id="dbpk00000001", celery_id="celery-uuid-aaa")
        result = lightning_service.get_backfill_lines_for_amplitude(session, amp.id)
        assert result.total == 1
        row = result.items[0]
        assert row.task_id == task.id == "dbpk00000001"
        assert row.celery_task_id == task.task_id == "celery-uuid-aaa"
    finally:
        session.close()


def test_amplitude_backfill_lines_endpoint_exposes_celery_task_id() -> None:
    """HTTP 响应须带 celery_task_id，前端日志入口才能按 celery id 打开。"""
    session_factory = _build_session_factory()
    session = session_factory()
    try:
        amp, task = _seed(session, db_id="dbpk00000002", celery_id="celery-uuid-bbb")
        client = _build_app(session_factory)
        response = client.get(f"/api/v1/lightning-currents/amplitudes/{amp.id}/backfill-lines")
        assert response.status_code == 200, response.text
        item = response.json()["items"][0]
        assert item["task_id"] == task.id
        assert item["celery_task_id"] == "celery-uuid-bbb"
    finally:
        session.close()


def test_line_and_amplitude_modes_both_expose_the_same_celery_id() -> None:
    """两种模式行为一致：线路模式 task_id、幅值模式 celery_task_id 同为 celery id。"""
    session_factory = _build_session_factory()
    session = session_factory()
    try:
        amp, task = _seed(session, db_id="dbpk00000003", celery_id="celery-uuid-ccc")
        # 线路模式摘要的 task_id 本就是 celery id
        summary = lightning_service._serialize_backfill_task(task)
        assert summary.task_id == "celery-uuid-ccc"
        # 幅值模式新增字段给出同一个 celery id
        row = lightning_service.get_backfill_lines_for_amplitude(session, amp.id).items[0]
        assert row.celery_task_id == summary.task_id
        # 但幅值模式的 task_id 仍是 DB 主键，不能混用
        assert row.task_id == task.id != row.celery_task_id
    finally:
        session.close()


def test_delete_and_detail_still_use_db_primary_key() -> None:
    """方案 A 保留 DB id 语义：删除/详情按 task_id(DB 主键) 不受影响。"""
    session_factory = _build_session_factory()
    session = session_factory()
    try:
        amp, task = _seed(session, db_id="dbpk00000004", celery_id="celery-uuid-ddd")
        row = lightning_service.get_backfill_lines_for_amplitude(session, amp.id).items[0]
        client = _build_app(session_factory)

        # 详情按 DB id 成功，按 celery id 则 404
        assert client.get(f"/api/v1/lightning-currents/backfill-tasks/{row.task_id}").status_code == 200
        assert client.get(f"/api/v1/lightning-currents/backfill-tasks/{row.celery_task_id}").status_code == 404

        # 删除按 DB id 成功
        resp = client.delete(f"/api/v1/lightning-currents/backfill-tasks/{row.task_id}")
        assert resp.status_code == 200, resp.text
        assert resp.json() == {"success": True}
    finally:
        session.close()
