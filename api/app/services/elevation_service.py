from __future__ import annotations

import asyncio
import json
import math
import os
import re
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any, Callable
from uuid import uuid4

from fastapi import HTTPException, UploadFile, status
from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session, selectinload

from ..core.config import get_settings
from ..core.database import SessionLocal
from ..models.base import utcnow
from ..models.elevation import ElevationApplyJob, ElevationApplyJobTower, ElevationFileRecord
from ..models.line import Line
from ..models.line_tower import LineTower
from ..models.user import User
from ..schemas.elevation import (
    ElevationApplyJobCreateRequest,
    ElevationApplyJobCreateResponse,
    ElevationApplyJobListResponse,
    ElevationApplyJobSummary,
    ElevationApplyJobTowerDetail,
    ElevationApplyJobTowerListResponse,
    ElevationFileRecordTaskStatusResponse,
    ElevationFileRecordTerrainTaskStatusResponse,
    ElevationFileRecordPreviewResponse,
    ElevationLinkedLineListResponse,
    ElevationLinkedLineSummary,
    ElevationPreviewCell,
    ElevationPreviewDiagnostics,
    ElevationPreviewPoint,
    ElevationTerrainLayerResponse,
)
from .backend_text_i18n import localize_backend_text
from .file_service import _build_driver_or_400, _require_mount, list_enabled_mounts
from .line_preparation_service import record_line_preparation_source
from .push_service import publish_topic
from .storage_driver import StorageDriverError, StorageInvalidPathError, StoragePathNotFoundError, join_virtual_path, normalize_virtual_path

ELEVATION_TOPIC = "admin.elevation"
POWER_LINES_TOPIC = "admin.power-lines"


def _log_task(task_id: str, text: str) -> None:
    try:
        from ..core.task_log_capture import TaskLogCapture
        buffer = TaskLogCapture.get(task_id)
        if buffer is not None:
            buffer.write(text)
    except Exception:
        pass
NEAREST_MATCH_MAX_DISTANCE_M = 2000.0
ELEVATION_FILE_EXT_FORMAT_MAP = {
    ".tif": "tif",
    ".tiff": "tif",
}
RASTER_FILE_FORMATS = {"tif"}
IMPORTABLE_ELEVATION_EXTENSIONS = set(ELEVATION_FILE_EXT_FORMAT_MAP.keys())
IMPORTABLE_ARCHIVE_EXTENSIONS: set[str] = {".zip"}
MAX_SAMPLE_COUNT_INT = 2_147_483_647
TERRAIN_SUPPORTED_DATASET_FORMATS = RASTER_FILE_FORMATS
IMPORT_JOB_STAGE_DIRNAME = ".imports"
GDEM_FILENAME_PATTERNS = [
    r"ASTGTMV003_[NS]\d{2}[EW]\d{3}_dem\.tiff?",  # GDEM V3
    r"ASTGTM2_[NS]\d{2}[EW]\d{3}_dem\.tiff?",      # GDEM V2
]
GDEM_DEFAULT_RESOLUTION_M = 30.0


@dataclass
class _OpenedRasterDataset:
    rasterio: Any
    dataset: Any
    temp_path: str
    # 缓存命中的文件不能删——只有临时下载的副本才在退出时清理
    delete_on_exit: bool = True

    def __enter__(self) -> "_OpenedRasterDataset":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        try:
            self.dataset.close()
        finally:
            if self.delete_on_exit:
                try:
                    Path(self.temp_path).unlink(missing_ok=True)
                except Exception:
                    pass
        return False


def _detect_gdem_dataset(filename: str) -> dict[str, Any] | None:
    """
    检测是否为GDEM数据集文件

    Args:
        filename: 文件名，如 ASTGTM2_N30E120_dem.tif

    Returns:
        GDEM信息字典，包含 source_type, tile_lat, tile_lon, resolution_m, bounds
        如果不是GDEM文件则返回None
    """
    import re

    for pattern in GDEM_FILENAME_PATTERNS:
        if re.match(pattern, filename, re.IGNORECASE):
            # 解析瓦片编号: ASTGTM2_N30E120_dem.tif -> lat=30, lon=120
            match = re.search(r"([NS])(\d{2})([EW])(\d{3})", filename)
            if match:
                lat_dir, lat_val, lon_dir, lon_val = match.groups()
                lat = int(lat_val) * (1 if lat_dir == "N" else -1)
                lon = int(lon_val) * (1 if lon_dir == "E" else -1)

                # 判断版本
                if "V003" in filename.upper() or "V3" in filename.upper():
                    source_type = "gdemv3"
                else:
                    source_type = "gdemv2"

                return {
                    "source_type": source_type,
                    "tile_lat": lat,
                    "tile_lon": lon,
                    "resolution_m": GDEM_DEFAULT_RESOLUTION_M,
                    "bounds": {
                        "west": float(lon),
                        "east": float(lon + 1),
                        "south": float(lat),
                        "north": float(lat + 1),
                    },
                }
    return None


def serialize_job(
    item: ElevationApplyJob,
    *,
    create_user_name: str | None = None,
) -> ElevationApplyJobSummary:
    line = item.line
    file_record = item.file_record
    return ElevationApplyJobSummary(
        id=item.id,
        line_id=item.line_id,
        line_code=line.code if line else None,
        line_name=line.name if line else None,
        file_record_id=item.file_record_id,
        file_record_name=file_record.file_name if file_record else None,
        mode=item.mode,  # type: ignore[arg-type]
        status=item.status,  # type: ignore[arg-type]
        task_id=item.task_id,
        total_tower_count=item.total_tower_count,
        updated_tower_count=item.updated_tower_count,
        skipped_tower_count=item.skipped_tower_count,
        missing_geo_count=item.missing_geo_count,
        unmatched_count=item.unmatched_count,
        error_message=item.error_message,
        started_at=item.started_at,
        finished_at=item.finished_at,
        create_date=item.create_date,
        create_user=item.create_user,
        create_user_name=create_user_name,
        update_date=item.update_date,
        update_user=item.update_user,
    )


def get_file_record_by_id(db: Session, record_id: str) -> ElevationFileRecord | None:
    return db.execute(
        select(ElevationFileRecord).where(ElevationFileRecord.id == record_id)
    ).scalar_one_or_none()


def _supports_file_record_terrain_build(record: ElevationFileRecord) -> bool:
    return _resolve_file_record_format(record) in TERRAIN_SUPPORTED_DATASET_FORMATS


def _default_terrain_status_for_format(file_format: str) -> str:
    return "pending" if file_format in TERRAIN_SUPPORTED_DATASET_FORMATS else "not_supported"


def _resolve_file_record_terrain_dir(record_id: str) -> str:
    return f"/elevation/terrain/records/{record_id[:2]}/{record_id[2:4]}/{record_id}"


def _resolve_file_record_terrain_layer_path(record_id: str) -> str:
    return join_virtual_path(_resolve_file_record_terrain_dir(record_id), "layer.json")


def _map_dataset_task_status(raw: str | None) -> str:
    """归一化高程文件异步任务状态为对外响应枚举。

    DB 内部状态（analysis_status / terrain_status）取值较杂：
    not_started / pending / queued / running / completed / ready /
    failed / not_supported，统一映射为对外 schema 的
    queued / running / success / failed / unknown / not_found。
    """
    if not raw:
        return "not_found"
    r = raw.lower()
    if r in ("queued", "pending", "not_started"):
        return "queued"
    if r == "running":
        return "running"
    if r in ("completed", "ready", "success"):
        return "success"
    if r == "failed":
        return "failed"
    if r == "not_supported":
        return "unknown"
    return "unknown"


def _resolve_file_record_terrain_tile_path(*, record_id: str, z: int, x: int, y: int) -> str:
    return join_virtual_path(join_virtual_path(join_virtual_path(_resolve_file_record_terrain_dir(record_id), str(z)), str(x)), f"{y}.terrain")


