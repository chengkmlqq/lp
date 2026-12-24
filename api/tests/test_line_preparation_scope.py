from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.fl_analysis import FlAnalysisJob, FlAnalysisRun, FlAnalysisTowerResult, FlAnalysisTowerSnapshot
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.tower_analysis import TowerAnalysis
from app.models.tower_circuit import TowerCircuit
from app.models.tower_lightning_result import TowerLightningResult
from app.models.tower_profile import TowerProfile
from app.schemas.fl_analysis import FlAnalysisJobCreateRequest
from app.services import fl_analysis_service
from app.services.line_preparation_service import summarize_line_preparation


def _build_session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(
        bind=engine,
        tables=[
            Line.__table__,
            LineTower.__table__,
            TowerProfile.__table__,
            TowerCircuit.__table__,
            TowerLightningResult.__table__,
            TowerAnalysis.__table__,
            FlAnalysisJob.__table__,
            FlAnalysisRun.__table__,
            FlAnalysisTowerSnapshot.__table__,
            FlAnalysisTowerResult.__table__,
        ],
    )
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)
    return factory()


def _seed_line(session: Session) -> tuple[Line, dict[str, LineTower], LineTower]:
    line = Line(code="PL-SCOPE-001", name="范围校验线路", voltage_kv=220, lightning_param_json={})
    session.add(line)
    session.flush()
    specs = {
        # tower_no: (current_a, current_b, density, slope1, slope2)
        "T1": (31.0, 2.6, 4.2, 5.0, 3.0),
        "T2": (31.0, 2.6, 4.2, 5.0, 3.0),
        "T3": (None, None, 4.2, 5.0, 3.0),  # 缺雷电流幅值
        "T4": (31.0, 2.6, None, None, None),  # 缺地闪密度、地面倾角
    }
    towers: dict[str, LineTower] = {}
    for seq, (tower_no, values) in enumerate(specs.items(), start=1):
        tower = LineTower(line_id=line.id, seq_no=seq, tower_no=tower_no, tower_type="s35guxing")
        session.add(tower)
        session.flush()
        current_a, current_b, density, slope_1, slope_2 = values
        tower.lightning_density = density
        tower.slope_1 = slope_1
        tower.slope_2 = slope_2
        session.add(TowerProfile(tower_id=tower.id, current_a=current_a, current_b=current_b))
        towers[tower_no] = tower

    other_line = Line(code="PL-SCOPE-002", name="其它线路", voltage_kv=220)
    session.add(other_line)
    session.flush()
    other_tower = LineTower(line_id=other_line.id, seq_no=1, tower_no="X1", tower_type="s35guxing")
    session.add(other_tower)
    session.commit()
    return line, towers, other_tower


def test_lightning_current_ready_ignores_line_level_params() -> None:
    session = _build_session()
    try:
        line = Line(
            code="PL-SCOPE-003",
            name="仅塔级有值",
            voltage_kv=220,
            lightning_param_json={"雷电流幅值a": None, "雷电流幅值b": None},
        )
        session.add(line)
        session.flush()
        tower = LineTower(line_id=line.id, seq_no=1, tower_no="T1", tower_type="s35guxing")
        tower.lightning_density = 4.2
        tower.slope_1 = 5.0
        tower.slope_2 = 3.0
        session.add(tower)
        session.flush()
        session.add(TowerProfile(tower_id=tower.id, current_a=31.0, current_b=2.6))
        session.commit()

        component = summarize_line_preparation(session, line)["lightning_current"]
        assert component["line_ready"] is False
        assert component["ready"] is True
        assert summarize_line_preparation(session, line)["all_ready"] is True
    finally:
        session.close()


