"""Integration test for LP-14 平台基础数据包导出/导入（sqlite + VFS 存储）。

覆盖验收点：
1. 导出生成顶层 manifest + 三类子目录，产物落存储可下载。
2. 导入按自然键幂等写入（维度 code / 参数 key / ATP code+version），重复导入不产生重复行。
3. schema_version 不符的包导入 -> 任务 failed 且报错原因明确。
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import zipfile

# 必须在导入任何 app 模块前固定 dialect 为 sqlite
os.environ["DATABASE_URL"] = "sqlite://"

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import app.models  # noqa: F401  (注册所有表到 metadata)
from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.dimension_item import DimensionItem
from app.models.dimension_type import DimensionType
from app.models.file_storage import FileIndexEntry, FileStorageBackend, FileStorageMount
from app.models.param_category import SystemParamCategory
from app.models.platform_data_job import PlatformDataJob
from app.models.system_param import SystemParam
from app.services import platform_data_service as svc
from app.services import atp_asset_service as atp_svc  # noqa: E402
from app.services.atp_asset_service import _publish_change as _atp_publish_change  # noqa: E402
from app.services.atp_asset_service import export_assets_zip  # noqa: E402
from app.services.storage_driver import StoragePathNotFoundError, build_storage_driver  # noqa: E402


def _new_session() -> tuple[Session, any]:
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    return sessionmaker(bind=engine, expire_on_commit=False)()


def _seed_storage(db: Session) -> None:
    backend = FileStorageBackend(
        code="local",
        name="Local VFS",
        driver_type="VFS",
        status="enabled",
        is_default=True,
        config_json={"root_dir": tempfile.mkdtemp(prefix="lp-pd-")},
    )
    db.add(backend)
    db.flush()
    mount = FileStorageMount(
        code="main",
        name="Main",
        backend_id=backend.id,
        mount_path="/",
        root_path="/",
        is_enabled=True,
    )
    db.add(mount)
    db.commit()


def _seed_business(db: Session) -> None:
    root = DimensionType(code="root", name="根维度", is_enabled=True, sort_order=0)
    db.add(root)
    db.flush()
    sub = DimensionType(code="sub", name="子维度", parent_id=root.id, is_enabled=True, sort_order=1)
    db.add(sub)
    db.flush()
    item = DimensionItem(
        code="item1",
        name="维度项1",
        dimension_type="sub",
        type_id=sub.id,
        is_enabled=True,
        sort_order=0,
        extra_json={"k": 1},
    )
    db.add(item)

    cat = SystemParamCategory(name="基础配置")
    db.add(cat)
    db.flush()
    db.add(
        SystemParam(
            param_key="site.name",
            param_name="站点名称",
            param_value="测试站",
            is_encrypted=False,
            description="站点名",
            status="enabled",
            category_id=cat.id,
        )
    )
    db.commit()


def _seed_asset(db: Session) -> None:
    """创建一个启用且带 work.atp 的 ATP 模型（VFS 存储），供导出/导入 ATP 使用。"""
    # 直接构造版本行（绕开 create_asset 的复杂依赖，专注导出/导入链路）
    asset = AtpAssetVersion(
        code="ATP66-test",
        version_code="ATP66-test-v1",
        name="测试模型",
        description="导出导入测试模型",
        status="enabled",
        voltage_level="500kV",
        tower_type="cathead",
        scene_type="fanji",
        arrester_config="noM",
        version="v1",
        is_active=True,
        is_published=True,
        model_format="legacy",
        storage_mount_code="main",
        storage_root_path="/atp/ATP66-test-v1",
        create_user="seed",
        update_user="seed",
    )
    db.add(asset)
    db.commit()
    # 写入 work.atp
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    from app.services.storage_driver import build_storage_driver

    driver = build_storage_driver(mount.backend, mount)
    driver.ensure_directory(asset.storage_root_path)
    driver.write_file(f"{asset.storage_root_path}/work.atp", content=b"TEST ATP CONTENT", content_type="text/plain")


def _seed_filter_assets(db: Session) -> None:
    """创建 4 个启用模型，覆盖电压/塔型/场景多值筛选的组合。"""
    specs = [
        ("M-500-CAT-PLAIN", "500kV", "cathead", "plain"),
        ("M-500-CAT-MTN", "500kV", "cathead", "mountain"),
        ("M-220-CAT-PLAIN", "220kV", "cathead", "plain"),
        ("M-500-CUP-PLAIN", "500kV", "cup", "plain"),
    ]
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    from app.services.storage_driver import build_storage_driver

    driver = build_storage_driver(mount.backend, mount)
    for code, voltage, tower, scene in specs:
        root = f"/atp/{code}-v1"
        db.add(
            AtpAssetVersion(
                code=code,
                version_code=f"{code}-v1",
                name=code,
                description=code,
                status="enabled",
                voltage_level=voltage,
                tower_type=tower,
                scene_type=scene,
                version="v1",
                is_active=True,
                is_published=True,
                model_format="legacy",
                storage_mount_code="main",
                storage_root_path=root,
                create_user="seed",
                update_user="seed",
            )
        )
        driver.ensure_directory(root)
        driver.write_file(f"{root}/work.atp", content=f"ATP {code}".encode(), content_type="text/plain")
    db.commit()


def _export_atp_manifest(db: Session, filters: dict) -> dict:
    """导出 atp_models 类别并返回内层 ATP manifest；无匹配时返回空 assets。"""
    content, _ = svc.build_export_bundle(db, categories=["atp_models"], filters=filters)
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        if "atp_models/manifest.json" not in z.namelist():
            return {"assets": [], "filters": {}, "total_assets": 0}
        return json.loads(z.read("atp_models/manifest.json"))


def _run_export(db: Session, categories, filters=None, layout="bundle") -> PlatformDataJob:
    job = PlatformDataJob(
        kind="export",
        status="pending",
        request_payload_json={"categories": categories, "filters": filters or {}, "layout": layout},
    )
    db.add(job)
    db.commit()
    try:
        svc.run_export_job(db, job.id)
    except Exception:
        # 任务失败信息已落到 job 行，celery 侧会再次抛出；测试以 job 行为准
        pass
    db.refresh(job)
    return job


def _run_import(db: Session, content: bytes) -> PlatformDataJob:
    job = PlatformDataJob(kind="import", status="pending", request_payload_json={"source": "upload"})
    db.add(job)
    db.commit()
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    path, fid = svc._store_artifact(db, mount=mount, content=content, storage_path=f"/platform-data/imports/test-{job.id}.zip", actor_user_id="tester")
    job.artifact_storage_path = path
    job.artifact_file_id = fid
    db.commit()
    try:
        svc.run_import_job(db, job.id)
    except Exception:
        pass
    db.refresh(job)
    return job


def test_export_bundle_structure():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    _seed_asset(db)

    content, manifest = svc.build_export_bundle(db, categories=["dimensions", "system_params", "atp_models"])
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        names = set(z.namelist())
        assert "manifest.json" in names
        assert "dimensions/dimensions.json" in names
        assert "system_params/system_params.json" in names
        assert "atp_models/manifest.json" in names
        assert "atp_models/ATP66-test_v1/work.atp" in names
    assert manifest["bundle_schema_version"] == svc.BUNDLE_SCHEMA_VERSION
    assert manifest["counts"]["dimensions"] == 3  # 2 类型 + 1 项
    assert manifest["counts"]["system_params"] == 1
    assert manifest["counts"]["atp_models"] == 1
    db.close()


def test_export_atp_tree_bundle_layout():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    _seed_asset(db)

    content, manifest = svc.build_atp_tree_bundle(db, filters={"voltage_level": "500kV"})
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        names = set(z.namelist())
        assert "500/cathead/fanji/noM/work.atp" in names
        assert "_lp_export_manifest.json" in names
        assert "manifest.json" not in names
        assert "atp_models/" not in names
        tree_manifest = json.loads(z.read("_lp_export_manifest.json"))

    assert manifest["bundle_schema_version"] == svc.ATP_TREE_BUNDLE_SCHEMA_VERSION
    assert manifest["layout"] == "atp_tree"
    assert manifest["counts"]["atp_models"] == 1
    assert tree_manifest["assets"][0]["storage_dir"] == "500/cathead/fanji/noM"
    db.close()


def test_atp_tree_export_uses_active_version_and_skips_runtime_artifacts():
    db = _new_session()
    _seed_storage(db)
    _seed_asset(db)

    inactive = AtpAssetVersion(
        code="ATP66-test-inactive",
        version_code="ATP66-test-inactive-v2",
        name="非激活模型",
        description="非激活模型",
        status="enabled",
        voltage_level="500kV",
        tower_type="cathead",
        scene_type="fanji",
        arrester_config="noM",
        version="v2",
        is_active=False,
        is_published=False,
        model_format="legacy",
        storage_mount_code="main",
        storage_root_path="/atp/ATP66-test-v2",
        create_user="seed",
        update_user="seed",
    )
    db.add(inactive)
    db.commit()

    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    from app.services.storage_driver import build_storage_driver

    driver = build_storage_driver(mount.backend, mount)
    for name, content in {
        "work.atp": b"TEST ATP CONTENT",
        "long.pch": b"SHOULD NOT EXPORT",
        "dummy.lib": b"SHOULD NOT EXPORT",
    }.items():
        driver.write_file(f"/atp/ATP66-test-v1/{name}", content=content, content_type="text/plain")
    driver.ensure_directory("/atp/ATP66-test-v2")
    driver.write_file("/atp/ATP66-test-v2/work.atp", content=b"INACTIVE", content_type="text/plain")

    content, filename = export_assets_zip(db, layout="atp_tree")
    assert filename.startswith("atp-tree-")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        names = set(z.namelist())
        assert "500/cathead/fanji/noM/work.atp" in names
        assert z.read("500/cathead/fanji/noM/work.atp") == b"TEST ATP CONTENT"
        assert not any(name.endswith(".pch") or name.endswith(".lib") for name in names)
        manifest = json.loads(z.read("_lp_export_manifest.json"))
    assert manifest["total_assets"] == 1
    assert manifest["assets"][0]["version"] == "v1"
    db.close()


def test_atp_tree_export_rewrites_include_path_to_csharp_root():
    """C# 不做运行时路径重构，导出包必须把 $INCLUDE 指向 D:\\ATP\\{目录}。"""
    db = _new_session()
    _seed_storage(db)
    _seed_asset(db)

    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    from app.services.storage_driver import build_storage_driver

    driver = build_storage_driver(mount.backend, mount)
    raw = (
        "C test\r\n"
        "$INCLUDE, C:\\ATP6\\ATP-EMTP_6_0\\ATP\\short.lib, X0129A, X0129B, X0129C\r\n"
        "$INCLUDE, C:\\ATP60work\\batch\\110_ganzi_fanji\\dahao.lib, LINE1A $$\r\n"
    ).encode("gbk")
    driver.write_file("/atp/ATP66-test-v1/work.atp", content=raw, content_type="text/plain")

    content, _filename = export_assets_zip(db, layout="atp_tree")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        text = z.read("500/cathead/fanji/noM/work.atp").decode("gbk")
        manifest = json.loads(z.read("_lp_export_manifest.json"))

    assert "$INCLUDE,D:\\ATP\\500\\cathead\\fanji\\noM\\short.lib,X0129A,X0129B,X0129C" in text
    assert "$INCLUDE,D:\\ATP\\500\\cathead\\fanji\\noM\\dahao.lib,LINE1A $$" in text
    assert "C:\\ATP6" not in text
    assert manifest["atp_root"] == "D:\\ATP"
    assert manifest["include_rewrite"]["rewritten_files"] == 1
    assert manifest["include_rewrite"]["rewritten_lines"] == 2
    assert manifest["include_rewrite"]["warnings"] == []
    db.close()


