"""LP-269：按「电压×塔型」重建防雷计算测试集，覆盖 ATP 模型各避雷器配置与版本。

目标：在 ATP 模型管理里修改/发布任意版本后，能立刻按「电压×塔型」找到测试集、
按「避雷器配置 + 版本」找到对应用例并执行，验证该版本确实能算通。

划分规则
--------
- 测试集粒度 = 电压等级 × 塔型，命名 ``ATP-{voltage}kV-{tower_type}``（生产 53 组）。
- 用例粒度 = 避雷器配置 × 版本：
  * 版本用例：``adapter_config_json.model_version_group`` 用 fanji/raoji1/raoji2/raoji3
    四场景各自钉死同一避雷器配置、同一版本的 asset_id（无视生效版本）；
  * 生效对照用例：不设版本组，显式 ``arrester_config``，走自动选模命中当前生效版本。
- 四场景缺任一个（如 220/230·sihuita 的 shuzhi-noM 只有 fanji/raoji1）→ 跳过该用例，
  在汇总里列出原因，绝不生成残缺用例。
- 塔参数自包含：按电压/塔型/避雷器配置填充，再由 ``ensure_case_tower`` 生成 FLTC-
  托管线路 + 单塔（复用 LP-268 机制）。

幂等 / 全量重建
--------------
每次 ``--apply`` 都从当前 ATP 模型数据全量重建 fl_calc 测试集：先删除旧 fl_calc
集合（级联用例与执行记录），清理无引用的 FLTC- 托管线路，再按最新数据生成。
重复执行结果一致、无重复/残缺；新发布版本会自动纳入下一次重建。

用法（在 api 容器 / 工作目录 api 下执行；33.2 生产库）::

    # 1) 先备份（务必）
    docker exec lp-pg pg_dump -U lp -d lp > /tmp/lp-before-lp269.sql
    # 2) 预览（只读，不写库）
    python scripts/rebuild_fl_test_sets.py --dry-run
    # 3) 真写库
    python scripts/rebuild_fl_test_sets.py --apply
    # 限定某几组：追加 --voltage 110 --tower-type sihuita（可重复）
    # 指定写库操作人：追加 --actor <user_id>

SQLite 单测可直接 import ``plan`` / ``build_case_params`` / ``apply_plan`` 使用（不依赖容器）。
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.database import SessionLocal
from app.models.atp_asset import AtpAssetVersion
from app.models.fl_analysis import FlAnalysisJob
from app.models.fl_test_set import FlTestSet, FlTestSetCase
from app.models.line import Line
from app.services.fl_test_case_tower import ensure_case_tower, is_managed_line

# 四场景固定顺序（与 LP-267 MODEL_VERSION_GROUP_SCENES 一致）
SCENES: tuple[str, ...] = ("fanji", "raoji1", "raoji2", "raoji3")

# 避雷器配置码 → A/B/C 三相安装状态（M1=A、M2=B、M3=C；noM/shuzhi-noM=三相不装）
_ARRESTER_DIGITS = tuple(zip("abc", "123", strict=True))

# 各电压等级的塔几何取值，取自生产库既有「防雷计算回归」用例的同电压样本，
# 保证用例可直接执行（EGM/规程与 ATP 参数解析都需要回路几何）。仅电压/塔型/
# 避雷器三相是覆盖维度，其余几何在该电压下保持统一。
_VOLTAGE_GEOMETRY: dict[int, dict[str, Any]] = {
    35: dict(insulator_length_m=0.45, shield_wire_height_m=30.3, call_height_m=27.3,
             height_upper_m=27.3, height_middle_m=27.3, height_lower_m=27.3,
             spacing_upper_m=6.8, spacing_middle_m=0.0, spacing_lower_m=6.8,
             lightning_wire_left_mid_distance_m=5.6, lightning_wire_right_mid_distance_m=5.6),
    66: dict(insulator_length_m=0.7, shield_wire_height_m=25.5, call_height_m=19.4,
             height_upper_m=19.37, height_middle_m=19.37, height_lower_m=19.37,
             spacing_upper_m=6.2, spacing_middle_m=0.0, spacing_lower_m=6.2,
             lightning_wire_left_mid_distance_m=5.25, lightning_wire_right_mid_distance_m=5.25),
    110: dict(insulator_length_m=1.5, shield_wire_height_m=25.5, call_height_m=19.2,
              height_upper_m=19.2, height_middle_m=19.2, height_lower_m=19.2,
              spacing_upper_m=6.4, spacing_middle_m=6.4, spacing_lower_m=6.4,
              lightning_wire_left_mid_distance_m=5.3, lightning_wire_right_mid_distance_m=5.3),
    115: dict(insulator_length_m=1.0, shield_wire_height_m=22.0, call_height_m=13.4,
              height_upper_m=13.4, height_middle_m=13.4, height_lower_m=13.4,
              spacing_upper_m=6.6, spacing_middle_m=6.6, spacing_lower_m=6.6,
              lightning_wire_left_mid_distance_m=4.4, lightning_wire_right_mid_distance_m=4.4),
    220: dict(insulator_length_m=2.19, shield_wire_height_m=25.5, call_height_m=19.37,
              height_upper_m=19.37, height_middle_m=19.37, height_lower_m=19.37,
              spacing_upper_m=6.2, spacing_middle_m=6.2, spacing_lower_m=6.2,
              lightning_wire_left_mid_distance_m=5.25, lightning_wire_right_mid_distance_m=5.25),
    230: dict(insulator_length_m=2.19, shield_wire_height_m=43.7, call_height_m=37.3,
              height_upper_m=31.8, height_middle_m=37.3, height_lower_m=31.8,
              spacing_upper_m=8.0, spacing_middle_m=8.0, spacing_lower_m=8.0,
              lightning_wire_left_mid_distance_m=8.0, lightning_wire_right_mid_distance_m=8.0),
    330: dict(insulator_length_m=3.2, shield_wire_height_m=42.7, call_height_m=29.3,
              height_upper_m=26.3, height_middle_m=29.3, height_lower_m=26.3,
              spacing_upper_m=7.7, spacing_middle_m=0.0, spacing_lower_m=7.7,
              lightning_wire_left_mid_distance_m=6.5, lightning_wire_right_mid_distance_m=6.5),
    500: dict(insulator_length_m=4.5, shield_wire_height_m=37.0, call_height_m=23.7,
              height_upper_m=23.7, height_middle_m=23.7, height_lower_m=23.7,
              spacing_upper_m=10.6, spacing_middle_m=0.0, spacing_lower_m=6.5,
              lightning_wire_left_mid_distance_m=8.6, lightning_wire_right_mid_distance_m=8.6),
    750: dict(insulator_length_m=6.3, shield_wire_height_m=30.3, call_height_m=27.3,
              height_upper_m=27.3, height_middle_m=27.3, height_lower_m=27.3,
              spacing_upper_m=6.8, spacing_middle_m=0.0, spacing_lower_m=6.8,
              lightning_wire_left_mid_distance_m=5.6, lightning_wire_right_mid_distance_m=5.6),
    1000: dict(insulator_length_m=10.0, shield_wire_height_m=30.3, call_height_m=27.3,
               height_upper_m=27.3, height_middle_m=27.3, height_lower_m=27.3,
               spacing_upper_m=6.8, spacing_middle_m=0.0, spacing_lower_m=6.8,
               lightning_wire_left_mid_distance_m=5.6, lightning_wire_right_mid_distance_m=5.6),
}
_DEFAULT_GEOMETRY = _VOLTAGE_GEOMETRY[110]

# 与普通计算回归用例一致的执行选项（覆盖测试沿用同一计算口径）
_EXECUTION_OPTIONS: dict[str, Any] = {
    "binary_search": True,
    "current_waveform": "heidler",
    "fanji_tzl_method": "guicheng",
    "flashover_method": "intersection",
    "head_time_max_us": 2.6,
    "head_time_min_us": 2.6,
    "raoji_tzl_method": "egm",
    "tail_time_max_us": 50.0,
    "tail_time_min_us": 50.0,
    "head_time_step_us": 0.1,
    "tail_time_step_us": 1.0,
    "altitude_correction": "none",
    "induced_voltage_formula": "formula1",
    "fanji_naleishuiping_method": "atp",
    "raoji_naleishuiping_method": "atp",
}


def _voltage_int(value: Any) -> int | None:
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return None


def arrester_phases(config: str) -> dict[str, str]:
    """避雷器配置码 → arrester_a/b/c 表单值。"""
    digits = config[1:] if config.startswith("M") and config[1:].isdigit() else ""
    return {
        f"arrester_{phase}": "是" if digit in digits else "否"
        for phase, digit in _ARRESTER_DIGITS
    }


def build_tower_params(voltage: int, tower_type: str, arrester_config: str) -> dict[str, Any]:
    """按电压/塔型/避雷器配置生成自包含的塔表单快照。"""
    geometry = _VOLTAGE_GEOMETRY.get(voltage, _DEFAULT_GEOMETRY)
    return {
        "tower_no": "T1",
        "tower_type": tower_type,
        "tower_model": f"{voltage}-{tower_type}",
        "voltage_kv": voltage,
        "risk_level": "low",
        "ground_resistance_ohm": 10.0,
        "lightning_density": 2.85,
        "span_small_m": 350.0,
        "span_large_m": 450.0,
        "slope_1": 0.0,
        "slope_2": 0.0,
        "current_a": 25.109,
        "current_b": 3.62,
        "protection_angle_left_deg": 0.0,
        "protection_angle_right_deg": 0.0,
        **arrester_phases(arrester_config),
        **geometry,
    }


def build_case_params(
    voltage: int,
    tower_type: str,
    arrester_config: str,
    version_group: dict[str, str] | None,
) -> dict[str, Any]:
    """生成用例的 params_json；version_group=None 表示生效版本对照用例。"""
    adapter_config: dict[str, Any] = {}
    if version_group is not None:
        adapter_config["model_version_group"] = dict(version_group)
    else:
        # 自动选模时显式钉死避雷器配置，避免 shuzhi-noM 等无法由三相推导的配置选错模型。
        adapter_config["arrester_config"] = arrester_config
    return {
        "tower": build_tower_params(voltage, tower_type, arrester_config),
        "external_adapter": "atp",
        "adapter_config_json": adapter_config,
        "execution_options_json": dict(_EXECUTION_OPTIONS),
    }


def _load_assets(db: Session) -> list[dict[str, Any]]:
    rows = db.execute(
        select(
            AtpAssetVersion.id,
            AtpAssetVersion.voltage_level,
            AtpAssetVersion.tower_type,
            AtpAssetVersion.arrester_config,
            AtpAssetVersion.scene_type,
            AtpAssetVersion.version,
            AtpAssetVersion.is_active,
            AtpAssetVersion.is_published,
        )
    ).all()
    assets: list[dict[str, Any]] = []
    for row in rows:
        voltage = _voltage_int(row.voltage_level)
        if voltage is None or not row.tower_type or not row.scene_type:
            continue
        assets.append({
            "id": row.id,
            "voltage": voltage,
            "tower_type": str(row.tower_type).strip(),
            "arrester_config": str(row.arrester_config or "").strip() or "noM",
            "scene": str(row.scene_type).strip().lower(),
            "version": str(row.version or "").strip() or "v1",
            "is_active": bool(row.is_active),
            "is_published": bool(row.is_published),
        })
    return assets


def _set_name(voltage: int, tower_type: str) -> str:
    return f"ATP-{voltage}kV-{tower_type}"


def plan(
    db: Session,
    *,
    voltages: set[int] | None = None,
    tower_types: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """生成重建计划，返回 ``(sets, skips)``；sets 中每个元素含 name/description/tags/cases。

    不写库，可安全用于 --dry-run。
    """
    by_set: dict[tuple[int, str], dict[tuple[str, str], dict[str, Any]]] = defaultdict(dict)
    for asset in _load_assets(db):
        voltage, tower_type = asset["voltage"], asset["tower_type"]
        if voltages and voltage not in voltages:
            continue
        if tower_types and tower_type not in tower_types:
            continue
        key = (asset["arrester_config"], asset["version"])
        scenes = by_set[(voltage, tower_type)].setdefault(key, {})
        # 同维度同版本同场景理论上唯一；若重复，固定取 id 最小者，保证可重跑结果稳定。
        current = scenes.get(asset["scene"])
        if current is None or asset["id"] < current["id"]:
            scenes[asset["scene"]] = asset

    sets: list[dict[str, Any]] = []
    skips: list[dict[str, str]] = []
    for (voltage, tower_type), combos in sorted(by_set.items()):
        set_name = _set_name(voltage, tower_type)
        cases: list[dict[str, Any]] = []
        configs = {cfg for cfg, _version in combos}

        for config in sorted(configs):
            # ① 各明确版本（四场景齐全才生成）
            for version in sorted({v for cfg, v in combos if cfg == config}):
                scenes_map = combos[(config, version)]
                missing = [s for s in SCENES if s not in scenes_map]
                if missing:
                    skips.append({
                        "set": set_name, "case": f"{config}-{version}", "kind": "version",
                        "reason": f"缺场景 {', '.join(missing)}",
                    })
                    continue
                group = {scene: scenes_map[scene]["id"] for scene in SCENES}
                cases.append({
                    "name": f"{config}-{version}",
                    "description": f"ATP 模型覆盖：{voltage}kV {tower_type} {config} {version}（四场景钉死该版本）",
                    "params_json": build_case_params(voltage, tower_type, config, group),
                })

            # ② 当前生效版本对照（四场景均有生效+已发布版本才生成）
            active_missing: list[str] = []
            for scene in SCENES:
                has_active = any(
                    cfg == config and scene in scenes_map
                    and scenes_map[scene]["is_active"] and scenes_map[scene]["is_published"]
                    for (cfg, _v), scenes_map in combos.items()
                )
                if not has_active:
                    active_missing.append(scene)
            if active_missing:
                skips.append({
                    "set": set_name, "case": f"{config}-生效对照", "kind": "active",
                    "reason": f"缺生效+已发布场景 {', '.join(active_missing)}",
                })
            else:
                cases.append({
                    "name": f"{config}-生效对照",
                    "description": f"ATP 模型覆盖：{voltage}kV {tower_type} {config} 当前生效版本（自动选模对照）",
                    "params_json": build_case_params(voltage, tower_type, config, None),
                })

        # 排序：避雷器配置 → 版本（生效对照放最后，便于按配置阅读）
        cases.sort(key=lambda c: c["name"])
        sets.append({
            "category": "fl_calc",
            "name": set_name,
            "description": f"ATP 模型覆盖测试集：{voltage}kV {tower_type}，按避雷器配置×版本生成（LP-269）",
            "tags_json": ["ATP", "版本覆盖", f"{voltage}kV", tower_type],
            "cases": cases,
        })
    return sets, skips


def purge_existing(db: Session) -> dict[str, int]:
    """删除全部 fl_calc 测试集（级联用例/执行记录），并清理无引用的 FLTC- 托管线路。"""
    old_sets = db.execute(select(FlTestSet).where(FlTestSet.category == "fl_calc")).scalars().all()
    for test_set in old_sets:
        # ORM 级联会删除 cases / runs / run_cases；托管线路无 ORM 外键，需显式清理。
        db.delete(test_set)
    db.flush()

    removed_lines = 0
    managed = db.execute(select(Line).where(Line.code.startswith("FLTC-"))).scalars().all()
    for line in managed:
        used_by_case = db.scalar(
            select(func.count()).select_from(FlTestSetCase).where(FlTestSetCase.line_id == line.id)
        ) or 0
        used_by_job = db.scalar(
            select(func.count()).select_from(FlAnalysisJob).where(FlAnalysisJob.line_id == line.id)
        ) or 0
        if not used_by_case and not used_by_job:
            db.delete(line)
            removed_lines += 1
    db.flush()
    return {"deleted_sets": len(old_sets), "removed_orphan_lines": removed_lines}


def apply_plan(
    db: Session,
    sets: list[dict[str, Any]],
    *,
    actor_user_id: str | None = None,
    purge: bool = True,
) -> dict[str, int]:
    """按计划写库：全量重建（默认先清空旧 fl_calc 集合）。调用方负责 commit。"""
    stats = purge_existing(db) if purge else {"deleted_sets": 0, "removed_orphan_lines": 0}
    created_cases = 0
    for item in sets:
        test_set = FlTestSet(
            category="fl_calc",
            name=item["name"],
            description=item["description"],
            status="enabled",
            tags_json=list(item.get("tags_json") or []),
            create_user=actor_user_id,
            update_user=actor_user_id,
        )
        db.add(test_set)
        db.flush()
        for order, case_data in enumerate(item["cases"], start=1):
            case = FlTestSetCase(
                set_id=test_set.id,
                name=case_data["name"],
                description=case_data["description"],
                calc_kind="normal",
                line_id=None,
                tower_id=None,
                params_json=dict(case_data["params_json"]),
                mode=None,
                source_job_id=None,
                expected_json={},
                enabled=True,
                sort_order=order,
                create_user=actor_user_id,
                update_user=actor_user_id,
            )
            db.add(case)
            db.flush()
            line_id, tower_id = ensure_case_tower(
                db,
                case_id=case.id,
                case_name=case.name,
                tower_params=case.params_json.get("tower"),
                actor_user_id=actor_user_id,
            )
            case.line_id = line_id
            case.tower_id = tower_id
            created_cases += 1
        db.flush()
    stats["created_sets"] = len(sets)
    stats["created_cases"] = created_cases
    return stats


def _print_plan(sets: list[dict[str, Any]], skips: list[dict[str, str]]) -> None:
    total_cases = sum(len(item["cases"]) for item in sets)
    print(f"计划：{len(sets)} 个测试集 / {total_cases} 条用例；跳过 {len(skips)} 组。")
    for item in sets:
        print(f"  {item['name']}: {len(item['cases'])} 条 "
              f"({', '.join(c['name'] for c in item['cases'][:6])}{' ...' if len(item['cases']) > 6 else ''})")
    if skips:
        print("  跳过明细（缺场景，不生成残缺用例）：")
        for skip in skips:
            print(f"    [{skip['kind']}] {skip['set']} {skip['case']}: {skip['reason']}")


def main() -> None:
    parser = argparse.ArgumentParser(description="LP-269 按电压×塔型重建 ATP 模型覆盖测试集")
    parser.add_argument("--apply", action="store_true", help="真写库（先备份数据库！）；不带则只预览")
    parser.add_argument("--dry-run", action="store_true", help="只读预览（默认行为）")
    parser.add_argument("--voltage", action="append", type=int, default=None, help="仅生成某电压等级（可重复）")
    parser.add_argument("--tower-type", action="append", default=None, help="仅生成某塔型（可重复）")
    parser.add_argument("--actor", default=None, help="写库操作人 user_id（可选）")
    args = parser.parse_args()
    dry_run = not args.apply or args.dry_run

    db = SessionLocal()
    try:
        sets, skips = plan(
            db,
            voltages=set(args.voltage) if args.voltage else None,
            tower_types=set(args.tower_type) if args.tower_type else None,
        )
        _print_plan(sets, skips)
        if dry_run:
            print("\n这是预览（--dry-run）。确认无误后先备份数据库，再加 --apply 写库。")
            return
        stats = apply_plan(db, sets, actor_user_id=args.actor)
        db.commit()
        print(f"\n写库完成：{stats}")
        print("请抽查若干用例的 model_version_group 四场景 asset_id 与避雷器三相配置。")
    finally:
        db.close()


if __name__ == "__main__":
    main()
