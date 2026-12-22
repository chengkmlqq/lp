"""风电场计算 —— 业务编排层（批次校验 + Wine 调度 + 解析落库 + 导出）。

输入只来自 LP-33 已完成的「风电场数据准备」批次：从对象存储取回 file_1~4 + P0.abc，
落到独立工作目录后用受管 exe 在 Wine 中执行，解析 GBK 的 file_out.txt 并落库。
核心程序视为黑盒，本模块不改动其代码与算法。
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import signal
import threading
import time
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable
from uuid import uuid4

from fastapi import HTTPException, status as http_status
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..models.base import utcnow
from ..models.wind_data_prep import WindDataPrepBatch, WindDataPrepTurbine
from ..models.wind_farm_calc import WindFarmCalcJob, WindFarmCalcResult
from ..models.worker_registry import WorkerRegistry
from ..schemas.wind_farm_calc import (
    WindFarmCalcCancelResponse,
    WindFarmCalcCreateResponse,
    WindFarmCalcEngineInfo,
    WindFarmCalcJobDetail,
    WindFarmCalcJobListResponse,
    WindFarmCalcJobSummary,
    WindFarmCalcLogResponse,
    WindFarmCalcPrepBatchOption,
    WindFarmCalcPrepBatchOptions,
    WindFarmCalcResultListResponse,
    WindFarmCalcResultRow,
)
from ..services import minio_storage
from ..services import wind_farm_calc as calc
from ..services import wind_lightning_density as density_algo
from ..services.audit_service import compose_audit_detail, write_audit_log

WIND_FARM_CALC_TOPIC = "admin.wind-farm-calc"
TASK_NAME = "app.tasks.wind_farm_calc_tasks.run_wind_farm_calc"
API_PREFIX = "/api/v1/wind-farm-calc"
WORK_SUBDIR = "wind-farm-calc"

# LP-33 批次中五个产物字段（与 wind_data_prep_service.FILE_KEY_FIELDS 同口径）
PREP_FILE_FIELDS = {
    "file_1.txt": "file1_key",
    "file_2.txt": "file2_key",
    "file_3.txt": "file3_key",
    "file_4.txt": "file4_key",
    "P0.abc": "p0abc_key",
}

_ACTIVE_STATUSES = ("pending", "processing")

# 进度阶段的日志文案（与 report(percent, stage) 的 stage 对应）
_STAGE_LABELS = {
    "fetching": "取数",
    "preflight": "预检",
    "running": "核心计算",
    "parsing": "解析结果",
    "saving": "保存结果",
    "done": "完成",
    "cancelled": "已取消",
    "failed": "失败",
}

# Celery 终态：worker 不会再执行该任务，DB 若仍停在 processing/pending 即为僵尸。
_CELERY_TERMINAL_STATES = frozenset({"SUCCESS", "FAILURE", "REVOKED", "EXPIRED", "IGNORED"})


def _settings():
    return get_settings()


# ---------------------------------------------------------------------------
# 引擎解析与信息
# ---------------------------------------------------------------------------
def resolve_engine(raw_path: str | None = None) -> str | None:
    """与 atp_asset_service._resolve_configured_wine_executable 同款路径白名单校验。"""
    configured = (raw_path if raw_path is not None else _settings().wind_farm_calc_executable).strip()
    if not configured:
        return None
    allowed_root = Path(_settings().wine_allowed_root).expanduser().resolve(strict=False)
    candidate = Path(configured).expanduser()
    if not candidate.is_absolute():
        candidate = (allowed_root / candidate).resolve(strict=False)
    else:
        candidate = candidate.resolve(strict=False)
    if candidate != allowed_root and allowed_root not in candidate.parents:
        return None
    if not candidate.exists() or not candidate.is_file():
        return None
    return str(candidate)


def _md5_of(path: Path) -> str:
    digest = hashlib.md5()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _configured_wine_command() -> str:
    """配置里的 wine 命令名；只做展示，不代表当前容器里存在该二进制。"""
    return (_settings().wine_binary_path or "").strip() or "wine"


def wine_binary_command() -> str:
    """在**执行容器**里解析 wine 的可执行路径（API 容器不装 wine，勿在接口层调用）。"""
    return shutil.which(_configured_wine_command()) or _configured_wine_command()


# ---------------------------------------------------------------------------
# 执行 worker 侧的 Wine 探测（LP-69）
#
# 背景：API 镜像不装 wine，只有 fquiz-worker（wine-base）有。此前 /engine 在 API 容器里
# `shutil.which("wine")`，必然得到 FileNotFoundError，前端就出现「引擎已就绪 + 红色错误」。
# 现在改为：API 只检查共享卷里的 exe；Wine 由队列 wind_farm_calc 的 worker 内探测，
# 结果写入 Redis 缓存（60s 新鲜期 / 1h 保留最近一次），/engine 只读缓存。
# ---------------------------------------------------------------------------
WINE_PROBE_TASK_NAME = "app.tasks.wind_farm_calc_tasks.probe_wine_engine"
WINE_PROBE_CACHE_KEY = "lp:wind_farm_calc:wine_probe:v1"
WINE_PROBE_TTL_SECONDS = 3600
WINE_PROBE_FRESH_SECONDS = 60
WINE_PROBE_WAIT_SECONDS = 6.0
WINE_PROBE_LOCK_SECONDS = 60

_probe_client: Any | None = None
_probe_client_broken = False


def _probe_cache_client() -> Any | None:
    """Redis 客户端（复用 broker 连接的库）；不可用时静默降级为「无缓存」。"""
    global _probe_client, _probe_client_broken
    if _probe_client is not None:
        return _probe_client
    if _probe_client_broken:
        return None
    try:
        import redis as redis_lib

        client = redis_lib.from_url(
            _settings().resolved_celery_broker_url,
            socket_timeout=0.5,
            socket_connect_timeout=0.5,
            max_connections=8,
            decode_responses=True,
        )
    except Exception:  # noqa: BLE001 - 非 Redis broker / 缺依赖时降级
        _probe_client_broken = True
        return None
    _probe_client = client
    return client


def write_wine_probe_cache(payload: dict[str, Any]) -> None:
    """worker 内探测完成后回写缓存。"""
    client = _probe_cache_client()
    if client is None:
        return
    try:
        client.setex(
            WINE_PROBE_CACHE_KEY,
            WINE_PROBE_TTL_SECONDS,
            json.dumps(payload, ensure_ascii=False),
        )
    except Exception:  # noqa: BLE001 - 缓存写失败不影响探测结果返回
        pass


def read_wine_probe_cache() -> dict[str, Any] | None:
    client = _probe_cache_client()
    if client is None:
        return None
    try:
        raw = client.get(WINE_PROBE_CACHE_KEY)
    except Exception:  # noqa: BLE001
        return None
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _probe_checked_at(payload: dict[str, Any] | None) -> datetime | None:
    if not payload:
        return None
    raw = payload.get("checked_at")
    try:
        return datetime.fromtimestamp(float(raw)).astimezone() if raw is not None else None
    except (TypeError, ValueError, OSError):
        return None


def _probe_is_fresh(payload: dict[str, Any] | None) -> bool:
    checked = _probe_checked_at(payload)
    if checked is None:
        return False
    age = (datetime.now().astimezone() - checked).total_seconds()
    return 0 <= age <= WINE_PROBE_FRESH_SECONDS


def _dispatch_wine_probe() -> bool:
    """派发一次 worker 侧探测；用 Redis 锁保证同一时刻只有一个探测任务在排队/执行。"""
    client = _probe_cache_client()
    acquired = True
    if client is not None:
        try:
            acquired = bool(
                client.set(
                    f"{WINE_PROBE_CACHE_KEY}:lock",
                    "1",
                    nx=True,
                    ex=WINE_PROBE_LOCK_SECONDS,
                )
            )
        except Exception:  # noqa: BLE001 - 锁不可用时仍允许派发，重复探测无副作用
            acquired = True
    if not acquired:
        return False
    try:
        from ..core.celery_app import celery_app as _celery_app

        _celery_app.send_task(
            WINE_PROBE_TASK_NAME,
            queue=_settings().wind_farm_calc_queue or "wind_farm_calc",
        )
        return True
    except Exception:  # noqa: BLE001 - broker 不可用时不阻塞接口
        return False


def _wait_for_wine_probe(deadline: float) -> dict[str, Any] | None:
    """首次打开弹窗时短暂等待 worker 回写（worker 忙则超时，交由前端显示探测中）。"""
    while time.monotonic() < deadline:
        payload = read_wine_probe_cache()
        if payload is not None:
            return payload
        time.sleep(0.2)
    return read_wine_probe_cache()


def _online_wind_workers(db: Session | None) -> tuple[str | None, bool]:
    """返回（订阅 wind_farm_calc 队列的在线 worker, 是否存在队列信息未知的在线 worker）。

    旧版本注册表行的 ``queues_csv`` 可能为空（Celery 5.6 下队列提取失败的历史数据），
    这类行无法判断是否订阅了目标队列，交由 :func:`_celery_worker_for_queue` 用控制消息确认。
    """
    if db is None:
        return None, False
    threshold = utcnow() - timedelta(seconds=max(30, int(_settings().worker_registry_ttl_seconds)))
    queue_name = _settings().wind_farm_calc_queue or "wind_farm_calc"
    rows = (
        db.execute(
            select(WorkerRegistry)
            .where(
                WorkerRegistry.status == "online",
                WorkerRegistry.last_seen_at >= threshold,
            )
            .order_by(WorkerRegistry.last_seen_at.desc())
        )
        .scalars()
        .all()
    )
    queues_unknown = False
    for row in rows:
        raw = (row.queues_csv or "").strip()
        if not raw:
            queues_unknown = True
            continue
        queues = {item.strip() for item in raw.split(",") if item.strip()}
        if queue_name in queues:
            return row.worker_name, queues_unknown
    return None, queues_unknown


def _celery_worker_for_queue(queue_name: str) -> str | None:
    """向 broker 的 worker 广播控制消息，按 active_queues 确认谁订阅了目标队列。"""
    try:
        from ..core.celery_app import celery_app as _celery_app

        replies = _celery_app.control.inspect(timeout=1.0).active_queues() or {}
    except Exception:  # noqa: BLE001 - 控制消息不可用时退回注册表结论
        return None
    for worker_name, queues in replies.items():
        names = {
            str(item.get("name", "")).strip()
            for item in (queues or [])
            if isinstance(item, dict)
        }
        if queue_name in names:
            return str(worker_name)
    return None


def celery_task_state(task_id: str | None) -> str | None:
    """读取 Celery 任务状态；无 task_id 或结果后端不可用时返回 None。

    独立成函数以便单测注入 REVOKED / 未知 id 等场景，也避免查询、取消、删除路径
    直接耦合 celery_app。
    """
    if not task_id:
        return None
    try:
        from ..core.celery_app import celery_app as _celery_app

        raw = _celery_app.AsyncResult(task_id).state
    except Exception:  # noqa: BLE001 - 结果后端不可用不应阻塞查询/取消/删除
        return None
    return str(raw).upper() if raw else None


def wind_worker_online(db: Session | None) -> bool:
    """是否有在线且订阅 wind_farm_calc 队列的 worker。

    注册表心跳可能有滞后或根本没记录队列，注册表查不到时一律用 Celery 控制消息兜底，
    避免把仍在运行的任务误判为「worker 离线」而直接写成已取消。
    """
    worker_name, _ = _online_wind_workers(db)
    if worker_name is None:
        worker_name = _celery_worker_for_queue(_settings().wind_farm_calc_queue or "wind_farm_calc")
    return worker_name is not None


def _finalize_terminal_job(
    db: Session, job: WindFarmCalcJob, *, status: str, error_message: str
) -> None:
    """API 兜底把僵尸任务写成终态：worker 已不在，不会再有人轮询取消标志回写。"""
    job.status = status
    job.stage = "cancelled" if status == "cancelled" else "failed"
    job.error_message = error_message[:3000]
    now = utcnow()
    job.finished_at = now
    if job.started_at:
        # SQLite 测试库会把 DateTime(timezone=True) 读成 naive，统一到同一时区再相减。
        started = job.started_at
        if started.tzinfo is None:
            started = started.replace(tzinfo=now.tzinfo)
        job.duration_seconds = round(max(0.0, (now - started).total_seconds()), 3)
    job.update_date = now
    db.commit()


def _task_is_stalled(db: Session, job: WindFarmCalcJob) -> bool:
    """任务是否已无真实执行者：无 task_id / Celery 终态 / 执行 worker 离线。

    软撤销 terminate=False 只能阻止尚未开始的任务；运行中的任务靠 worker 轮询
    cancel_requested 自行收尾。若 worker/任务已不存在，则需要由 API 直接写终态。
    """
    if not job.task_id:
        return True
    if not wind_worker_online(db):
        return True
    return celery_task_state(job.task_id) in _CELERY_TERMINAL_STATES


def reconcile_stale_jobs(db: Session, jobs: list[WindFarmCalcJob]) -> int:
    """对比 Celery 与 DB：Celery 已终止但 DB 仍 pending/processing 的自动纠正。

    仅在状态明确为终态时才纠正，避免结果后端短暂抖动把正在跑的任务误判为失败。
    """
    changed = 0
    for job in jobs:
        if job.status not in _ACTIVE_STATUSES:
            continue
        state = celery_task_state(job.task_id)
        if state not in _CELERY_TERMINAL_STATES:
            continue
        if state == "REVOKED":
            _finalize_terminal_job(
                db, job, status="cancelled",
                error_message="任务已撤销（Celery REVOKED），状态已自动同步",
            )
        elif state == "SUCCESS":
            _finalize_terminal_job(
                db, job, status="failed",
                error_message="任务已完成但结果未落库（Celery SUCCESS），请重新提交",
            )
        else:
            _finalize_terminal_job(
                db, job, status="failed",
                error_message=f"任务已结束（Celery {state}）但状态未回写，已自动同步",
            )
        changed += 1
    return changed


def get_engine_info(db: Session | None = None) -> WindFarmCalcEngineInfo:
    """引擎信息 = 共享卷 exe（API 检查） + 执行 worker 的 Wine（worker 探测缓存）。"""
    configured = _settings().wind_farm_calc_executable or ""
    resolved = resolve_engine(configured)
    info = WindFarmCalcEngineInfo(
        configured=configured,
        resolved=resolved,
        wine_binary=_configured_wine_command(),
    )
    if resolved:
        path = Path(resolved)
        stat = path.stat()
        info.engine_exists = True
        info.size = int(stat.st_size)
        info.modified_at = datetime.fromtimestamp(stat.st_mtime).astimezone()
        info.md5 = _md5_of(path)
    else:
        info.message = "引擎未部署：请将 FengLiFangLei-10.exe 放到 wine_allowed_root/wind_farm/ 下"

    payload = read_wine_probe_cache()
    fresh = _probe_is_fresh(payload)
    queue_name = _settings().wind_farm_calc_queue or "wind_farm_calc"
    worker_name, queues_unknown = _online_wind_workers(db)
    if worker_name is None and queues_unknown:
        # 注册表里有在线 worker 但没记录队列（旧行）：用 Celery 控制消息确认，避免误报离线
        worker_name = _celery_worker_for_queue(queue_name)
    # 60s 内有 worker 回写的探测结果，说明执行 worker 是活的（注册表心跳可能滞后）
    info.worker_online = worker_name is not None or fresh

    if info.worker_online:
        if payload is None:
            # 只有本次真的提交了新探测才等待；已有探测在排队（锁未拿到）时直接返回「探测中」，
            # 避免 worker 忙时每个轮询请求都被拖住 6 秒。
            if _dispatch_wine_probe():
                payload = _wait_for_wine_probe(time.monotonic() + WINE_PROBE_WAIT_SECONDS)
            info.worker_probe_pending = payload is None
        elif not fresh:
            # 有旧结果时后台刷新，先把最近一次结果给前端，避免预检卡住
            _dispatch_wine_probe()
            info.worker_probe_pending = True

    # worker 离线时也展示最近一次探测结果（若有），便于排查；是否为最新由 worker_online 表示
    if payload is not None:
        info.worker_wine_available = bool(payload.get("available"))
        info.worker_wine_version = payload.get("version")
        info.worker_wine_error = payload.get("error")
        info.worker_wine_binary = payload.get("binary")
        info.worker_checked_at = _probe_checked_at(payload)
        info.worker_name = payload.get("worker") or worker_name
    else:
        info.worker_name = worker_name

    if not info.engine_exists:
        pass
    elif not info.worker_online:
        info.message = "引擎文件已就绪，但执行 worker 离线：Wine 由 wind_farm_calc 队列的执行 worker 提供"
    elif info.worker_wine_available:
        info.message = "引擎文件与执行 worker 的 Wine 均已就绪"
    elif info.worker_probe_pending:
        info.message = "引擎文件已就绪，正在探测执行 worker 的 Wine 版本"
    else:
        info.message = "引擎文件已就绪，但执行 worker 的 Wine 不可用"
    return info



# ---------------------------------------------------------------------------
# 工作目录
# ---------------------------------------------------------------------------
def _workdir(job_id: str) -> Path:
    """工作目录固定在 wine_allowed_root/wind-farm-calc/{job_id}/，且必须在白名单内。"""
    allowed_root = Path(_settings().wine_allowed_root).expanduser().resolve(strict=False)
    candidate = (allowed_root / WORK_SUBDIR / job_id).resolve(strict=False)
    if candidate != allowed_root and allowed_root not in candidate.parents:
        raise calc.WindFarmCalcError("计算工作目录越出 wine_allowed_root，拒绝执行")
    return candidate


def cleanup_workdir(job_id: str) -> None:
    try:
        shutil.rmtree(_workdir(job_id), ignore_errors=True)
    except Exception:  # noqa: BLE001 - 清理失败不影响主流程
        pass


# ---------------------------------------------------------------------------
# 查询 / 序列化
# ---------------------------------------------------------------------------
def _get_job_or_404(db: Session, job_id: str) -> WindFarmCalcJob:
    job = db.execute(
        select(WindFarmCalcJob).where(
            WindFarmCalcJob.id == job_id,
            WindFarmCalcJob.is_deleted.is_(False),
        )
    ).scalar_one_or_none()
    if not job:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="风电场计算任务不存在")
    return job


def _files_ready(batch: WindDataPrepBatch) -> int:
    return sum(1 for key in PREP_FILE_FIELDS.values() if getattr(batch, key, None))


def _summary(job: WindFarmCalcJob) -> WindFarmCalcJobSummary:
    return WindFarmCalcJobSummary(
        id=job.id,
        name=job.name or "",
        prep_batch_id=job.prep_batch_id,
        status=job.status,
        stage=job.stage,
        progress=job.progress,
        task_id=job.task_id,
        error_message=job.error_message,
        cancel_requested=bool(job.cancel_requested),
        started_at=job.started_at,
        finished_at=job.finished_at,
        duration_seconds=job.duration_seconds,
        turbine_count=job.turbine_count,
        risk_I_count=job.risk_I_count,
        risk_II_count=job.risk_II_count,
        risk_III_count=job.risk_III_count,
        risk_IV_count=job.risk_IV_count,
        shutdown_count=job.shutdown_count,
        circuit_shutdown_count=job.circuit_shutdown_count,
        farm_shutdown_count=job.farm_shutdown_count,
        risk_mismatch_count=job.risk_mismatch_count,
        create_user=job.create_user,
        create_date=job.create_date,
    )


def list_jobs(
    db: Session,
    *,
    keyword: str | None = None,
    status_filter: str | None = None,
    prep_batch_id: str | None = None,
    date_from: datetime | None = None,
    date_to: datetime | None = None,
    limit: int = 20,
    offset: int = 0,
) -> WindFarmCalcJobListResponse:
    # 列表是前端 4s 轮询入口：先纠正僵尸任务再统计，避免「计算中」永不结束、也删不掉。
    active_rows = (
        db.execute(
            select(WindFarmCalcJob).where(
                WindFarmCalcJob.is_deleted.is_(False),
                WindFarmCalcJob.status.in_(_ACTIVE_STATUSES),
            )
        )
        .scalars()
        .all()
    )
    reconcile_stale_jobs(db, list(active_rows))

    filters: list[Any] = [WindFarmCalcJob.is_deleted.is_(False)]
    if keyword:
        pattern = f"%{keyword.strip()}%"
        filters.append(
            or_(WindFarmCalcJob.name.ilike(pattern), WindFarmCalcJob.id.ilike(pattern))
        )
    if status_filter:
        filters.append(WindFarmCalcJob.status == status_filter)
    if prep_batch_id:
        filters.append(WindFarmCalcJob.prep_batch_id == prep_batch_id)
    if date_from:
        filters.append(WindFarmCalcJob.create_date >= date_from)
    if date_to:
        filters.append(WindFarmCalcJob.create_date <= date_to)
    total = db.execute(
        select(func.count()).select_from(WindFarmCalcJob).where(*filters)
    ).scalar() or 0
    rows = (
        db.execute(
            select(WindFarmCalcJob)
            .where(*filters)
            .order_by(WindFarmCalcJob.create_date.desc(), WindFarmCalcJob.id.desc())
            .limit(limit)
            .offset(offset)
        )
        .scalars()
        .all()
    )
    return WindFarmCalcJobListResponse(total=int(total), items=[_summary(row) for row in rows])


def get_job_detail(db: Session, job_id: str) -> WindFarmCalcJobDetail:
    job = _get_job_or_404(db, job_id)
    reconcile_stale_jobs(db, [job])
    return WindFarmCalcJobDetail(
        **_summary(job).model_dump(),
        engine_path=job.engine_path,
        engine_md5=job.engine_md5,
        stdout_object_key=job.stdout_object_key,
        output_object_key=job.output_object_key,
        has_map=bool(job.map_object_key),
        preflight_json=job.preflight_json,
        update_date=job.update_date,
    )


def get_map_bytes(db: Session, job_id: str) -> bytes:
    """风电场地图 PNG：已生成直接取；旧任务/生成失败的惰性补渲染一次。"""
    job = _get_job_or_404(db, job_id)
    reconcile_stale_jobs(db, [job])
    if job.status != "completed":
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT, detail="任务尚未完成，暂无风电场地图"
        )
    if job.map_object_key:
        return minio_storage.get_object(job.map_object_key)

    batch = db.execute(
        select(WindDataPrepBatch).where(WindDataPrepBatch.id == job.prep_batch_id)
    ).scalar_one_or_none()
    if not batch or not batch.lightning_file_key or not batch.turbine_file_key:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="风电场地图不存在")
    rows = (
        db.execute(
            select(WindFarmCalcResult)
            .where(WindFarmCalcResult.job_id == job.id)
            .order_by(WindFarmCalcResult.seq)
        )
        .scalars()
        .all()
    )
    if not rows:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="风电场地图不存在")
    try:
        _store_map_for_job(
            db, job, batch, [(row.lon, row.lat, row.risk_level) for row in rows]
        )
    except Exception as exc:  # noqa: BLE001 - 渲染失败转 500，不影响其它接口
        raise HTTPException(
            status_code=http_status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"风电场地图生成失败：{exc}",
        ) from exc
    if not job.map_object_key:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="风电场地图不存在")
    return minio_storage.get_object(job.map_object_key)


def list_prep_batch_options(db: Session) -> WindFarmCalcPrepBatchOptions:
    """只列出已完成的准备批次（五个文件齐全），新建页下拉用。"""
    rows = (
        db.execute(
            select(WindDataPrepBatch)
            .where(
                WindDataPrepBatch.is_deleted.is_(False),
                WindDataPrepBatch.status == "completed",
            )
            .order_by(WindDataPrepBatch.create_date.desc())
            .limit(200)
        )
        .scalars()
        .all()
    )
    items = [
        WindFarmCalcPrepBatchOption(
            id=row.id,
            name=row.name or "",
            wind_farm_name=row.wind_farm_name,
            turbine_count=row.turbine_count,
            grid_nx=row.grid_nx,
            grid_ny=row.grid_ny,
            risk_base_s=row.risk_base_s,
            files_ready=_files_ready(row),
            create_date=row.create_date,
        )
        for row in rows
        if _files_ready(row) == len(PREP_FILE_FIELDS)
    ]
    return WindFarmCalcPrepBatchOptions(items=items)


def list_results(
    db: Session,
    job_id: str,
    *,
    risk_level: int | None = None,
    suggestion_code: int | None = None,
    sort_by: str = "seq",
    order: str = "asc",
    limit: int = 50,
    offset: int = 0,
) -> WindFarmCalcResultListResponse:
    job = _get_job_or_404(db, job_id)
    filters: list[Any] = [WindFarmCalcResult.job_id == job.id]
    if risk_level is not None:
        filters.append(WindFarmCalcResult.risk_level == risk_level)
    if suggestion_code is not None:
        filters.append(WindFarmCalcResult.suggestion_code == suggestion_code)
    total = db.execute(
        select(func.count()).select_from(WindFarmCalcResult).where(*filters)
    ).scalar() or 0
    sort_column = {
        "seq": WindFarmCalcResult.seq,
        "value_v": WindFarmCalcResult.value_v,
        "risk_level": WindFarmCalcResult.risk_level,
        "turbine_no": WindFarmCalcResult.turbine_no,
    }.get(sort_by, WindFarmCalcResult.seq)
    order_clause = sort_column.desc() if order.lower() == "desc" else sort_column.asc()
    # LP-241：一次带出每台风机的塔高/叶片长度，3D 预览按台缩放无需再查数据准备接口。
    # 用 batch_id + seq 聚合子查询关联，避免 wind_data_prep_turbine 重复行放大结果。
    turbine_geometry = (
        select(
            WindDataPrepTurbine.seq.label("seq"),
            func.max(WindDataPrepTurbine.height).label("height"),
            func.max(WindDataPrepTurbine.blade).label("blade"),
        )
        .where(WindDataPrepTurbine.batch_id == job.prep_batch_id)
        .group_by(WindDataPrepTurbine.seq)
        .subquery()
    )
    rows = db.execute(
        select(
            WindFarmCalcResult,
            turbine_geometry.c.height,
            turbine_geometry.c.blade,
        )
        .outerjoin(turbine_geometry, turbine_geometry.c.seq == WindFarmCalcResult.seq)
        .where(*filters)
        .order_by(order_clause, WindFarmCalcResult.seq.asc())
        .limit(limit)
        .offset(offset)
    ).all()
    return WindFarmCalcResultListResponse(
        total=int(total),
        items=[
            WindFarmCalcResultRow(
                seq=row.seq,
                turbine_no=row.turbine_no,
                lon=row.lon,
                lat=row.lat,
                value_v=row.value_v,
                risk_level=row.risk_level,
                suggestion_code=row.suggestion_code,
                suggestion_text=row.suggestion_text,
                circuit_no=row.circuit_no,
                raw_line=row.raw_line,
                height=height,
                blade=blade,
            )
            for row, height, blade in rows
        ],
    )


def get_log_info(db: Session, job_id: str) -> WindFarmCalcLogResponse:
    job = _get_job_or_404(db, job_id)
    task_id = job.task_id
    return WindFarmCalcLogResponse(
        job_id=job.id,
        task_id=task_id,
        sse_url=f"/api/v1/admin/task-logs/{task_id}/sse" if task_id else None,
        raw_url=f"/api/v1/admin/task-logs/{task_id}/raw" if task_id else None,
    )


# ---------------------------------------------------------------------------
# 创建 / 取消 / 删除
# ---------------------------------------------------------------------------
def _revoke_task(task_id: str) -> None:
    """软撤销（terminate=False）：只阻止尚未开始的任务；运行中的任务由 worker 轮询取消标志收尾。

    不启用 terminate=True，避免误杀同 worker 上的其它任务。
    """
    try:
        from ..core.celery_app import celery_app as _celery_app

        _celery_app.control.revoke(task_id, terminate=False)
    except Exception:  # noqa: BLE001 - broker 不可用时仍有 cancel_requested 标志兜底
        pass


def _dispatch_task(job_id: str) -> str | None:
    from ..core.celery_app import celery_app as _celery_app

    try:
        task = _celery_app.send_task(
            TASK_NAME,
            kwargs={"job_id": job_id},
            queue=_settings().wind_farm_calc_queue or "wind_farm_calc",
        )
        return str(task.id)
    except Exception:  # noqa: BLE001 - broker 不可用时不阻塞接口
        return None


def _fetch_prep_files(batch: WindDataPrepBatch) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    for name, key_field in PREP_FILE_FIELDS.items():
        key = getattr(batch, key_field, None)
        if not key:
            raise calc.WindFarmCalcError(f"数据准备批次缺少 {name} 产物")
        files[name] = minio_storage.get_object(key)
    return files


def _render_map_png(
    *,
    lightning_content: bytes,
    lightning_filename: str,
    turbine_content: bytes,
    turbine_filename: str,
    grid_step_deg: float,
    risk_points: list[tuple[float, float, int]],
) -> bytes:
    """按 GB/T 40621 口径统计地闪密度并叠加风险点，返回 PNG 字节（纯计算，便于单测）。"""
    # 延迟导入避免模块初始化期的循环依赖；analyze_inputs 与密度统计模块共用同一套口径。
    from ..services.wind_lightning_density_service import analyze_inputs

    analysis = analyze_inputs(
        turbine_content=turbine_content,
        turbine_filename=turbine_filename,
        lightning_content=lightning_content,
        lightning_filename=lightning_filename,
        grid_step_deg=grid_step_deg,
        margin_deg=density_algo.DEFAULT_MARGIN_DEG,
        density_standard="gb2021",
    )
    return density_algo.render_risk_map_png(
        analysis.per_km2,
        lon_bins=analysis.lon_bins,
        lat_bins=analysis.lat_bins,
        risk_points=risk_points,
    )


def _store_map_for_job(
    db: Session,
    job: WindFarmCalcJob,
    batch: WindDataPrepBatch,
    risk_points: list[tuple[float, float, int]],
) -> bool:
    """渲染风电场地图 PNG 并挂到 job；源文件缺失时返回 False。"""
    if not batch.lightning_file_key or not batch.turbine_file_key:
        return False
    lightning_content = minio_storage.get_object(batch.lightning_file_key)
    turbine_content = minio_storage.get_object(batch.turbine_file_key)
    png = _render_map_png(
        lightning_content=lightning_content,
        lightning_filename=batch.lightning_file_name or "lightning.csv",
        turbine_content=turbine_content,
        turbine_filename=batch.turbine_file_name or "turbines.txt",
        grid_step_deg=batch.grid_step_deg or density_algo.DEFAULT_GRID_STEP_DEG,
        risk_points=risk_points,
    )
    map_key = f"wind-farm-calc/{job.id}/risk_map.png"
    minio_storage.put_object(map_key, png, content_type="image/png")
    job.map_object_key = map_key
    db.commit()
    return True


def create_job(
    db: Session,
    *,
    prep_batch_id: str,
    name: str = "",
    actor_user_id: str,
) -> WindFarmCalcCreateResponse:
    batch = db.execute(
        select(WindDataPrepBatch).where(
            WindDataPrepBatch.id == prep_batch_id,
            WindDataPrepBatch.is_deleted.is_(False),
        )
    ).scalar_one_or_none()
    if not batch:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="数据准备批次不存在")
    if batch.status != "completed" or _files_ready(batch) != len(PREP_FILE_FIELDS):
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="仅可选择已完成且五文件齐全的数据准备批次",
        )
    engine = resolve_engine()
    if not engine:
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="计算引擎未部署，请先检查引擎信息",
        )

    # 提交前预检：失败不建记录、不派发任务
    files = _fetch_prep_files(batch)
    report = calc.preflight(files)
    if not report.ok:
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail={"message": "输入文件预检未通过", "checks": report.checks, "errors": report.errors},
        )

    job_id = uuid4().hex
    job = WindFarmCalcJob(
        id=job_id,
        name=(name or "").strip() or batch.name or batch.wind_farm_name or job_id,
        prep_batch_id=batch.id,
        engine_path=engine,
        engine_md5=_md5_of(Path(engine)),
        status="pending",
        stage="fetching",
        progress=0,
        turbine_count=report.params.n if report.params else batch.turbine_count,
        preflight_json=report.as_dict(),
        create_user=actor_user_id,
        create_date=utcnow(),
        update_date=utcnow(),
    )
    db.add(job)
    db.commit()
    write_audit_log(
        db,
        action="wind_farm_calc.create",
        actor_user_id=actor_user_id,
        detail=compose_audit_detail(
            f"job_id={job.id}", f"name={job.name}", f"prep_batch_id={batch.id}"
        ),
    )
    db.commit()

    task_id = _dispatch_task(job.id)
    job.task_id = task_id
    job.status = "processing"
    job.started_at = utcnow()
    db.commit()
    return WindFarmCalcCreateResponse(job_id=job.id, task_id=task_id, status="processing")


def cancel_job(db: Session, job_id: str, *, actor_user_id: str) -> WindFarmCalcCancelResponse:
    job = _get_job_or_404(db, job_id)
    if job.status not in _ACTIVE_STATUSES:
        return WindFarmCalcCancelResponse(job_id=job.id, status=job.status)
    job.cancel_requested = True
    job.update_user = actor_user_id
    job.update_date = utcnow()
    db.commit()

    # 软撤销依赖 worker 轮询取消标志；worker/任务已不存在时没人回写，必须在此直接写终态。
    stalled = _task_is_stalled(db, job)
    if job.task_id:
        _revoke_task(job.task_id)
    if stalled:
        _finalize_terminal_job(
            db, job, status="cancelled",
            error_message="任务已停止（Celery 任务已终止或执行 worker 离线），已按取消处理",
        )
    write_audit_log(
        db,
        action="wind_farm_calc.cancel",
        actor_user_id=actor_user_id,
        detail=compose_audit_detail(f"job_id={job.id}", f"name={job.name}"),
    )
    db.commit()
    return WindFarmCalcCancelResponse(job_id=job.id, status=job.status)


def delete_job(db: Session, job_id: str, *, actor_user_id: str) -> None:
    job = _get_job_or_404(db, job_id)
    if job.status in _ACTIVE_STATUSES:
        # 已发取消且实际无执行者的僵尸任务：先纠正为 cancelled，再放行删除，避免死锁。
        if job.cancel_requested and _task_is_stalled(db, job):
            _finalize_terminal_job(
                db, job, status="cancelled",
                error_message="任务已停止，按已取消处理，允许删除",
            )
        else:
            raise HTTPException(
                status_code=http_status.HTTP_409_CONFLICT, detail="任务仍在运行，请先取消再删除"
            )
    job.is_deleted = True
    job.update_user = actor_user_id
    job.update_date = utcnow()
    db.commit()
    cleanup_workdir(job.id)
    write_audit_log(
        db,
        action="wind_farm_calc.delete",
        actor_user_id=actor_user_id,
        detail=compose_audit_detail(f"job_id={job.id}", f"name={job.name}"),
    )
    db.commit()


# ---------------------------------------------------------------------------
# 任务执行体
# ---------------------------------------------------------------------------
def mark_job_failed(db: Session, job_id: str, error_message: str, *, cancelled: bool = False) -> None:
    job = db.execute(select(WindFarmCalcJob).where(WindFarmCalcJob.id == job_id)).scalar_one_or_none()
    if not job:
        return
    job.status = "cancelled" if cancelled else "failed"
    job.stage = "failed"
    job.error_message = error_message[:3000]
    job.finished_at = utcnow()
    if job.started_at:
        delta = (utcnow() - job.started_at).total_seconds()
        job.duration_seconds = round(max(0.0, delta), 3)
    job.update_date = utcnow()
    db.commit()


def _tail_lines(path: Path, count: int = 30) -> str:
    try:
        with path.open("rb") as handle:
            lines = handle.read().decode("utf-8", errors="replace").splitlines()
        return "\n".join(lines[-count:])[-3000:]
    except OSError:
        return ""


def _kill_group(proc: Any, sig: int) -> None:
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


def _log_preflight(report: Any, log: Callable[[str], None]) -> None:
    """把 preflight 的检查项与错误逐项写入任务日志（仅记录，不影响判定）。"""
    for item in report.checks or []:
        if not item.get("passed"):
            tag = "错误"
        elif item.get("level") in {"warning", "info"}:
            tag = "警告"
        else:
            tag = "通过"
        log(f"[预检] [{tag}] {item.get('label', '')} — {item.get('message', '')}")
    for error in report.errors or []:
        log(f"[预检] [错误] {error}")


def run_job(
    db: Session,
    job_id: str,
    *,
    task_id: str,
    on_progress: Callable[[int, str], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Celery 任务体：取文件 → 预检 → Wine 执行 → GBK 解析 → 落库。

    超时与取消三层中的 exe 软/硬上限在此实现；Celery 软/硬上限在任务定义处实现。
    """
    import subprocess

    job = db.execute(select(WindFarmCalcJob).where(WindFarmCalcJob.id == job_id)).scalar_one_or_none()
    if not job:
        raise calc.WindFarmCalcError(f"计算任务不存在（job_id={job_id}）")

    job.status = "processing"
    job.stage = "fetching"
    job.progress = 0
    job.error_message = None
    job.started_at = utcnow()
    db.commit()

    def log(text: str) -> None:
        if on_log:
            on_log(text)

    # 进度与日志联动：阶段切换或每推进 10% 写一条，避免日志与页面进度条脱节。
    last_logged = [-1, ""]

    def report(percent: int, stage: str) -> None:
        job.progress = int(max(0, min(100, percent)))
        job.stage = stage
        db.commit()
        if on_progress:
            on_progress(job.progress, stage)
        if (
            stage != last_logged[1]
            or job.progress - last_logged[0] >= 10
            or job.progress >= 100
        ):
            last_logged[0] = job.progress
            last_logged[1] = stage
            log(f"[进度] {_STAGE_LABELS.get(stage, stage)} {job.progress}%")

    engine = resolve_engine(job.engine_path)
    if not engine:
        raise calc.WindFarmCalcError(f"计算引擎不存在或不在白名单内：{job.engine_path}")
    batch = db.execute(
        select(WindDataPrepBatch).where(WindDataPrepBatch.id == job.prep_batch_id)
    ).scalar_one_or_none()
    if not batch:
        raise calc.WindFarmCalcError("来源数据准备批次不存在")

    workdir = _workdir(job_id)
    if workdir.exists():
        shutil.rmtree(workdir, ignore_errors=True)
    workdir.mkdir(parents=True, exist_ok=True)

    files = _fetch_prep_files(batch)
    for name, content in files.items():
        (workdir / name).write_bytes(content)

    report(3, "preflight")
    checked = calc.preflight(files)
    job.preflight_json = checked.as_dict()
    db.commit()
    _log_preflight(checked, log)
    if not checked.ok:
        raise calc.WindFarmCalcError("预检失败：" + "；".join(checked.errors))
    params = checked.params
    assert params is not None

    # 逐风机元信息（编号/经纬度/回路）提前取出，供 stdout 过程日志与结果明细复用。
    prep_turbines = {
        row.seq: row
        for row in db.execute(
            select(WindDataPrepTurbine)
            .where(WindDataPrepTurbine.batch_id == batch.id)
            .order_by(WindDataPrepTurbine.seq.asc())
        ).scalars().all()
    }

    stdout_path = workdir / "stdout.log"
    output_path = workdir / "file_out.txt"
    env = {**os.environ}
    env.setdefault("WINEDLLOVERRIDES", "winemenubuilder.exe=d")
    env.setdefault("DISPLAY", "")
    wine_binary = wine_binary_command()
    command = [wine_binary, engine]
    log(f"启动计算：exe={engine}，工作目录={workdir}，N={params.n}，S={params.s}")

    state: dict[str, Any] = {
        "marks": 0,
        "lines": 0,
        "tail": deque(maxlen=25),
        "done": 0,
        "turbine_started": False,
        "turbine_started_at": 0.0,
    }
    state_lock = threading.Lock()
    total_marks = max(1, checked.grid_rows * calc.CURRENT_LEVELS)
    last_reported = -1

    def _log_turbine_start(seq: int) -> None:
        prep = prep_turbines.get(seq)
        label = f"编号 {prep.turbine_no}" if prep and prep.turbine_no else f"序号 {seq}"
        coord = f"，经度 {prep.lon:.6f}，纬度 {prep.lat:.6f}" if prep is not None else ""
        log(f"[风机 {seq}/{params.n}] 开始计算（{label}{coord}）")

    def _emit_turbine_progress(marks: int) -> None:
        """按 stdout 的 ``I = `` 标记推断逐风机进度并输出结构化日志。

        样本核对（50 台风机）：核心程序每台打印 150 个雷电流档位标记
        ``I = 1.000000`` … ``I = 150.000000``，总标记数 = N × CURRENT_LEVELS，
        因此每累计 CURRENT_LEVELS 个标记即完成一台风机。
        """
        if marks <= 0:
            return
        with state_lock:
            first = not state["turbine_started"]
            if first:
                state["turbine_started"] = True
                state["turbine_started_at"] = time.monotonic()
            prev_done = int(state["done"])
            done = min(params.n, marks // calc.CURRENT_LEVELS)
            if done > prev_done:
                state["done"] = done
        if first:
            _log_turbine_start(1)
        if done > prev_done:
            for seq in range(prev_done + 1, done + 1):
                elapsed = time.monotonic() - state["turbine_started_at"]
                log(
                    f"[风机 {seq}/{params.n}] 完成"
                    f"（雷电流档位扫描 {calc.CURRENT_LEVELS}/{calc.CURRENT_LEVELS}，"
                    f"耗时 {elapsed:.1f}s）"
                )
                state["turbine_started_at"] = time.monotonic()
            nxt = done + 1
            if nxt <= params.n:
                _log_turbine_start(nxt)

    def read_stdout(pipe: Any) -> None:
        try:
            with stdout_path.open("wb") as log_file:
                for raw_line in pipe:
                    log_file.write(raw_line)
                    line = raw_line.decode("utf-8", errors="replace").rstrip()
                    with state_lock:
                        state["lines"] += 1
                        state["marks"] += calc.count_progress_marks(line)
                        state["tail"].append(line)
                        marks = state["marks"]
                    _emit_turbine_progress(marks)
        except Exception:  # noqa: BLE001 - 读取线程异常由主流程的 returncode 判定
            pass

    proc = subprocess.Popen(
        command,
        cwd=str(workdir),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        start_new_session=True,  # 独立进程组：取消 / 超时时 killpg 收割 Wine 全家
    )
    reader = threading.Thread(target=read_stdout, args=(proc.stdout,), daemon=True)
    reader.start()

    settings = _settings()
    soft_timeout = int(settings.wind_farm_calc_exe_soft_timeout_seconds)
    hard_timeout = int(settings.wind_farm_calc_exe_hard_timeout_seconds)
    hard_timer = threading.Timer(hard_timeout, _kill_group, args=(proc, signal.SIGKILL))
    hard_timer.daemon = True
    hard_timer.start()
    started = time.monotonic()
    status_result: str | None = None

    try:
        report(5, "running")
        while proc.poll() is None:
            elapsed = time.monotonic() - started
            cancel_flag = db.execute(
                select(WindFarmCalcJob.cancel_requested).where(WindFarmCalcJob.id == job_id)
            ).scalar()
            if cancel_flag:
                log("收到取消请求，正在终止 Wine 进程组")
                _kill_group(proc, signal.SIGTERM)
                status_result = "cancelled"
                break
            if elapsed >= soft_timeout:
                log(f"exe 执行超过软上限 {soft_timeout}s，主动终止")
                _kill_group(proc, signal.SIGTERM)
                try:
                    proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    _kill_group(proc, signal.SIGKILL)
                raise calc.WindFarmCalcError(
                    f"计算超过 exe 软超时上限（{soft_timeout}s），已终止"
                )
            with state_lock:
                marks = state["marks"]
            percent = min(95, 5 + int(marks / total_marks * 90))
            if percent != last_reported:
                last_reported = percent
                report(percent, "running")
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                continue

        if status_result != "cancelled":
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                _kill_group(proc, signal.SIGKILL)
                proc.wait()
        reader.join(timeout=10)
        hard_timer.cancel()

        if status_result == "cancelled":
            job.status = "cancelled"
            job.stage = "cancelled"
            job.finished_at = utcnow()
            job.duration_seconds = round(max(0.0, time.monotonic() - started), 3)
            db.commit()
            log("计算已取消，Wine 进程组已终止")
            return {"status": "cancelled", "job_id": job_id}

        returncode = proc.returncode
        if returncode != 0:
            tail = "\n".join(list(state["tail"])[-20:])
            raise calc.WindFarmCalcError(
                f"核心程序退出码 {returncode}，stdout 尾部：\n{tail or '(空)'}"
            )
        if not output_path.is_file() or output_path.stat().st_size == 0:
            raise calc.WindFarmCalcError("核心程序未产出 file_out.txt 或文件为空")

        report(92, "parsing")
        parsed = calc.parse_file_out(
            output_path.read_bytes(), s=params.s, expected_n=params.n
        )
        stdout_key = f"wind-farm-calc/{job_id}/stdout.log"
        output_key = f"wind-farm-calc/{job_id}/file_out.txt"
        minio_storage.put_object(stdout_key, stdout_path.read_bytes(), content_type="text/plain")
        minio_storage.put_object(output_key, output_path.read_bytes(), content_type="text/plain")
        job.stdout_object_key = stdout_key
        job.output_object_key = output_key

        report(96, "saving")
        db.execute(WindFarmCalcResult.__table__.delete().where(WindFarmCalcResult.job_id == job.id))
        rows = []
        for row in parsed.rows:
            prep = prep_turbines.get(row.seq)
            turbine_no = prep.turbine_no if prep else None
            circuit_no = prep.circuit if prep else None
            rows.append(
                {
                    "id": uuid4().hex,
                    "job_id": job.id,
                    "seq": row.seq,
                    "turbine_no": turbine_no,
                    "lon": row.lon,
                    "lat": row.lat,
                    "value_v": row.value_v,
                    "risk_level": row.risk_level,
                    "suggestion_code": row.suggestion_code,
                    "suggestion_text": row.suggestion_text,
                    "circuit_no": circuit_no,
                    "raw_line": row.raw_line,
                }
            )
        if rows:
            db.execute(WindFarmCalcResult.__table__.insert(), rows)

        # 结果解析完成后逐台输出明细，与详情页结果表/导出列一致，便于用户核对。
        for idx, item in enumerate(rows, 1):
            level = calc.RISK_LABELS.get(item["risk_level"], str(item["risk_level"]))
            label = item["turbine_no"] or f"seq={item['seq']}"
            log(
                f"[结果 {idx}/{len(rows)}] 风机 {label}："
                f"V={item['value_v']:.6f}，风险={level}，建议={item['suggestion_text']}"
            )

        job.turbine_count = len(rows)
        job.risk_I_count = sum(1 for r in rows if r["risk_level"] == 1)
        job.risk_II_count = sum(1 for r in rows if r["risk_level"] == 2)
        job.risk_III_count = sum(1 for r in rows if r["risk_level"] == 3)
        job.risk_IV_count = sum(1 for r in rows if r["risk_level"] == 4)
        job.shutdown_count = sum(1 for r in rows if r["suggestion_code"] >= 2)
        job.circuit_shutdown_count = sum(1 for r in rows if r["suggestion_code"] == 3)
        job.farm_shutdown_count = sum(1 for r in rows if r["suggestion_code"] == 4)
        job.risk_mismatch_count = parsed.risk_mismatch_count

        # 静态风电场地图：GB/T 40621 密度底图 + 按风险等级着色的风机点。
        # 出图失败不影响核心计算结果，仅记录日志；旧任务可在首次访问 /map 时惰性补渲染。
        try:
            if _store_map_for_job(
                db, job, batch, [(r["lon"], r["lat"], r["risk_level"]) for r in rows]
            ):
                log("风电场地图静态 PNG 已生成")
            else:
                log("风电场地图未生成：数据准备批次缺少雷电或风机源文件")
        except Exception as exc:  # noqa: BLE001 - 地图是附加产物，不阻断任务完成
            log(f"风电场地图生成失败（不影响计算结果）：{exc}")

        job.status = "completed"
        job.error_message = None
        job.finished_at = utcnow()
        job.duration_seconds = round(max(0.0, time.monotonic() - started), 3)
        job.update_date = utcnow()
        report(100, "done")  # 内部 commit：所有字段一次落库，并同步写进度日志
        log(
            f"计算完成：{len(rows)} 台风机，风险 I/II/III/IV = "
            f"{job.risk_I_count}/{job.risk_II_count}/{job.risk_III_count}/{job.risk_IV_count}，"
            f"GBK 风险列对照不一致 {parsed.risk_mismatch_count} 行"
        )
        return {
            "status": "completed",
            "job_id": job.id,
            "turbine_count": len(rows),
            "risk_mismatch_count": parsed.risk_mismatch_count,
        }
    finally:
        hard_timer.cancel()
        if proc.poll() is None:
            _kill_group(proc, signal.SIGKILL)
            try:
                proc.wait(timeout=10)
            except Exception:  # noqa: BLE001 - 交给 orphan_reaper 兜底收割
                pass
        if proc.stdout:
            try:
                proc.stdout.close()
            except Exception:  # noqa: BLE001
                pass


# ---------------------------------------------------------------------------
# 导出
# ---------------------------------------------------------------------------
def export_results(db: Session, job_id: str) -> tuple[bytes, str, str]:
    job = _get_job_or_404(db, job_id)
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Font
    except ImportError as exc:  # pragma: no cover - 依赖已固定
        raise HTTPException(status_code=500, detail="服务端缺少 openpyxl，无法导出 Excel") from exc

    rows = (
        db.execute(
            select(WindFarmCalcResult)
            .where(WindFarmCalcResult.job_id == job.id)
            .order_by(WindFarmCalcResult.seq.asc())
        )
        .scalars()
        .all()
    )
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "风电场计算结果"
    headers = [
        "序号", "风机编号", "经度", "纬度", "计算值 V", "风险等级",
        "停运建议", "回路号", "GBK 原始行",
    ]
    sheet.append(headers)
    for cell in sheet[1]:
        cell.font = Font(bold=True)
        cell.alignment = Alignment(horizontal="center")
    for row in rows:
        sheet.append(
            [
                row.seq,
                row.turbine_no or "",
                row.lon,
                row.lat,
                row.value_v,
                calc.RISK_LABELS.get(row.risk_level, str(row.risk_level)),
                row.suggestion_text,
                row.circuit_no if row.circuit_no is not None else "",
                row.raw_line or "",
            ]
        )
    sheet.freeze_panes = "A2"
    sheet.column_dimensions["I"].width = 60
    buffer = io.BytesIO()
    workbook.save(buffer)
    return (
        buffer.getvalue(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        f"{(job.name or 'wind-farm-calc')}-results.xlsx",
    )