def _build_file_record_terrain_url_template(record_id: str) -> str:
    return f"/terrain/{record_id}/{{z}}/{{x}}/{{y}}.terrain"


def get_file_record_analysis_task_status(
    db: Session,
    *,
    record_id: str,
) -> ElevationFileRecordTaskStatusResponse:
    record = get_file_record_by_id(db, record_id)
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
    return ElevationFileRecordTaskStatusResponse(
        record_id=record.id,
        file_name=record.file_name,
        task_id=record.analysis_task_id,
        status=_map_dataset_task_status(record.analysis_status),  # type: ignore[arg-type]
        detail=record.analysis_error_message,
        started_at=record.analysis_started_at,
        finished_at=record.analysis_finished_at,
        update_date=record.update_date,
    )


def get_file_record_terrain_task_status(
    db: Session,
    *,
    record_id: str,
) -> ElevationFileRecordTerrainTaskStatusResponse:
    record = get_file_record_by_id(db, record_id)
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
    return ElevationFileRecordTerrainTaskStatusResponse(
        record_id=record.id,
        file_name=record.file_name,
        task_id=record.terrain_task_id,
        status=_map_dataset_task_status(record.terrain_status),  # type: ignore[arg-type]
        detail=record.terrain_error_message,
        terrain_url_template=record.terrain_url_template,
        terrain_min_zoom=record.terrain_min_zoom,
        terrain_max_zoom=record.terrain_max_zoom,
        update_date=record.update_date,
    )


def get_file_record_terrain_layer(
    db: Session,
    *,
    record_id: str,
) -> ElevationTerrainLayerResponse:
    record = get_file_record_by_id(db, record_id)
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
    if record.terrain_status != "ready" or not record.terrain_root_path:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="地形瓦片尚未就绪")

    mount = _require_mount(db, record.mount_code)
    driver = _build_driver_or_400(mount)
    layer_path = _resolve_file_record_terrain_layer_path(record.id)
    try:
        payload = driver.read_file(layer_path)
    except StoragePathNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="地形 layer.json 不存在") from exc
    except StorageInvalidPathError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except StorageDriverError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc

    try:
        data = json.loads(payload.content.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="地形 layer.json 解析失败") from exc
    data.setdefault("minzoom", 0)
    return ElevationTerrainLayerResponse.model_validate(data)


def get_file_record_terrain_tile(
    db: Session,
    *,
    record_id: str,
    z: int,
    x: int,
    y: int,
) -> bytes:
    record = get_file_record_by_id(db, record_id)
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
    if record.terrain_status != "ready" or not record.terrain_root_path:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="地形瓦片尚未就绪")

    mount = _require_mount(db, record.mount_code)
    driver = _build_driver_or_400(mount)
    tile_path = _resolve_file_record_terrain_tile_path(record_id=record.id, z=z, x=x, y=y)
    try:
        payload = driver.read_file(tile_path)
    except StoragePathNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="地形瓦片不存在") from exc
    except StorageInvalidPathError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except StorageDriverError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return payload.content


def list_jobs(
    db: Session,
    *,
    line_id: str | None,
    status_filter: str | None,
    limit: int,
    file_record_id: str | None = None,
    keyword: str | None = None,
) -> ElevationApplyJobListResponse:
    stmt = select(ElevationApplyJob)
    total_stmt = select(func.count()).select_from(ElevationApplyJob)

    if line_id:
        stmt = stmt.where(ElevationApplyJob.line_id == line_id)
        total_stmt = total_stmt.where(ElevationApplyJob.line_id == line_id)
    if file_record_id:
        stmt = stmt.where(ElevationApplyJob.file_record_id == file_record_id)
        total_stmt = total_stmt.where(ElevationApplyJob.file_record_id == file_record_id)
    if status_filter in {"pending", "running", "success", "failed"}:
        stmt = stmt.where(ElevationApplyJob.status == status_filter)
        total_stmt = total_stmt.where(ElevationApplyJob.status == status_filter)
    if keyword and keyword.strip():
        # 后台查询：按线路名称/编号模糊匹配（关联 line_id 子查询）
        kw = f"%{keyword.strip()}%"
        matched_line_ids = select(Line.id).where(
            or_(Line.code.ilike(kw), Line.name.ilike(kw))
        )
        stmt = stmt.where(ElevationApplyJob.line_id.in_(matched_line_ids))
        total_stmt = total_stmt.where(ElevationApplyJob.line_id.in_(matched_line_ids))

    total = int(db.scalar(total_stmt) or 0)
    items = db.execute(
        stmt.order_by(ElevationApplyJob.create_date.desc(), ElevationApplyJob.id.desc())
        .options(
            selectinload(ElevationApplyJob.line),
            selectinload(ElevationApplyJob.file_record),
        )
        .limit(limit)
    ).scalars().all()

    # 批量解析操作人 username（一次查询避免 N+1），供前端中文/可读名展示
    user_ids = {item.create_user for item in items if item.create_user}
    create_user_names: dict[str, str] = {}
    if user_ids:
        user_rows = db.execute(select(User.id, User.username).where(User.id.in_(list(user_ids)))).all()
        create_user_names = {str(row[0]): str(row[1]) for row in user_rows}

    return ElevationApplyJobListResponse(
        items=[
            serialize_job(item, create_user_name=create_user_names.get(item.create_user))
            for item in items
        ],
        total=total,
    )


def get_job_by_id(db: Session, job_id: str) -> ElevationApplyJob | None:
    return db.execute(
        select(ElevationApplyJob).where(ElevationApplyJob.id == job_id)
    ).scalar_one_or_none()


def serialize_apply_job_tower(item: ElevationApplyJobTower) -> ElevationApplyJobTowerDetail:
    """把任务杆塔明细 ORM 对象序列化为响应 schema。"""
    return ElevationApplyJobTowerDetail(
        id=item.id,
        job_id=item.job_id,
        tower_id=item.tower_id,
        tower_no=item.tower_no,
        seq_no=item.seq_no,
        longitude=item.longitude,
        latitude=item.latitude,
        action=item.action,
        altitude_before_m=item.altitude_before_m,
        altitude_after_m=item.altitude_after_m,
        slope_1_before=item.slope_1_before,
        slope_1_after=item.slope_1_after,
        slope_2_before=item.slope_2_before,
        slope_2_after=item.slope_2_after,
        create_date=item.create_date,
    )


def list_job_towers(
    db: Session,
    *,
    job_id: str,
    limit: int,
    offset: int,
) -> ElevationApplyJobTowerListResponse:
    """回填任务下的逐杆塔回填数据明细（分页，按杆塔序号升序）。"""
    if get_job_by_id(db, job_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="回填任务不存在")

    total_stmt = (
        select(func.count())
        .select_from(ElevationApplyJobTower)
        .where(ElevationApplyJobTower.job_id == job_id)
    )
    total = int(db.scalar(total_stmt) or 0)
    stmt = (
        select(ElevationApplyJobTower)
        .where(ElevationApplyJobTower.job_id == job_id)
        # ⚠️ 生产 DB 是 MySQL（RDS），不支持 PG 的 NULLS LAST 语法（1064 直接 500）。
        # 用「IS NULL 作首排序键」等效实现 null 排最后，MySQL/PG 双兼容：
        # ASC 时 IS NULL 返回 0/1，非 NULL(0) 在前、NULL(1) 在后。
        .order_by(
            ElevationApplyJobTower.seq_no.is_(None).asc(),
            ElevationApplyJobTower.seq_no.asc(),
            ElevationApplyJobTower.tower_no.asc(),
            ElevationApplyJobTower.id.asc(),
        )
        .offset(offset)
        .limit(limit)
    )
    items = db.execute(stmt).scalars().all()
    return ElevationApplyJobTowerListResponse(
        items=[serialize_apply_job_tower(item) for item in items],
        total=total,
    )


