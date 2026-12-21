"""LP-268：把「绑定真实线路」的存量防雷计算用例迁移为表单自包含用例。

背景：历史上由防雷计算任务转换来的回归用例直接绑定真实线路 + 杆塔
（``line_code`` 不以 ``FLTC-`` 开头），计算载体是真实线路。本脚本把每条这类
用例的塔参数从真实线路/杆塔抽回 ``params_json.tower`` 表单快照，再调用
``ensure_case_tower`` 生成系统托管的 FLTC- 线路 + 单塔，最后把用例的
``line_id`` / ``tower_id`` 切到托管塔。``source_job_id`` 原样保留作来源追溯。

【幂等】已是 FLTC- 托管线路的用例直接跳过；重复执行不会再次改动。
【对拍】迁移后比对托管塔与原真实塔的关键字段，输出不一致项（mismatches）。
【备份】执行前务必备份数据库（见文末用法），--apply 才会真正写库。

用法（在 api 容器 / 工作目录 api 下执行）：
    # 1) 先备份（33.2 生产 PostgreSQL）
    docker exec lp-pg pg_dump -U lp -d lp > /tmp/lp-before-lp268.sql
    # 2) 预览（只读，不写库）
    python scripts/migrate_fl_test_cases_to_managed_tower.py --dry-run
    # 3) 真写库
    python scripts/migrate_fl_test_cases_to_managed_tower.py --apply
    # 仅迁移某条用例：追加 --case-id <id>

SQLite 单测可直接 import 本模块的 extract_tower_params / migrate_case 使用。
"""
from __future__ import annotations

import argparse
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import SessionLocal
from app.models.fl_test_set import FlTestSetCase
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.tower_circuit import TowerCircuit
from app.models.tower_profile import TowerProfile
from app.services.fl_test_case_tower import (
    MANAGED_LINE_PREFIX,
    SIM_OVERRIDE_FIELDS,
    TOWER_FORM_FIELDS,
    ensure_case_tower,
    is_managed_line,
)

# 用例表单快照里需要落库的塔字段（与前端 fl-test-set-detail-drawer 一致）
_SNAPSHOT_FIELDS = (*TOWER_FORM_FIELDS, *SIM_OVERRIDE_FIELDS)

# 对拍时比较的托管塔字段（表单字段与真实塔一一对齐）
_VERIFY_TOWER_FIELDS = (
    "tower_no", "tower_type", "tower_model", "risk_level", "longitude", "latitude",
    "altitude_m", "ground_resistance_ohm", "lightning_density", "span_small_m",
    "span_large_m", "slope_1", "slope_2",
)
_VERIFY_PROFILE_FIELDS = (
    "insulator_length_m", "shield_wire_height_m", "call_height_m",
    "protection_angle_left_deg", "protection_angle_right_deg", "current_a", "current_b",
    "arrester_a", "arrester_b", "arrester_c",
)
_VERIFY_CIRCUIT_FIELDS = (
    "spacing_upper_m", "spacing_middle_m", "spacing_lower_m",
    "height_upper_m", "height_middle_m", "height_lower_m",
)


def _num(value: Any) -> Any:
    """保留原始数值类型；无法转数字的字符串原样返回（交给 ensure_case_tower 兜底）。"""
    if isinstance(value, (int, float)):
        return value
    if value is None or value == "":
        return None
    try:
        number = float(value)
        return int(number) if number.is_integer() else number
    except (TypeError, ValueError):
        return value


