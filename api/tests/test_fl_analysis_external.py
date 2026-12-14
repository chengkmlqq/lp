from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.file_storage import FileIndexEntry, FileStorageBackend, FileStorageMount
from app.models.fl_analysis import (
    FlAnalysisJob,
    FlAnalysisRun,
    FlAnalysisTowerResult,
    FlAnalysisTowerSnapshot,
)
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.tower_analysis import TowerAnalysis
from app.models.tower_circuit import TowerCircuit
from app.models.tower_lightning_result import TowerLightningResult
from app.models.tower_profile import TowerProfile
from app.schemas.fl_analysis import FlAnalysisJobCreateRequest
from app.services import fl_analysis_external, fl_analysis_service

ATP_TEMPLATE_SCRIPT = """import json
result = {"counterstrike_withstand_ka": 12.0, "risk_grade": 3, "score": 91, "summary_text": "ATP执行完成"}
with open("result.json", "w", encoding="utf-8") as f:
    json.dump(result, f)
"""

WAVEFORM_OPTIONS = {
    "current_waveform": "double_slope",
    "flashover_method": "intersection",
    "altitude_correction": "formula1",
    "induced_voltage_formula": "formula2",
    "head_time_min_us": 2.4,
    "head_time_max_us": 2.6,
    "head_time_step_us": 0.2,
    "tail_time_min_us": 45.0,
    "tail_time_max_us": 50.0,
    "tail_time_step_us": 5.0,
}


def _build_sessionmaker():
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
            FileStorageBackend.__table__,
            FileStorageMount.__table__,
            FileIndexEntry.__table__,
            AtpAssetVersion.__table__,
        ],
    )
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


def _seed_vfs_mount(session: Session, *, root_dir: Path) -> None:
    backend = FileStorageBackend(
        code="main",
        name="Main VFS",
        driver_type="VFS",
        status="enabled",
        is_default=True,
        config_json={"root_dir": str(root_dir)},
    )
    session.add(backend)
    session.flush()
    session.add(
        FileStorageMount(
            code="main",
            name="Main Mount",
            backend_id=backend.id,
            mount_path="/",
            root_path="/",
            is_enabled=True,
        )
    )
    session.commit()


def _seed_line_and_towers(session: Session) -> Line:
    line = Line(
        code="L-001",
        name="示例线路",
        voltage_kv=220,
        lightning_param_json={"雷电流幅值a": 31.0, "雷电流幅值b": 2.6},
    )
    session.add(line)
    session.flush()

    tower = LineTower(
        line_id=line.id,
        seq_no=1,
        tower_no="N1",
        tower_model="220-TEST-ZX",
        tower_type="直线",
        altitude_m=1680.0,
        ground_resistance_ohm=12.0,
        lightning_density=3.2,
        span_large_m=260.0,
        slope_1=3.0,
        slope_2=1.5,
    )
    session.add(tower)
    session.flush()

    session.add(
        TowerCircuit(
            tower_id=tower.id,
            circuit_no=1,
            phase_sequence="ABC",
            spacing_upper_m=9.0,
            spacing_middle_m=4.5,
            spacing_lower_m=8.5,
            height_upper_m=29.0,
            height_middle_m=31.0,
            height_lower_m=25.0,
        )
    )
    session.flush()

    session.add(
        TowerProfile(
            tower_id=tower.id,
            structure_kind="直线",
            arrester_a="是",
            arrester_b="否",
            arrester_c="是",
            shield_wire_height_m=41.0,
            insulator_length_m=4200.0,
            current_a=31.0,
            current_b=2.6,
            current_type="Heidler",
            current_head_time_us=2.6,
            current_tail_time_us=50.0,
        )
    )
    session.flush()
    return line