def get_linked_lines_for_file_record(
    db: Session,
    *,
    record_id: str,
) -> ElevationLinkedLineListResponse:
    """查询一个高程文件回填过的关联线路列表。

    反查路径：`elevation_apply_job` WHERE file_record_id = record_id JOIN power_line。
    一个文件可能对同一线路多次回填，按 line_id 聚合取最近一条（finished_at 排序），
    已删除线路因 FK CASCADE 自动不在结果中。
    """
    if get_file_record_by_id(db, record_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")

    jobs = db.execute(
        select(ElevationApplyJob)
        .options(selectinload(ElevationApplyJob.line))
        .where(ElevationApplyJob.file_record_id == record_id)
        .order_by(
            ElevationApplyJob.line_id.asc(),
            # MySQL 不支持 NULLS LAST（见 list_job_towers 注释）：IS NULL ASC 置后空值
            ElevationApplyJob.finished_at.is_(None).asc(),
            ElevationApplyJob.finished_at.desc(),
            ElevationApplyJob.create_date.desc(),
        )
    ).scalars().all()

    latest_by_line: dict[str, ElevationApplyJob] = {}
    for job in jobs:
        if job.line_id not in latest_by_line:
            latest_by_line[job.line_id] = job

    items: list[ElevationLinkedLineSummary] = []
    for job in latest_by_line.values():
        line = job.line
        items.append(
            ElevationLinkedLineSummary(
                line_id=job.line_id,
                line_code=line.code if line else None,
                line_name=line.name if line else None,
                voltage_kv=line.voltage_kv if line else None,
                apply_status=job.status,
                tower_count=job.total_tower_count,
                updated_tower_count=job.updated_tower_count,
                applied_at=job.finished_at,
            )
        )

    items.sort(key=lambda item: (item.applied_at is None, item.applied_at or utcnow()), reverse=True)
    return ElevationLinkedLineListResponse(items=items, total=len(items))


def create_apply_job(
    db: Session,
    payload: ElevationApplyJobCreateRequest,
    *,
    actor: User,
) -> ElevationApplyJobCreateResponse:
    line = db.execute(select(Line).where(Line.id == payload.line_id)).scalar_one_or_none()
    if not line:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="线路不存在")

    file_record: ElevationFileRecord | None = None
    if payload.file_record_id:
        file_record = get_file_record_by_id(db, payload.file_record_id)
        if not file_record:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
        if file_record.status != "active":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="高程文件记录未启用")
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="必须提供 file_record_id")

    allowed_modes = {"fill_null_only", "overwrite_all"}
    if payload.mode not in allowed_modes:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不支持的回填模式")

    total_tower_count = int(
        db.scalar(
            select(func.count())
            .select_from(LineTower)
            .where(LineTower.line_id == line.id)
        )
        or 0
    )
    if total_tower_count <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="当前线路没有可回填的杆塔数据")

    now = utcnow()
    job = ElevationApplyJob(
        line_id=line.id,
        file_record_id=file_record.id,
        mode=payload.mode,
        status="pending",
        total_tower_count=total_tower_count,
        create_date=now,
        create_user=actor.id,
        update_date=now,
        update_user=actor.id,
    )
    db.add(job)
    db.commit()
    saved = get_job_by_id(db, job.id)
    if not saved:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="创建任务失败")

    task = _dispatch_elevation_apply_task(job_id=saved.id, actor_user_id=actor.id)
    saved.task_id = task.id
    saved.update_user = actor.id
    saved.update_date = utcnow()
    db.commit()

    latest = get_job_by_id(db, saved.id)
    if not latest:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="任务派发失败")

    _publish_elevation_change(
        "elevation.job.created",
        {
            "action": "job_created",
            "job_id": latest.id,
            "line_id": latest.line_id,
            "file_record_id": latest.file_record_id,
        },
    )
    return ElevationApplyJobCreateResponse(job=serialize_job(latest), queued=True)


def _dispatch_elevation_apply_task(*, job_id: str, actor_user_id: str | None):
    from ..tasks.elevation_tasks import apply_elevation_for_line_job

    return apply_elevation_for_line_job.delay(job_id, actor_user_id)


def execute_apply_job(job_id: str, actor_user_id: str | None = None) -> None:
    db = SessionLocal()
    try:
        job = get_job_by_id(db, job_id)
        if not job:
            _log_task(job_id, f"高程回填任务未找到 job 记录（job_id={job_id}），任务终止")
            return
        if job.status in {"success", "failed"}:
            _log_task(job_id, f"高程回填任务 job_id={job_id} 已处于终态（{job.status}），跳过重复执行")
            return
        resolved_actor_user_id = actor_user_id or job.create_user or job.update_user

        job.status = "running"
        job.started_at = utcnow()
        job.update_date = utcnow()
        db.commit()
        _log_task(job_id, f"高程回填任务开始执行：job_id={job_id}, mode={job.mode}")
        _publish_elevation_change(
            "elevation.job.running",
            {
                "action": "job_running",
                "job_id": job.id,
                "line_id": job.line_id,
                "file_record_id": job.file_record_id,
            },
        )

        line = db.execute(select(Line).where(Line.id == job.line_id)).scalar_one_or_none()
        file_record = get_file_record_by_id(db, job.file_record_id) if job.file_record_id else None
        elevation_source = file_record
        if not line or file_record is None:
            job.status = "failed"
            job.error_message = "线路或高程文件记录不存在"
            job.finished_at = utcnow()
            job.update_date = utcnow()
            db.commit()
            _log_task(job_id, f"高程回填任务异常：job_id={job_id}, 线路或文件记录不存在")
            _publish_elevation_change(
                "elevation.job.failed",
                {
                    "action": "job_failed",
                    "job_id": job.id,
                    "line_id": job.line_id,
                    "file_record_id": job.file_record_id,
                },
            )
            return

        _log_task(job_id, f"高程回填任务读取文件并开始采样：job_id={job_id}, line_id={line.id}, file_record_id={file_record.id}")
        stats, warnings = _apply_raster_to_line_towers(
            db,
            line_id=line.id,
            elevation_source=elevation_source,
            mode=job.mode,
            job_id=job.id,
        )

        _log_task(
            job_id,
            f"高程回填任务采样完成：job_id={job_id}, 更新={stats['updated_tower_count']}, 跳过={stats['skipped_tower_count']}, 缺坐标={stats['missing_geo_count']}, 未命中={stats['unmatched_count']}",
        )
        warning_note = "; ".join(warnings[:5]) if warnings else None
        if warning_note:
            _log_task(job_id, f"高程回填任务警告：{warning_note}")
        job.updated_tower_count = stats["updated_tower_count"]
        job.skipped_tower_count = stats["skipped_tower_count"]
        job.missing_geo_count = stats["missing_geo_count"]
        job.unmatched_count = stats["unmatched_count"]
        job.status = "success"
        job.error_message = warning_note
        job.finished_at = utcnow()
        job.update_date = utcnow()
        line.update_date = utcnow()
        line.update_user = resolved_actor_user_id
        _log_task(job_id, f"高程回填任务开始记录准备来源：job_id={job_id}, line_id={line.id}")
        record_line_preparation_source(
            line,
            component="ground_slope",
            payload={
                "prepared_at": utcnow().isoformat(),
                "prepared_by_user_id": resolved_actor_user_id,
                "file_record_id": file_record.id if file_record is not None else None,
                "file_record_name": file_record.file_name if file_record is not None else None,
                "job_id": job.id,
                "mode": job.mode,
                "updated_tower_count": job.updated_tower_count,
                "missing_geo_count": job.missing_geo_count,
                "unmatched_count": job.unmatched_count,
            },
        )
        db.commit()

        _publish_elevation_change(
            "elevation.job.success",
            {
                "action": "job_success",
                "job_id": job.id,
                "line_id": line.id,
                "file_record_id": job.file_record_id,
                "updated_tower_count": job.updated_tower_count,
                "skipped_tower_count": job.skipped_tower_count,
            },
        )
        _publish_line_change(
            "power-lines.elevation.updated",
            {"action": "elevation_updated", "line_id": line.id, "job_id": job.id},
        )
    except Exception as exc:
        db.rollback()
        _log_task(job_id, f"高程回填任务执行失败：job_id={job_id}, 错误={exc}")
        failed = get_job_by_id(db, job_id)
        if failed:
            failed.status = "failed"
            failed.error_message = str(exc)
            failed.finished_at = utcnow()
            failed.update_date = utcnow()
            db.commit()
            _publish_elevation_change(
                "elevation.job.failed",
                {
                    "action": "job_failed",
                    "job_id": failed.id,
                    "line_id": failed.line_id,
                    "file_record_id": failed.file_record_id,
                },
            )
        raise
    finally:
        db.close()