def extract_tower_params(db: Session, case: FlTestSetCase) -> dict[str, Any]:
    """从用例绑定的真实线路 + 杆塔提取塔参数，返回可直接写入 ``params_json.tower`` 的字典。"""
    if not case.line_id:
        return {}
    line = db.execute(select(Line).where(Line.id == case.line_id)).scalar_one_or_none()
    if line is None or is_managed_line(line):
        return {}
    tower = db.execute(
        select(LineTower).where(LineTower.id == case.tower_id, LineTower.line_id == line.id)
    ).scalar_one_or_none()
    if tower is None:
        # 未指定 tower_id 时退化为该线路第一基塔
        tower = db.execute(
            select(LineTower).where(LineTower.line_id == line.id).order_by(LineTower.seq_no)
        ).scalars().first()
    if tower is None:
        return {}

    params: dict[str, Any] = {}
    for field in TOWER_FORM_FIELDS:
        value = getattr(tower, field, None)
        if value is not None and value != "":
            params[field] = _num(value) if isinstance(value, (int, float, str)) else value

    if line.voltage_kv is not None:
        params["voltage_kv"] = line.voltage_kv
    lightning = dict(line.lightning_param_json or {})
    if lightning.get("雷电流幅值a") is not None:
        params["current_a"] = _num(lightning["雷电流幅值a"])
    if lightning.get("雷电流幅值b") is not None:
        params["current_b"] = _num(lightning["雷电流幅值b"])

    profile = db.execute(
        select(TowerProfile).where(TowerProfile.tower_id == tower.id)
    ).scalar_one_or_none()
    if profile is not None:
        for field in ("insulator_length_m", "shield_wire_height_m", "call_height_m",
                      "protection_angle_left_deg", "protection_angle_right_deg",
                      "current_a", "current_b", "arrester_a", "arrester_b", "arrester_c"):
            value = getattr(profile, field, None)
            if value is not None and value != "":
                params[field] = _num(value) if isinstance(value, (int, float)) else value
        lightning_wire = dict((profile.extra_profile_json or {}).get("lightning_wire") or {})
        if lightning_wire.get("left_mid_distance_m") is not None:
            params["lightning_wire_left_mid_distance_m"] = _num(lightning_wire["left_mid_distance_m"])
        if lightning_wire.get("right_mid_distance_m") is not None:
            params["lightning_wire_right_mid_distance_m"] = _num(lightning_wire["right_mid_distance_m"])

    circuit = db.execute(
        select(TowerCircuit).where(TowerCircuit.tower_id == tower.id, TowerCircuit.circuit_no == 1)
    ).scalar_one_or_none()
    if circuit is not None:
        for field in ("spacing_upper_m", "spacing_middle_m", "spacing_lower_m",
                      "height_upper_m", "height_middle_m", "height_lower_m"):
            value = getattr(circuit, field, None)
            if value is not None and value != "":
                params[field] = _num(value)

    return {key: value for key, value in params.items() if key in _SNAPSHOT_FIELDS}


def _safe_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def verify_migration(
    db: Session, *, old_line: Line, old_tower: LineTower, new_line: Line, new_tower: LineTower
) -> dict[str, Any]:
    """对拍托管塔与原真实塔的关键字段，返回 ``{"ok": bool, "mismatches": [...]}``。"""
    mismatches: list[dict[str, Any]] = []

    def compare(scope: str, field: str, old: Any, new: Any) -> None:
        # 源侧为空说明真实塔本身没有该字段，托管侧用兜底值补齐属预期行为，不记不一致。
        if old is None or old == "":
            return
        left, right = _safe_float(old), _safe_float(new)
        if left is not None and right is not None:
            equal = abs(left - right) < 1e-6
        else:
            equal = str(old) == str(new)
        if not equal:
            mismatches.append({"scope": scope, "field": field, "old": old, "new": new})

    compare("line", "voltage_kv", old_line.voltage_kv, new_line.voltage_kv)
    old_lightning = dict(old_line.lightning_param_json or {})
    new_lightning = dict(new_line.lightning_param_json or {})
    compare("line", "current_a", old_lightning.get("雷电流幅值a"), new_lightning.get("雷电流幅值a"))
    compare("line", "current_b", old_lightning.get("雷电流幅值b"), new_lightning.get("雷电流幅值b"))
    for field in _VERIFY_TOWER_FIELDS:
        compare("tower", field, getattr(old_tower, field, None), getattr(new_tower, field, None))

    old_profile = db.execute(select(TowerProfile).where(TowerProfile.tower_id == old_tower.id)).scalar_one_or_none()
    new_profile = db.execute(select(TowerProfile).where(TowerProfile.tower_id == new_tower.id)).scalar_one_or_none()
    for field in _VERIFY_PROFILE_FIELDS:
        compare("profile", field,
                getattr(old_profile, field, None) if old_profile else None,
                getattr(new_profile, field, None) if new_profile else None)

    old_circuit = db.execute(
        select(TowerCircuit).where(TowerCircuit.tower_id == old_tower.id, TowerCircuit.circuit_no == 1)
    ).scalar_one_or_none()
    new_circuit = db.execute(
        select(TowerCircuit).where(TowerCircuit.tower_id == new_tower.id, TowerCircuit.circuit_no == 1)
    ).scalar_one_or_none()
    for field in _VERIFY_CIRCUIT_FIELDS:
        compare("circuit", field,
                getattr(old_circuit, field, None) if old_circuit else None,
                getattr(new_circuit, field, None) if new_circuit else None)

    return {"ok": not mismatches, "mismatches": mismatches}


