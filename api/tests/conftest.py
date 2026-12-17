from __future__ import annotations

import os

import pytest

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")


@pytest.fixture(autouse=True)
def _reset_atp_storage_list_cache():
    """目录列举缓存是进程级的：用例之间必须清空，避免上一条用例的路径/失败结果串到下一条。"""
    from app.services.atp_asset_service import invalidate_storage_list_cache

    invalidate_storage_list_cache()
    yield
    invalidate_storage_list_cache()