def _resolve_dataset_mount_code(db: Session, *, requested_mount_code: str | None) -> str:
    code = _normalize_str(requested_mount_code)
    if code is not None:
        _require_mount(db, code)
        return code

    mounts = list_enabled_mounts(db)
    if not mounts:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="无可用文件挂载点")
    return mounts[0].code


def _read_upload_content(upload: UploadFile) -> bytes:
    name = (upload.filename or "-").strip() or "-"
    try:
        content = upload.file.read()
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"读取上传文件失败：{exc}") from exc
    finally:
        try:
            upload.file.close()
        except Exception:
            pass
    if not content:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"上传文件为空：{name}")
    return content


def _build_raster_sampler(*, rasterio: Any, src: Any, src_crs: Any, band_nodata: Any):
    def sample(lon: float, lat: float) -> float | None:
        transformed_lon = lon
        transformed_lat = lat

        if src_crs and str(src_crs) not in {"EPSG:4326", "OGC:CRS84"}:
            try:
                xs, ys = rasterio.warp.transform(
                    "EPSG:4326",
                    src_crs,
                    [lon],
                    [lat],
                )
                transformed_lon = float(xs[0])
                transformed_lat = float(ys[0])
            except Exception:
                return None

        if not _is_point_within_bounds(
            x=transformed_lon,
            y=transformed_lat,
            left=float(src.bounds.left),
            right=float(src.bounds.right),
            bottom=float(src.bounds.bottom),
            top=float(src.bounds.top),
        ):
            return None

        try:
            sampled = next(src.sample([(transformed_lon, transformed_lat)], masked=True), None)
        except Exception:
            sampled = None

        if sampled is None or len(sampled) == 0:
            return None

        value = sampled[0]
        if _is_masked_value(value):
            return None
        if band_nodata is not None and _almost_equal(float(value), float(band_nodata)):
            return None
        altitude = float(value)
        if not _is_finite_number(altitude):
            return None
        return altitude

    return sample


def _compute_tower_slope_pair(
    *,
    towers: list[LineTower],
    tower_index: int,
    center_altitude: float,
    sample_altitude: Any,
) -> tuple[float, float] | None:
    import math

    if len(towers) < 2:
        return None

    tower = towers[tower_index]
    if tower.longitude is None or tower.latitude is None:
        return None

    neighbor = _resolve_direction_neighbor(towers=towers, tower_index=tower_index)
    if neighbor is None or neighbor.longitude is None or neighbor.latitude is None:
        return None

    dx_m = _longitude_distance_m(
        lon_from=float(tower.longitude),
        lon_to=float(neighbor.longitude),
        latitude=float(tower.latitude),
    )
    dy_m = (float(neighbor.latitude) - float(tower.latitude)) * 111_320.0
    vector_length = math.hypot(dx_m, dy_m)
    if vector_length < 1e-6:
        return None

    unit_x = dx_m / vector_length
    unit_y = dy_m / vector_length
    # 与 C# 桌面版一致：沿线路法线方向采样，负偏移侧（-unit_y, unit_x）对应 slope_1，
    # 正偏移侧（unit_y, -unit_x）对应 slope_2；坐标换算仍沿用 Web 的精确米制口径。
    normal_x = unit_y
    normal_y = -unit_x
    negative_samples: list[float] = []
    positive_samples: list[float] = []
    for offset_m in (-200.0, -150.0, -100.0, -50.0, 50.0, 100.0, 150.0, 200.0):
        sample_lon = _offset_longitude(
            lon=float(tower.longitude),
            latitude=float(tower.latitude),
            offset_m=offset_m * normal_x,
        )
        sample_lat = _offset_latitude(lat=float(tower.latitude), offset_m=offset_m * normal_y)
        altitude = sample_altitude(sample_lon, sample_lat)
        if altitude is None:
            return None
        if offset_m < 0:
            negative_samples.append(float(altitude))
        else:
            positive_samples.append(float(altitude))

    slope_1 = sum(math.degrees(math.atan((center_altitude - altitude) / 50.0)) for altitude in negative_samples) / 4.0
    slope_2 = sum(math.degrees(math.atan((center_altitude - altitude) / 50.0)) for altitude in positive_samples) / 4.0
    return slope_1, slope_2


def _resolve_direction_neighbor(*, towers: list[LineTower], tower_index: int) -> LineTower | None:
    if tower_index >= len(towers) - 1:
        return towers[tower_index - 1] if tower_index > 0 else None
    return towers[tower_index + 1]


def _longitude_distance_m(*, lon_from: float, lon_to: float, latitude: float) -> float:
    import math

    km_per_degree = max(111.32 * abs(math.cos(math.radians(latitude))), 1e-6)
    return (lon_to - lon_from) * km_per_degree * 1000.0


def _offset_longitude(*, lon: float, latitude: float, offset_m: float) -> float:
    import math

    km_per_degree = max(111.32 * abs(math.cos(math.radians(latitude))), 1e-6)
    return lon + offset_m / (km_per_degree * 1000.0)


def _offset_latitude(*, lat: float, offset_m: float) -> float:
    return lat + offset_m / 111_320.0


def _detect_file_format(file_path: str) -> str:
    extension = Path(file_path).suffix.lower()
    file_format = ELEVATION_FILE_EXT_FORMAT_MAP.get(extension)
    if not file_format:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"不支持的高程文件类型: {extension or 'unknown'}，仅支持 .tif/.tiff",
        )
    return file_format


def _resolve_file_record_format(record: ElevationFileRecord) -> str:
    declared = (record.file_format or "").strip().lower()
    detected = _detect_file_format(record.file_path)
    if declared and declared in ELEVATION_FILE_EXT_FORMAT_MAP.values():
        if declared == detected:
            return declared
        if declared in RASTER_FILE_FORMATS and detected in RASTER_FILE_FORMATS:
            return detected
    return detected


def _resolve_elevation_file_format(elevation_source: ElevationFileRecord) -> str:
    return _resolve_file_record_format(elevation_source)


def _elevation_source_metadata(elevation_source: ElevationFileRecord) -> dict[str, str | None]:
    return {
        "file_record_id": getattr(elevation_source, "id", None),
        "file_record_name": getattr(elevation_source, "file_name", None),
    }


def _require_rasterio_available() -> Any:
    try:
        import rasterio
        import rasterio.warp as rasterio_warp

        if not hasattr(rasterio, "warp"):
            setattr(rasterio, "warp", rasterio_warp)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="当前服务未启用 rasterio 栅格能力，请联系管理员重建 API 镜像后重试 IMG/TIF 分析与回填",
        ) from exc
    return rasterio


