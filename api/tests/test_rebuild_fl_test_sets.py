"""LP-269 测试集重建脚本的回归测试（SQLite 内存库，不依赖生产库）。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.file_storage import FileStorageBackend, FileStorageMount
from app.models.fl_test_set import FlTestSet, FlTestSetCase
from app.models.line import Line
from app.services import fl_analysis_external

# 让测试可以直接 import scripts/ 下的重建脚本（与 LP-268 迁移测试一致）
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import rebuild_fl_test_sets as rebuilder  # noqa: E402

SCENES = ("fanji", "raoji1", "raoji2", "raoji3")


def _session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)()


def _asset(
    db: Session,
    *,
    code: str,
    scene: str,
    version: str = "v1",
    config: str = "noM",
    voltage: str = "110",
    tower: str = "ganzi",
    active: bool = False,
    published: bool = False,
) -> AtpAssetVersion:
    row = AtpAssetVersion(
        code=code,
        name=code,
        voltage_level=voltage,
        tower_type=tower,
        scene_type=scene,
        arrester_config=config,
        version=version,
        is_active=active,
        is_published=published,
        status="enabled",
    )
    db.add(row)
    db.flush()
    return row


def _seed_scenes(
    db: Session, *, version: str, config: str = "noM", active: bool = False, prefix: str = "a"
) -> dict[str, str]:
    return {
        scene: _asset(
            db, code=f"{prefix}-{scene}-{version}", scene=scene, version=version,
            config=config, active=active, published=active,
        ).id
        for scene in SCENES
    }


def test_plan_builds_version_and_active_control_cases() -> None:
    db = _session()
    _seed_scenes(db, version="v1", active=True, prefix="v1")
    _seed_scenes(db, version="v2", active=False, prefix="v2")
    _seed_scenes(db, version="v1", config="M123", active=True, prefix="m123")
    db.commit()

    sets, skips = rebuilder.plan(db)
    assert skips == []
    assert len(sets) == 1
    item = sets[0]
    assert item["name"] == "ATP-110kV-ganzi"
    assert item["category"] == "fl_calc"
    names = [c["name"] for c in item["cases"]]
    assert names == ["M123-v1", "M123-生效对照", "noM-v1", "noM-v2", "noM-生效对照"]

    no_m_v2 = next(c for c in item["cases"] if c["name"] == "noM-v2")
    group = no_m_v2["params_json"]["adapter_config_json"]["model_version_group"]
    assert set(group) == set(SCENES)
    assert no_m_v2["params_json"]["external_adapter"] == "atp"
    tower = no_m_v2["params_json"]["tower"]
    assert tower["voltage_kv"] == 110
    assert tower["tower_type"] == "ganzi"
    assert (tower["arrester_a"], tower["arrester_b"], tower["arrester_c"]) == ("否", "否", "否")

    m123 = next(c for c in item["cases"] if c["name"] == "M123-v1")
    m123_tower = m123["params_json"]["tower"]
    assert (m123_tower["arrester_a"], m123_tower["arrester_b"], m123_tower["arrester_c"]) == ("是", "是", "是")

    control = next(c for c in item["cases"] if c["name"] == "noM-生效对照")
    control_config = control["params_json"]["adapter_config_json"]
    assert "model_version_group" not in control_config
    assert control_config["arrester_config"] == "noM"


def test_plan_skips_incomplete_version_and_active_groups() -> None:
    db = _session()
    _seed_scenes(db, version="v1", active=True, prefix="v1")
    for scene in SCENES[:-1]:  # v2 缺 raoji3
        _asset(db, code=f"v2-{scene}", scene=scene, version="v2", active=True, published=True)
    db.commit()

    sets, skips = rebuilder.plan(db)
    names = [c["name"] for c in sets[0]["cases"]]
    assert "noM-v1" in names and "noM-生效对照" in names
    assert "noM-v2" not in names
    assert any(s["case"] == "noM-v2" and "raoji3" in s["reason"] for s in skips)


def test_arrester_phases_mapping() -> None:
    assert rebuilder.arrester_phases("noM") == {"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"}
    assert rebuilder.arrester_phases("M1") == {"arrester_a": "是", "arrester_b": "否", "arrester_c": "否"}
    assert rebuilder.arrester_phases("M23") == {"arrester_a": "否", "arrester_b": "是", "arrester_c": "是"}
    assert rebuilder.arrester_phases("shuzhi-noM") == {"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"}


def test_pinned_version_group_overrides_active_asset(tmp_path: Path) -> None:
    db = _session()
    backend = FileStorageBackend(
        code="main", name="Main", driver_type="VFS", status="enabled",
        is_default=True, config_json={"root_dir": str(tmp_path / "vfs")},
    )
    db.add(backend)
    db.flush()
    db.add(FileStorageMount(
        code="main", name="Main Mount", backend_id=backend.id,
        mount_path="/", root_path="/", is_enabled=True,
    ))
    db.flush()

    group: dict[str, str] = {}
    for scene in SCENES:
        root = tmp_path / "vfs" / "atp-assets" / f"pinned-{scene}"
        root.mkdir(parents=True, exist_ok=True)
        (root / "work.atp").write_text("result = 1\n", encoding="utf-8")
        asset = _asset(
            db, code=f"pinned-{scene}", scene=scene, version="v4",
            active=False, published=False,
        )
        asset.storage_mount_code = "main"
        asset.storage_root_path = f"/atp-assets/pinned-{scene}"
        group[scene] = asset.id
    # 同维度另有生效版本，验证版本组无视生效版本
    for scene in SCENES:
        root = tmp_path / "vfs" / "atp-assets" / f"active-{scene}"
        root.mkdir(parents=True, exist_ok=True)
        (root / "work.atp").write_text("result = 2\n", encoding="utf-8")
        active = _asset(db, code=f"active-{scene}", scene=scene, version="v1", active=True, published=True)
        active.storage_mount_code = "main"
        active.storage_root_path = f"/atp-assets/active-{scene}"
    db.commit()

    params = rebuilder.build_case_params(110, "ganzi", "noM", group)
    config = params["adapter_config_json"]
    for scene in SCENES:
        resolved = fl_analysis_external.resolve_external_waveform_job(
            db, external_adapter="atp", adapter_config_json=config, scene_type=scene,
        )
        assert resolved.asset.id == group[scene]
        assert resolved.asset.version == "v4"
        assert resolved.asset.is_active is False


def test_apply_plan_rebuild_is_idempotent() -> None:
    db = _session()
    _seed_scenes(db, version="v1", active=True, prefix="v1")
    db.commit()

    # 造一条旧 fl_calc 用例 + 其托管线路，验证全量重建会清理旧数据。
    old_set = FlTestSet(category="fl_calc", name="旧集合", description="")
    db.add(old_set)
    db.flush()
    old_line = Line(code="FLTC-oldcase", name="[测试集托管] 旧", status="enabled")
    db.add(old_line)
    db.flush()
    old_case = FlTestSetCase(
        set_id=old_set.id, name="旧用例", calc_kind="normal", line_id=old_line.id,
        params_json={}, expected_json={}, sort_order=1, enabled=True,
    )
    db.add(old_case)
    db.commit()

    sets, _skips = rebuilder.plan(db)
    stats1 = rebuilder.apply_plan(db, sets)
    db.commit()
    first = db.execute(select(FlTestSetCase)).scalars().all()
    assert stats1["deleted_sets"] == 1
    assert stats1["removed_orphan_lines"] == 1
    assert stats1["created_sets"] == 1
    assert stats1["created_cases"] == 2
    assert {c.name for c in first} == {"noM-v1", "noM-生效对照"}
    assert all(c.line_id and c.tower_id for c in first)
    assert db.execute(select(Line).where(Line.code == "FLTC-oldcase")).scalar_one_or_none() is None

    # 再跑一次：数量/名称稳定，无重复，托管线路被就地替换。
    sets2, _skips2 = rebuilder.plan(db)
    stats2 = rebuilder.apply_plan(db, sets2)
    db.commit()
    second = db.execute(select(FlTestSetCase)).scalars().all()
    assert stats2["created_cases"] == 2
    assert {c.name for c in second} == {"noM-v1", "noM-生效对照"}
    assert {c.id for c in second} != {c.id for c in first}
    assert {c.line_id for c in second} != {c.line_id for c in first}


@pytest.mark.parametrize("config,expected", [
    ("M123", ("是", "是", "是")),
    ("M13", ("是", "否", "是")),
    ("M2", ("否", "是", "否")),
])
def test_build_tower_params_arrester_config(config: str, expected: tuple[str, str, str]) -> None:
    params = rebuilder.build_tower_params(220, "sihuita", config)
    assert (params["arrester_a"], params["arrester_b"], params["arrester_c"]) == expected
    assert params["tower_type"] == "sihuita"
    assert params["voltage_kv"] == 220