def test_scoped_preparation_counts_only_selected_towers() -> None:
    session = _build_session()
    try:
        line, towers, _ = _seed_line(session)

        whole = summarize_line_preparation(session, line, include_missing_towers=True)
        assert whole["missing_items"] == ["雷电流幅值", "地闪密度", "地面倾角"]
        assert whole["lightning_current"]["missing_tower_count"] == 1
        assert whole["lightning_current"]["missing_tower_nos"] == ["T3"]
        assert whole["lightning_density"]["missing_tower_nos"] == ["T4"]
        assert whole["ground_slope"]["missing_tower_nos"] == ["T4"]

        selected = summarize_line_preparation(
            session,
            line,
            tower_ids=[towers["T1"].id, towers["T2"].id],
            include_missing_towers=True,
        )
        assert selected["all_ready"] is True
        assert selected["lightning_current"]["tower_total_count"] == 2
        assert selected["lightning_current"]["missing_tower_nos"] == []

        partial = summarize_line_preparation(
            session,
            line,
            tower_ids=[towers["T1"].id, towers["T3"].id],
            include_missing_towers=True,
        )
        assert partial["missing_items"] == ["雷电流幅值"]
        assert partial["lightning_current"]["tower_total_count"] == 2
        assert partial["lightning_current"]["missing_tower_count"] == 1
        assert partial["lightning_current"]["missing_tower_nos"] == ["T3"]
        assert partial["lightning_density"]["ready"] is True
        assert partial["ground_slope"]["ready"] is True
    finally:
        session.close()


def test_create_job_validates_only_selected_towers(monkeypatch) -> None:
    session = _build_session()
    monkeypatch.setattr(fl_analysis_service, "_publish_change", lambda *args, **kwargs: None)
    monkeypatch.setattr(fl_analysis_service, "write_audit_log", lambda *args, **kwargs: None)
    try:
        line, towers, other_tower = _seed_line(session)
        actor = SimpleNamespace(id="tester")
        full_ids = [tower.id for tower in towers.values()]

        # 只勾选齐全的 T1/T2：即便整线存在缺值塔且线路级幅值为空，也允许创建任务
        created = fl_analysis_service.create_job(
            session,
            FlAnalysisJobCreateRequest(
                line_id=line.id,
                job_type="normal",
                execution_options_json={"selected_tower_ids": [towers["T1"].id, towers["T2"].id]},
            ),
            actor=actor,
        )
        assert created.job.total_tower_count == 2

        # 勾选缺雷电流幅值的 T3：拦截并提示缺值塔数与塔号
        with pytest.raises(HTTPException) as captured:
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_type="normal",
                    execution_options_json={"selected_tower_ids": [towers["T1"].id, towers["T3"].id]},
                ),
                actor=actor,
            )
        detail = str(captured.value.detail)
        assert "雷电流幅值" in detail
        assert "1/2 基塔缺值" in detail
        assert "T3" in detail
        assert "地闪密度" not in detail

        # 勾选缺地闪密度/地面倾角的 T4
        with pytest.raises(HTTPException) as captured:
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_type="normal",
                    execution_options_json={"selected_tower_ids": [towers["T4"].id]},
                ),
                actor=actor,
            )
        detail = str(captured.value.detail)
        assert "地闪密度" in detail and "地面倾角" in detail
        assert "1/1 基塔缺值" in detail and "T4" in detail

        # 未勾选任何塔 = 全量校验：三项均拦截
        with pytest.raises(HTTPException) as captured:
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_type="normal",
                    execution_options_json={},
                ),
                actor=actor,
            )
        detail = str(captured.value.detail)
        assert "雷电流幅值" in detail and "地闪密度" in detail and "地面倾角" in detail
        assert "1/4 基塔缺值" in detail

        # 选择了不属于当前线路的杆塔：明确报错
        with pytest.raises(HTTPException) as captured:
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_type="normal",
                    execution_options_json={"selected_tower_ids": [towers["T1"].id, other_tower.id]},
                ),
                actor=actor,
            )
        assert "所选杆塔不属于当前线路" in str(captured.value.detail)

        # 全量选择时使用全部 id 也等价于全量校验
        with pytest.raises(HTTPException):
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_type="normal",
                    execution_options_json={"selected_tower_ids": full_ids},
                ),
                actor=actor,
            )
    finally:
        session.close()