def _open_raster_dataset(
    db: Session,
    record: ElevationFileRecord,
) -> _OpenedRasterDataset:
    file_format = _resolve_elevation_file_format(record)
    if file_format not in RASTER_FILE_FORMATS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"当前文件不是栅格高程文件: {record.file_path}",
        )

    rasterio = _require_rasterio_available()

    cache_path = _raster_cache_path(record)
    if cache_path and _raster_cache_hit(cache_path, record):
        try:
            opened = rasterio.open(str(cache_path))
            return _OpenedRasterDataset(
                rasterio=rasterio,
                dataset=opened,
                temp_path=str(cache_path),
                delete_on_exit=False,
            )
        except Exception:
            # 缓存损坏：删掉重下，不让坏文件卡死后续所有请求
            try:
                cache_path.unlink(missing_ok=True)
            except Exception:
                pass

    mount = _require_mount(db, record.mount_code)
    driver = _build_driver_or_400(mount)

    _ensure_local_disk_headroom(record, cache_path.parent if cache_path else None)

    suffix = Path(record.file_path).suffix.lower() or ".img"
    temp_path = ""
    try:
        if cache_path:
            with _raster_cache_lock(str(cache_path)):
                # 拿锁后复查：并发请求里可能已有人下完了
                if _raster_cache_hit(cache_path, record):
                    opened = rasterio.open(str(cache_path))
                    return _OpenedRasterDataset(
                        rasterio=rasterio,
                        dataset=opened,
                        temp_path=str(cache_path),
                        delete_on_exit=False,
                    )
                partial = cache_path.with_name(cache_path.name + ".part")
                try:
                    _download_raster_to(driver, record.file_path, partial)
                    os.replace(partial, cache_path)
                    opened = rasterio.open(str(cache_path))
                    return _OpenedRasterDataset(
                        rasterio=rasterio,
                        dataset=opened,
                        temp_path=str(cache_path),
                        delete_on_exit=False,
                    )
                finally:
                    try:
                        partial.unlink(missing_ok=True)
                    except Exception:
                        pass

        # 缓存不可用（目录创建失败等）时退回原来的临时文件方案
        with NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(driver.read_file(record.file_path).content)
            temp_path = tmp.name
        opened = rasterio.open(temp_path)
        return _OpenedRasterDataset(
            rasterio=rasterio,
            dataset=opened,
            temp_path=temp_path,
        )
    except StoragePathNotFoundError as exc:
        if temp_path:
            _safe_unlink(temp_path)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"高程数据文件不存在: {record.file_path}") from exc
    except StorageInvalidPathError as exc:
        if temp_path:
            _safe_unlink(temp_path)
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except HTTPException:
        if temp_path:
            _safe_unlink(temp_path)
        raise
    except Exception as exc:
        if temp_path:
            _safe_unlink(temp_path)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"高程栅格文件解析失败: {record.file_path}",
        ) from exc


def _safe_unlink(path: str | Path) -> None:
    try:
        Path(path).unlink(missing_ok=True)
    except Exception:
        pass


def _raster_cache_dir() -> Path | None:
    """返回可用的栅格缓存目录；未启用或无法创建时返回 None（退回临时文件方案）。"""
    settings = get_settings()
    if not bool(getattr(settings, "raster_cache_enabled", True)):
        return None
    raw = str(getattr(settings, "raster_cache_dir", "") or "").strip()
    if not raw:
        return None
    try:
        base = Path(raw).expanduser().resolve()
        base.mkdir(parents=True, exist_ok=True)
        return base
    except OSError:
        return None


def _raster_cache_path(record: ElevationFileRecord) -> Path | None:
    base = _raster_cache_dir()
    if base is None:
        return None
    record_id = re.sub(r"[^0-9A-Za-z._-]", "_", str(getattr(record, "id", "") or "record"))
    size = int(getattr(record, "file_size", 0) or 0)
    suffix = Path(record.file_path or "").suffix.lower() or ".img"
    # 文件大小进文件名：替换文件后 size 变了自然换 key，旧缓存不会串用
    return base / f"{record_id}_{size}{suffix}"


def _raster_cache_hit(cache_path: Path, record: ElevationFileRecord) -> bool:
    try:
        if not cache_path.is_file():
            return False
        expected = int(getattr(record, "file_size", 0) or 0)
        if expected > 0 and cache_path.stat().st_size != expected:
            return False
        return True
    except OSError:
        return False


_RASTER_CACHE_LOCKS: dict[str, threading.Lock] = {}
_RASTER_CACHE_LOCKS_GUARD = threading.Lock()


def _raster_cache_lock(key: str) -> threading.Lock:
    with _RASTER_CACHE_LOCKS_GUARD:
        lock = _RASTER_CACHE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _RASTER_CACHE_LOCKS[key] = lock
        return lock


def _ensure_local_disk_headroom(record: ElevationFileRecord, near: Path | None) -> None:
    """下载 GB 级 DEM 前先看本地剩余空间，避免写满磁盘把整台机器拖死。"""
    try:
        needed = int(getattr(record, "file_size", 0) or 0)
    except (TypeError, ValueError):
        needed = 0
    if needed <= 0:
        return
    margin = 256 * 1024 * 1024  # 留 256MB 余量给临时文件与日志
    probe = near if near is not None else Path(tempfile.gettempdir())
    try:
        import shutil as _shutil

        free = _shutil.disk_usage(str(probe)).free
    except OSError:
        return
    if free < needed + margin:
        raise HTTPException(
            status_code=507,
            detail=(
                f"本地磁盘空间不足，无法打开高程文件：需要约 {needed / 1024 ** 3:.2f} GB，"
                f"当前可用 {free / 1024 ** 3:.2f} GB。请清理缓存目录后重试。"
            ),
        )


def _download_raster_to(driver: Any, virtual_path: str, dest: Path) -> None:
    """把远端栅格流式落到本地 dest，避免 read_file 把 GB 级文件读进内存。"""
    downloader = getattr(driver, "download_to", None)
    if callable(downloader):
        downloader(virtual_path, str(dest))
        return
    result = driver.read_file(virtual_path)
    dest.write_bytes(result.content)


def _append_non_wgs84_bounds_warning(*, rasterio: Any, src: Any) -> str | None:
    src_crs = src.crs
    if src_crs is None:
        return localize_backend_text("栅格缺少 CRS 定义，默认按 WGS84 经度/纬度采样")
    try:
        src_crs_obj = rasterio.crs.CRS.from_user_input(src_crs)
    except Exception:
        return localize_backend_text("栅格 CRS 无法识别，默认按 WGS84 经度/纬度采样，建议先校验源数据")
    if src_crs_obj.to_string() in {"EPSG:4326", "OGC:CRS84"}:
        return None
    if bool(getattr(src_crs_obj, "is_geographic", False)):
        return None
    return localize_backend_text(
        f"栅格 CRS 为 {src_crs_obj.to_string()}，数据集边界框基于该投影坐标，"
        "预览渲染会自动转换到 WGS84 经度/纬度"
    )


def _is_masked_value(value: Any) -> bool:
    try:
        import numpy as np
    except ImportError:
        return False
    return bool(np.ma.is_masked(value))


def _almost_equal(a: float, b: float) -> bool:
    return abs(a - b) <= 1e-6


def _is_finite_number(value: float) -> bool:
    import math

    return math.isfinite(value)


def _is_point_within_bounds(*, x: float, y: float, left: float, right: float, bottom: float, top: float) -> bool:
    return left <= x <= right and bottom <= y <= top


