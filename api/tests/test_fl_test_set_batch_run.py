"""跨测试集批量执行（LP-270）离线单测。

覆盖：逐集独立执行、成功生成 run、停用/不存在集失败、无用例集跳过、
单集失败不影响其它集、case_ids 透传、汇总计数。
底层防雷任务用桩替代，不依赖 wine / ATP 引擎。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.user import User
from app.schemas.fl_test_set import FlTestCaseCreateRequest, FlTestSetCreateRequest
from app.services import fl_test_set_service as service


class _FakeJob:
    _seq = 0

    def __init__(self) -> None:
        type(self)._seq += 1
        self.id = f"job-{type(self)._seq}"
        self.status = "running"
        self.test_run_case_id: str | None = None
        self.error_message: str | None = None


@pytest.fixture(autouse=True)
def _fake_job_backend(monkeypatch: pytest.MonkeyPatch):
    """替换 create_job / get_job_by_id / start_job，避免真实任务派发。"""
    jobs: dict[str, _FakeJob] = {}

    def create_job(db, request, actor):  # noqa: ANN001
        job = _FakeJob()
        jobs[job.id] = job
        return SimpleNamespace(job=job)

    def get_job_by_id(db, job_id):  # noqa: ANN001
        return jobs.get(str(job_id))

    def start_job(db, job_id, actor):  # noqa: ANN001
        return None

    monkeypatch.setattr(service, "create_job", create_job)
    monkeypatch.setattr(service, "get_job_by_id", get_job_by_id)
    monkeypatch.setattr(service, "start_job", start_job)
    # LP-282：POST 只创建 run 快照，逐用例派发交给后台 Celery 任务
    monkeypatch.setattr(service, "_dispatch_run_task", lambda run_id, actor_user_id: None)
    return jobs


def _session() -> tuple[Session, str]:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    # start_run 的 _get_actor 需要一个真实 User（fallback 分支无 nickname 字段）
    actor = User(id="actor-1", username="tester", password_hash="x", status="ENABLED")
    db.add(actor)
    db.commit()
    return db, actor.id


def _case_payload(name: str = "c", enabled: bool = True) -> FlTestCaseCreateRequest:
    return FlTestCaseCreateRequest(
        name=name,
        calc_kind="normal",
        params_json={
            "external_adapter": "wine",
            "tower": {
                "tower_no": "N1",
                "tower_type": "d115ganzi",
                "tower_model": "d115ganzi",
                "ground_resistance_ohm": 12.5,
                "lightning_density": 3.2,
                "slope_1": 0.0,
                "slope_2": 0.0,
                "voltage_kv": 115,
                "current_a": 25.109,
                "current_b": 3.62,
                "insulator_length_m": 1000,
            },
            "execution_options_json": {
                "fanji_naleishuiping_method": "atp",
                "raoji_naleishuiping_method": "atp",
                "fanji_tzl_method": "guicheng",
                "raoji_tzl_method": "egm",
                "current_waveform": "heidler",
                "flashover_method": "intersection",
                "altitude_correction": "none",
                "induced_voltage_formula": "formula1",
                "head_time_min_us": 2.6,
                "tail_time_min_us": 50,
                "binary_search": True,
            },
        },
        expected_json={"metrics": []},
        enabled=enabled,
    )


def _make_set(
    db: Session,
    name: str,
    *,
    status: str = "enabled",
    case_names: tuple[str, ...] = ("c",),
) -> str:
    created = service.create_set(
        db,
        payload=FlTestSetCreateRequest(name=name, status=status),  # type: ignore[arg-type]
        actor_user_id=None,
    )
    set_id = str(created["id"])
    for case_name in case_names:
        service.create_case(db, set_id=set_id, payload=_case_payload(case_name), actor_user_id=None)
    return set_id


def test_batch_runs_isolates_success_skip_and_failure() -> None:
    db, actor_id = _session()
    set_a = _make_set(db, "A", case_names=("a1",))
    set_b = _make_set(db, "B", status="disabled", case_names=("b1",))
    set_c = _make_set(db, "C", case_names=())
    missing = "00000000-0000-0000-0000-000000000000"

    result = service.start_batch_runs(
        db,
        sets=[
            {"set_id": set_a, "case_ids": None},
            {"set_id": set_b, "case_ids": None},
            {"set_id": set_c, "case_ids": None},
            {"set_id": missing, "case_ids": None},
        ],
        actor_user_id=actor_id,
    )

    assert result["total"] == 4
    assert result["succeeded"] == 1
    assert result["skipped"] == 1
    assert result["failed"] == 2

    by_set = {item["set_id"]: item for item in result["items"]}
    ok = by_set[set_a]
    assert ok["status"] == "success"
    assert ok["run_id"]
    assert ok["run"]["set_id"] == set_a
    assert ok["run"]["total_cases"] == 1

    disabled = by_set[set_b]
    assert disabled["status"] == "failed"
    assert "停用" in (disabled["error_message"] or "")
    assert disabled["run_id"] is None

    empty = by_set[set_c]
    assert empty["status"] == "skipped"
    assert "没有可执行" in (empty["error_message"] or "")

    absent = by_set[missing]
    assert absent["status"] == "failed"
    assert "不存在" in (absent["error_message"] or "")


def test_batch_runs_respects_case_ids() -> None:
    db, actor_id = _session()
    set_id = _make_set(db, "A", case_names=("a1", "a2", "a3"))
    all_cases = service.list_cases(db, set_id=set_id)["items"]
    only_one = all_cases[0]["id"]

    result = service.start_batch_runs(
        db,
        sets=[{"set_id": set_id, "case_ids": [only_one]}],
        actor_user_id=actor_id,
    )

    item = result["items"][0]
    assert item["status"] == "success"
    assert item["run"]["total_cases"] == 1
    assert [rc["case_id"] for rc in item["run"]["cases"]] == [only_one]


def test_batch_runs_empty_input() -> None:
    db, actor_id = _session()
    result = service.start_batch_runs(db, sets=[], actor_user_id=actor_id)
    assert result == {"items": [], "total": 0, "succeeded": 0, "skipped": 0, "failed": 0}


def test_batch_route_registered() -> None:
    from app.api.v1.fl_test_sets import router

    assert any(
        route.path.endswith("/runs/batch") and "POST" in getattr(route, "methods", set())
        for route in router.routes
    )