# 存量未清理的旧版 work.atp（GBK + CRLF）：$PARAMETER 段内 2 行 $$ 中间变量 + 1 行别名，
# 段外 $INCLUDE 行尾也有 $$（必须保留不动）。
_DIRTY_LEGACY_WORK_ATP = (
    "BEGIN NEW DATA CASE\r\n"
    "C 中文注释\r\n"
    "$INCLUDE, C:\\ATP6\\ATP-EMTP_6_0\\ATP\\short.lib, X0129A, X0129B, X0129C $$\r\n"
    "$PARAMETER\r\n"
    "ZRE03I =1350. $$\r\n"
    "ZRE02I =1200 $$\r\n"
    "ZRE03_=ZRE03I\r\n"
    "RER001=RER001I\r\n"
    "BLANK $PARAMETER\r\n"
    "C tail references ZRE03_\r\n"
).encode("gbk")


def test_export_cleans_parameter_section_in_both_layouts():
    """legacy / atp_tree 两种导出布局都在写 zip 前清理参数段，manifest 带清理统计，且幂等。"""
    db = _new_session()
    _seed_storage(db)
    _seed_asset(db)
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    driver = build_storage_driver(mount.backend, mount)
    root = "/atp/ATP66-test-v1"
    driver.write_file(f"{root}/work.atp", content=_DIRTY_LEGACY_WORK_ATP, content_type="text/plain")

    for layout, member, manifest_name in (
        ("legacy", "ATP66-test_v1/work.atp", "manifest.json"),
        ("atp_tree", "500/cathead/fanji/noM/work.atp", "_lp_export_manifest.json"),
    ):
        content, _ = export_assets_zip(db, layout=layout, include_egm=False)
        with zipfile.ZipFile(io.BytesIO(content)) as z:
            text = z.read(member).decode("gbk")
            manifest = json.loads(z.read(manifest_name))

        assert manifest["parameter_section_cleanup"] == {
            "rewritten_files": 1,
            "removed_dollar_lines": 2,
            "kept_lines": 1,
        }, (layout, manifest.get("parameter_section_cleanup"))
        body = text.split("$PARAMETER", 1)[1].split("RER001=RER001I", 1)[0]
        assert "$$" not in body
        assert "ZRE03I" not in body and "ZRE02I" not in body
        assert "ZRE03_=1350." in body
        assert "C 中文注释" in text
        assert "RER001=RER001I" in text
        assert "C tail references ZRE03_" in text
        if layout == "legacy":
            assert "$INCLUDE, C:\\ATP6\\ATP-EMTP_6_0\\ATP\\short.lib, X0129A, X0129B, X0129C $$" in text
        else:
            assert "$INCLUDE,D:\\ATP\\500\\cathead\\fanji\\noM\\short.lib,X0129A,X0129B,X0129C $$" in text

    # 已清理文件再次导出：内容与上一次一致，清理统计归零（幂等）
    content, _ = export_assets_zip(db, layout="legacy", include_egm=False)
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        cleaned = z.read("ATP66-test_v1/work.atp")
    driver.write_file(f"{root}/work.atp", content=cleaned, content_type="text/plain")
    content2, _ = export_assets_zip(db, layout="legacy", include_egm=False)
    with zipfile.ZipFile(io.BytesIO(content2)) as z:
        again = z.read("ATP66-test_v1/work.atp")
        manifest2 = json.loads(z.read("manifest.json"))
    assert again == cleaned
    assert manifest2["parameter_section_cleanup"] == {
        "rewritten_files": 0,
        "removed_dollar_lines": 0,
        "kept_lines": 0,
    }
    db.close()


