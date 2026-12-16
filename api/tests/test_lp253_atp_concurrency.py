"""LP-253：ATP 引擎并发竞态修复测试。

覆盖：
1. 私有引擎目录按 job 隔离（同 snapshot/场景不同 job 不冲突），仍满足 $INCLUDE 80 列限制；
2. 引擎文件原子复制 + 重试 + 空文件修复 + 源文件启动校验补齐；
3. 共享 Wine 符号链接文件锁 + 原子替换，有效链接不重建；
4. 引擎并发闸门全局限制并发数；
5. DB 瞬断判定与重试。
"""

from __future__ import annotations

import concurrent.futures
import errno
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from app.core.db_retry import is_transient_db_error, retry_on_db_error
from app.services import atp_geometry_pipeline as geo
from app.services import fl_analysis_external as ext
from app.services.atp_engine_guard import engine_execution_slot


def _resolved_job(storage_root_path: str = "/atp-assets/110/ganzi/fanji/noM") -> SimpleNamespace:
    return SimpleNamespace(storage_root_path=storage_root_path)


def _job(job_id: str) -> SimpleNamespace:
    return SimpleNamespace(id=job_id)


def _snapshot(snapshot_id: str) -> SimpleNamespace:
    return SimpleNamespace(id=snapshot_id)


def test_private_engine_dir_name_is_isolated_by_job() -> None:
    snap = _snapshot("same-snapshot-id")
    resolved = _resolved_job()
    name_a = ext._private_engine_dir_name(
        job=_job("job-normal-001"), snapshot=snap, resolved_job=resolved
    )
    name_b = ext._private_engine_dir_name(
        job=_job("job-tongtiao-001"), snapshot=snap, resolved_job=resolved
    )
    rerun = ext._private_engine_dir_name(
        job=_job("job-normal-rerun"), snapshot=snap, resolved_job=resolved
    )
    assert name_a != name_b != rerun
    assert name_a != rerun
    # 同 job + 同 snapshot + 同场景必须稳定（同一任务内多次调用/重写 INCLUDE 一致）
    assert name_a == ext._private_engine_dir_name(
        job=_job("job-normal-001"), snapshot=snap, resolved_job=resolved
    )
    # 场景短码保留，用于区分同塔的反击/绕击
    raoji_resolved = _resolved_job("/atp-assets/110/ganzi/raoji2/noM")
    name_raoji = ext._private_engine_dir_name(
        job=_job("job-normal-001"), snapshot=snap, resolved_job=raoji_resolved
    )
    assert name_raoji != name_a
    assert name_raoji.endswith("r2")
    assert len(name_a) <= 10


def test_rewrite_includes_uses_job_scoped_short_path_within_80_columns() -> None:
    template = "$INCLUDE, C:\\ATP60work\\batch\\110_guxing_fanji\\dahao.lib, NODE_A, NODE_B\r\n"
    job = _job("job-abc-1234567890")
    snap = _snapshot("snapshot-xyz-123456")
    resolved = _resolved_job()
    out = ext._rewrite_includes(template, job=job, snapshot=snap, resolved_job=resolved)
    line = out.splitlines()[0]
    expected_name = ext._private_engine_dir_name(job=job, snapshot=snap, resolved_job=resolved)
    assert f"D:\\ATP\\.runs\\{expected_name}\\dahao.lib" in line
    assert len(line) <= 80
    assert out.endswith("\r\n")

    other = ext._rewrite_includes(
        template, job=_job("job-other-999"), snapshot=snap, resolved_job=resolved
    )
    assert other != out


