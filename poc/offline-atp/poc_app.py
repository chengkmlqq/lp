"""ATP 模型管理离线单机 PoC 应用。

目标：验证「SQLite + 本地 VFS 存储 + 进程内异步分析 + 本地单用户」能否跑通
ATP 模型管理的核心链路（列表 / 新建 / 上传 / 形态识别+槽位扫描 / 场景解析 /
文件查看 / 发布 / 版本 / legacy 导出）。

用法：
    python poc_app.py            # 启动 uvicorn（默认 127.0.0.1:8010）
    python selftest.py           # 无浏览器自测全链路
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

POC_DIR = Path(__file__).resolve().parent
API_DIR = POC_DIR.parent.parent / "api"


def _resource_dir() -> Path:
    """打包后资源目录（PyInstaller _MEIPASS），开发态为 PoC 目录。"""
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    return POC_DIR


def _default_data_dir() -> Path:
    override = os.environ.get("ATP_DESKTOP_DATA_DIR", "").strip()
    if override:
        return Path(override)
    if getattr(sys, "frozen", False):
        base = os.environ.get("LOCALAPPDATA") or str(Path.home())
        return Path(base) / "ATPModelManager" / "data"
    return POC_DIR / "data"


DATA_DIR = _default_data_dir()


def configure_env() -> None:
    """必须在导入 app.* 之前设置：config/database 在模块导入时读取环境变量。"""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    env = {
        "DATABASE_URL": f"sqlite+pysqlite:///{(DATA_DIR / 'atp.db').as_posix()}",
        "FILE_VFS_ROOT": str(DATA_DIR / "vfs"),
        "OBJECT_STORAGE_BACKEND": "local",
        "OBJECT_STORAGE_ROOT": str(DATA_DIR / "objects"),
        "UPLOAD_TEMP_DIR": str(DATA_DIR / "tmp" / "uploads"),
        "ATP_ENGINE_MODE": "native",
        "WINE_ALLOWED_ROOT": str(DATA_DIR / "wine"),
        "ATP_STORAGE_ROOT": str(DATA_DIR / "wine" / "atp-models"),
        "ATP_LEGACY_ROOT": str(DATA_DIR / "wine" / "ATP"),
        "ATP_TEMPLATE_ROOT": str(DATA_DIR / "wine" / "ATP" / "templates"),
        "ATP_RUN_ROOT": str(DATA_DIR / "wine" / "atp-runs"),
        "JWT_SECRET_KEY": "poc-offline-secret",
        "CELERY_BROKER_URL": "memory://",
        "CELERY_RESULT_BACKEND": "cache+memory://",
        "APP_LANGUAGE": "zh",
    }
    for key, value in env.items():
        os.environ[key] = value
    if API_DIR.is_dir() and str(API_DIR) not in sys.path:
        sys.path.insert(0, str(API_DIR))


configure_env()

from app.core.database import SessionLocal, init_db  # noqa: E402
from app.core.security import create_access_token, hash_password  # noqa: E402
from app.models.base import utcnow  # noqa: E402
from app.models.file_storage import FileStorageBackend, FileStorageMount  # noqa: E402
from app.models.user import User  # noqa: E402
from app.schemas.user import UserPublic  # noqa: E402
from app.services import atp_asset_service  # noqa: E402

LOCAL_USER_ID = "local-admin"
LOCAL_PERMISSIONS = ["atp.read", "atp.manage", "atp.run"]
FRONTEND_DIST = Path(os.environ.get("ATP_DESKTOP_WEB_DIR", str(_resource_dir() / "web-dist")))


def _seed_storage_mount() -> None:
    """seed 一个本地 VFS 后端 + main 挂载（atp_asset_service 默认用 mount_code=main）。"""
    with SessionLocal() as db:
        backend = db.query(FileStorageBackend).filter_by(code="local-vfs").first()
        if backend is None:
            backend = FileStorageBackend(
                code="local-vfs",
                name="本地 VFS",
                driver_type="VFS",
                status="enabled",
                is_default=True,
                config_json={"root_dir": str(DATA_DIR / "vfs")},
            )
            db.add(backend)
            db.flush()
        mount = db.query(FileStorageMount).filter_by(code="main").first()
        if mount is None:
            mount = FileStorageMount(
                code="main",
                name="主存储",
                backend_id=backend.id,
                mount_path="/",
                root_path="/",
                is_enabled=True,
            )
            db.add(mount)
        db.commit()


def _seed_local_admin() -> None:
    """seed 本地单用户（免登录方案的前置：后续可自动签发 token）。"""
    with SessionLocal() as db:
        user = db.query(User).filter_by(id=LOCAL_USER_ID).first()
        if user is None:
            user = User(
                id=LOCAL_USER_ID,
                username="local",
                password_hash=hash_password("local"),
                status="ENABLED",
            )
            db.add(user)
            db.commit()


def _install_inline_analysis() -> None:
    """把 Celery 入队替换为进程内同步执行（PoC 验证用，确定性优先）。"""

    def _inline_enqueue(asset_id: str, token: str) -> str:
        outcome = atp_asset_service.run_asset_analysis(asset_id=asset_id, token=token)
        return f"inline:{outcome.get('status')}"

    atp_asset_service._enqueue_asset_analysis = _inline_enqueue


def _patch_temp_zip_upload() -> None:
    """PoC 兼容层：当前 upload_asset_files 对 temp_file_id 的 zip 未解包，而前端
    文件夹上传传的正是 model.zip。这里在 PoC 内把 zip 临时文件转成 files 列表，
    再走原上传逻辑（生产代码不改，问题单独上报）。"""
    original = atp_asset_service.upload_asset_files

    class _TempUpload:
        def __init__(self, filename: str, fileobj, content_type: str) -> None:
            self.filename = filename
            self.file = fileobj
            self.content_type = content_type

    def _wrapped(db, *, asset_id, files=None, temp_file_id=None, actor_user_id, replace=False):
        if temp_file_id and not files:
            from app.core.file_upload import discard_temp_upload, stage_temp_upload

            temp_path, source_name, _size = stage_temp_upload(temp_file_id, actor_user_id)
            if (source_name or "").lower().endswith(".zip"):
                stream = temp_path.open("rb")
                try:
                    return original(
                        db,
                        asset_id=asset_id,
                        files=[_TempUpload(source_name, stream, "application/zip")],
                        temp_file_id=None,
                        actor_user_id=actor_user_id,
                        replace=replace,
                    )
                finally:
                    stream.close()
                    discard_temp_upload(temp_path)
        return original(
            db,
            asset_id=asset_id,
            files=files,
            temp_file_id=temp_file_id,
            actor_user_id=actor_user_id,
            replace=replace,
        )

    atp_asset_service.upload_asset_files = _wrapped


def bootstrap() -> None:
    init_db()
    _seed_storage_mount()
    _seed_local_admin()
    _install_inline_analysis()
    _patch_temp_zip_upload()


def local_token() -> str:
    token, _ = create_access_token(
        user_id=LOCAL_USER_ID,
        role_codes=["admin"],
        permission_codes=LOCAL_PERMISSIONS,
    )
    return token


def desktop_session_payload() -> dict:
    """离线单机免登录会话：返回本地管理员 token + 用户信息。"""
    with SessionLocal() as db:
        user = db.query(User).filter_by(id=LOCAL_USER_ID).first()
        if user is None:
            raise RuntimeError("local admin user missing")
        now = utcnow()
        user_public = UserPublic(
            id=user.id,
            email=user.email or "",
            username=user.username,
            status="active",
            role_codes=["admin"],
            permission_codes=LOCAL_PERMISSIONS,
            created_at=user.created_at or now,
            updated_at=user.updated_at,
            last_login_at=user.last_login_at,
            avatar_url=None,
            phone=user.phone,
        )
    token, expires_in = create_access_token(
        user_id=LOCAL_USER_ID,
        role_codes=["admin"],
        permission_codes=LOCAL_PERMISSIONS,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": expires_in,
        "user": user_public.model_dump(mode="json"),
    }


def create_app():
    from fastapi import FastAPI
    from fastapi.staticfiles import StaticFiles

    from app.api.v1.atp_assets import router as atp_router
    from app.api.v1.dimension_types import router as dimension_types_router
    from app.api.v1.dimensions import router as dimensions_router
    from app.api.v1.uploads import router as uploads_router

    app = FastAPI(title="ATP Offline PoC")
    app.include_router(atp_router, prefix="/api/v1")
    app.include_router(uploads_router, prefix="/api/v1")
    app.include_router(dimensions_router, prefix="/api/v1")
    app.include_router(dimension_types_router, prefix="/api/v1")

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/v1/auth/desktop-session")
    def desktop_session() -> dict:
        return desktop_session_payload()

    @app.get("/api/v1/system/bootstrap")
    def system_bootstrap() -> dict[str, str]:
        return {"default_lang": "zh"}

    # 静态前端（Next.js 静态导出产物）挂在最后，避免吞掉 /api 路由
    if FRONTEND_DIST.is_dir():
        app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="web")

    return app


if __name__ == "__main__":
    import uvicorn

    bootstrap()
    uvicorn.run(create_app(), host="127.0.0.1", port=8010)