def _seed_asset(
    session: Session,
    *,
    tmp_path: Path,
    code: str,
    manifest_json: dict[str, object] | None = None,
    entry_file: str = "work.atp",
    template: str | None = None,
    arrester_config: str = "noM",
    scene_type: str = "fanji",
    tower_type: str = "ganzi",
    published: bool = False,
) -> AtpAssetVersion:
    if template is not None:
        asset_root = tmp_path / "vfs" / "atp-assets" / code
        asset_root.mkdir(parents=True, exist_ok=True)
        with (asset_root / entry_file).open("w", encoding="utf-8", newline="") as handle:
            handle.write(template)

    asset = AtpAssetVersion(
        code=code,
        name=f"资产 {code}",
        description="",
        status="enabled",
        voltage_level="110",
        tower_type=tower_type,
        scene_type=scene_type,
        arrester_config=arrester_config,
        storage_mount_code="main",
        storage_root_path=f"/atp-assets/{code}",
        is_published=published,
        # LP-226：正常已发布版本同时生效，选版按 is_active + is_published 定位。
        is_active=published,
    )
    session.add(asset)
    session.flush()
    return asset


def test_render_atp_template_supports_binding_formats_and_defaults() -> None:
    rendered = fl_analysis_external.render_atp_template(
        "R={{GROUND_RES}}\nHEAD={{profile.current_head_time_us|F1|6|2.6}}\nNAME={{snapshot.tower_no}}",
        context={
            "snapshot": {"tower_no": "N-01"},
            "base_tower": {"ground_resistance_ohm": 12.34},
            "profile": {},
        },
        parameter_bindings={
            "GROUND_RES": {
                "path": "base_tower.ground_resistance_ohm",
                "format": "F1",
                "width": 6,
            }
        },
    )

    assert "R=  12.3" in rendered
    assert "HEAD=   2.6" in rendered
    assert "NAME=N-01" in rendered


def test_resolve_external_job_uses_manifest_atp_text(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-manifest-asset",
            manifest_json={
                "atp_text": "R={{profile.current_head_time_us}}",
                "fl_analysis": {"result_file": "result.json"},
            },
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={"model_id": asset.id},
        )

        assert resolved.adapter == "atp"
        assert resolved.asset.code == "fl-manifest-asset"
        assert resolved.atp_text == "R={{profile.current_head_time_us}}"
        assert resolved.contract["result_file"] == "result.json"
    finally:
        session.close()


def test_resolve_external_job_falls_back_to_storage_entry_file(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-storage-asset",
            manifest_json={"fl_analysis": {"result_file": "result.json"}},
            entry_file="work.atp",
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="wine",
            adapter_config_json={"model_id": asset.id},
        )

        assert resolved.adapter == "wine"
        assert resolved.asset.code == "fl-storage-asset"
        assert resolved.atp_text == ATP_TEMPLATE_SCRIPT
    finally:
        session.close()


def test_resolve_external_job_missing_template_reports_asset_code(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-missing-template",
            manifest_json={},
        )
        session.commit()

        with pytest.raises(RuntimeError, match="ATP 资产缺少可执行模板文件: fl-missing-template"):
            fl_analysis_external.resolve_external_waveform_job(
                session,
                external_adapter="atp",
                adapter_config_json={"model_id": asset.id},
            )
    finally:
        session.close()


def test_resolve_external_job_asset_root_missing_template(tmp_path) -> None:
    """Asset-root mode: no files in the asset tree reports a clear error."""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-asset-empty",
        )
        session.commit()

        with pytest.raises(RuntimeError, match="ATP 资产缺少可执行模板文件: fl-asset-empty"):
            fl_analysis_external.resolve_external_waveform_job(
                session,
                external_adapter="atp",
                adapter_config_json={"model_id": asset.id},
            )
    finally:
        session.close()