def _compute_raster_wgs84_bounds(*, rasterio: Any, src: Any) -> dict[str, float]:
    source_bounds = src.bounds
    if src.crs is None or str(src.crs) in {"EPSG:4326", "OGC:CRS84"}:
        return _clamp_bounds_to_wgs84(
            {
                "west": float(source_bounds.left),
                "south": float(source_bounds.bottom),
                "east": float(source_bounds.right),
                "north": float(source_bounds.top),
            }
        )

    xs, ys = rasterio.warp.transform(
        src.crs,
        "EPSG:4326",
        [float(source_bounds.left), float(source_bounds.right), float(source_bounds.left), float(source_bounds.right)],
        [float(source_bounds.bottom), float(source_bounds.bottom), float(source_bounds.top), float(source_bounds.top)],
    )
    return _clamp_bounds_to_wgs84(
        {
            "west": float(min(xs)),
            "south": float(min(ys)),
            "east": float(max(xs)),
            "north": float(max(ys)),
        }
    )


def _clamp_bounds_to_wgs84(bounds: dict[str, float]) -> dict[str, float]:
    west = max(-180.0, min(180.0, float(bounds["west"])))
    east = max(-180.0, min(180.0, float(bounds["east"])))
    south = max(-90.0, min(90.0, float(bounds["south"])))
    north = max(-90.0, min(90.0, float(bounds["north"])))
    if east <= west:
        east = min(180.0, west + 1e-6)
    if north <= south:
        north = min(90.0, south + 1e-6)
    return {
        "west": west,
        "south": south,
        "east": east,
        "north": north,
    }


def _delete_virtual_directory_if_exists(driver: Any, path: str) -> None:
    try:
        driver.delete_path(path, is_dir=True, recursive=True)
    except StoragePathNotFoundError:
        return
    except StorageInvalidPathError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except StorageDriverError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


def _build_raster_preview(
    db: Session,
    *,
    record: ElevationFileRecord,
    limit: int,
) -> ElevationFileRecordPreviewResponse:
    from ..services.elevation_file_record_service import serialize_file_record
    warnings: list[str] = []
    with _open_raster_dataset(db, record) as opened:
        rasterio = opened.rasterio
        src = opened.dataset
        warning_text = _append_non_wgs84_bounds_warning(rasterio=rasterio, src=src)
        if warning_text:
            warnings.append(warning_text)

        width = int(src.width or 0)
        height = int(src.height or 0)
        source_bounds = src.bounds
        source_crs_text = str(src.crs) if src.crs is not None else None
        diagnostics = ElevationPreviewDiagnostics(
            source_crs=source_crs_text,
            source_bounds_min_x=float(source_bounds.left),
            source_bounds_max_x=float(source_bounds.right),
            source_bounds_min_y=float(source_bounds.bottom),
            source_bounds_max_y=float(source_bounds.top),
            raster_width=width,
            raster_height=height,
        )

        if source_crs_text in {"EPSG:4326", "OGC:CRS84"}:
            diagnostics.wgs84_bounds_min_lon = float(source_bounds.left)
            diagnostics.wgs84_bounds_max_lon = float(source_bounds.right)
            diagnostics.wgs84_bounds_min_lat = float(source_bounds.bottom)
            diagnostics.wgs84_bounds_max_lat = float(source_bounds.top)
        elif src.crs is not None:
            try:
                xs, ys = rasterio.warp.transform(
                    src.crs,
                    "EPSG:4326",
                    [float(source_bounds.left), float(source_bounds.right), float(source_bounds.left), float(source_bounds.right)],
                    [float(source_bounds.bottom), float(source_bounds.bottom), float(source_bounds.top), float(source_bounds.top)],
                )
                diagnostics.wgs84_bounds_min_lon = float(min(xs))
                diagnostics.wgs84_bounds_max_lon = float(max(xs))
                diagnostics.wgs84_bounds_min_lat = float(min(ys))
                diagnostics.wgs84_bounds_max_lat = float(max(ys))
            except Exception:
                warnings.append("无法计算栅格转换后的 WGS84 边界范围")

        if width <= 0 or height <= 0:
            return ElevationFileRecordPreviewResponse(
                record=serialize_file_record(record),
                preview_mode="terrain_grid",
                total_points=0,
                sampled_points=0,
                points=[],
                cells=[],
                diagnostics=diagnostics,
                warnings=warnings,
            )

        band_nodata = src.nodatavals[0] if src.nodatavals else None
        total_points = width * height
        sampled_points: list[ElevationPreviewPoint] = []
        sampled_cells: list[ElevationPreviewCell] = []

        target_count = max(1, limit)
        step = max(1, int((width * height / target_count) ** 0.5))
        diagnostics.target_samples = target_count
        diagnostics.sampling_step = step
        y = 0
        while y < height and len(sampled_points) < target_count:
            x = 0
            while x < width and len(sampled_points) < target_count:
                diagnostics.scanned_candidates = (diagnostics.scanned_candidates or 0) + 1
                try:
                    value = src.read(1, window=((y, y + 1), (x, x + 1)), masked=True)[0][0]
                except Exception:
                    diagnostics.skip_read_error += 1
                    x += step
                    continue

                if _is_masked_value(value):
                    diagnostics.skip_masked += 1
                    x += step
                    continue
                altitude = float(value)
                if band_nodata is not None and _almost_equal(altitude, float(band_nodata)):
                    diagnostics.skip_nodata += 1
                    x += step
                    continue
                if not _is_finite_number(altitude):
                    diagnostics.skip_nonfinite += 1
                    x += step
                    continue

                world_x, world_y = rasterio.transform.xy(src.transform, y, x, offset="center")
                lon = float(world_x)
                lat = float(world_y)
                if src.crs and str(src.crs) not in {"EPSG:4326", "OGC:CRS84"}:
                    try:
                        xs, ys = rasterio.warp.transform(src.crs, "EPSG:4326", [lon], [lat])
                        lon = float(xs[0])
                        lat = float(ys[0])
                    except Exception as exc:
                        diagnostics.skip_sample_transform_error += 1
                        if diagnostics.sample_tx_first_error is None:
                            diagnostics.sample_tx_first_error = str(exc)
                        x += step
                        continue
                if lon < -180 or lon > 180 or lat < -90 or lat > 90:
                    diagnostics.skip_sample_out_of_range += 1
                    x += step
                    continue

                col_end = min(width - 1, x + step)
                row_end = min(height - 1, y + step)
                try:
                    lon_min, lat_min = rasterio.transform.xy(src.transform, row_end, x, offset="ll")
                    lon_max, lat_max = rasterio.transform.xy(src.transform, y, col_end, offset="ur")
                except Exception:
                    x += step
                    continue
                min_lon = float(min(lon_min, lon_max))
                max_lon = float(max(lon_min, lon_max))
                min_lat = float(min(lat_min, lat_max))
                max_lat = float(max(lat_min, lat_max))
                if src.crs and str(src.crs) not in {"EPSG:4326", "OGC:CRS84"}:
                    try:
                        xs, ys = rasterio.warp.transform(
                            src.crs,
                            "EPSG:4326",
                            [min_lon, max_lon, min_lon, max_lon],
                            [min_lat, min_lat, max_lat, max_lat],
                        )
                    except Exception:
                        diagnostics.skip_cell_transform_error += 1
                        x += step
                        continue
                    min_lon = float(min(xs))
                    max_lon = float(max(xs))
                    min_lat = float(min(ys))
                    max_lat = float(max(ys))
                if min_lon < -180 or max_lon > 180 or min_lat < -90 or max_lat > 90:
                    diagnostics.skip_cell_out_of_range += 1
                    x += step
                    continue
                sampled_cells.append(
                    ElevationPreviewCell(
                        min_longitude=round(min_lon, 6),
                        max_longitude=round(max_lon, 6),
                        min_latitude=round(min_lat, 6),
                        max_latitude=round(max_lat, 6),
                        altitude_m=round(altitude, 3),
                    )
                )
                sampled_points.append(
                    ElevationPreviewPoint(
                        longitude=round(lon, 6),
                        latitude=round(lat, 6),
                        altitude_m=round(altitude, 3),
                    )
                )
                x += step
            y += step

        diagnostics.valid_preview_count = len(sampled_cells)
        if not sampled_cells:
            warnings.append(localize_backend_text("未提取到有效地形网格（可能为 nodata 或投影定义不匹配）"))

        return ElevationFileRecordPreviewResponse(
            record=serialize_file_record(record),
            preview_mode="terrain_grid",
            total_points=total_points,
            sampled_points=len(sampled_cells),
            points=sampled_points,
            cells=sampled_cells,
            diagnostics=diagnostics,
            warnings=warnings,
        )


