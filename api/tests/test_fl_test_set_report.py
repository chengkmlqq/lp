"""LP-271：测试集 HTML 报告数据聚合离线单测。

覆盖：概览计数/通过率、用例明细（避雷器配置/版本/四场景资产版本/耐雷 A/B/C/
跳闸率）、失败与待人工项说明、元信息、报告路由注册。底层防雷任务与逐塔结果
直接落 SQLite 内存库，不依赖 wine / ATP 引擎。
"""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import create_engine, update
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.base import utcnow
from app.models.fl_analysis import (
    FlAnalysisJob,
    FlAnalysisRun,
    FlAnalysisTowerResult,
    FlAnalysisTowerSnapshot,
)
from app.models.fl_test_set import (
    FlTestSet,
    FlTestSetCase,
    FlTestSetRun,
    FlTestSetRunCase,
)
from app.models.line import Line
from app.models.line_tower import LineTower
from app.services import fl_test_set_service as service


@pytest.fixture()
def db() -> Session:
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    yield session
    session.close()


def _params(version_group: dict[str, str] | None, arrester: str) -> dict:
    adapter = {"model_version_group": version_group} if version_group else {"arrester_config": arrester}
    return {
        "tower": {"tower_type": "shangzi", "tower_model": "500-shangzi", "voltage_kv": 500},
        "external_adapter": "atp",
        "adapter_config_json": adapter,
    }


def _seed(db: Session) -> tuple[str, str, str]:
    """返回 (run_id, 成功用例 run_case_id, 失败用例 run_case_id)。"""
    test_set = FlTestSet(id="set-1", name="ATP-500kV-shangzi", category="fl_calc", status="enabled")
    db.add(test_set)

    case_ok = FlTestSetCase(
        id="case-ok", set_id="set-1", name="M1-v1", calc_kind="normal",
        params_json=_params(
            {"fanji": "asset-fanji", "raoji1": "asset-r1", "raoji2": "asset-r2", "raoji3": "asset-r3"},
            "M1",
        ),
        sort_order=0,
    )
    case_fail = FlTestSetCase(
        id="case-fail", set_id="set-1", name="noM-生效对照", calc_kind="normal",
        params_json=_params(None, "noM"), sort_order=1,
    )
    db.add_all([case_ok, case_fail])

    for scene, asset_id, version in (
        ("fanji", "asset-fanji", "v1"), ("raoji1", "asset-r1", "v1"),
        ("raoji2", "asset-r2", "v1"), ("raoji3", "asset-r3", "v1"),
    ):
        db.add(AtpAssetVersion(
            id=asset_id, code=asset_id, name=asset_id, version=version,
            scene_type=scene, arrester_config="M1", voltage_level="500", tower_type="shangzi",
        ))

    started = utcnow() - timedelta(minutes=5)
    run = FlTestSetRun(
        id="run-1", set_id="set-1", status="partial", total_cases=2,
        started_at=started, finished_at=utcnow(), duration_ms=300000,
    )
    db.add(run)

    rc_ok = FlTestSetRunCase(
        id="rc-ok", run_id="run-1", case_id="case-ok", job_id="job-ok",
        status="success", verdict="manual_pass", eval_json={"checks": [], "comment": ""},
    )
    rc_fail = FlTestSetRunCase(
        id="rc-fail", run_id="run-1", case_id="case-fail", job_id="job-fail",
        status="failed", verdict="manual_fail",
        eval_json={"checks": [], "comment": "raoji3 未返回有效耐雷水平"},
        error_message="ATP 执行超时",
    )
    db.add_all([rc_ok, rc_fail])

    db.add(Line(id="line-1", code="FLTC-1", name="测试线", voltage_kv=500))
    db.add(LineTower(id="tower-1", line_id="line-1", seq_no=1, tower_no="T1", tower_type="shangzi"))

    job_ok = FlAnalysisJob(
        id="job-ok", line_id="line-1", job_name="job-ok", status="success",
        result_summary_json={"external_model_version": "v2"}, latest_run_id="run-ok",
    )
    job_fail = FlAnalysisJob(
        id="job-fail", line_id="line-1", job_name="job-fail", status="failed",
        result_summary_json={"shielding_external_models": [
            {"scene_type": "fanji", "version": "v2"},
            {"scene_type": "raoji1", "version": "v2"},
            {"scene_type": "raoji2", "version": "v2"},
            {"scene_type": "raoji3", "version": "v2"},
        ]}, latest_run_id="run-fail",
    )
    db.add_all([job_ok, job_fail])

    db.add(FlAnalysisRun(id="run-ok", job_id="job-ok", status="success"))
    db.add(FlAnalysisRun(id="run-fail", job_id="job-fail", status="failed"))
    db.add(FlAnalysisTowerSnapshot(
        id="snap-ok", job_id="job-ok", run_id="run-ok", tower_id="tower-1",
        seq_no=1, tower_no="T1", tower_type="shangzi",
    ))
    db.add(FlAnalysisTowerResult(
        id="res-ok", job_id="job-ok", run_id="run-ok", snapshot_id="snap-ok", status="success",
        result_json={
            "shielding_phase_withstand_ka": {"A相": 138.2, "B相": 132.7, "C相": 130.1},
            "shielding_trip_rate": 0.0421,
        },
    ))
    db.commit()
    return "run-1", "rc-ok", "rc-fail"


