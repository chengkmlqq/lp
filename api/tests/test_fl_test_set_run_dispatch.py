"""LP-282：测试集发起执行异步派发 + 重复发起保护离线单测。"""

from __future__ import annotations

from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.fl_analysis import FlAnalysisJob
from app.models.fl_test_set import FlTestSetRun
from app.models.user import User
from app.schemas.fl_test_set import FlTestCaseCreateRequest, FlTestSetCreateRequest
from app.services import fl_test_set_service as service


@pytest.fixture(autouse=True, name="state")
def _fake_job_backend(monkeypatch: pytest.MonkeyPatch):
    """用本地 SQLite 行替代真实 wine/ATP 引擎；不依赖 Redis/Celery broker。"""
    state: dict[str, object] = {"dispatched": [], "create_calls": 0}

    def create_job(db, request, actor):  # noqa: ANN001
        state["create_calls"] += 1  # type: ignore[operator]
        job = FlAnalysisJob(
            id=f"job-{state['create_calls']}",  # type: ignore[operator]
            line_id=request.line_id or "line-1",
            job_type=request.job_type,
            status="running",
            create_date=service.utcnow(),
        )
        db.add(job)
        db.commit()
        return SimpleNamespace(job=job)

    def get_job_by_id(db, job_id):  # noqa: ANN001
        return db.execute(select(FlAnalysisJob).where(FlAnalysisJob.id == str(job_id))).scalar_one_or_none()

    def start_job(db, job_id, actor):  # noqa: ANN001
        return None

    def cancel_job(db, *, job_id, actor):  # noqa: ANN001
        job = get_job_by_id(db, job_id)
        if job is not None:
            job.status = "cancelled"
            db.commit()
        return job, True

    def dispatch(run_id: str, actor_user_id: str | None) -> None:
        state["dispatched"].append((run_id, actor_user_id))  # type: ignore[union-attr]

    # SQLite 读取 DateTime(timezone=True) 返回 naive，统一使用 naive utcnow 避免比较报错
    monkeypatch.setattr(service, "utcnow", lambda: datetime.utcnow())
    monkeypatch.setattr(service, "create_job", create_job)
    monkeypatch.setattr(service, "get_job_by_id", get_job_by_id)
    monkeypatch.setattr(service, "start_job", start_job)
    monkeypatch.setattr(service, "cancel_job", cancel_job)
    monkeypatch.setattr(service, "_dispatch_run_task", dispatch)
    return state


def _session() -> tuple[Session, str]:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    actor = User(id="actor-1", username="tester", password_hash="x", status="ENABLED")
    db.add(actor)
    db.commit()
    return db, actor.id


def _case_payload(name: str) -> FlTestCaseCreateRequest:
    return FlTestCaseCreateRequest(
        name=name,
        calc_kind="normal",
        params_json={"external_adapter": "wine", "tower": {"tower_no": "N1"}},
        expected_json={"metrics": []},
        enabled=True,
    )


def _make_set(db: Session, name: str, case_names: tuple[str, ...] = ("c1", "c2")) -> str:
    created = service.create_set(
        db,
        payload=FlTestSetCreateRequest(name=name, status="enabled"),  # type: ignore[arg-type]
        actor_user_id=None,
    )
    set_id = str(created["id"])
    for case_name in case_names:
        service.create_case(db, set_id=set_id, payload=_case_payload(case_name), actor_user_id=None)
    return set_id


def _finish_jobs(db: Session, status: str = "success") -> None:
    for job in db.execute(select(FlAnalysisJob)).scalars().all():
        job.status = status
    db.commit()


def test_start_run_creates_snapshot_only_and_dispatches_background(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    run = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)

    assert run["status"] == "running"
    assert run["total_cases"] == 2
    assert all(c["status"] == "pending" and c["job_id"] is None for c in run["cases"])
    assert len(db.execute(select(FlTestSetRun)).scalars().all()) == 1
    assert state["create_calls"] == 0
    assert state["dispatched"] == [(run["id"], actor_id)]


def test_active_run_blocks_duplicate_start_and_batch(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    first = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    assert state["dispatched"] == [(first["id"], actor_id)]

    with pytest.raises(HTTPException) as exc:
        service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    assert exc.value.status_code == 409
    assert exc.value.detail == service.ACTIVE_RUN_CONFLICT_DETAIL

    batch = service.start_batch_runs(db, sets=[{"set_id": set_id, "case_ids": None}], actor_user_id=actor_id)
    assert batch["skipped"] == 1
    assert batch["succeeded"] == 0
    assert batch["items"][0]["error_message"] == service.ACTIVE_RUN_CONFLICT_DETAIL
    assert batch["items"][0]["run_id"] is None
    assert len(state["dispatched"]) == 1  # type: ignore[arg-type]
    assert len(db.execute(select(FlTestSetRun)).scalars().all()) == 1


def test_dispatch_run_cases_creates_jobs_and_allows_relaunch(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    run = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    result = service.dispatch_run_cases(db, run_id=run["id"], actor_user_id=actor_id)

    assert result["dispatched"] == 2
    assert state["create_calls"] == 2
    detail = service.get_run(db, run_id=run["id"])
    assert detail["status"] == "running"
    assert [c["status"] for c in detail["cases"]] == ["running", "running"]
    assert all(c["job_id"] for c in detail["cases"])
    for job in db.execute(select(FlAnalysisJob)).scalars().all():
        assert job.test_run_case_id is not None

    # 重新派发不会重复创建任务
    assert service.dispatch_run_cases(db, run_id=run["id"], actor_user_id=actor_id)["dispatched"] == 0
    assert state["create_calls"] == 2

    _finish_jobs(db, "success")
    assert service.get_run(db, run_id=run["id"])["status"] == "success"

    again = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    assert again["id"] != run["id"]
    assert again["status"] == "running"


def test_cancel_then_relaunch(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    run = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    service.dispatch_run_cases(db, run_id=run["id"], actor_user_id=actor_id)
    cancelled = service.cancel_run(db, run_id=run["id"], actor_user_id=actor_id)
    assert cancelled["status"] == "cancelled"
    assert all(c["status"] == "cancelled" for c in cancelled["cases"])

    again = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    assert again["status"] == "running"
    assert again["id"] != run["id"]


def test_dispatch_after_cancel_creates_no_jobs(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    run = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    service.cancel_run(db, run_id=run["id"], actor_user_id=actor_id)
    result = service.dispatch_run_cases(db, run_id=run["id"], actor_user_id=actor_id)

    assert result["dispatched"] == 0
    assert state["create_calls"] == 0


def test_list_sets_syncs_finished_run_and_unblocks_relaunch(state) -> None:  # noqa: ANN001
    db, actor_id = _session()
    set_id = _make_set(db, "A")

    run = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    service.dispatch_run_cases(db, run_id=run["id"], actor_user_id=actor_id)
    _finish_jobs(db, "success")

    listed = service.list_sets(db)
    assert listed["items"][0]["last_run"]["status"] == "success"
    again = service.start_run(db, set_id=set_id, payload_case_ids=None, actor_user_id=actor_id)
    assert again["id"] != run["id"]