def migrate_case(
    db: Session, case: FlTestSetCase, *, actor_user_id: str | None = None, dry_run: bool = False
) -> dict[str, Any]:
    """迁移单条用例。返回 ``{"status": "skipped"|"dry_run"|"migrated"|"error", ...}``。"""
    if not case.line_id:
        return {"status": "skipped", "case_id": case.id, "reason": "未绑定线路"}
    old_line = db.execute(select(Line).where(Line.id == case.line_id)).scalar_one_or_none()
    if old_line is not None and is_managed_line(old_line):
        return {"status": "skipped", "case_id": case.id, "reason": "已是 FLTC- 托管线路"}
    old_tower = db.execute(
        select(LineTower).where(LineTower.id == case.tower_id, LineTower.line_id == case.line_id)
    ).scalar_one_or_none()
    if old_tower is None:
        return {
            "status": "error", "case_id": case.id,
            "reason": f"真实杆塔不存在: line_id={case.line_id} tower_id={case.tower_id}",
        }

    params = dict(case.params_json or {})
    snapshot = dict(params.get("tower") or {})
    extracted = extract_tower_params(db, case)
    if not extracted:
        return {"status": "error", "case_id": case.id, "reason": "未能从真实线路提取塔参数"}
    snapshot.update(extracted)  # 表单快照优先用真实塔重填，未覆盖的历史键保留
    params["tower"] = snapshot

    if dry_run:
        return {
            "status": "dry_run", "case_id": case.id, "name": case.name,
            "old_line_code": old_line.code if old_line else None,
            "extracted_fields": len(extracted), "snapshot": snapshot,
        }

    case.params_json = params
    # 切到托管塔；ensure_case_tower 只 flush，随后由调用方统一 commit
    managed_line_id, managed_tower_id = ensure_case_tower(
        db,
        case_id=case.id,
        case_name=case.name or "",
        tower_params=snapshot,
        actor_user_id=actor_user_id,
    )
    new_line = db.execute(select(Line).where(Line.id == managed_line_id)).scalar_one()
    new_tower = db.execute(select(LineTower).where(LineTower.id == managed_tower_id)).scalar_one()
    verification = verify_migration(
        db, old_line=old_line, old_tower=old_tower, new_line=new_line, new_tower=new_tower,
    )
    case.line_id = managed_line_id
    case.tower_id = managed_tower_id
    case.update_user = actor_user_id
    return {
        "status": "migrated", "case_id": case.id, "name": case.name,
        "old_line_code": old_line.code if old_line else None,
        "new_line_code": new_line.code, "verification": verification,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="LP-268 存量用例转表单自包含（FLTC- 托管塔）")
    parser.add_argument("--apply", action="store_true", help="真写库；不带则只预览（dry-run）")
    parser.add_argument("--dry-run", action="store_true", help="只读预览（默认行为）")
    parser.add_argument("--case-id", default=None, help="仅迁移指定用例")
    parser.add_argument("--limit", type=int, default=0, help="最多处理 N 条（0=不限）")
    args = parser.parse_args()
    dry_run = not args.apply or args.dry_run

    db = SessionLocal()
    try:
        stmt = select(FlTestSetCase).order_by(FlTestSetCase.sort_order, FlTestSetCase.id)
        cases = db.execute(stmt).scalars().all()
        # fl_calc 用例（retrofit 用例 calc_kind 为空，不参与本迁移）
        cases = [c for c in cases if c.calc_kind in {"normal", "tongtiao"}]
        if args.case_id:
            cases = [c for c in cases if c.id == args.case_id]
        if args.limit:
            cases = cases[: args.limit]

        counts: dict[str, int] = {}
        results: list[dict[str, Any]] = []
        for case in cases:
            result = migrate_case(db, case, dry_run=dry_run)
            counts[result["status"]] = counts.get(result["status"], 0) + 1
            results.append(result)
            print(f"[{result['status']}] {case.id} {case.name or ''} "
                  f"old={result.get('old_line_code')} new={result.get('new_line_code')} "
                  f"reason={result.get('reason') or ''}")
            if result.get("verification") and not result["verification"]["ok"]:
                print(f"  !! 对拍不一致: {result['verification']['mismatches']}")

        if not dry_run:
            db.commit()
        print(f"\n汇总: {counts}  dry_run={dry_run}")
        if not dry_run:
            print("完成。生产环境请再次抽查对拍结果，确认无误后再对外发布。")
        else:
            print("这是预览。确认无误后先备份数据库，再加 --apply 执行。")
    finally:
        db.close()


if __name__ == "__main__":
    main()