def test_ensure_engine_files_atomic_copy_and_repair(tmp_path, monkeypatch) -> None:
    src1 = tmp_path / "atpmingw"
    src2 = tmp_path / "atp-root"
    for root in (src1, src2):
        root.mkdir()
    (src2 / "startup").write_bytes(b"STARTUP-BYTES")
    (src2 / "graphics").write_bytes(b"GRAPHICS-BYTES")
    for optional in ("graphics.aux", "graphics.std", "listsize.big", "listsize.dat"):
        (src2 / optional).write_bytes(b"OPT")
    monkeypatch.setattr(geo, "_ENGINE_SOURCES", (src1, src2))

    engine_dir = tmp_path / "run"
    engine_dir.mkdir()
    # 模拟上一次被截断的 0 字节残件：必须被识别为不可用并重新原子复制
    (engine_dir / "startup").write_bytes(b"")

    geo._ensure_engine_files(engine_dir)

    assert (engine_dir / "startup").read_bytes() == b"STARTUP-BYTES"
    assert (engine_dir / "graphics").read_bytes() == b"GRAPHICS-BYTES"
    assert (engine_dir / "graphics.aux").read_bytes() == b"OPT"
    # 原子写不应遗留临时文件
    assert not list(engine_dir.glob("*.tmp"))


def test_ensure_engine_files_raises_with_missing_details(tmp_path, monkeypatch) -> None:
    empty_src = tmp_path / "empty"
    empty_src.mkdir()
    monkeypatch.setattr(geo, "_ENGINE_SOURCES", (empty_src,))
    with pytest.raises(RuntimeError) as exc_info:
        geo._ensure_engine_files(tmp_path / "run")
    msg = str(exc_info.value)
    assert "ATP 引擎必需文件缺失" in msg
    assert "startup" in msg and "graphics" in msg


def test_atomic_copy_file_retries_on_transient_oserror(tmp_path, monkeypatch) -> None:
    src = tmp_path / "startup"
    src.write_bytes(b"DATA")
    dst = tmp_path / "out" / "startup"
    real_replace = os.replace
    calls = {"n": 0}

    def flaky_replace(a, b):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError(errno.EIO, "simulated replace failure")
        return real_replace(a, b)

    monkeypatch.setattr(geo.os, "replace", flaky_replace)
    geo.atomic_copy_file(src, dst, attempts=3)
    assert calls["n"] >= 2
    assert dst.read_bytes() == b"DATA"
    # 失败重试后不留下临时文件
    assert not list(dst.parent.glob("*.tmp"))


def test_ensure_engine_source_files_repairs_data_root(tmp_path, monkeypatch) -> None:
    static = tmp_path / "static"
    data_root = tmp_path / "data"
    static.mkdir()
    data_root.mkdir()
    for name in geo._ENGINE_FILES:
        (static / name).write_bytes(f"{name}-content".encode())
    # data_root 里留一个 0 字节残件，其余缺失
    (data_root / "startup").write_bytes(b"")
    monkeypatch.setattr(geo, "_ENGINE_SOURCES", (static, data_root))

    result = geo.ensure_engine_source_files()
    assert "startup" in result["repaired"]
    assert "graphics" in result["repaired"]
    assert result["missing"] == []
    assert (data_root / "startup").read_bytes() == b"startup-content"
    assert (data_root / "graphics").read_bytes() == b"graphics-content"

    again = geo.ensure_engine_source_files()
    assert again["repaired"] == []


def test_ensure_engine_source_files_reports_missing(tmp_path, monkeypatch) -> None:
    empty = tmp_path / "none"
    empty.mkdir()
    monkeypatch.setattr(geo, "_ENGINE_SOURCES", (empty, empty))
    result = geo.ensure_engine_source_files()
    assert "startup" in result["missing"]
    assert "graphics" in result["missing"]