def test_report_aggregates_overview_and_case_details(db: Session) -> None:
    run_id, rc_ok, rc_fail = _seed(db)

    report = service.build_run_report(db, run_id=run_id)

    assert report["run_id"] == run_id
    assert report["report_id"].startswith("RPT-")
    assert report["overview"] == {
        "total": 2, "passed": 1, "failed": 1, "pending_manual": 0, "pass_rate": 50.0,
    }
    assert report["meta"]["set_name"] == "ATP-500kV-shangzi"
    assert report["meta"]["voltage_kv"] == 500
    assert report["meta"]["tower_type"] == "shangzi"
    assert report["meta"]["scenarios"] == ["fanji", "raoji1", "raoji2", "raoji3"]
    assert report["meta"]["duration_ms"] == 300000

    ok = report["cases"][0]
    assert ok["run_case_id"] == rc_ok
    assert ok["arrester_config"] == "M1"
    assert ok["version"] == "v1"
    assert all(v == "v1" for v in ok["scene_asset_versions"].values())
    assert ok["withstand_ka"] == {"A": 138.2, "B": 132.7, "C": 130.1}
    assert ok["trip_rate"] == 0.0421
    assert ok["verdict"] == "manual_pass"

    fail = report["cases"][1]
    assert fail["run_case_id"] == rc_fail
    assert fail["arrester_config"] == "noM"
    assert fail["version"] == "生效对照"
    assert fail["scene_asset_versions"]["fanji"] == "v2(active)"
    assert fail["withstand_ka"] == {"A": None, "B": None, "C": None}


def test_report_failure_items(db: Session) -> None:
    run_id, _, rc_fail = _seed(db)

    report = service.build_run_report(db, run_id=run_id)

    assert len(report["failures"]) == 1
    failure = report["failures"][0]
    assert failure["run_case_id"] == rc_fail
    assert failure["kind"] == "failed"
    assert failure["reason"] == "raoji3 未返回有效耐雷水平"
    assert failure["job_id"] == "job-fail"


def test_report_pending_manual_item(db: Session) -> None:
    run_id, _, _ = _seed(db)
    db.execute(
        update(FlTestSetRunCase)
        .where(FlTestSetRunCase.id == "rc-fail")
        .values(verdict="manual_pass", status="success", eval_json={"checks": [], "comment": ""})
    )
    db.execute(
        update(FlTestSetRunCase)
        .where(FlTestSetRunCase.id == "rc-ok")
        .values(verdict="pending_manual")
    )
    db.execute(
        update(FlAnalysisJob).where(FlAnalysisJob.id == "job-fail").values(status="success")
    )
    db.commit()

    report = service.build_run_report(db, run_id=run_id)

    assert report["overview"]["pending_manual"] == 1
    assert [item["kind"] for item in report["failures"]] == ["pending_manual"]
    assert "人工判定" in report["failures"][0]["reason"]


def test_report_route_registered() -> None:
    from app.api.v1.fl_test_sets import router

    assert any(
        route.path.endswith("/runs/{run_id}/report") and "GET" in getattr(route, "methods", set())
        for route in router.routes
    )


def test_report_endpoint_returns_payload(db: Session) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api.v1.fl_test_sets import router
    from app.core.database import get_db
    from app.core.dependencies import CurrentUser, get_current_user
    from app.models.user import User

    run_id, _, _ = _seed(db)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[get_current_user] = lambda: CurrentUser(
        user=User(id="u-1", email="u@example.com", username="u", password_hash="x", status="ENABLED"),
        role_codes=set(),
        permission_codes=set(),
    )
    app.dependency_overrides[get_db] = lambda: db

    with TestClient(app) as client:
        response = client.get(f"/api/v1/fl-test-sets/runs/{run_id}/report")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run_id"] == run_id
    assert body["overview"]["total"] == 2
    assert body["cases"][0]["case_name"] == "M1-v1"
    assert body["failures"][0]["kind"] == "failed"
