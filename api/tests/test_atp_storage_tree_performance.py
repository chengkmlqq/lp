from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

from app.services import atp_asset_service
from app.services.storage_driver import (
    StorageObject,
    VfsStorageDriver,
)


def _s3_driver() -> object:
    from app.services.storage_driver import S3StorageDriver

    return S3StorageDriver(
        config={
            "bucket": "lp-files",
            "endpoint_url": "http://minio:9000",
            "region_name": "us-east-1",
            "access_key_id": "abcdef123456",
            "secret_access_key": "supersecret",
        },
        mount_root_path="/",
    )


def _key(key: str, size: int = 1) -> dict:
    return {"Key": key, "Size": size, "ETag": '"etag"'}


def test_s3_list_tree_uses_single_unbounded_list_and_rebuilds_directories() -> None:
    driver = _s3_driver()
    driver._client = MagicMock()
    # 模拟两页结果：单请求分页拉全量，且不带 Delimiter。
    driver._client.get_paginator.return_value.paginate.return_value = [
        {
            "Contents": [
                _key("atp-assets/500/ganzi/fanji/M1/work.atp", 11),
                _key("atp-assets/500/ganzi/fanji/M1/sub/a.dat", 22),
            ]
        },
        {
            "Contents": [
                _key("atp-assets/500/ganzi/fanji/M1/sub/deep/b.dat", 33),
                _key("atp-assets/500/ganzi/fanji/M1/sub/", 0),
            ]
        },
    ]

    objects = driver.list_tree("/atp-assets/500/ganzi/fanji/M1")

    paginate = driver._client.get_paginator.return_value.paginate
    paginate.assert_called_once()
    kwargs = paginate.call_args.kwargs
    assert kwargs["Bucket"] == "lp-files"
    assert kwargs["Prefix"] == "atp-assets/500/ganzi/fanji/M1/"
    assert "Delimiter" not in kwargs  # 不带 Delimiter 才能一次拉全量 key

    files = {obj.path: obj for obj in objects if not obj.is_dir}
    dirs = {obj.path for obj in objects if obj.is_dir}
    base = "/atp-assets/500/ganzi/fanji/M1"
    assert set(files) == {f"{base}/work.atp", f"{base}/sub/a.dat", f"{base}/sub/deep/b.dat"}
    assert files[f"{base}/work.atp"].size == 11
    assert dirs == {f"{base}/sub", f"{base}/sub/deep"}


def test_vfs_list_tree_rebuilds_nested_paths(tmp_path: Path) -> None:
    root = tmp_path / "store"
    (root / "sub" / "deep").mkdir(parents=True)
    (root / "work.atp").write_bytes(b"a" * 4)
    (root / "sub" / "a.dat").write_bytes(b"b" * 6)
    (root / "sub" / "deep" / "b.dat").write_bytes(b"c" * 8)

    objects = VfsStorageDriver(root_dir=str(root), mount_root_path="/").list_tree("/")

    files = {obj.path: obj for obj in objects if not obj.is_dir}
    dirs = {obj.path for obj in objects if obj.is_dir}
    assert set(files) == {"/work.atp", "/sub/a.dat", "/sub/deep/b.dat"}
    assert files["/sub/a.dat"].size == 6
    assert dirs == {"/sub", "/sub/deep"}


class _CountingDriver:
    def __init__(self, objects: list[StorageObject]) -> None:
        self.objects = objects
        self.list_tree_calls: list[str] = []

    def list_tree(self, path: str) -> list[StorageObject]:
        self.list_tree_calls.append(path)
        return self.objects

    def list_dir(self, path: str) -> list[StorageObject]:
        raise AssertionError("_walk_storage_tree must not call list_dir anymore")


def test_walk_storage_tree_uses_one_recursive_call() -> None:
    base = "/atp-assets/500/ganzi/fanji/M1"
    objects = [
        StorageObject(path=f"{base}/work.atp", parent_path=base, name="work.atp", is_dir=False, size=11),
        StorageObject(path=f"{base}/sub", parent_path=base, name="sub", is_dir=True),
        StorageObject(path=f"{base}/sub/a.dat", parent_path=f"{base}/sub", name="a.dat", is_dir=False, size=22),
    ]
    driver = _CountingDriver(objects)

    tree = atp_asset_service._walk_storage_tree(driver, base)

    assert driver.list_tree_calls == [base]
    assert len(tree.files) == 2
    assert tree.directories == ["sub"]
    assert tree.file_paths == {"work.atp", "sub/a.dat"}
    assert tree.max_depth == 1