def test_ensure_shared_wine_links_locked_and_preserves_valid_links(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("ATP_SHARED_LINK_LOCK_FILE", str(tmp_path / "links.lock"))
    atp_root = tmp_path / "atp-root"
    atp_root.mkdir()
    wine_prefix = tmp_path / "wine"

    geo.ensure_shared_wine_links(atp_root=atp_root, wine_prefix=wine_prefix)
    d_drive = wine_prefix / "dosdevices" / "d:"
    nested = atp_root / "ATP"
    assert d_drive.is_symlink() and d_drive.resolve() == atp_root.resolve()
    assert nested.is_symlink() and nested.resolve() == atp_root.resolve()

    d_drive_ino = d_drive.lstat().st_ino
    nested_ino = nested.lstat().st_ino
    for _ in range(3):
        geo.ensure_shared_wine_links(atp_root=atp_root, wine_prefix=wine_prefix)
    # 有效链接不被重建（inode 不变）
    assert d_drive.lstat().st_ino == d_drive_ino
    assert nested.lstat().st_ino == nested_ino

    # 断链 / 错指必须修复
    other = tmp_path / "other"
    other.mkdir()
    nested.unlink()
    nested.symlink_to(other)
    geo.ensure_shared_wine_links(atp_root=atp_root, wine_prefix=wine_prefix)
    assert nested.resolve() == atp_root.resolve()

    # 并发初始化不报错且最终链接有效
    barrier = threading.Barrier(6)

    def worker():
        barrier.wait()
        geo.ensure_shared_wine_links(atp_root=atp_root, wine_prefix=wine_prefix)

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(worker) for _ in range(6)]
        for fut in futs:
            fut.result()
    assert d_drive.resolve() == atp_root.resolve()
    assert nested.resolve() == atp_root.resolve()


def test_engine_execution_slot_caps_concurrency(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("ATP_ENGINE_SLOTS_DIR", str(tmp_path / "slots"))
    monkeypatch.setenv("ATP_ENGINE_MAX_CONCURRENCY", "2")
    monkeypatch.setenv("ATP_ENGINE_SLOT_WAIT_TIMEOUT", "10")

    lock = threading.Lock()
    active = {"now": 0, "peak": 0}

    def run_one(idx: int) -> int:
        with engine_execution_slot(label=f"test-{idx}"):
            with lock:
                active["now"] += 1
                active["peak"] = max(active["peak"], active["now"])
            time.sleep(0.15)
            with lock:
                active["now"] -= 1
        return idx

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        results = sorted(pool.map(run_one, range(6)))
    assert results == list(range(6))
    assert active["peak"] <= 2
    assert active["peak"] == 2


def test_engine_execution_slot_unlimited_when_zero(monkeypatch) -> None:
    monkeypatch.setenv("ATP_ENGINE_MAX_CONCURRENCY", "0")
    # 不创建槽位目录也不应阻塞
    with engine_execution_slot(label="unlimited"):
        pass


def test_transient_db_error_detection_and_retry() -> None:
    pg_closed = OperationalError(
        "SELECT 1", {}, Exception("server closed the connection unexpectedly")
    )
    pg_sync = OperationalError(
        "SELECT 1", {}, Exception('insufficient data in "D" message: lost synchronization with server')
    )
    other = OperationalError("SELECT 1", {}, Exception("duplicate key value violates unique constraint"))
    assert is_transient_db_error(pg_closed)
    assert is_transient_db_error(pg_sync)
    assert not is_transient_db_error(other)
    assert not is_transient_db_error(ValueError("not db"))

    attempts = {"n": 0}
    retried = {"n": 0}

    def flaky():
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise pg_closed
        return "ok"

    assert retry_on_db_error(
        flaky,
        attempts=4,
        base_delay=0.0,
        label="test",
        on_retry=lambda _exc: retried.__setitem__("n", retried["n"] + 1),
    ) == "ok"
    assert attempts["n"] == 3
    assert retried["n"] == 2

    bad_attempts = {"n": 0}

    def bad():
        bad_attempts["n"] += 1
        raise other

    with pytest.raises(OperationalError):
        retry_on_db_error(bad, attempts=4, base_delay=0.0, label="bad")
    assert bad_attempts["n"] == 1
