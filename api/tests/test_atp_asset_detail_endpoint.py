"""LP-228 回归：ATP 模型详情接口 GET /atp/assets/{asset_id}。

LP-163 下线测试链路时删除了 AtpAssetRun 表与 AtpAssetVersion.runs 关系，
但详情接口仍传 run_count / last_run_status / last_run_date，打开详情页即 500
（'AtpAssetVersion' object has no attribute 'runs'）。这里用 TestClient 直接打接口，
覆盖 enabled / offline / new 三种发布状态的版本，并断言响应字段严格等于
AtpAssetDetail schema、不含任何 test-run 残留字段。
"""
from __future__ import annotations

from datetime import datetime

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base, get_db
from app.core.dependencies import CurrentUser, get_current_user
from app.models.atp_asset import AtpAssetVersion
from app.models.dimension_item import DimensionItem
from app.models.dimension_type import DimensionType
from app.models.file_storage import FileIndexEntry, FileStorageBackend, FileStorageMount
from app.models.user import User
from app.schemas.atp_asset import AtpAssetDetail

_DT = datetime(2026, 1, 1)

_TABLES = [
    FileStorageBackend.__table__,
    FileStorageMount.__table__,
    FileIndexEntry.__table__,
    User.__table__,
    DimensionType.__table__,
    DimensionItem.__table__,
    AtpAssetVersion.__table__,
]


@pytest.fixture()
def session() -> Session:
    # StaticPool + check_same_thread=False：TestClient 在 worker 线程里执行请求，
    # 默认 :memory: 的线程本地连接会让请求线程看到空库。
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine, tables=_TABLES)
    db = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)()
    try:
        yield db
    finally:
        db.close()


def _add_version(
    db: Session,
    *,
    asset_id: str,
    status: str = "enabled",
    publish_state: str = "new",
    is_published: bool = False,
) -> None:
    db.add(
        AtpAssetVersion(
            id=asset_id,
            code=f"ATP-{asset_id}",
            name=asset_id,
            description="单测用",
            status=status,
            voltage_level="110",
            tower_type="guxing",
            scene_type="normal",
            arrester_config="none",
            shield_wire="with",
            version="v1",
            version_code=f"ATP-{asset_id}",
            is_active=False,
            is_published=is_published,
            publish_state=publish_state,
            create_date=_DT,
            update_date=_DT,
        )
    )
    db.commit()


def _build_client(session: Session) -> TestClient:
    from app.api.v1.atp_assets import router

    app = FastAPI()
    app.include_router(router, prefix="/api/v1")

    def override_get_db():
        yield session

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = lambda: CurrentUser(
        user=User(
            id="tester",
            email="tester@example.com",
            username="tester",
            password_hash="x",
            status="ENABLED",
        ),
        role_codes=set(),
        permission_codes={"atp.read"},
    )
    return TestClient(app)


@pytest.mark.parametrize(
    "case,status,publish_state,is_published",
    [
        ("enabled", "enabled", "published", True),
        ("offline", "enabled", "offline", False),
        ("new", "enabled", "new", False),
    ],
)
def test_detail_endpoint_returns_200_without_test_run_fields(
    session: Session,
    case: str,
    status: str,
    publish_state: str,
    is_published: bool,
) -> None:
    asset_id = f"asset-{case}"
    _add_version(
        session,
        asset_id=asset_id,
        status=status,
        publish_state=publish_state,
        is_published=is_published,
    )
    client = _build_client(session)

    response = client.get(f"/api/v1/atp/assets/{asset_id}")

    assert response.status_code == 200, response.text
    payload = response.json()
    assert set(payload) == set(AtpAssetDetail.model_fields)
    assert payload["id"] == asset_id
    assert payload["status"] == status
    assert payload["publish_state"] == publish_state
    for retired_field in ("run_count", "last_run_status", "last_run_date", "runs"):
        assert retired_field not in payload


def test_detail_endpoint_404_for_missing_asset(session: Session) -> None:
    client = _build_client(session)
    response = client.get("/api/v1/atp/assets/missing")
    assert response.status_code == 404