def test_create_job_with_selected_model_stores_external_adapter(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        line = _seed_line_and_towers(session)
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-create-asset",
            manifest_json={"fl_analysis": {"result_file": "result.json"}},
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        created = fl_analysis_service.create_job(
            session,
            FlAnalysisJobCreateRequest(
                line_id=line.id,
                job_name="普通计算-ATP",
                job_type="normal",
                external_adapter="atp",
                adapter_config_json={"model_id": asset.id},
                execution_options_json=WAVEFORM_OPTIONS,
            ),
            actor=SimpleNamespace(id="tester"),
        )

        assert created.job.external_adapter == "atp"
        assert created.job.adapter_config_json == {"model_id": asset.id}
    finally:
        session.close()


def test_create_job_missing_template_returns_400_with_asset_info(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        line = _seed_line_and_towers(session)
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-create-missing",
            manifest_json={},
        )
        session.commit()

        with pytest.raises(HTTPException) as exc_info:
            fl_analysis_service.create_job(
                session,
                FlAnalysisJobCreateRequest(
                    line_id=line.id,
                    job_name="普通计算-ATP",
                    job_type="normal",
                    external_adapter="atp",
                    adapter_config_json={"model_id": asset.id},
                    execution_options_json=WAVEFORM_OPTIONS,
                ),
                actor=SimpleNamespace(id="tester"),
            )
        assert exc_info.value.status_code == 400
        assert "fl-create-missing" in str(exc_info.value.detail)
    finally:
        session.close()


def test_create_job_without_model_uses_placeholder_adapter(tmp_path) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        line = _seed_line_and_towers(session)
        session.commit()

        created = fl_analysis_service.create_job(
            session,
            FlAnalysisJobCreateRequest(
                line_id=line.id,
                job_name="规则近似计算",
                job_type="normal",
                external_adapter="placeholder",
                execution_options_json=WAVEFORM_OPTIONS,
            ),
            actor=SimpleNamespace(id="tester"),
        )

        assert created.job.external_adapter == "placeholder"
    finally:
        session.close()


def test_execute_job_runs_external_adapter_and_backfills_results(tmp_path, monkeypatch) -> None:
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        line = _seed_line_and_towers(session)
        asset = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="fl-execute-asset",
            manifest_json={"fl_analysis": {"result_file": "result.json"}},
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        monkeypatch.setattr(fl_analysis_service, "SessionLocal", testing_session)
        monkeypatch.setattr(fl_analysis_service, "_publish_change", lambda *args, **kwargs: None)
        monkeypatch.setattr(fl_analysis_external, "_resolve_engine_workdir", lambda: tmp_path)
        monkeypatch.setattr(fl_analysis_external, "_resolve_native_engine_executable", lambda: (sys.executable, None))

        created = fl_analysis_service.create_job(
            session,
            FlAnalysisJobCreateRequest(
                line_id=line.id,
                job_name="普通计算-ATP",
                job_type="normal",
                external_adapter="atp",
                adapter_config_json={"model_id": asset.id},
                execution_options_json=WAVEFORM_OPTIONS,
            ),
            actor=SimpleNamespace(id="tester"),
        )
        session.close()

        fl_analysis_service.execute_job(created.job.id)

        verify_session: Session = testing_session()
        try:
            saved_job = fl_analysis_service.get_job_by_id(verify_session, created.job.id)
            assert saved_job is not None
            assert saved_job.status == "success"
            assert saved_job.result_summary_json["adapter_status"] == "executed"
            assert saved_job.result_summary_json["external_model_code"] == "fl-execute-asset"
            assert saved_job.result_summary_json["external_version_no"] is None
            # LP-13：显式记录版本主键 / 模型级 id / 版本号 / 版本 code
            assert saved_job.result_summary_json["external_model_version_id"] == asset.id
            assert saved_job.result_summary_json["external_model_version"] == "v1"
            assert saved_job.result_summary_json["external_model_model_id"] is None
            assert saved_job.result_summary_json["external_model_version_code"] is None

            result_row = verify_session.execute(
                select(FlAnalysisTowerResult).where(FlAnalysisTowerResult.job_id == created.job.id)
            ).scalar_one()
            assert result_row.risk_level == "high"
            assert result_row.summary_text == "ATP执行完成"
            assert result_row.result_json["counterstrike_withstand_ka"] == 12.0
            assert result_row.result_json["external_execution"]["adapter"] == "atp"
            assert result_row.result_json["external_execution"]["asset_code"] == "fl-execute-asset"

            saved_run = verify_session.execute(
                select(FlAnalysisRun).where(FlAnalysisRun.job_id == created.job.id)
            ).scalar_one()
            assert saved_run.status == "success"
            assert saved_run.runner_kind == "atp"
            assert saved_run.engine_command is not None
            assert saved_run.working_dir is not None
        finally:
            verify_session.close()
    finally:
        session.close()


ASSET_ROOT_TEMPLATE_SCRIPT = """import json
result = {"counterstrike_withstand_ka": 12.0, "risk_grade": 3, "score": 91, "summary_text": "ATP执行完成"}
with open("work.lis", "w", encoding="utf-8") as f:
    json.dump(result, f)
"""


def _seed_asset_without_release(
    session: Session,
    *,
    tmp_path: Path,
    code: str,
    template: str,
) -> AtpAssetVersion:
    """Seed an asset with files but NO release records (the new asset-root mode).

    The template script must write its result to ``work.lis`` because the
    asset-root resolver auto-detects ``work.lis`` as the result file.
    """
    asset_root = tmp_path / "vfs" / "atp-assets" / code
    asset_root.mkdir(parents=True, exist_ok=True)
    (asset_root / "work.atp").write_text(template, encoding="utf-8")
    (asset_root / "work.lis").write_text("placeholder result", encoding="utf-8")

    asset = AtpAssetVersion(
        code=code,
        name=f"资产 {code}",
        description="",
        status="enabled",
        voltage_level="110",
        tower_type="ganzi",
        scene_type="fanji",
        storage_mount_code="main",
        storage_root_path=f"/atp-assets/{code}",
    )
    session.add(asset)
    session.flush()
    return asset


def test_resolve_external_job_asset_root_mode_without_release(tmp_path) -> None:
    """A model without any release resolves directly from the asset file tree."""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset = _seed_asset_without_release(
            session,
            tmp_path=tmp_path,
            code="fl-asset-root",
            template=ASSET_ROOT_TEMPLATE_SCRIPT,
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={"model_id": asset.id},
        )

        assert resolved.asset_root_mode is True
        assert resolved.release is None
        assert resolved.entry_file == "work.atp"
        assert resolved.result_file == "work.lis"
        assert resolved.storage_mount_code == "main"
        assert resolved.storage_root_path == f"/atp-assets/fl-asset-root"
        assert resolved.atp_text == ASSET_ROOT_TEMPLATE_SCRIPT
        assert resolved.contract.get("result_file") is None
    finally:
        session.close()


def test_execute_job_asset_root_mode_no_release(tmp_path, monkeypatch) -> None:
    """End-to-end job run against an asset without any release record."""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        line = _seed_line_and_towers(session)
        asset = _seed_asset_without_release(
            session,
            tmp_path=tmp_path,
            code="fl-asset-root-exec",
            template=ASSET_ROOT_TEMPLATE_SCRIPT,
        )
        session.commit()

        monkeypatch.setattr(fl_analysis_service, "SessionLocal", testing_session)
        monkeypatch.setattr(fl_analysis_service, "_publish_change", lambda *args, **kwargs: None)
        monkeypatch.setattr(fl_analysis_external, "_resolve_engine_workdir", lambda: tmp_path)
        monkeypatch.setattr(fl_analysis_external, "_resolve_native_engine_executable", lambda: (sys.executable, None))

        created = fl_analysis_service.create_job(
            session,
            FlAnalysisJobCreateRequest(
                line_id=line.id,
                job_name="普通计算-资产级ATP",
                job_type="normal",
                external_adapter="atp",
                adapter_config_json={"model_id": asset.id},
                execution_options_json=WAVEFORM_OPTIONS,
            ),
            actor=SimpleNamespace(id="tester"),
        )
        session.close()

        fl_analysis_service.execute_job(created.job.id)

        verify_session: Session = testing_session()
        try:
            saved_job = fl_analysis_service.get_job_by_id(verify_session, created.job.id)
            assert saved_job is not None
            assert saved_job.status == "success"
            assert saved_job.result_summary_json["adapter_status"] == "executed"
            assert saved_job.result_summary_json["external_model_code"] == "fl-asset-root-exec"
            assert saved_job.result_summary_json["external_version_no"] is None

            result_row = verify_session.execute(
                select(FlAnalysisTowerResult).where(FlAnalysisTowerResult.job_id == created.job.id)
            ).scalar_one()
            external_execution = result_row.result_json["external_execution"]
            assert external_execution["asset_code"] == "fl-asset-root-exec"
            assert external_execution["release_id"] is None
            assert external_execution["release_no"] is None
            assert external_execution["entry_file"] == "work.atp"
            assert external_execution["storage_root_path"] == f"/atp-assets/fl-asset-root-exec"
            assert result_row.result_json["counterstrike_withstand_ka"] == 12.0
        finally:
            verify_session.close()
    finally:
        session.close()

def test_auto_resolve_picks_active_published_version(tmp_path) -> None:
    """LP-226 回归：双版本模型（V1 已发布未生效、V2 已发布且生效）自动选资产只命中生效的 V2。

    放开多发布版本后，仅看 is_published 会让 limit(1) 随机命中历史版本；
    必须按「生效且已发布」选取。
    """
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        v1 = AtpAssetVersion(
            code="LP16-V1",
            version_code="LP16-V1",
            name="双版本模型 V1",
            status="enabled",
            voltage_level="110",
            tower_type="ganzi",
            scene_type="fanji",
            arrester_config="noM",
            model_id="lp16-a",
            version="v1",
            is_active=False,
            is_published=True,
        )
        v2 = AtpAssetVersion(
            code="LP16-V2",
            version_code="LP16-V2",
            name="双版本模型 V2",
            status="enabled",
            voltage_level="110",
            tower_type="ganzi",
            scene_type="fanji",
            arrester_config="noM",
            model_id="lp16-a",
            version="v2",
            is_active=True,
            is_published=True,
        )
        session.add_all([v1, v2])
        session.commit()

        resolved = fl_analysis_external._auto_resolve_asset(
            session,
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="fanji",
            adapter_config_json={},
        )
        assert resolved is not None
        assert resolved.id == v2.id
        assert resolved.code == "LP16-V2"
    finally:
        session.close()


def test_auto_resolve_follows_manual_activation_switch(tmp_path) -> None:
    """LP-226：手动切回历史已发布版本后，下一次防雷计算选用切回的版本。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        common = dict(
            status="enabled",
            voltage_level="220",
            tower_type="ganzi",
            scene_type="fanji",
            arrester_config="noM",
            model_id="lp226-rollback",
        )
        v1 = AtpAssetVersion(
            code="LP226-V1", version_code="LP226-V1", name="回滚测试 V1",
            version="v1", is_published=True, is_active=True, **common,
        )
        v2 = AtpAssetVersion(
            code="LP226-V2", version_code="LP226-V2", name="回滚测试 V2",
            version="v2", is_published=True, is_active=False, **common,
        )
        session.add_all([v1, v2])
        session.commit()

        def resolve_id() -> str:
            asset = fl_analysis_external._auto_resolve_asset(
                session,
                tower_type="ganzi",
                line_voltage_kv=220,
                scene_type="fanji",
                adapter_config_json={},
            )
            assert asset is not None
            return asset.id

        assert resolve_id() == v1.id
        # 直接切换生效标记：activate_asset 服务本身在 test_atp_asset_service 中覆盖，
        # 这里只验证防雷选版会跟随生效版本（避免该测试依赖 dimension_item 等表）。
        v1.is_active = False
        session.commit()  # 先失效旧版本（与 _exclusive_activate 同序，避免唯一索引中间态）
        v2.is_active = True
        session.commit()
        assert resolve_id() == v2.id

        session.refresh(v1)
        assert v1.is_published is True   # 被取代的旧版本保留「已发布（未生效）」
        assert v1.is_active is False
    finally:
        session.close()


def test_auto_resolve_single_published_version(tmp_path) -> None:
    """LP-16 回归：仅 V1 的模型（已发布）自动选资产命中 V1。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        v1 = AtpAssetVersion(
            code="LP16-SINGLE-V1",
            version_code="LP16-SINGLE-V1",
            name="单版本模型 V1",
            status="enabled",
            voltage_level="220",
            tower_type="ganzi",
            scene_type="fanji",
            arrester_config="noM",
            model_id="lp16-b",
            version="v1",
            is_active=True,
            is_published=True,
        )
        session.add(v1)
        session.commit()

        resolved = fl_analysis_external._auto_resolve_asset(
            session,
            tower_type="ganzi",
            line_voltage_kv=220,
            scene_type="fanji",
            adapter_config_json={},
        )
        assert resolved is not None
        assert resolved.id == v1.id
    finally:
        session.close()


def test_auto_resolve_ignores_unpublished_asset(tmp_path) -> None:
    """LP-226 回归：生效但未发布的版本不参与仿真，自动选资产应报找不到（不兜底误选）。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        v1 = AtpAssetVersion(
            code="LP16-UNPUB",
            version_code="LP16-UNPUB",
            name="未发布模型",
            status="enabled",
            voltage_level="110",
            tower_type="ganzi",
            scene_type="fanji",
            arrester_config="noM",
            model_id="lp16-c",
            version="v1",
            is_active=True,
            is_published=False,
        )
        session.add(v1)
        session.commit()

        with pytest.raises(RuntimeError, match="未找到匹配的 ATP 资产"):
            fl_analysis_external._auto_resolve_asset(
                session,
                tower_type="ganzi",
                line_voltage_kv=110,
                scene_type="fanji",
                adapter_config_json={},
            )
    finally:
        session.close()


def _seed_published_asset(session: Session, **kwargs) -> AtpAssetVersion:
    """已发布资产：供 _auto_resolve_asset 的发布态筛选命中。"""
    kwargs.setdefault("published", True)
    return _seed_asset(session, **kwargs)


@pytest.mark.parametrize(
    ("profile", "expected"),
    [
        ({"arrester_a": "是", "arrester_b": "是", "arrester_c": "是"}, "M123"),
        ({"arrester_a": "是", "arrester_b": "是", "arrester_c": "否"}, "M12"),
        ({"arrester_a": "是", "arrester_b": "否", "arrester_c": "是"}, "M13"),
        ({"arrester_a": "否", "arrester_b": "是", "arrester_c": "是"}, "M23"),
        ({"arrester_a": "是", "arrester_b": "否", "arrester_c": "否"}, "M1"),
        ({"arrester_a": "否", "arrester_b": "是", "arrester_c": "否"}, "M2"),
        ({"arrester_a": "否", "arrester_b": "否", "arrester_c": "是"}, "M3"),
        ({"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"}, "noM"),
        # 兼容 1/0、布尔与大小写写法
        ({"arrester_a": "1", "arrester_b": "0", "arrester_c": ""}, "M1"),
        ({"arrester_a": True, "arrester_b": False, "arrester_c": True}, "M13"),
        # 历史数据：字段缺失 / 为空 → 回落 noM（行为不变）
        ({}, "noM"),
        ({"arrester_a": None, "arrester_b": None, "arrester_c": None}, "noM"),
        ({"arrester_a": "", "arrester_b": "", "arrester_c": ""}, "noM"),
        (None, "noM"),
    ],
)
def test_derive_arrester_config_from_profile(profile, expected) -> None:
    assert fl_analysis_external.derive_arrester_config_from_profile(profile) == expected


def test_resolve_arrester_config_priority() -> None:
    all_installed = {"arrester_a": "是", "arrester_b": "是", "arrester_c": "是"}
    # 显式指定最高优先
    assert fl_analysis_external.resolve_arrester_config(
        {"arrester_config": "M2"}, all_installed
    ) == ("M2", "adapter_config")
    # 其次按当前塔 A/B/C 相推导
    assert fl_analysis_external.resolve_arrester_config({}, all_installed) == (
        "M123",
        "tower_profile",
    )
    # 兜底 noM
    assert fl_analysis_external.resolve_arrester_config({}, None) == ("noM", "default")


def test_auto_resolve_asset_per_tower_arrester_config(tmp_path) -> None:
    """同一电压/塔型/场景下，按每基塔 A/B/C 相各自命中不同避雷器模型。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_published_asset(session, tmp_path=tmp_path, code="arr-noM", arrester_config="noM")
        _seed_published_asset(session, tmp_path=tmp_path, code="arr-M2", arrester_config="M2")
        _seed_published_asset(session, tmp_path=tmp_path, code="arr-M123", arrester_config="M123")
        session.commit()

        def _resolve(profile):
            return fl_analysis_external._auto_resolve_asset(
                session,
                tower_type="ganzi",
                line_voltage_kv=110,
                scene_type="fanji",
                adapter_config_json={},
                tower_profile=profile,
            )

        assert _resolve({"arrester_a": "否", "arrester_b": "是", "arrester_c": "否"}).code == "arr-M2"
        assert _resolve({"arrester_a": "是", "arrester_b": "是", "arrester_c": "是"}).code == "arr-M123"
        # 历史数据无该字段 → noM，行为不变
        assert _resolve({"arrester_a": None, "arrester_b": None, "arrester_c": None}).code == "arr-noM"
    finally:
        session.close()


def test_auto_resolve_asset_explicit_config_overrides_tower_profile(tmp_path) -> None:
    """接口显式传 arrester_config 时以其为准，不被逐塔推导覆盖。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_published_asset(session, tmp_path=tmp_path, code="arr-explicit-M1", arrester_config="M1")
        _seed_published_asset(session, tmp_path=tmp_path, code="arr-explicit-M123", arrester_config="M123")
        session.commit()

        resolved = fl_analysis_external._auto_resolve_asset(
            session,
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="fanji",
            adapter_config_json={"arrester_config": "M1"},
            tower_profile={"arrester_a": "是", "arrester_b": "是", "arrester_c": "是"},
        )
        assert resolved.code == "arr-explicit-M1"
    finally:
        session.close()


def test_auto_resolve_noM_without_active_version_does_not_fallback_to_M1(tmp_path) -> None:
    """LP-246 复现：110/sihuita/fanji/noM 无生效版本时不得静默换成 M1。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        # noM 维度组「有资产但无生效+已发布版本」：矛盾态 is_active=true / is_published=false
        nom = _seed_asset(
            session,
            tmp_path=tmp_path,
            code="nom-v3",
            arrester_config="noM",
            tower_type="sihuita",
            published=False,
        )
        nom.is_active = True
        # 同维度组存在已发布生效的 M1 —— 旧实现会静默回退命中它
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="m1-v2",
            arrester_config="M1",
            tower_type="sihuita",
        )
        session.commit()

        with pytest.raises(RuntimeError, match="避雷器配置=noM 无「生效\\+已发布」版本") as excinfo:
            fl_analysis_external._auto_resolve_asset(
                session,
                tower_type="sihuita",
                line_voltage_kv=110,
                scene_type="fanji",
                adapter_config_json={},
                tower_profile={"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"},
            )
        # 兜底资产绝不能被返回
        assert "m1-v2" not in str(excinfo.value)
    finally:
        session.close()


