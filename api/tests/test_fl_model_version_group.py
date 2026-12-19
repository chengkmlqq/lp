"""LP-267 测试集 ATP 模型版本组：四场景钉死任意版本（含未发布/未生效）的回归测试。"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.file_storage import FileIndexEntry, FileStorageBackend, FileStorageMount
from app.services import fl_analysis_external
from app.services import fl_test_set_service

TEMPLATE = "result = 1\n"

SCENES = ("fanji", "raoji1", "raoji2", "raoji3")


def _session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(
        engine,
        tables=[
            FileStorageBackend.__table__,
            FileStorageMount.__table__,
            FileIndexEntry.__table__,
            AtpAssetVersion.__table__,
        ],
    )
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)()


def _seed_mount(db: Session, root_dir: Path) -> None:
    backend = FileStorageBackend(
        code="main", name="Main", driver_type="VFS", status="enabled",
        is_default=True, config_json={"root_dir": str(root_dir)},
    )
    db.add(backend)
    db.flush()
    db.add(
        FileStorageMount(
            code="main", name="Main Mount", backend_id=backend.id,
            mount_path="/", root_path="/", is_enabled=True,
        )
    )
    db.commit()


def _seed_asset(
    db: Session,
    *,
    tmp_path: Path,
    code: str,
    scene: str,
    published: bool = False,
    active: bool = False,
) -> AtpAssetVersion:
    root = tmp_path / "vfs" / "atp-assets" / code
    root.mkdir(parents=True, exist_ok=True)
    (root / "work.atp").write_text(TEMPLATE, encoding="utf-8")
    asset = AtpAssetVersion(
        code=code,
        name=f"资产 {code}",
        description="",
        status="enabled",
        voltage_level="110",
        tower_type="ganzi",
        scene_type=scene,
        arrester_config="noM",
        storage_mount_code="main",
        storage_root_path=f"/atp-assets/{code}",
        is_published=published,
        is_active=active,
    )
    db.add(asset)
    db.flush()
    return asset


def test_version_group_runs_unpublished_asset_for_every_scene(tmp_path: Path) -> None:
    db = _session()
    _seed_mount(db, tmp_path / "vfs")
    assets = {
        scene: _seed_asset(db, tmp_path=tmp_path, code=f"vg-{scene}", scene=scene)
        for scene in SCENES
    }
    db.commit()
    config = {"model_version_group": {scene: assets[scene].id for scene in SCENES}}

    for scene in SCENES:
        resolved = fl_analysis_external.resolve_external_waveform_job(
            db, external_adapter="atp", adapter_config_json=config, scene_type=scene,
        )
        assert resolved.asset.code == f"vg-{scene}"
        assert resolved.asset.is_published is False
        assert resolved.asset.is_active is False


def test_version_group_missing_scene_raises_without_auto_fallback(tmp_path: Path) -> None:
    db = _session()
    _seed_mount(db, tmp_path / "vfs")
    fanji = _seed_asset(db, tmp_path=tmp_path, code="vg-fanji", scene="fanji", published=True, active=True)
    db.commit()
    config = {"model_version_group": {"fanji": fanji.id}}  # 缺绕击三相

    with pytest.raises(RuntimeError, match="缺少场景 raoji2"):
        fl_analysis_external.resolve_external_waveform_job(
            db, external_adapter="atp", adapter_config_json=config, scene_type="raoji2",
        )


def test_version_group_takes_precedence_over_asset_id(tmp_path: Path) -> None:
    db = _session()
    _seed_mount(db, tmp_path / "vfs")
    group_asset = _seed_asset(db, tmp_path=tmp_path, code="vg-group", scene="fanji")
    other_asset = _seed_asset(db, tmp_path=tmp_path, code="vg-other", scene="fanji", published=True, active=True)
    db.commit()
    config = {
        "asset_id": other_asset.id,
        "model_version_group": {scene: group_asset.id for scene in SCENES},
    }

    resolved = fl_analysis_external.resolve_external_waveform_job(
        db, external_adapter="atp", adapter_config_json=config, scene_type="fanji",
    )
    assert resolved.asset.code == "vg-group"


def test_without_version_group_behavior_unchanged(tmp_path: Path) -> None:
    db = _session()
    _seed_mount(db, tmp_path / "vfs")
    active = _seed_asset(db, tmp_path=tmp_path, code="vg-auto", scene="fanji", published=True, active=True)
    db.commit()

    resolved = fl_analysis_external.resolve_external_waveform_job(
        db,
        external_adapter="atp",
        adapter_config_json={},
        scene_type="fanji",
        tower_type="ganzi",
        line_voltage_kv=110,
    )
    assert resolved.asset.code == active.code
    assert fl_analysis_external.version_group_asset_id({}, "fanji") is None


def test_submit_validation_requires_complete_and_existing_assets(tmp_path: Path) -> None:
    db = _session()
    _seed_mount(db, tmp_path / "vfs")
    assets = {
        scene: _seed_asset(db, tmp_path=tmp_path, code=f"vg-{scene}", scene=scene)
        for scene in SCENES
    }
    db.commit()
    group = {scene: assets[scene].id for scene in SCENES}

    fl_test_set_service._validate_model_version_group(db, {"adapter_config_json": {"model_version_group": group}})

    with pytest.raises(HTTPException) as missing:
        fl_test_set_service._validate_model_version_group(
            db, {"adapter_config_json": {"model_version_group": {**group, "raoji3": ""}}}
        )
    assert "raoji3" in str(missing.value.detail)

    with pytest.raises(HTTPException) as unknown:
        fl_test_set_service._validate_model_version_group(
            db, {"adapter_config_json": {"model_version_group": {**group, "raoji1": "no-such-asset"}}}
        )
    assert "不存在" in str(unknown.value.detail)

    # 未配置版本组的用例不触发任何校验
    fl_test_set_service._validate_model_version_group(db, {"adapter_config_json": {}})