def test_export_cleans_blank_anchor_parameter_section():
    """BLANK $PARAMETER 段尾的存量模型导出时同样清理并烘焙 4 行非 $$ 别名。"""
    db = _new_session()
    _seed_storage(db)
    _seed_asset(db)
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    driver = build_storage_driver(mount.backend, mount)
    raw = (
        "BEGIN NEW DATA CASE\r\n"
        "C 中文注释\r\n"
        "$INCLUDE, C:\\ATP6\\ATP\\short.lib, X0129A $$\r\n"
        "$PARAMETER\r\n"
        "ZRE03I =1350. $$\r\n"
        "ZRE02I =1200 $$\r\n"
        "ZRE01I =1000 $$\r\n"
        "VREI =25 $$\r\n"
        "ZRE03_=ZRE03I\r\n"
        "ZRE02_=ZRE02I\r\n"
        "ZRE01_=ZRE01I\r\n"
        "VRE___=VREI\r\n"
        "BLANK $PARAMETER\r\n"
    ).encode("gbk")
    driver.write_file("/atp/ATP66-test-v1/work.atp", content=raw, content_type="text/plain")

    content, _ = export_assets_zip(db, layout="legacy", include_egm=False)
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        text = z.read("ATP66-test_v1/work.atp").decode("gbk")
        manifest = json.loads(z.read("manifest.json"))
    assert manifest["parameter_section_cleanup"] == {
        "rewritten_files": 1,
        "removed_dollar_lines": 4,
        "kept_lines": 4,
    }
    body = text.split("$PARAMETER", 1)[1].split("BLANK $PARAMETER", 1)[0]
    assert "$$" not in body
    for line in ("ZRE03_=1350.", "ZRE02_=1200.", "ZRE01_=1000.", "VRE___=25."):
        assert line in body
    assert "$INCLUDE, C:\\ATP6\\ATP\\short.lib, X0129A $$" in text
    db.close()