def _apply_raster_to_line_towers(
    db: Session,
    *,
    line_id: str,
    elevation_source: ElevationFileRecord,
    mode: str,
    job_id: str | None = None,
) -> tuple[dict[str, int], list[str]]:
    towers = db.execute(
        select(LineTower)
        .where(LineTower.line_id == line_id)
        .order_by(LineTower.seq_no.asc(), LineTower.id.asc())
    ).scalars().all()

    updated_tower_count = 0
    skipped_tower_count = 0
    missing_geo_count = 0
    unmatched_count = 0
    warnings: list[str] = []
    # 任务杆塔明细快照（job_id 提供时逐塔记录，供回填任务列表查看明细）
    job_tower_rows: list[ElevationApplyJobTower] | None = [] if job_id else None

    def _snapshot(
        tower: LineTower,
        *,
        action: str,
        before_altitude: float | None,
        before_slope_1: float | None,
        before_slope_2: float | None,
        after_altitude: float | None,
        after_slope_1: float | None,
        after_slope_2: float | None,
    ) -> None:
        if job_tower_rows is None:
            return
        job_tower_rows.append(
            ElevationApplyJobTower(
                job_id=job_id or "",
                tower_id=tower.id,
                tower_no=tower.tower_no,
                seq_no=tower.seq_no,
                longitude=tower.longitude,
                latitude=tower.latitude,
                action=action,
                altitude_before_m=before_altitude,
                altitude_after_m=after_altitude,
                slope_1_before=before_slope_1,
                slope_1_after=after_slope_1,
                slope_2_before=before_slope_2,
                slope_2_after=after_slope_2,
            )
        )

    with _open_raster_dataset(db, elevation_source) as opened:
        rasterio = opened.rasterio
        src = opened.dataset
        warning_text = _append_non_wgs84_bounds_warning(rasterio=rasterio, src=src)
        if warning_text:
            warnings.append(warning_text)
        src_crs = src.crs
        band_nodata = src.nodatavals[0] if src.nodatavals else None
        raster_sampler = _build_raster_sampler(rasterio=rasterio, src=src, src_crs=src_crs, band_nodata=band_nodata)

        for index, tower in enumerate(towers):
            before_altitude = tower.altitude_m
            before_slope_1 = tower.slope_1
            before_slope_2 = tower.slope_2

            if tower.longitude is None or tower.latitude is None:
                missing_geo_count += 1
                _snapshot(
                    tower,
                    action="missing_geo",
                    before_altitude=before_altitude,
                    before_slope_1=before_slope_1,
                    before_slope_2=before_slope_2,
                    after_altitude=before_altitude,
                    after_slope_1=before_slope_1,
                    after_slope_2=before_slope_2,
                )
                continue

            skip_altitude_update = mode == "fill_null_only" and before_altitude is not None
            skip_slope_update = mode == "fill_null_only" and before_slope_1 is not None and before_slope_2 is not None
            if skip_altitude_update and skip_slope_update:
                skipped_tower_count += 1
                _snapshot(
                    tower,
                    action="skipped",
                    before_altitude=before_altitude,
                    before_slope_1=before_slope_1,
                    before_slope_2=before_slope_2,
                    after_altitude=before_altitude,
                    after_slope_1=before_slope_1,
                    after_slope_2=before_slope_2,
                )
                continue

            lon = float(tower.longitude)
            lat = float(tower.latitude)
            altitude = raster_sampler(lon, lat)
            if altitude is None:
                unmatched_count += 1
                _snapshot(
                    tower,
                    action="unmatched",
                    before_altitude=before_altitude,
                    before_slope_1=before_slope_1,
                    before_slope_2=before_slope_2,
                    after_altitude=before_altitude,
                    after_slope_1=before_slope_1,
                    after_slope_2=before_slope_2,
                )
                continue

            changed = False
            after_altitude = before_altitude
            after_slope_1 = before_slope_1
            after_slope_2 = before_slope_2
            sampled_altitude = round(float(altitude), 3)
            if not skip_altitude_update:
                tower.altitude_m = sampled_altitude
                after_altitude = sampled_altitude
                changed = True

            slope_pair = _compute_tower_slope_pair(
                towers=towers,
                tower_index=index,
                center_altitude=sampled_altitude,
                sample_altitude=raster_sampler,
            )
            if slope_pair is not None and not skip_slope_update:
                tower.slope_1 = round(slope_pair[0], 3)
                after_slope_1 = tower.slope_1
                tower.slope_2 = round(slope_pair[1], 3)
                after_slope_2 = tower.slope_2
                changed = True

            raw_extra = dict(tower.raw_extra_json or {})
            raw_extra["elevation"] = {
                **_elevation_source_metadata(elevation_source),
                "sample_method": "raster_pixel",
                "sample_distance_m": 0.0,
                "sample_distance_source": "pixel_lookup",
                "sampled_at": utcnow().isoformat(),
            }
            tower.raw_extra_json = raw_extra
            tower.update_date = utcnow()
            _snapshot(
                tower,
                action="updated" if changed else "skipped",
                before_altitude=before_altitude,
                before_slope_1=before_slope_1,
                before_slope_2=before_slope_2,
                after_altitude=after_altitude,
                after_slope_1=after_slope_1,
                after_slope_2=after_slope_2,
            )
            if changed:
                updated_tower_count += 1
            else:
                skipped_tower_count += 1

    # 幂等：同一任务重复执行（如失败重试）先清掉旧明细再写入本次快照
    if job_tower_rows is not None:
        db.execute(delete(ElevationApplyJobTower).where(ElevationApplyJobTower.job_id == job_id))
        db.add_all(job_tower_rows)
    db.commit()
    return (
        {
            "updated_tower_count": updated_tower_count,
            "skipped_tower_count": skipped_tower_count,
            "missing_geo_count": missing_geo_count,
            "unmatched_count": unmatched_count,
        },
        warnings,
    )


def _normalize_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _publish_elevation_change(event_name: str, payload: dict[str, Any]) -> None:
    _fire_and_forget(
        publish_topic(
            ELEVATION_TOPIC,
            name=event_name,
            payload=payload,
            requires_refetch=[
                "/api/v1/elevation/records",
                "/api/v1/elevation/datasets",
                "/api/v1/elevation/jobs",
                "/api/v1/elevation/import-jobs",
            ],
            dedupe_key=(
                f"{event_name}:"
                f"{payload.get('import_job_id') or payload.get('job_id') or payload.get('file_record_id') or payload.get('dataset_id') or 'unknown'}"
            ),
        )
    )


def _publish_line_change(event_name: str, payload: dict[str, Any]) -> None:
    _fire_and_forget(
        publish_topic(
            POWER_LINES_TOPIC,
            name=event_name,
            payload=payload,
            requires_refetch=["/api/v1/lines"],
            dedupe_key=f"{event_name}:{payload.get('line_id', 'unknown')}",
        )
    )


def _fire_and_forget(coro: object) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        close = getattr(coro, "close", None)
        if callable(close):
            close()
        return
    loop.create_task(coro)


