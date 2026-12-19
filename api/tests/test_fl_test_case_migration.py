"""LP-268：用例统一表单自包含 + 存量绑定线路用例迁移回归测试（离线 SQLite）。

覆盖：
- create_case / update_case 不再接受真实线路绑定，始终按表单快照托管 FLTC- 塔；
- 迁移脚本从真实线路+杆塔提取塔参数 → 生成托管塔 → 切换载体 → 对拍，且幂等。
"""
from __future__ import annotations

import sys
from pathlib import Path

from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.fl_test_set import FlTestSetCase
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.tower_circuit import TowerCircuit
from app.models.tower_profile import TowerProfile
from app.schemas.fl_test_set import (
    FlTestCaseCreateRequest,
    FlTestCaseUpdateRequest,
    FlTestSetCreateRequest,
)
from app.services import fl_test_set_service as service
from app.services.fl_test_case_tower import MANAGED_LINE_PREFIX

# 让测试可以直接 import scripts/ 下的迁移脚本
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.migrate_fl_test_cases_to_managed_tower import (  # noqa: E402
    extract_tower_params,
    migrate_case,
)


def _session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine)()


def _new_set(db: Session) -> str:
    return str(service.create_set(
        db, payload=FlTestSetCreateRequest(category="fl_calc", name="回归集"), actor_user_id=None,
    )["id"])


def _real_line(db: Session) -> tuple[Line, LineTower]:
    """构造一条真实线路 + 一基带 profile/circuit 的杆塔（模拟历史任务用例载体）。"""
    line = Line(code="REAL-500KV", name="真实线路", voltage_kv=500,
                lightning_param_json={"雷电流幅值a": 30.5, "雷电流幅值b": 2.8},
                arrester_install_json={"A": True, "B": False, "C": False})
    db.add(line)
    db.flush()
    tower = LineTower(
        line_id=line.id, seq_no=1, tower_no="N88", tower_type="d500shangzi",
        tower_model="d500shangzi", risk_level="2", longitude=112.5, latitude=28.2,
        altitude_m=350.0, ground_resistance_ohm=8.5, lightning_density=4.0,
        span_small_m=380.0, span_large_m=420.0, slope_1=5.0, slope_2=8.0,
    )
    db.add(tower)
    db.flush()
    profile = TowerProfile(
        tower_id=tower.id, insulator_length_m=1500.0, shield_wire_height_m=35.0,
        call_height_m=28.0, protection_angle_left_deg=8.0, protection_angle_right_deg=9.0,
        current_a=30.5, current_b=2.8, arrester_a="是", arrester_b="否", arrester_c="否",
        extra_profile_json={"lightning_wire": {"left_mid_distance_m": 6.5, "right_mid_distance_m": 7.5}},
    )
    db.add(profile)
    circuit = TowerCircuit(
        tower_id=tower.id, circuit_no=1, phase_sequence="ABC",
        spacing_upper_m=7.0, spacing_middle_m=8.0, spacing_lower_m=7.0,
        height_upper_m=36.0, height_middle_m=29.0, height_lower_m=22.0,
    )
    db.add(circuit)
    db.flush()
    return line, tower


def test_create_case_ignores_explicit_real_line_id() -> None:
    """即使旧客户端仍传 line_id，create_case 也按表单快照托管，不绑定真实线路。"""
    db = _session()
    set_id = _new_set(db)
    real_line, real_tower = _real_line(db)
    payload = FlTestCaseCreateRequest(
        name="用例", calc_kind="normal",
        params_json={"tower": {"tower_no": "N1", "tower_type": "d115ganzi"}},
    )
    # 模拟旧客户端在 body 里多带 line_id/tower_id（Pydantic 默认忽略）
    payload = payload.model_construct(
        **{**payload.model_dump(), "line_id": real_line.id, "tower_id": real_tower.id}
    )
    created = service.create_case(db, set_id=set_id, payload=payload, actor_user_id=None)
    assert created["line_id"] != real_line.id
    assert created["line_code"].startswith(MANAGED_LINE_PREFIX)


def test_update_case_switches_bound_real_line_to_managed_tower() -> None:
    """由历史任务转换的用例（绑定真实线路）编辑保存后切到托管塔，表单生效。"""
    db = _session()
    set_id = _new_set(db)
    created = service.create_case(
        db, set_id=set_id,
        payload=FlTestCaseCreateRequest(
            name="用例", calc_kind="normal",
            params_json={"tower": {"tower_no": "N1", "tower_type": "d115ganzi", "voltage_kv": 115}},
        ),
        actor_user_id=None,
    )
    real_line, real_tower = _real_line(db)
    case = service._get_case(db, created["id"])
    # 模拟存量用例：手动绑定真实线路
    case.line_id = real_line.id
    case.tower_id = real_tower.id
    db.commit()

    updated = service.update_case(
        db, case_id=created["id"],
        payload=FlTestCaseUpdateRequest(
            params_json={"tower": {"tower_no": "N2", "tower_type": "d500shangzi", "voltage_kv": 500}},
        ),
        actor_user_id=None,
    )
    assert updated["line_code"].startswith(MANAGED_LINE_PREFIX)
    assert updated["tower_no"] == "N2"
    # 真实线路未被改动
    assert db.execute(select(Line).where(Line.id == real_line.id)).scalar_one() is not None


def test_migration_extracts_params_switches_carrier_and_is_idempotent() -> None:
    db = _session()
    set_id = _new_set(db)
    real_line, real_tower = _real_line(db)
    # 存量用例：绑定真实线路，快照为空，保留来源任务标记
    case = FlTestSetCase(
        set_id=set_id, name="历史任务用例", calc_kind="normal",
        line_id=real_line.id, tower_id=real_tower.id,
        params_json={}, source_job_id="source-job-001",
    )
    db.add(case)
    db.flush()

    extracted = extract_tower_params(db, case)
    assert extracted["tower_no"] == "N88"
    assert extracted["tower_type"] == "d500shangzi"
    assert extracted["voltage_kv"] == 500
    assert extracted["current_a"] == 30.5
    assert extracted["height_upper_m"] == 36.0
    assert extracted["lightning_wire_left_mid_distance_m"] == 6.5

    result = migrate_case(db, case, actor_user_id=None)
    db.commit()
    assert result["status"] == "migrated"
    assert result["verification"]["ok"] is True, result["verification"]["mismatches"]
    managed_line = db.execute(select(Line).where(Line.id == case.line_id)).scalar_one()
    assert managed_line.code.startswith(MANAGED_LINE_PREFIX)
    assert case.params_json["tower"]["tower_no"] == "N88"
    assert case.source_job_id == "source-job-001"
    # 真实线路与杆塔仍在（迁移不删历史载体）
    assert db.execute(select(Line).where(Line.id == real_line.id)).scalar_one() is not None

    # 幂等：再跑一次直接跳过
    second = migrate_case(db, case, actor_user_id=None)
    assert second["status"] == "skipped"
    assert db.scalar(select(func.count()).select_from(Line)) == 2  # 真实线路 + 托管线路各一条


def test_migration_dry_run_does_not_write() -> None:
    db = _session()
    set_id = _new_set(db)
    real_line, real_tower = _real_line(db)
    case = FlTestSetCase(
        set_id=set_id, name="预览用例", calc_kind="normal",
        line_id=real_line.id, tower_id=real_tower.id, params_json={},
    )
    db.add(case)
    db.flush()
    result = migrate_case(db, case, dry_run=True)
    assert result["status"] == "dry_run"
    assert case.line_id == real_line.id
    assert case.params_json == {}