def test_auto_resolve_noM_not_replaced_by_arrester_model(tmp_path) -> None:
    """LP-246：noM 是三相无避雷器，维度组只有 M1 时也不能被顶替。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="m1-only",
            arrester_config="M1",
            tower_type="sihuita",
        )
        session.commit()

        with pytest.raises(RuntimeError, match="避雷器配置=noM"):
            fl_analysis_external._auto_resolve_asset(
                session,
                tower_type="sihuita",
                line_voltage_kv=110,
                scene_type="fanji",
                adapter_config_json={},
                tower_profile={"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"},
            )
    finally:
        session.close()


def test_auto_resolve_legacy_asset_without_arrester_config_still_falls_back(tmp_path) -> None:
    """LP-246：真·老资产（无 arrester_config 维度）才允许兜底，保持历史兼容。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        legacy = _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="legacy-no-dim",
            arrester_config=None,
            tower_type="sihuita",
        )
        session.commit()

        resolved = fl_analysis_external._auto_resolve_asset(
            session,
            tower_type="sihuita",
            line_voltage_kv=110,
            scene_type="fanji",
            adapter_config_json={},
            tower_profile={"arrester_a": "否", "arrester_b": "否", "arrester_c": "否"},
        )
        assert resolved.id == legacy.id
    finally:
        session.close()


