# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller 打包配置：ATP 模型管理离线单机版。"""
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_submodules

POC_DIR = Path(SPECPATH).resolve()
API_DIR = POC_DIR.parent.parent / "api"
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

hiddenimports = [
    # 后端核心
    "app.core.config",
    "app.core.database",
    "app.core.security",
    "app.core.dependencies",
    "app.core.auth_cache",
    "app.core.file_upload",
    # 模型（init_db 会导入全部）
    "app.models.base",
    "app.models.atp_asset",
    "app.models.atp_param_definition",
    "app.models.atp_param_template",
    "app.models.audit_log",
    "app.models.auth_session",
    "app.models.dimension_item",
    "app.models.dimension_type",
    "app.models.elevation",
    "app.models.fault_analysis",
    "app.models.file_storage",
    "app.models.fl_analysis",
    "app.models.fl_test_set",
    "app.models.lightning_amplitude",
    "app.models.lightning_distribution",
    "app.models.line",
    "app.models.line_tower",
    "app.models.menu",
    "app.models.object_group",
    "app.models.param_category",
    "app.models.rbac",
    "app.models.scheduled_task",
    "app.models.system_param",
    "app.models.task_history",
    "app.models.tower_analysis",
    "app.models.tower_circuit",
    "app.models.tower_lightning_result",
    "app.models.tower_model",
    "app.models.tower_profile",
    "app.models.user",
    "app.models.worker_registry",
    # schemas
    "app.schemas.atp_asset",
    "app.schemas.auth",
    "app.schemas.dimension_item",
    "app.schemas.dimension_type",
    "app.schemas.uploads",
    "app.schemas.user",
    "app.schemas.ws",
    # services
    "app.services.atp_asset_service",
    "app.services.atp_scene_service",
    "app.services.atp_model_format",
    "app.services.atp_slot_scanner",
    "app.services.atp_export_layout",
    "app.services.legacy_atp_adapter",
    "app.services.push_service",
    "app.services.ws_manager",
    "app.services.storage_driver",
    "app.services.dimension_seed",
    "app.services.param_category_seed",
    "app.services.dimension_item_service",
    "app.services.dimension_type_service",
    "app.services.legacy_authz_service",
    # 路由
    "app.api.v1.atp_assets",
    "app.api.v1.uploads",
    "app.api.v1.dimensions",
    "app.api.v1.dimension_types",
    # 运行时依赖
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "sqlalchemy.dialects.sqlite",
    "sqlalchemy.dialects.sqlite.pysqlite",
    "sqlite3",
    "jwt",
    "argon2",
    "bcrypt",
    "email_validator",
    "multipart",
    "pydantic_settings",
]
hiddenimports += collect_submodules("webview")

datas = []
web_dist = POC_DIR / "web-dist"
if web_dist.is_dir():
    datas.append((str(web_dist), "web-dist"))
webview2_dir = POC_DIR / "webview2"
if (webview2_dir / "msedgewebview2.exe").is_file():
    datas.append((str(webview2_dir), "webview2"))

a = Analysis(
    ["desktop_main.py"],
    pathex=[str(POC_DIR), str(API_DIR)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "rasterio",
        "numpy",
        "scipy",
        "matplotlib",
        "celery",
        "redis",
        "boto3",
        "botocore",
        "PIL",
        "fitz",
        "docx",
        "openpyxl",
        "shapely",
        "rapidocr_onnxruntime",
        "pytest",
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ATPModelManager",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="ATPModelManager",
)