def test_shared_list_root_and_version_stats_batch() -> None:
    base = "/atp-assets/500/ganzi/fanji/M1/with"
    roots = [f"{base}/v1", f"{base}/v2"]
    assert atp_asset_service._shared_list_root(roots) == base
    assert (
        atp_asset_service._shared_list_root(
            ["/atp-assets/500/ganzi/fanji/M1", "/atp-assets/220/foo/bar/baz"]
        )
        is None
    )

    class _RecordingDriver:
        def __init__(self) -> None:
            self.calls: list[str] = []

        def list_tree(self, path: str) -> list[StorageObject]:
            self.calls.append(path)
            return [
                StorageObject(path=f"{base}/v1/a.dat", parent_path=f"{base}/v1", name="a.dat", is_dir=False, size=10),
                StorageObject(path=f"{base}/v2/b.dat", parent_path=f"{base}/v2", name="b.dat", is_dir=False, size=20),
            ]

    driver = _RecordingDriver()
    assets = [
        SimpleNamespace(id="id-v1", storage_root_path=roots[0], storage_mount_code="main"),
        SimpleNamespace(id="id-v2", storage_root_path=roots[1], storage_mount_code="main"),
        SimpleNamespace(id="id-none", storage_root_path=None, storage_mount_code="main"),
    ]
    original_mount = atp_asset_service._resolve_mount
    original_driver = atp_asset_service._build_driver_or_400
    atp_asset_service._resolve_mount = lambda db, code: object()
    atp_asset_service._build_driver_or_400 = lambda mount: driver
    try:
        stats = atp_asset_service._version_storage_stats_batch(None, assets)  # type: ignore[arg-type]
    finally:
        atp_asset_service._resolve_mount = original_mount
        atp_asset_service._build_driver_or_400 = original_driver

    # 两个版本共享一次列举，版本数增加不再线性增加往返。
    assert driver.calls == [base]
    assert stats == {"id-v1": (1, 10), "id-v2": (1, 20), "id-none": (None, None)}


def test_version_stats_keeps_unknown_counts_when_storage_fails() -> None:
    from fastapi import HTTPException

    class _FailingDriver:
        def list_tree(self, path: str) -> list[StorageObject]:
            raise HTTPException(status_code=502, detail="S3 down")

    asset = SimpleNamespace(
        id="id-fail", storage_root_path="/atp-assets/500/a/b/c/M1", storage_mount_code="main"
    )
    original_mount = atp_asset_service._resolve_mount
    original_driver = atp_asset_service._build_driver_or_400
    atp_asset_service._resolve_mount = lambda db, code: object()
    atp_asset_service._build_driver_or_400 = lambda mount: _FailingDriver()
    try:
        stats = atp_asset_service._version_storage_stats_batch(None, [asset])  # type: ignore[arg-type]
    finally:
        atp_asset_service._resolve_mount = original_mount
        atp_asset_service._build_driver_or_400 = original_driver

    assert stats == {"id-fail": (None, None)}


def test_version_stats_falls_back_to_per_root_when_paths_diverge() -> None:
    roots = ["/atp-assets/500/a/b/c/M1", "/atp-assets/220/x/y/z/M2"]

    class _RecordingDriver:
        def __init__(self) -> None:
            self.calls: list[str] = []

        def list_tree(self, path: str) -> list[StorageObject]:
            self.calls.append(path)
            return [
                StorageObject(path=f"{path}/f.dat", parent_path=path, name="f.dat", is_dir=False, size=7),
            ]

    driver = _RecordingDriver()
    assets = [
        SimpleNamespace(id=f"id{i}", storage_root_path=root, storage_mount_code="main")
        for i, root in enumerate(roots)
    ]
    original_mount = atp_asset_service._resolve_mount
    original_driver = atp_asset_service._build_driver_or_400
    atp_asset_service._resolve_mount = lambda db, code: object()
    atp_asset_service._build_driver_or_400 = lambda mount: driver
    try:
        stats = atp_asset_service._version_storage_stats_batch(None, assets)  # type: ignore[arg-type]
    finally:
        atp_asset_service._resolve_mount = original_mount
        atp_asset_service._build_driver_or_400 = original_driver

    assert driver.calls == roots
    assert stats == {"id0": (1, 7), "id1": (1, 7)}


def test_listing_timeout_fails_fast_and_is_negatively_cached(monkeypatch) -> None:
    """存储挂载挂死时：列举在墙钟超时内失败，且短时间内不再重复进存储。"""
    import time

    import pytest
    from fastapi import HTTPException

    class _SlowDriver:
        def __init__(self) -> None:
            self.calls = 0

        def list_tree(self, path: str) -> list[StorageObject]:
            self.calls += 1
            time.sleep(0.3)
            return []

    driver = _SlowDriver()
    monkeypatch.setattr(atp_asset_service, "_STORAGE_LIST_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(atp_asset_service, "_STORAGE_LIST_FAILURE_BACKOFF_SECONDS", 5.0)
    atp_asset_service.invalidate_storage_list_cache()

    started = time.monotonic()
    with pytest.raises(HTTPException) as first:
        atp_asset_service._list_storage_tree_guarded(
            lambda: driver,
            mount_code="main",
            root_path="/atp-assets/500/timeout/case",
        )
    assert first.value.status_code == 504
    assert time.monotonic() - started < 0.5
    # 等超时线程真正进入 list_tree 后再取基线，避免线程启动时序导致断言抖动
    time.sleep(0.1)
    calls_after_first = driver.calls

    # 负缓存命中：第二次直接失败，不再进入存储列举
    with pytest.raises(HTTPException) as second:
        atp_asset_service._list_storage_tree_guarded(
            lambda: driver,
            mount_code="main",
            root_path="/atp-assets/500/timeout/case",
        )
    assert second.value.status_code == 504
    assert driver.calls == calls_after_first