def test_resolve_external_job_records_per_tower_arrester_config(tmp_path) -> None:
    """解析结果记录实际命中配置与来源，且逐塔独立（绕击场景同样按塔推导）。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="rj-noM",
            arrester_config="noM",
            template=ATP_TEMPLATE_SCRIPT,
        )
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="rj-M2",
            arrester_config="M2",
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={},
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="fanji",
            tower_profile={"arrester_a": "否", "arrester_b": "是", "arrester_c": "否"},
        )
        assert resolved.asset.code == "rj-M2"
        assert resolved.arrester_config == "M2"
        assert resolved.arrester_source == "tower_profile"

        # 历史数据（无 A/B/C 字段）→ noM
        resolved_legacy = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={},
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="fanji",
            tower_profile={},
        )
        assert resolved_legacy.asset.code == "rj-noM"
        assert resolved_legacy.arrester_config == "noM"
        assert resolved_legacy.arrester_source == "default"
    finally:
        session.close()


def test_resolve_external_job_explicit_asset_not_overridden_by_profile(tmp_path) -> None:
    """接口显式指定 asset_id 时仍以其为准，不被逐塔推导覆盖。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        asset_noM = _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="rj-pinned-noM",
            arrester_config="noM",
            template=ATP_TEMPLATE_SCRIPT,
        )
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="rj-unused-M123",
            arrester_config="M123",
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={"asset_id": asset_noM.id},
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="fanji",
            tower_profile={"arrester_a": "是", "arrester_b": "是", "arrester_c": "是"},
        )
        assert resolved.asset.id == asset_noM.id
        assert resolved.arrester_config == "noM"
        assert resolved.arrester_source == "asset_id"
    finally:
        session.close()


def test_resolve_external_job_raoji_scene_uses_per_tower_arrester(tmp_path) -> None:
    """绕击 A/B/C 相（raoji1/2/3）同样按该塔 A/B/C 相配置选模型，而非任务级统一配置。"""
    testing_session = _build_sessionmaker()
    session: Session = testing_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path / "vfs")
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="raoji1-noM",
            arrester_config="noM",
            scene_type="raoji1",
            template=ATP_TEMPLATE_SCRIPT,
        )
        _seed_published_asset(
            session,
            tmp_path=tmp_path,
            code="raoji1-M2",
            arrester_config="M2",
            scene_type="raoji1",
            template=ATP_TEMPLATE_SCRIPT,
        )
        session.commit()

        resolved = fl_analysis_external.resolve_external_waveform_job(
            session,
            external_adapter="atp",
            adapter_config_json={},
            tower_type="ganzi",
            line_voltage_kv=110,
            scene_type="raoji1",
            tower_profile={"arrester_a": "否", "arrester_b": "是", "arrester_c": "否"},
        )
        assert resolved.asset.code == "raoji1-M2"
        assert resolved.arrester_config == "M2"
    finally:
        session.close()