def execute_file_record_analysis_job(*, record_id: str, actor_user_id: str | None) -> None:
    """Execute analysis job for a single elevation file record."""
    task_id = record_id  # 记录ID作为task上下文标识
    db = SessionLocal()
    try:
        from .elevation_file_record_service import get_file_record_by_id

        item = get_file_record_by_id(db, record_id)
        if not item:
            _log_task(task_id, f"高程文件分析任务未找到记录：record_id={record_id}，任务终止")
            return

        _log_task(task_id, f"高程文件分析任务开始：record_id={record_id}, file_name={item.file_name}, file_format={item.file_format}")

        item.analysis_status = "running"
        item.analysis_error_message = None
        item.analysis_started_at = utcnow()
        item.analysis_finished_at = None
        item.update_date = utcnow()
        db.commit()
        _publish_elevation_change(
            "elevation.file_record.analysis.running",
            {"action": "file_record_analysis_running", "file_record_id": item.id},
        )

        actor = db.execute(select(User).where(User.id == actor_user_id)).scalar_one_or_none() if actor_user_id else None
        if actor is None:
            actor = db.execute(select(User).where(User.status == "active").order_by(User.id.asc())).scalars().first()
        if actor is None:
            item.analysis_status = "failed"
            item.analysis_error_message = "未找到可用用户执行分析"
            item.analysis_finished_at = utcnow()
            item.update_date = utcnow()
            db.commit()
            _log_task(task_id, "高程文件分析任务失败：未找到可用用户执行分析")
            _publish_elevation_change(
                "elevation.file_record.analysis.failed",
                {"action": "file_record_analysis_failed", "file_record_id": item.id},
            )
            return

        # Detect GDEM data source type from filename
        gdem_info = _detect_gdem_dataset(Path(item.file_path).name)
        if gdem_info:
            item.data_source_type = gdem_info["source_type"]
            if item.resolution_m is None:
                item.resolution_m = gdem_info["resolution_m"]
            # Update source if not set
            if item.source is None:
                item.source = "ASTER GDEM" if gdem_info["source_type"] in ["gdemv2", "gdemv3"] else item.source
            _log_task(task_id, f"检测到 GDEM 数据集：source_type={gdem_info['source_type']}, resolution={gdem_info['resolution_m']}m")

        # Perform analysis using the same logic as dataset analysis
        mount = _require_mount(db, item.mount_code)
        driver = _build_driver_or_400(mount)

        _log_task(task_id, f"正在读取高程文件：{item.file_path}")
        try:
            read_result = driver.read_file(item.file_path)
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"文件不存在: {item.file_path}"
            ) from exc

        _log_task(task_id, f"高程文件读取成功，大小={len(read_result.content)} 字节")

        # Analyze based on file format
        if item.file_format in RASTER_FILE_FORMATS:
            _require_rasterio_available()
            import tempfile
            import os

            # Write to temp file for rasterio processing
            with tempfile.NamedTemporaryFile(delete=False, suffix=Path(item.file_path).suffix) as tmp:
                tmp.write(read_result.content)
                tmp_path = tmp.name

            try:
                import rasterio
                from rasterio.warp import calculate_default_transform, transform_bounds

                _log_task(task_id, "正在解析栅格文件元信息（波段、投影、边界）…")
                with rasterio.open(tmp_path) as src:
                    # Get bounds in WGS84
                    if src.crs and src.crs.to_epsg() != 4326:
                        bounds = transform_bounds(src.crs, "EPSG:4326", *src.bounds)
                    else:
                        bounds = src.bounds

                    # Calculate sample count (approximate)
                    sample_count = src.width * src.height
                    if sample_count > 2147483647:
                        sample_count = 2147483647

                    item.sample_count = sample_count
                    item.bbox_min_lon = float(bounds[0])
                    item.bbox_max_lon = float(bounds[2])
                    item.bbox_min_lat = float(bounds[1])
                    item.bbox_max_lat = float(bounds[3])
                    _log_task(
                        task_id,
                        f"栅格解析完成：样本数={sample_count}，边界=[{bounds[0]:.6f}, {bounds[1]:.6f}, {bounds[2]:.6f}, {bounds[3]:.6f}]",
                    )
            finally:
                os.unlink(tmp_path)

        saved = get_file_record_by_id(db, record_id)
        if saved is None:
            _log_task(task_id, "高程文件分析任务异常：保存分析结果时文件记录已不存在")
            return
        saved.analysis_status = "success"
        saved.analysis_error_message = None
        saved.analysis_finished_at = utcnow()
        saved.update_date = utcnow()
        saved.update_user = actor.id
        db.commit()
        _log_task(task_id, "高程文件分析任务执行成功")
        _publish_elevation_change(
            "elevation.file_record.analysis.success",
            {"action": "file_record_analysis_success", "file_record_id": saved.id},
        )
    except Exception as exc:
        import traceback
        from .elevation_file_record_service import get_file_record_by_id
        _log_task(task_id, f"高程文件分析任务执行失败：record_id={record_id}, 错误={exc}")
        _log_task(task_id, f"失败堆栈：{traceback.format_exc()}")
        failed = get_file_record_by_id(db, record_id)
        if failed is not None:
            failed.analysis_status = "failed"
            failed.analysis_error_message = str(exc)
            failed.analysis_finished_at = utcnow()
            failed.update_date = utcnow()
            db.commit()
            _publish_elevation_change(
                "elevation.file_record.analysis.failed",
                {"action": "file_record_analysis_failed", "file_record_id": failed.id},
            )
        raise
    finally:
        db.close()


def preview_backfill_coverage(
    db: Session,
    *,
    record_id: str,
    line_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """逐塔预检：返回每个候选线路对当前高程文件的可回填覆盖统计。

    背景：DEM 可能在局部区域（如某条经度带/纬度带/角区）为 NoData，线路上
    特定塔位采样会「未命中」。选线路时单看外包矩形/有效范围会漏判——这里
    直接对每条线路的每座杆塔真实采样一次（复用回填同款采样器），统计
    可命中塔数，供前端禁用「无可回填杆塔」的线路并展示「N/M 座可回填」。
    """
    record = get_file_record_by_id(db, record_id)
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="高程文件记录不存在")
    if record.status != "active":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="高程文件记录未启用")

    line_stmt = select(Line)
    if line_ids:
        line_stmt = line_stmt.where(Line.id.in_(line_ids))
    lines = [line for line in db.execute(line_stmt).scalars().all() if line]

    results: list[dict[str, Any]] = []
    if not lines:
        return results

    # 一次性把候选线路的杆塔捞出来（原来逐线路查询是 N+1，线上 77 条线路要跑 10s+）
    towers_by_line: dict[str, list[tuple[float | None, float | None]]] = {}
    for line_id, lon, lat in db.execute(
        select(LineTower.line_id, LineTower.longitude, LineTower.latitude)
        .where(LineTower.line_id.in_([line.id for line in lines]))
        .order_by(LineTower.line_id.asc(), LineTower.seq_no.asc(), LineTower.id.asc())
    ).all():
        towers_by_line.setdefault(line_id, []).append((lon, lat))

    with _open_raster_dataset(db, record) as opened:
        src = opened.dataset
        band_nodata = src.nodatavals[0] if src.nodatavals else None
        sampler = _build_raster_sampler(
            rasterio=opened.rasterio,
            src=src,
            src_crs=src.crs,
            band_nodata=band_nodata,
        )
        for line in lines:
            towers = towers_by_line.get(line.id, [])
            matchable = 0
            for longitude, latitude in towers:
                if longitude is None or latitude is None:
                    continue
                try:
                    alt = sampler(float(longitude), float(latitude))
                except Exception:
                    alt = None
                if alt is not None:
                    matchable += 1
            results.append({
                "line_id": line.id,
                "line_code": line.code,
                "line_name": line.name,
                "voltage_kv": line.voltage_kv,
                "total_tower_count": len(towers),
                "matchable_tower_count": matchable,
            })
    return results
