"""LP-279 回归：mount 查询不再连带加载 file_index_entries，导出按挂载复用 driver。"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path

from sqlalchemy import create_engine, event, inspect
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.atp_asset import AtpAssetVersion
from app.models.dimension_item import DimensionItem
from app.models.dimension_type import DimensionType
from app.models.file_storage import FileIndexEntry, FileStorageBackend, FileStorageMount
from app.models.user import User
from app.services import atp_asset_service


def _new_session() -> tuple[Session, object]:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(
        bind=engine,
        tables=[
            FileStorageBackend.__table__,
            FileStorageMount.__table__,
            FileIndexEntry.__table__,
            User.__table__,
            DimensionType.__table__,
            DimensionItem.__table__,
            AtpAssetVersion.__table__,
        ],
    )
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)(), engine


def _seed_vfs_mount(session: Session, *, root_dir: Path) -> FileStorageMount:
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
    mount = FileStorageMount(
        code="main",
        name="Main Mount",
        backend_id=backend.id,
        mount_path="/",
        root_path="/",
        is_enabled=True,
    )
    session.add(mount)
    session.commit()
    return mount


def test_resolve_mount_does_not_load_or_query_file_index_entries() -> None:
    session, engine = _new_session()
    statements: list[str] = []

    def _capture(_conn, _cursor, statement, _parameters, _context, _executemany) -> None:
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        mount = _seed_vfs_mount(session, root_dir=Path("/tmp/lp-279-vfs"))
        session.add_all(
            FileIndexEntry(
                mount_id=mount.id,
                path=f"/files/f{i}.dat",
                parent_path="/files",
                name=f"f{i}.dat",
            )
            for i in range(30)
        )
        session.commit()

        statements.clear()
        resolved = atp_asset_service._resolve_mount(session, "main")

        assert resolved.id == mount.id
        assert not any("file_index_entries" in sql for sql in statements), statements
        assert "index_entries" in inspect(resolved).unloaded
    finally:
        event.remove(engine, "before_cursor_execute", _capture)
        session.close()


def test_export_assets_zip_builds_driver_once_per_mount(monkeypatch, tmp_path: Path) -> None:
    session, _engine = _new_session()
    try:
        _seed_vfs_mount(session, root_dir=tmp_path)
        for idx in range(3):
            root = f"/atp-assets/220kV/group-{idx}"
            directory = tmp_path / root.lstrip("/")
            directory.mkdir(parents=True)
            (directory / "work.atp").write_bytes(f"ATP-{idx}".encode())
            session.add(
                AtpAssetVersion(
                    code=f"ATP-LP279-{idx}",
                    version_code=f"ATP-LP279-{idx}-v1",
                    name=f"模型{idx}",
                    status="enabled",
                    voltage_level="220kV",
                    tower_type="sihuita",
                    scene_type="fanji",
                    arrester_config="none",
                    version="v1",
                    is_active=True,
                    storage_mount_code="main",
                    storage_root_path=root,
                )
            )
        session.commit()

        resolve_calls: list[str] = []
        build_calls: list[str] = []
        original_resolve = atp_asset_service._resolve_mount
        original_build = atp_asset_service._build_driver_or_400

        def _counting_resolve(db: Session, mount_code: str):
            resolve_calls.append(mount_code)
            return original_resolve(db, mount_code)

        def _counting_build(mount: FileStorageMount):
            build_calls.append(mount.code)
            return original_build(mount)

        monkeypatch.setattr(atp_asset_service, "_resolve_mount", _counting_resolve)
        monkeypatch.setattr(atp_asset_service, "_build_driver_or_400", _counting_build)

        content, _filename = atp_asset_service.export_assets_zip(session, layout="legacy")

        assert resolve_calls == ["main"]
        assert build_calls == ["main"]
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            names = set(archive.namelist())
            assert "manifest.json" in names
            assert "ATP-LP279-0_v1/work.atp" in names
            assert "ATP-LP279-1_v1/work.atp" in names
            assert "ATP-LP279-2_v1/work.atp" in names
    finally:
        session.close()