def test_atp_import_cleans_dirty_parameter_section():
    """平台数据导入 ATP 模型时同样走参数段清理，旧脏包入库即干净。"""
    db = _new_session()
    _seed_storage(db)
    bundle_buf = io.BytesIO()
    with zipfile.ZipFile(bundle_buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(
            "manifest.json",
            json.dumps(
                {"bundle_schema_version": svc.BUNDLE_SCHEMA_VERSION, "categories": ["atp_models"]}
            ),
        )
        z.writestr(
            "atp_models/manifest.json",
            json.dumps(
                {
                    "assets": [
                        {
                            "code": "ATP-DIRTY",
                            "name": "脏包模型",
                            "version": "v1",
                            "status": "enabled",
                            "voltage_level": "500kV",
                            "tower_type": "cathead",
                            "scene_type": "fanji",
                            "arrester_config": "noM",
                            "is_active": True,
                            "is_published": True,
                        }
                    ]
                },
                ensure_ascii=False,
            ),
        )
        z.writestr("atp_models/ATP-DIRTY_v1/work.atp", _DIRTY_LEGACY_WORK_ATP)
        for name in ("long", "short", "dahao", "xiaohao"):
            z.writestr(f"atp_models/ATP-DIRTY_v1/{name}.dat", b"1")

    with _patched_publish():
        job = _run_import(db, bundle_buf.getvalue())
    assert job.status == "success", job.error_message
    assert job.result_summary_json["atp_models"]["created"] == 1
    asset = db.scalar(select(AtpAssetVersion).where(AtpAssetVersion.code == "ATP-DIRTY"))
    assert asset is not None
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    driver = build_storage_driver(mount.backend, mount)
    stored = driver.read_file(f"{asset.storage_root_path.rstrip('/')}/work.atp").content
    text = stored.decode("gbk")
    body = text.split("$PARAMETER", 1)[1].split("RER001=RER001I", 1)[0]
    assert "$$" not in body
    assert "ZRE03_=1350." in body
    assert "$INCLUDE, C:\\ATP6\\ATP-EMTP_6_0\\ATP\\short.lib, X0129A, X0129B, X0129C $$" in text
    db.close()


def test_export_job_with_atp_tree_layout():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    _seed_asset(db)

    job = _run_export(db, ["atp_models"], layout="atp_tree")
    assert job.status == "success"
    filename, content, _mime = svc.download_job_artifact(db, job.id)
    assert filename.endswith(".zip")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        assert "500/cathead/fanji/noM/work.atp" in z.namelist()
    assert job.manifest_json["layout"] == "atp_tree"
    db.close()


def test_export_job_and_download():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    job = _run_export(db, ["dimensions", "system_params"])
    assert job.status == "success"
    assert job.artifact_storage_path is not None
    filename, content, mime = svc.download_job_artifact(db, job.id)
    assert content[:2] == b"PK"  # zip magic
    assert filename.startswith("platform-data-export-")
    db.close()


def test_delete_job_rejects_active_and_removes_artifact():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    job = _run_export(db, ["dimensions"])
    assert job.status == "success"
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    driver = build_storage_driver(mount.backend, mount)
    storage_path = job.artifact_storage_path
    file_id = job.artifact_file_id
    job_id = job.id
    assert storage_path and file_id

    # 排队中 / 执行中拒绝删除，记录保留
    active = PlatformDataJob(kind="export", status="running", request_payload_json={})
    db.add(active)
    db.commit()
    with pytest.raises(HTTPException) as exc:
        svc.delete_job(db, job_id=active.id, actor_user_id="tester")
    assert exc.value.status_code == 409
    assert db.get(PlatformDataJob, active.id) is not None

    # 终态任务可删除：任务行、索引记录、存储文件一并清理
    svc.delete_job(db, job_id=job_id, actor_user_id="tester")
    assert db.get(PlatformDataJob, job_id) is None
    assert db.get(FileIndexEntry, file_id) is None
    with pytest.raises(StoragePathNotFoundError):
        driver.read_file(storage_path)
    db.close()


def test_delete_job_keeps_artifact_shared_by_other_jobs():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    job = _run_export(db, ["dimensions"])
    assert job.status == "success"
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    job_id = job.id
    artifact_path = job.artifact_storage_path
    artifact_file_id = job.artifact_file_id
    assert artifact_path and artifact_file_id

    # 另一个任务复用同一产物路径与索引记录
    sharer = PlatformDataJob(
        kind="import",
        status="success",
        request_payload_json={"source_job_id": job_id},
        artifact_storage_path=artifact_path,
        artifact_file_id=artifact_file_id,
    )
    db.add(sharer)
    db.commit()

    svc.delete_job(db, job_id=job_id, actor_user_id="tester")
    assert db.get(PlatformDataJob, job_id) is None
    # 仍被引用：文件与索引保留，另一任务不受影响
    assert db.get(PlatformDataJob, sharer.id) is not None
    assert db.get(FileIndexEntry, artifact_file_id) is not None
    driver = build_storage_driver(mount.backend, mount)
    assert driver.read_file(artifact_path).content[:2] == b"PK"
    db.close()


def test_import_idempotent():
    # 源库 A：导出
    db_a = _new_session()
    _seed_storage(db_a)
    _seed_business(db_a)
    export_job = _run_export(db_a, ["dimensions", "system_params"])
    assert export_job.status == "success"
    content = svc.download_job_artifact(db_a, export_job.id)[1]

    # 目标库 B：首次导入（应创建）
    db_b = _new_session()
    _seed_storage(db_b)
    import_job = _run_import(db_b, content)
    assert import_job.status == "success", import_job.error_message
    s = import_job.result_summary_json
    assert s["dimensions"]["created"] == 3, s
    assert s["system_params"]["created"] == 1, s
    assert db_b.scalar(select(func.count()).select_from(DimensionType)) == 2
    assert db_b.scalar(select(func.count()).select_from(DimensionItem)) == 1
    assert db_b.scalar(select(func.count()).select_from(SystemParam)) == 1
    # 父子关联保留
    sub = db_b.scalar(select(DimensionType).where(DimensionType.code == "sub"))
    assert sub.parent_id is not None

    # 目标库 B：再次导入同一包（应更新、不新增）
    import_job2 = _run_import(db_b, content)
    assert import_job2.status == "success", import_job2.error_message
    s2 = import_job2.result_summary_json
    assert s2["dimensions"]["created"] == 0, s2
    assert s2["dimensions"]["updated"] == 3, s2
    assert db_b.scalar(select(func.count()).select_from(DimensionType)) == 2
    assert db_b.scalar(select(func.count()).select_from(SystemParam)) == 1
    db_a.close()
    db_b.close()


def test_atp_import_idempotent():
    # A：带 ATP 模型
    db_a = _new_session()
    _seed_storage(db_a)
    _seed_asset(db_a)
    export_job = _run_export(db_a, ["atp_models"])
    assert export_job.status == "success"
    content = svc.download_job_artifact(db_a, export_job.id)[1]

    # B：首次导入（创建资产）；再次导入（幂等更新）
    db_b = _new_session()
    _seed_storage(db_b)
    with _patched_publish():
        job1 = _run_import(db_b, content)
        assert job1.status == "success", job1.error_message
        assert job1.result_summary_json["atp_models"]["created"] == 1, job1.result_summary_json
        assert db_b.scalar(select(func.count()).select_from(AtpAssetVersion)) == 1

        job2 = _run_import(db_b, content)
        assert job2.status == "success", job2.error_message
        assert job2.result_summary_json["atp_models"]["created"] == 0, job2.result_summary_json
        assert job2.result_summary_json["atp_models"]["updated"] == 1, job2.result_summary_json
        assert db_b.scalar(select(func.count()).select_from(AtpAssetVersion)) == 1
    db_a.close()
    db_b.close()


def test_atp_export_multi_value_filters():
    db = _new_session()
    _seed_storage(db)
    _seed_filter_assets(db)
    all_codes = {"M-500-CAT-PLAIN", "M-500-CAT-MTN", "M-220-CAT-PLAIN", "M-500-CUP-PLAIN"}

    # 同一维度多值为 OR（IN）
    manifest = _export_atp_manifest(db, {"voltage_level": ["500kV", "220kV"]})
    assert {entry["code"] for entry in manifest["assets"]} == all_codes
    manifest = _export_atp_manifest(db, {"scene": ["plain", "mountain"]})
    assert {entry["code"] for entry in manifest["assets"]} == all_codes

    # 不同维度之间为 AND
    manifest = _export_atp_manifest(db, {"voltage_level": ["500kV"], "scene": ["plain"]})
    assert {entry["code"] for entry in manifest["assets"]} == {"M-500-CAT-PLAIN", "M-500-CUP-PLAIN"}

    # 空维度值（不传 / 空数组）导出全部
    manifest = _export_atp_manifest(db, {})
    assert {entry["code"] for entry in manifest["assets"]} == all_codes
    manifest = _export_atp_manifest(db, {"scene": []})
    assert {entry["code"] for entry in manifest["assets"]} == all_codes
    db.close()


def test_atp_export_scene_filter_and_legacy_single_value():
    db = _new_session()
    _seed_storage(db)
    _seed_filter_assets(db)

    # 场景筛选此前失效，现单值/多值均应生效
    manifest = _export_atp_manifest(db, {"scene": "mountain"})
    assert [entry["code"] for entry in manifest["assets"]] == ["M-500-CAT-MTN"]
    assert manifest["filters"]["scene_type"] == ["mountain"]

    # 历史导出 job 复用的单值字符串格式仍按精确匹配工作
    manifest = _export_atp_manifest(db, {"voltage_level": "220kV", "tower_type": "cathead"})
    assert {entry["code"] for entry in manifest["assets"]} == {"M-220-CAT-PLAIN"}

    # 无匹配仍返回空（沿用 404 → platform_data_service 留空）
    manifest = _export_atp_manifest(db, {"scene": ["nonexistent"]})
    assert manifest["assets"] == []
    db.close()


def test_legacy_single_value_export_job_import():
    # 历史导出 job 的 request_payload_json.filters 为单值字符串，生成的包应能被导入
    db_a = _new_session()
    _seed_storage(db_a)
    _seed_asset(db_a)
    export_job = _run_export(db_a, ["atp_models"], filters={"voltage_level": "500kV", "tower_type": "cathead"})
    assert export_job.status == "success", export_job.error_message
    content = svc.download_job_artifact(db_a, export_job.id)[1]

    db_b = _new_session()
    _seed_storage(db_b)
    with _patched_publish():
        import_job = _run_import(db_b, content)
    assert import_job.status == "success", import_job.error_message
    assert db_b.scalar(select(func.count()).select_from(AtpAssetVersion)) == 1
    db_a.close()
    db_b.close()


def test_schema_version_mismatch_failed():
    db = _new_session()
    _seed_storage(db)
    # 构造一个 schema_version 不符的包
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("manifest.json", json.dumps({"bundle_schema_version": "999"}))
        z.writestr("dimensions/dimensions.json", json.dumps({"types": [], "items": []}))
    bad = buf.getvalue()

    job = _run_import(db, bad)
    assert job.status == "failed"
    assert "bundle_schema_version" in (job.error_message or "")
    db.close()


# ── ATP 目录树导出：按电压附带 EGM 绕击程序 ──


def _seed_voltage_asset(db: Session, voltage: str) -> None:
    """建一个启用且激活的模型，电压目录名跟随 ``voltage``（如 500/115/750）。"""
    code = f"ATP-{voltage}-egm"
    asset = AtpAssetVersion(
        code=code,
        version_code=f"{code}-v1",
        name=f"{voltage} EGM test",
        description="",
        status="enabled",
        voltage_level=f"{voltage}kV",
        tower_type="ganzi",
        scene_type="fanji",
        arrester_config="noM",
        version="v1",
        is_active=True,
        is_published=True,
        model_format="legacy",
        storage_mount_code="main",
        storage_root_path=f"/atp/{code}",
        create_user="seed",
        update_user="seed",
    )
    db.add(asset)
    db.commit()
    mount = db.scalar(select(FileStorageMount).where(FileStorageMount.code == "main"))
    driver = build_storage_driver(mount.backend, mount)
    driver.ensure_directory(asset.storage_root_path)
    driver.write_file(
        f"{asset.storage_root_path}/work.atp",
        content=f"ATP {voltage}".encode(),
        content_type="text/plain",
    )


def _fake_wine_root(tmp_path, exes_by_family: dict[str, list[str]]):
    """造 wine 引擎根目录：服务内部会再拼 ``/ATP/{family}/{family}egm``。"""
    root = tmp_path / "wine"
    for family, names in exes_by_family.items():
        egm_dir = root / "ATP" / family / f"{family}egm"
        egm_dir.mkdir(parents=True, exist_ok=True)
        for name in names:
            (egm_dir / name).write_bytes(f"EXE-{family}-{name}".encode())
    return root


def _patch_wine_root(monkeypatch, root) -> None:
    monkeypatch.setattr(atp_svc.settings, "wine_allowed_root", str(root))


def test_atp_tree_export_bundles_egm_programs_with_voltage_mapping(monkeypatch, tmp_path):
    db = _new_session()
    _seed_storage(db)
    for voltage in ("500", "115", "230", "750", "1000"):
        _seed_voltage_asset(db, voltage)
    root = _fake_wine_root(
        tmp_path,
        {
            "500": ["rjtzl_egm1.exe", "rjtzl_egm2.exe", "rjtzl_egm3.exe"],
            "110": ["rjtzl_egm1.exe", "rjtzl_egm2.exe"],
            "220": ["rjtzl_egm1.exe", "rjtzl_egm2.exe"],
            "1000": ["rjtzl_egm1.exe", "rjtzl_egm2.exe"],
        },
    )
    _patch_wine_root(monkeypatch, root)

    content, filename = export_assets_zip(db, layout="atp_tree")
    assert filename.startswith("atp-tree-")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        names = set(z.namelist())
        assert "500/500egm/rjtzl_egm1.exe" in names
        assert z.read("500/500egm/rjtzl_egm1.exe") == b"EXE-500-rjtzl_egm1.exe"
        assert "115/115egm/rjtzl_egm1.exe" in names
        # 115/230 程序取自邻档，但 zip 目录仍按模型电压自成一套
        assert z.read("115/115egm/rjtzl_egm1.exe") == b"EXE-110-rjtzl_egm1.exe"
        assert "230/230egm/rjtzl_egm2.exe" in names
        assert z.read("230/230egm/rjtzl_egm2.exe") == b"EXE-220-rjtzl_egm2.exe"
        assert not any(name.startswith("750/") and name.endswith(".exe") for name in names)
        assert not any(name.startswith("1000/") and name.endswith(".exe") for name in names)
        manifest = json.loads(z.read("_lp_export_manifest.json"))

    egm = manifest["egm_programs"]
    assert egm["enabled"] is True
    assert egm["include_incompatible"] is False
    assert egm["file_count"] == 7
    assert egm["by_voltage"]["500"]["status"] == "ok"
    assert egm["by_voltage"]["500"]["files"] == [
        "rjtzl_egm1.exe",
        "rjtzl_egm2.exe",
        "rjtzl_egm3.exe",
    ]
    assert egm["by_voltage"]["115"]["status"] == "mapped"
    assert egm["by_voltage"]["115"]["source_voltage"] == "110"
    assert egm["by_voltage"]["230"]["status"] == "mapped"
    assert egm["by_voltage"]["230"]["source_voltage"] == "220"
    assert egm["by_voltage"]["750"]["status"] == "missing_in_source"
    assert egm["by_voltage"]["1000"]["status"] == "incompatible"
    # 模型文件与原有清单元数据不受影响
    assert "500/ganzi/fanji/noM/work.atp" in names
    assert manifest["atp_root"] == "D:\\ATP"
    assert manifest["include_rewrite"]["rewritten_lines"] == 0
    db.close()


def test_atp_tree_export_1000_egm_with_explicit_switch(monkeypatch, tmp_path):
    db = _new_session()
    _seed_storage(db)
    _seed_voltage_asset(db, "1000")
    root = _fake_wine_root(tmp_path, {"1000": ["rjtzl_egm1.exe", "rjtzl_egm2.exe"]})
    _patch_wine_root(monkeypatch, root)

    content, _filename = export_assets_zip(
        db, layout="atp_tree", include_incompatible_egm=True
    )
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        names = set(z.namelist())
        assert "1000/1000egm/rjtzl_egm1.exe" in names
        assert z.read("1000/1000egm/rjtzl_egm2.exe") == b"EXE-1000-rjtzl_egm2.exe"
        manifest = json.loads(z.read("_lp_export_manifest.json"))

    egm = manifest["egm_programs"]
    assert egm["include_incompatible"] is True
    assert egm["by_voltage"]["1000"]["status"] == "incompatible_included"
    assert egm["by_voltage"]["1000"]["files"] == ["rjtzl_egm1.exe", "rjtzl_egm2.exe"]
    db.close()


def test_atp_tree_export_include_egm_false_and_missing_source(monkeypatch, tmp_path):
    db = _new_session()
    _seed_storage(db)
    _seed_voltage_asset(db, "500")
    root = _fake_wine_root(tmp_path, {"500": ["rjtzl_egm1.exe"]})
    _patch_wine_root(monkeypatch, root)

    # 显式关闭：不读引擎目录，也不写 exe
    content, _filename = export_assets_zip(db, layout="atp_tree", include_egm=False)
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        assert not any(name.endswith(".exe") for name in z.namelist())
        manifest = json.loads(z.read("_lp_export_manifest.json"))
    assert manifest["egm_programs"]["enabled"] is False
    assert manifest["egm_programs"]["by_voltage"] == {}

    # 源目录不存在（或没有匹配 exe）：标注 missing_in_source，不中断整包
    empty_root = tmp_path / "empty"
    _patch_wine_root(monkeypatch, empty_root)
    content, _filename = export_assets_zip(db, layout="atp_tree")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        assert not any(name.endswith(".exe") for name in z.namelist())
        assert "500/ganzi/fanji/noM/work.atp" in z.namelist()
        manifest = json.loads(z.read("_lp_export_manifest.json"))
    entry = manifest["egm_programs"]["by_voltage"]["500"]
    assert entry["status"] == "missing_in_source"
    assert entry["files"] == []
    assert "wine 引擎目录未找到" in entry["notes"][-1]
    db.close()


def test_legacy_export_never_includes_egm(monkeypatch, tmp_path):
    db = _new_session()
    _seed_storage(db)
    _seed_voltage_asset(db, "500")
    root = _fake_wine_root(tmp_path, {"500": ["rjtzl_egm1.exe"]})
    _patch_wine_root(monkeypatch, root)

    # 即便显式传 True，legacy 互导包也不塞二进制 exe
    content, _filename = export_assets_zip(db, layout="legacy", include_egm=True)
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        assert not any(name.endswith(".exe") for name in z.namelist())
        manifest = json.loads(z.read("manifest.json"))
    assert "egm_programs" not in manifest
    db.close()


class _patched_publish:
    def __enter__(self):
        self._orig = _atp_publish_change
        import app.services.atp_asset_service as m

        m._publish_change = lambda *a, **k: None
        return self

    def __exit__(self, *exc):
        import app.services.atp_asset_service as m

        m._publish_change = self._orig


# ─────────────────────────────────────────────────────────────
# LP-355 清空初始化数据（reset）
# ─────────────────────────────────────────────────────────────
def _run_reset(db: Session, categories: list[str]) -> PlatformDataJob:
    job = PlatformDataJob(kind="reset", status="pending", request_payload_json={"categories": categories})
    db.add(job)
    db.commit()
    svc.run_reset_job(db, job.id)
    db.refresh(job)
    return job


def test_init_reset_rejects_bad_or_empty_categories():
    db = _new_session()
    with pytest.raises(ValueError):
        svc.init_reset(db, categories=[], actor_user_id="tester")
    with pytest.raises(ValueError):
        svc.init_reset(db, categories=["bogus"], actor_user_id="tester")
    db.close()


def test_reset_clears_selected_categories_only():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    with _patched_publish():
        _seed_asset(db)
        job = _run_reset(db, ["dimensions"])
        assert job.status == "success", job.error_message
        assert job.result_summary_json == {"dimensions": {"deleted": 3}}, job.result_summary_json
        assert db.scalar(select(func.count()).select_from(DimensionType)) == 0
        assert db.scalar(select(func.count()).select_from(DimensionItem)) == 0
        # 未勾选的类别不受影响
        assert db.scalar(select(func.count()).select_from(SystemParam)) == 1
        assert db.scalar(select(func.count()).select_from(AtpAssetVersion)) == 1
    db.close()


def test_reset_clears_system_params_but_keeps_categories():
    db = _new_session()
    _seed_storage(db)
    _seed_business(db)
    job = _run_reset(db, ["system_params"])
    assert job.status == "success", job.error_message
    assert job.result_summary_json == {"system_params": {"deleted": 1}}, job.result_summary_json
    assert db.scalar(select(func.count()).select_from(SystemParam)) == 0
    # 参数分类保留（助手配置按名引用，导入会自动重建）
    assert db.scalar(select(func.count()).select_from(SystemParamCategory)) == 1
    db.close()


def test_reset_clear_then_import_no_legacy_leftover():
    """验收主链路：清空旧包遗留 -> 导入新包 -> 环境中只存在新包数据。"""
    # 源环境：导出全量包
    db_a = _new_session()
    _seed_storage(db_a)
    _seed_business(db_a)
    with _patched_publish():
        _seed_asset(db_a)
    export_job = _run_export(db_a, ["dimensions", "system_params", "atp_models"])
    assert export_job.status == "success"
    content = svc.download_job_artifact(db_a, export_job.id)[1]

    # 目标环境：先有旧数据（模拟旧包遗留的额外维度项）
    db_b = _new_session()
    _seed_storage(db_b)
    _seed_business(db_b)
    legacy_item = DimensionItem(
        code="legacy-only",
        name="旧包遗留项",
        dimension_type="root",
        is_enabled=True,
        sort_order=99,
    )
    db_b.add(legacy_item)
    db_b.commit()
    with _patched_publish():
        _seed_asset(db_b)

        # 先导出一份全量包作为备份（验收建议），再清空
        backup_job = _run_export(db_b, ["dimensions", "system_params", "atp_models"])
        assert backup_job.status == "success"

        reset_job = _run_reset(db_b, ["dimensions", "system_params", "atp_models"])
        assert reset_job.status == "success", reset_job.error_message
        s = reset_job.result_summary_json
        assert s["dimensions"]["deleted"] == 4, s  # seed 2 类型 + 1 维度项 + 遗留项
        assert s["system_params"]["deleted"] == 1, s
        assert s["atp_models"]["deleted"] == 1, s

        # 清空后导入新包：只存在新包数据
        import_job = _run_import(db_b, content)
        assert import_job.status == "success", import_job.error_message
        si = import_job.result_summary_json
        assert si["dimensions"]["created"] == 3, si
        assert si["system_params"]["created"] == 1, si
        assert si["atp_models"]["created"] == 1, si

    assert db_b.scalar(select(func.count()).select_from(DimensionType)) == 2
    assert db_b.scalar(select(func.count()).select_from(DimensionItem)) == 1
    assert db_b.scalar(
        select(func.count()).select_from(DimensionItem).where(DimensionItem.code == "legacy-only")
    ) == 0
    assert db_b.scalar(select(func.count()).select_from(SystemParam)) == 1
    assert db_b.scalar(select(func.count()).select_from(AtpAssetVersion)) == 1

    # 审计日志：action=platform_data.reset，记录操作人 / 类别 / 删除数量
    from app.models.audit_log import AuditLog

    logs = db_b.scalars(select(AuditLog).where(AuditLog.action == "platform_data.reset")).all()
    assert len(logs) == 1
    detail = logs[0].detail or ""
    assert "categories=dimensions,system_params,atp_models" in detail
    assert "deleted=6" in detail
    db_a.close()
    db_b.close()
