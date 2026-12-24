from __future__ import annotations

import asyncio
import csv
import io
import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import uuid4

from fastapi import HTTPException, UploadFile, status
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from ..models.base import utcnow
from ..models.line import Line
from ..models.line_tower import LineTower
from ..models.tower_analysis import TowerAnalysis
from ..models.tower_circuit import TowerCircuit
from ..models.tower_lightning_result import TowerLightningResult
from ..models.tower_model import TowerModel
from ..models.tower_profile import TowerProfile
from ..schemas.line import (
    LineCreateRequest,
    LineListResponse,
    LineSummary,
    LineTowerCreateRequest,
    LineTowerImportResponse,
    LineTowerListResponse,
    LineTowerSummary,
    LineTowerUpdateRequest,
    LineUpdateRequest,
    TowerAnalysisSummary,
    TowerBasicDetail,
    TowerCircuitSummary,
    TowerDetailResponse,
    TowerLightningResultSummary,
    TowerProfileLightningCurrentSummary,
)
from .analysis_text_i18n import LINE_TOWER_CSV_HEADERS_EN, translate_analysis_text, translate_csv_cell
from .backend_text_i18n import localize_backend_text
from .fl_test_case_tower import MANAGED_LINE_PREFIX
from .line_preparation_service import (
    load_line_preparation_counts,
    summarize_line_preparation,
    summarize_line_preparations,
)
from .push_service import publish_topic

LINE_TOPIC = "admin.power-lines"
# 与 C# MyLoad_GanTas 的编码探测集合对齐（UTF8 → 本机默认(GBK) → ASCII → UTF-16 → UTF-7 → UTF-32）；
# 选择规则见 _decode_csv_bytes：优先取「解码后文本含表头关键字」的结果。
CSV_ENCODINGS = (
    "utf-8-sig",
    "utf-8",
    "gbk",
    "gb18030",
    "ascii",
    "utf-16",
    "utf-16-le",
    "utf-16-be",
    "utf-7",
    "utf-32",
    "latin-1",
)
LINE_CODE_PREFIX = "PL"


@dataclass
class CsvImportStats:
    imported_count: int = 0
    updated_count: int = 0
    skipped_count: int = 0
    warnings: list[str] | None = None

    def __post_init__(self) -> None:
        if self.warnings is None:
            self.warnings = []


def serialize_line(
    line: Line,
    *,
    tower_count: int = 0,
    preparation_json: dict[str, Any] | None = None,
    estimated_length_km: float | None = None,
    bbox_overlap: bool | None = None,
) -> LineSummary:
    return LineSummary(
        id=line.id,
        code=line.code,
        name=line.name,
        voltage_kv=line.voltage_kv,
        phase_sequence_json=line.phase_sequence_json or {},
        arrester_install_json=line.arrester_install_json or {},
        lightning_param_json=line.lightning_param_json or {},
        preparation_json=preparation_json or {},
        tower_count=tower_count,
        estimated_length_km=estimated_length_km,
        bbox_overlap=bbox_overlap,
        create_date=line.create_date,
        create_user=line.create_user,
        update_date=line.update_date,
        update_user=line.update_user,
    )


def _zv_values_from_tower_profile(profile: TowerProfile | None) -> dict[str, float | None]:
    """TowerProfile → ZV 四变量（未注入为 None）。"""
    from .atp_zv_params import extract_zv_params

    if profile is None:
        return {"wave_speed_m_s": None, "z_1": None, "z_2": None, "z_3": None}
    return extract_zv_params({"extra_profile_json": profile.extra_profile_json or {}})


def serialize_line_tower(item: LineTower) -> LineTowerSummary:
    profile = item.profile
    prep_data: dict[str, Any] = {}
    if profile is not None:
        extra = profile.extra_profile_json or {}
        raw_prep = extra.get("lightning_current_preparation")
        if isinstance(raw_prep, dict):
            prep_data = dict(raw_prep)
    zv = _zv_values_from_tower_profile(profile)
    return LineTowerSummary(
        id=item.id,
        line_id=item.line_id,
        seq_no=item.seq_no,
        tower_no=item.tower_no,
        tower_model=item.tower_model,
        tower_type=item.tower_type,
        longitude=item.longitude,
        latitude=item.latitude,
        altitude_m=item.altitude_m,
        terrain=item.terrain,
        ground_resistance_ohm=item.ground_resistance_ohm,
        lightning_density=item.lightning_density,
        span_small_m=item.span_small_m,
        span_large_m=item.span_large_m,
        slope_1=item.slope_1,
        slope_2=item.slope_2,
        risk_level=item.risk_level,
        circuits=[_serialize_circuit(circuit) for circuit in item.circuits],
        lightning_result=_serialize_lightning_result(item.lightning_result) if item.lightning_result else None,
        analysis=_serialize_tower_analysis(item.analysis) if item.analysis else None,
        raw_extra_json=item.raw_extra_json or {},
        current_type=profile.current_type if profile else None,
        current_a=profile.current_a if profile else None,
        current_b=profile.current_b if profile else None,
        lightning_current_preparation=TowerProfileLightningCurrentSummary(
            line_id=_optional_str(prep_data.get("line_id")),
            line_code=_optional_str(prep_data.get("line_code")),
            current_a=_optional_float(prep_data.get("current_a")),
            current_b=_optional_float(prep_data.get("current_b")),
            peak_max=_optional_float(prep_data.get("peak_max")),
            peak_min=_optional_float(prep_data.get("peak_min")),
            sampled_event_count=_optional_int(prep_data.get("sampled_event_count")),
            region_id=_optional_str(prep_data.get("region_id")),
            is_synthetic=bool(prep_data.get("is_synthetic", False)),
            prepared_at=_optional_str(prep_data.get("prepared_at")),
        ) if prep_data else None,
        wave_speed_m_s=zv["wave_speed_m_s"],
        tower_z_1=zv["z_1"],
        tower_z_2=zv["z_2"],
        tower_z_3=zv["z_3"],
        create_date=item.create_date,
        create_user=item.create_user,
        update_date=item.update_date,
        update_user=item.update_user,
    )


def _serialize_circuit(circuit: TowerCircuit) -> TowerCircuitSummary:
    return TowerCircuitSummary(
        id=circuit.id,
        tower_id=circuit.tower_id,
        circuit_no=circuit.circuit_no,
        phase_sequence=circuit.phase_sequence,
        spacing_upper_m=circuit.spacing_upper_m,
        spacing_middle_m=circuit.spacing_middle_m,
        spacing_lower_m=circuit.spacing_lower_m,
        height_upper_m=circuit.height_upper_m,
        height_middle_m=circuit.height_middle_m,
        height_lower_m=circuit.height_lower_m,
    )


def _serialize_lightning_result(item: TowerLightningResult) -> TowerLightningResultSummary:
    return TowerLightningResultSummary(
        id=item.id,
        tower_id=item.tower_id,
        counterstroke_indicator=item.counterstroke_indicator,
        counterstroke_withstand_ka=item.counterstroke_withstand_ka,
        counterstroke_trip_rate=item.counterstroke_trip_rate,
        shielding_withstand_ka=item.shielding_withstand_ka,
        shielding_trip_rate=item.shielding_trip_rate,
        angle_deg=item.angle_deg,
        current_a_ka=item.current_a_ka,
        current_b_ka=item.current_b_ka,
        risk_level=item.risk_level,
    )


def _serialize_tower_analysis(item: TowerAnalysis) -> TowerAnalysisSummary:
    return TowerAnalysisSummary(
        id=item.id,
        tower_id=item.tower_id,
        cause_analysis=item.cause_analysis,
        mitigation_recommendation=item.mitigation_recommendation,
    )


def list_lines(
    db: Session,
    *,
    keyword: str | None,
    voltage_kv: int | None = None,
    bbox: tuple[float, float, float, float] | None = None,
    bbox_mode: str = "filter",
    limit: int | None = None,
    offset: int = 0,
    include_managed: bool = False,
) -> LineListResponse:
    stmt = select(Line)
    total_stmt = select(func.count()).select_from(Line)

    # 测试集按用例表单快照自动生成的 FLTC- 托管线路是内部计算载体，
    # 不出现在「线路管理」及各业务页面的线路下拉里（用户无需管理测试塔）。
    if not include_managed:
        managed_filter = Line.code.notlike(f"{MANAGED_LINE_PREFIX}%")
        stmt = stmt.where(managed_filter)
        total_stmt = total_stmt.where(managed_filter)

    normalized = (keyword or "").strip()
    if normalized:
        like = f"%{normalized}%"
        predicate = or_(Line.code.ilike(like), Line.name.ilike(like))
        stmt = stmt.where(predicate)
        total_stmt = total_stmt.where(predicate)

    # 电压等级（kV）精确匹配，与 keyword / bbox 过滤可叠加；同时作用于 total 保证分页总数正确
    if voltage_kv is not None:
        stmt = stmt.where(Line.voltage_kv == voltage_kv)
        total_stmt = total_stmt.where(Line.voltage_kv == voltage_kv)

    # bbox 过滤：仅保留杆塔经纬度范围与给定 bbox（min_lat,min_lon,max_lat,max_lon）
    # 有矩形重叠的线路（包含端点，max(min) <= min(max)）。与绘图任务的 bbox 裁剪判定一致。
    # bbox_mode="mark" 时不过滤，仅返回每条线路是否与 bbox 重叠（bbox_overlap 标记），
    # 用于新建回填表单"展示全部线路 + 不在范围内的禁用"。
    bbox_overlap_ids: set[str] = set()
    if bbox is not None:
        min_lat, min_lon, max_lat, max_lon = bbox
        tower_overlap = (
            select(LineTower.line_id)
            .where(
                LineTower.longitude.isnot(None),
                LineTower.latitude.isnot(None),
                LineTower.longitude <= max_lon,
                LineTower.longitude >= min_lon,
                LineTower.latitude <= max_lat,
                LineTower.latitude >= min_lat,
            )
            .distinct()
        )
        if bbox_mode == "mark":
            rows = db.execute(tower_overlap).all()
            bbox_overlap_ids = {str(row[0]) for row in rows}
        else:
            stmt = stmt.where(Line.id.in_(tower_overlap))
            total_stmt = total_stmt.where(Line.id.in_(tower_overlap))

    total = int(db.scalar(total_stmt) or 0)
    stmt = stmt.order_by(Line.update_date.desc(), Line.code.asc())
    if limit is not None:
        stmt = stmt.limit(limit).offset(offset)
    items = db.execute(stmt).scalars().all()
    line_ids = [item.id for item in items]
    # 一次分组查询同时拿到塔数与三个准备度计数（原先是 1 + 3 条独立 GROUP BY）
    preparation_counts = load_line_preparation_counts(db, line_ids)
    tower_count_map = preparation_counts["tower"]
    estimated_length_map = _load_line_estimated_lengths(db, line_ids)
    preparation_map = summarize_line_preparations(db, items, counts=preparation_counts)

    return LineListResponse(
        items=[
            serialize_line(
                item,
                tower_count=tower_count_map.get(item.id, 0),
                preparation_json=preparation_map.get(item.id, {}),
                estimated_length_km=estimated_length_map.get(item.id),
                bbox_overlap=(item.id in bbox_overlap_ids) if bbox_overlap_ids else None,
            )
            for item in items
        ],
        total=total,
    )


def get_line_by_id(db: Session, line_id: str) -> Line | None:
    return db.execute(select(Line).where(Line.id == line_id)).scalar_one_or_none()


def get_line_detail_summary(db: Session, line_id: str) -> LineSummary | None:
    """Return a fully-serialized line summary including computed estimated length."""
    line = get_line_by_id(db, line_id)
    if not line:
        return None
    # 用 COUNT 代替 len(line.towers)（lazy 加载整条线路塔对象，252 塔会拖慢详情接口）
    tower_count = int(db.scalar(select(func.count()).select_from(LineTower).where(LineTower.line_id == line_id)) or 0)
    estimated_length_map = _load_line_estimated_lengths(db, [line_id])
    return serialize_line(
        line,
        tower_count=tower_count,
        estimated_length_km=estimated_length_map.get(line_id),
    )


def get_line_by_code(db: Session, code: str) -> Line | None:
    normalized = code.strip()
    if not normalized:
        return None
    return db.execute(select(Line).where(func.lower(Line.code) == normalized.lower())).scalar_one_or_none()


def create_line(
    db: Session,
    payload: LineCreateRequest,
    *,
    actor_user_id: str,
) -> LineSummary:
    for _ in range(20):
        now = utcnow()
        line = Line(
            code=_generate_line_code(db),
            name=payload.name.strip(),
            voltage_kv=payload.voltage_kv,
            phase_sequence_json=payload.phase_sequence_json,
            arrester_install_json=payload.arrester_install_json,
            lightning_param_json=payload.lightning_param_json,
            create_user=actor_user_id,
            update_user=actor_user_id,
            create_date=now,
            update_date=now,
        )
        db.add(line)
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            if get_line_by_code(db, line.code):
                continue
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to create line") from exc

        saved = get_line_by_id(db, line.id)
        if not saved:
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to load created line")

        _publish_line_change("power-lines.created", {"action": "created", "line_id": saved.id})
        return serialize_line(saved, tower_count=0, preparation_json=summarize_line_preparation(db, saved, tower_count=0))

    raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to generate unique line code")


def update_line(
    db: Session,
    line_id: str,
    payload: LineUpdateRequest,
    *,
    actor_user_id: str,
) -> LineSummary | None:
    line = get_line_by_id(db, line_id)
    if not line:
        return None

    update_data = payload.model_dump(exclude_unset=True)
    if "name" in update_data and update_data["name"] is not None:
        line.name = str(update_data["name"]).strip()
    if "voltage_kv" in update_data:
        line.voltage_kv = update_data["voltage_kv"]
    if "phase_sequence_json" in update_data and update_data["phase_sequence_json"] is not None:
        line.phase_sequence_json = dict(update_data["phase_sequence_json"])
    if "arrester_install_json" in update_data and update_data["arrester_install_json"] is not None:
        line.arrester_install_json = dict(update_data["arrester_install_json"])
    if "lightning_param_json" in update_data and update_data["lightning_param_json"] is not None:
        line.lightning_param_json = dict(update_data["lightning_param_json"])

    line.update_user = actor_user_id
    line.update_date = utcnow()
    db.commit()

    saved = get_line_by_id(db, line_id)
    if not saved:
        return None

    tower_count = int(db.scalar(select(func.count()).select_from(LineTower).where(LineTower.line_id == line_id)) or 0)
    _publish_line_change("power-lines.updated", {"action": "updated", "line_id": line_id})
    return serialize_line(
        saved,
        tower_count=tower_count,
        preparation_json=summarize_line_preparation(db, saved, tower_count=tower_count),
    )


def delete_line(db: Session, line_id: str) -> bool:
    line = get_line_by_id(db, line_id)
    if not line:
        return False

    db.delete(line)
    db.commit()
    _publish_line_change("power-lines.deleted", {"action": "deleted", "line_id": line_id})
    return True


def list_line_towers(
    db: Session,
    *,
    line_id: str,
    keyword: str | None,
    tower_type: str | None,
    risk_level: str | None,
    limit: int,
    offset: int,
) -> LineTowerListResponse:
    filters: list[Any] = [LineTower.line_id == line_id]
    normalized_keyword = (keyword or "").strip()
    if normalized_keyword:
        like = f"%{normalized_keyword}%"
        filters.append(or_(LineTower.tower_no.ilike(like), LineTower.tower_model.ilike(like)))
    if tower_type:
        filters.append(LineTower.tower_type == tower_type)
    if risk_level:
        filters.append(LineTower.risk_level == risk_level)

    total = int(db.scalar(select(func.count()).select_from(LineTower).where(*filters)) or 0)
    items = db.execute(
        select(LineTower)
        .options(
            selectinload(LineTower.profile),
            selectinload(LineTower.circuits),
            selectinload(LineTower.lightning_result),
            selectinload(LineTower.analysis),
        )
        .where(*filters)
        .order_by(LineTower.seq_no.asc(), LineTower.id.asc())
        .offset(offset)
        .limit(limit)
    ).scalars().all()

    return LineTowerListResponse(
        items=[serialize_line_tower(item) for item in items],
        total=total,
    )


def get_line_tower_by_id(db: Session, tower_id: str) -> LineTower | None:
    return db.execute(select(LineTower).where(LineTower.id == tower_id)).scalar_one_or_none()


def get_tower_detail(db: Session, tower_id: str) -> TowerDetailResponse | None:
    """聚合杆塔全量参数，供详情抽屉使用（塔本体 + 回路 + 避雷器 + 防雷结果 + 分析建议）。"""
    tower = get_line_tower_by_id(db, tower_id)
    if not tower:
        return None
    profile = tower.profile
    arrester: dict[str, bool] = {}
    for phase, value in (("A", profile.arrester_a if profile else None), ("B", profile.arrester_b if profile else None), ("C", profile.arrester_c if profile else None)):
        normalized = _normalize_str(value)
        if normalized is not None and normalized != "否":
            arrester[phase] = True
        else:
            arrester[phase] = False
    extra = profile.extra_profile_json if profile else {}
    lightning_wire = extra.get("lightning_wire") if isinstance(extra, dict) else None
    if not isinstance(lightning_wire, dict):
        lightning_wire = {}
    zv = _zv_values_from_tower_profile(profile)
    return TowerDetailResponse(
        tower=TowerBasicDetail(
            id=tower.id,
            line_id=tower.line_id,
            seq_no=tower.seq_no,
            tower_no=tower.tower_no,
            tower_model=tower.tower_model,
            tower_type=tower.tower_type,
            voltage_kv=tower.line.voltage_kv if tower.line else None,
            longitude=tower.longitude,
            latitude=tower.latitude,
            altitude_m=tower.altitude_m,
            terrain=tower.terrain,
            ground_resistance_ohm=tower.ground_resistance_ohm,
            lightning_density=tower.lightning_density,
            span_small_m=tower.span_small_m,
            span_large_m=tower.span_large_m,
            slope_1=tower.slope_1,
            slope_2=tower.slope_2,
            risk_level=tower.risk_level,
            current_type=profile.current_type if profile else None,
            current_a=profile.current_a if profile else None,
            current_b=profile.current_b if profile else None,
            structure_kind=profile.structure_kind if profile else None,
            stroke_mode=profile.stroke_mode if profile else None,
            insulator_length_m=profile.insulator_length_m if profile else None,
            call_height_m=profile.call_height_m if profile else None,
            protection_angle_left_deg=profile.protection_angle_left_deg if profile else None,
            protection_angle_right_deg=profile.protection_angle_right_deg if profile else None,
            shield_wire_height_m=profile.shield_wire_height_m if profile else None,
            lightning_wire_left_mid_distance_m=_parse_float(lightning_wire.get("left_mid_distance_m")),
            lightning_wire_right_mid_distance_m=_parse_float(lightning_wire.get("right_mid_distance_m")),
            **{
                "wave_speed_m_s": zv["wave_speed_m_s"],
                "tower_z_1": zv["z_1"],
                "tower_z_2": zv["z_2"],
                "tower_z_3": zv["z_3"],
            },
        ),
        circuits=[_serialize_circuit(circuit) for circuit in tower.circuits],
        arrester=arrester,
        lightning_result=_serialize_lightning_result(tower.lightning_result) if tower.lightning_result else None,
        analysis=_serialize_tower_analysis(tower.analysis) if tower.analysis else None,
    )


def create_line_tower(
    db: Session,
    line_id: str,
    payload: LineTowerCreateRequest,
    *,
    actor_user_id: str,
) -> LineTowerSummary | None:
    if not get_line_by_id(db, line_id):
        return None

    existed = db.execute(
        select(LineTower).where(
            LineTower.line_id == line_id,
            or_(LineTower.seq_no == payload.seq_no, LineTower.tower_no == payload.tower_no.strip()),
        )
    ).scalar_one_or_none()
    if existed:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Tower sequence or tower number already exists")

    model_defaults = _load_tower_model_defaults(db, payload.tower_model)
    now = utcnow()
    item = LineTower(
        line_id=line_id,
        seq_no=payload.seq_no,
        tower_no=payload.tower_no.strip(),
        tower_model=model_defaults.get("tower_model") if model_defaults else _normalize_str(payload.tower_model),
        tower_type=_pick_optional_value(payload.tower_type, model_defaults.get("tower_type") if model_defaults else None),
        longitude=payload.longitude,
        latitude=payload.latitude,
        altitude_m=_pick_optional_value(payload.altitude_m, model_defaults.get("altitude_m") if model_defaults else None),
        terrain=_pick_optional_value(_normalize_str(payload.terrain), model_defaults.get("terrain") if model_defaults else None),
        ground_resistance_ohm=_pick_optional_value(payload.ground_resistance_ohm, model_defaults.get("ground_resistance_ohm") if model_defaults else None),
        lightning_density=_pick_optional_value(payload.lightning_density, model_defaults.get("lightning_density") if model_defaults else None),
        span_small_m=_pick_optional_value(payload.span_small_m, model_defaults.get("span_small_m") if model_defaults else None),
        span_large_m=_pick_optional_value(payload.span_large_m, model_defaults.get("span_large_m") if model_defaults else None),
        slope_1=_pick_optional_value(payload.slope_1, model_defaults.get("slope_1") if model_defaults else None),
        slope_2=_pick_optional_value(payload.slope_2, model_defaults.get("slope_2") if model_defaults else None),
        risk_level=_pick_optional_value(_normalize_str(payload.risk_level), model_defaults.get("risk_level") if model_defaults else None),
        raw_extra_json=payload.raw_extra_json or {},
        create_user=actor_user_id,
        update_user=actor_user_id,
        create_date=now,
        update_date=now,
    )
    db.add(item)
    db.flush()
    _apply_circuit_payload(item, payload.circuits, actor_user_id=actor_user_id)
    _apply_lightning_result_payload(item, payload.lightning_result, actor_user_id=actor_user_id)
    _apply_analysis_payload(item, payload.analysis, actor_user_id=actor_user_id)
    db.commit()

    saved = get_line_tower_by_id(db, item.id)
    if not saved:
        return None
    _publish_line_change("power-lines.towers.created", {"action": "tower_created", "line_id": line_id, "tower_id": saved.id})
    return serialize_line_tower(saved)


def _apply_zv_params_payload(
    db: Session,
    *,
    tower: LineTower,
    updates: dict[str, Any],
    actor_user_id: str,
) -> None:
    """把 ZV 四变量写入 profile.extra_profile_json.zv_params（None/非正 → 清空该键）。"""
    field_to_key = {
        "wave_speed_m_s": "wave_speed_m_s",
        "tower_z_1": "z_1",
        "tower_z_2": "z_2",
        "tower_z_3": "z_3",
    }
    now = utcnow()
    profile = tower.profile
    if profile is None:
        profile = TowerProfile(
            tower_id=tower.id,
            create_date=now,
            create_user=actor_user_id,
            update_date=now,
            update_user=actor_user_id,
        )
        db.add(profile)
        tower.profile = profile
    extra = dict(profile.extra_profile_json or {})
    raw_zv = extra.get("zv_params")
    zv = dict(raw_zv) if isinstance(raw_zv, dict) else {}
    for field, zv_key in field_to_key.items():
        if field not in updates:
            continue
        parsed = _parse_float(updates[field])
        if parsed is None or parsed <= 0:
            zv.pop(zv_key, None)
        else:
            zv[zv_key] = parsed
    if zv:
        extra["zv_params"] = zv
    else:
        extra.pop("zv_params", None)
    profile.extra_profile_json = extra
    profile.update_date = now
    profile.update_user = actor_user_id


def update_line_tower(
    db: Session,
    tower_id: str,
    payload: LineTowerUpdateRequest,
    *,
    actor_user_id: str,
) -> LineTowerSummary | None:
    tower = get_line_tower_by_id(db, tower_id)
    if not tower:
        return None

    update_data = payload.model_dump(exclude_unset=True)
    next_seq_no = tower.seq_no
    if "seq_no" in update_data and update_data["seq_no"] is not None:
        next_seq_no = int(update_data["seq_no"])

    next_tower_no = tower.tower_no
    if "tower_no" in update_data:
        normalized_tower_no = _normalize_str(update_data["tower_no"])
        if normalized_tower_no is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="tower_no cannot be empty")
        next_tower_no = normalized_tower_no

    conflict = db.execute(
        select(LineTower).where(
            LineTower.line_id == tower.line_id,
            LineTower.id != tower.id,
            or_(LineTower.seq_no == next_seq_no, LineTower.tower_no == next_tower_no),
        )
    ).scalar_one_or_none()
    if conflict:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Tower sequence or tower number already exists")

    for field in (
        "seq_no",
        "longitude",
        "latitude",
        "altitude_m",
        "ground_resistance_ohm",
        "lightning_density",
        "span_small_m",
        "span_large_m",
        "slope_1",
        "slope_2",
    ):
        if field in update_data and update_data[field] is not None:
            setattr(tower, field, update_data[field])

    if "tower_no" in update_data:
        tower.tower_no = next_tower_no

    for field in ("tower_model", "tower_type", "terrain", "risk_level"):
        if field in update_data:
            setattr(tower, field, _normalize_str(update_data[field]))

    if "circuits" in update_data and update_data["circuits"] is not None:
        _apply_circuit_payload(tower, update_data["circuits"], actor_user_id=actor_user_id)
    if "lightning_result" in update_data and update_data["lightning_result"] is not None:
        _apply_lightning_result_payload(tower, update_data["lightning_result"], actor_user_id=actor_user_id)
    if "analysis" in update_data and update_data["analysis"] is not None:
        _apply_analysis_payload(tower, update_data["analysis"], actor_user_id=actor_user_id)
    if "raw_extra_json" in update_data and update_data["raw_extra_json"] is not None:
        tower.raw_extra_json = dict(update_data["raw_extra_json"])
    if any(
        key in update_data
        for key in ("wave_speed_m_s", "tower_z_1", "tower_z_2", "tower_z_3")
    ):
        _apply_zv_params_payload(
            db,
            tower=tower,
            updates=update_data,
            actor_user_id=actor_user_id,
        )

    tower.update_user = actor_user_id
    tower.update_date = utcnow()
    db.commit()

    saved = get_line_tower_by_id(db, tower_id)
    if not saved:
        return None
    _publish_line_change(
        "power-lines.towers.updated",
        {"action": "tower_updated", "line_id": saved.line_id, "tower_id": saved.id},
    )
    return serialize_line_tower(saved)


def delete_line_tower(db: Session, tower_id: str) -> bool:
    item = get_line_tower_by_id(db, tower_id)
    if not item:
        return False

    line_id = item.line_id
    db.delete(item)
    db.commit()
    _publish_line_change("power-lines.towers.deleted", {"action": "tower_deleted", "line_id": line_id, "tower_id": tower_id})
    return True


# 导入整包强校验：最多展示的错误条数（总数在 detail 首行单独给出）
IMPORT_VALIDATION_MAX_ERRORS = 10
_CIRCUIT_KEYS = ("I", "II", "III", "IV")
_CIRCUIT_SPACING_FIELDS = ("upper", "middle", "lower")
_CIRCUIT_HEIGHT_FIELDS = ("upper", "middle", "lower")


@dataclass
class _TowerImportValidationGroup:
    """同一座杆塔在本次文件中的校验聚合（新塔按 seq_no+塔号，已有塔按数据库 id）。"""

    row_index: int
    tower_no: str
    tower_type: str
    layers: dict[str, dict[str, Any]]


def _circuit_layer_exists(layer: dict[str, Any] | None) -> bool:
    """回路 6 个几何值中至少有一个非空（与 _upsert_tower_circuits_from_legacy_row 的 has_value 同口径）。"""
    if not isinstance(layer, dict):
        return False
    spacing = layer.get("phase_spacing_m") if isinstance(layer.get("phase_spacing_m"), dict) else {}
    height = layer.get("phase_height_m") if isinstance(layer.get("phase_height_m"), dict) else {}
    return any(
        _parse_float(item) is not None
        for item in (
            spacing.get("upper"), spacing.get("middle"), spacing.get("lower"),
            height.get("upper"), height.get("middle"), height.get("lower"),
        )
    )


def _circuit_layer_complete(layer: dict[str, Any] | None) -> bool:
    """回路 6 个几何值齐全（与 atp_egm_trip_rate._circuit_geometry 的「有效回路」同口径）。"""
    if not isinstance(layer, dict):
        return False
    spacing = layer.get("phase_spacing_m") if isinstance(layer.get("phase_spacing_m"), dict) else {}
    height = layer.get("phase_height_m") if isinstance(layer.get("phase_height_m"), dict) else {}
    return all(_parse_float(spacing.get(k)) is not None for k in _CIRCUIT_SPACING_FIELDS) and all(
        _parse_float(height.get(k)) is not None for k in _CIRCUIT_HEIGHT_FIELDS
    )


def _merge_import_circuit_layer(
    existing: dict[str, Any] | None,
    file_layer: dict[str, Any] | None,
) -> dict[str, Any]:
    """按写库逻辑合并回路几何：文件有值时字段级覆盖（缺失字段写 None），否则保留库里已有值。"""
    base = existing if isinstance(existing, dict) else {}
    merged = {
        "phase_spacing_m": dict(base.get("phase_spacing_m") or {}),
        "phase_height_m": dict(base.get("phase_height_m") or {}),
    }
    file_layer = file_layer if isinstance(file_layer, dict) else {}
    spacing = file_layer.get("phase_spacing_m") if isinstance(file_layer.get("phase_spacing_m"), dict) else {}
    height = file_layer.get("phase_height_m") if isinstance(file_layer.get("phase_height_m"), dict) else {}
    if not _circuit_layer_exists(file_layer):
        return merged
    # _upsert_tower_circuits_from_legacy_row 在 has_value 时把 6 个字段全部按文件值（缺失→None）覆盖，
    # 这里用同样的口径计算「最终几何」，确保校验看见的就是入库后 EGM 会看见的几何。
    merged["phase_spacing_m"] = {k: spacing.get(k) for k in _CIRCUIT_SPACING_FIELDS}
    merged["phase_height_m"] = {k: height.get(k) for k in _CIRCUIT_HEIGHT_FIELDS}
    return merged


def _suggested_tower_type(circuit_count: int) -> str:
    return {1: "单回塔型", 2: "guxing", 4: "sihuita"}.get(circuit_count, "与回路数匹配的塔型")


def _validate_tower_import_batch(
    db: Session,
    *,
    parsed_rows: list[tuple[int, dict[str, str]]],
    tower_by_seq: dict[int, LineTower],
    tower_by_no: dict[str, LineTower],
    max_errors: int = IMPORT_VALIDATION_MAX_ERRORS,
) -> None:
    """写库前整包强校验：塔型可识别、回路几何齐全、回路数与塔型匹配。

    只做只读查询，不修改任何对象；任一数据行不通过即抛 400，由调用方保证「零写入」。
    更新已有塔时按最终几何判断：数据库已有回路 ∪ 本次文件回路（文件同名字段覆盖）。
    """
    from .atp_egm_trip_rate import (
        circuit_geometry_mismatch,
        expected_circuits_for_tower,
        is_tower_type_recognizable,
    )

    errors: list[str] = []
    groups: dict[tuple[Any, ...], _TowerImportValidationGroup] = {}
    group_order: list[tuple[Any, ...]] = []
    seen_seq: dict[int, tuple[Any, ...]] = {}
    seen_no: dict[str, tuple[Any, ...]] = {}

    for row_index, row in parsed_rows:
        seq_no = _parse_int(row.get("序号"))
        tower_no = _normalize_str(row.get("塔号"))
        if seq_no is None or not tower_no:
            continue  # 写库循环按既有逻辑跳过并计入 skipped/warnings
        tower_from_seq = tower_by_seq.get(seq_no)
        tower_from_no = tower_by_no.get(tower_no)
        if tower_from_seq and tower_from_no and tower_from_seq.id != tower_from_no.id:
            continue  # 序号/塔号映射冲突：写库循环同样跳过
        tower = tower_from_seq or tower_from_no

        source_model_name = _normalize_str(row.get("杆塔模型"))
        model_defaults = _load_tower_model_defaults_from_row(db, source_row=row, source_model_name=source_model_name)
        tower_type = _pick_optional_value(
            _pick_optional_value(_normalize_str(row.get("塔形")), _normalize_str(row.get("直线或耐张杆塔"))),
            model_defaults.get("tower_type") if model_defaults else None,
        )
        if not tower_type or not is_tower_type_recognizable(tower_type):
            errors.append(
                f"第 {row_index} 行 塔号 {tower_no}：无法识别塔型（塔形为空/「直线」），"
                f"请填写完整塔型编码（如 s35guxing）或指定带塔型的杆塔模型"
            )
            continue

        if tower is not None:
            key: tuple[Any, ...] = ("db", tower.id)
        else:
            # 文件内重复的序号/塔号归到同一组，按最终几何一起判断
            key = seen_seq.get(seq_no) or seen_no.get(tower_no) or ("new", seq_no, tower_no)
        seen_seq[seq_no] = key
        seen_no[tower_no] = key

        group = groups.get(key)
        if group is None:
            layers: dict[str, dict[str, Any]] = {}
            if tower is not None:
                existing_circuits = db.execute(
                    select(TowerCircuit).where(TowerCircuit.tower_id == tower.id)
                ).scalars().all()
                existing_geo = _build_circuit_geometry_from_children(existing_circuits)
                for circuit_key in _CIRCUIT_KEYS:
                    layer = existing_geo.get(circuit_key)
                    layers[circuit_key] = {
                        "phase_spacing_m": dict(layer.get("phase_spacing_m") or {}) if isinstance(layer, dict) else {},
                        "phase_height_m": dict(layer.get("phase_height_m") or {}) if isinstance(layer, dict) else {},
                    }
            else:
                layers = {
                    circuit_key: {"phase_spacing_m": {}, "phase_height_m": {}}
                    for circuit_key in _CIRCUIT_KEYS
                }
            group = _TowerImportValidationGroup(
                row_index=row_index,
                tower_no=tower_no,
                tower_type=tower_type,
                layers=layers,
            )
            groups[key] = group
            group_order.append(key)

        # 同塔多行时最后一行塔型生效（与写库循环一致）
        group.tower_type = tower_type
        geometry = _build_circuit_geometry(row)
        for circuit_key in _CIRCUIT_KEYS:
            group.layers[circuit_key] = _merge_import_circuit_layer(
                group.layers.get(circuit_key), geometry.get(circuit_key)
            )

    for key in group_order:
        group = groups[key]
        layers = group.layers
        partial = [
            circuit_key
            for circuit_key in _CIRCUIT_KEYS
            if _circuit_layer_exists(layers.get(circuit_key)) and not _circuit_layer_complete(layers.get(circuit_key))
        ]
        if partial:
            for circuit_key in partial:
                errors.append(
                    f"第 {group.row_index} 行 塔号 {group.tower_no}：{circuit_key} 回几何不完整"
                    f"（相中距/相高需 3+3 项全部填写）"
                )
            continue  # 半套几何已足以拦截，不再叠加回路数错配错误

        expected = expected_circuits_for_tower(group.tower_type)
        if expected is None:
            continue  # 直流/特型塔无回路数约束（塔型可识别，放行）
        actual = sum(1 for circuit_key in _CIRCUIT_KEYS if _circuit_layer_complete(layers.get(circuit_key)))
        base_tower = {"circuit_geometry_json": {circuit_key: layers[circuit_key] for circuit_key in _CIRCUIT_KEYS}}
        if circuit_geometry_mismatch(group.tower_type, base_tower) is not None:
            errors.append(
                f"第 {group.row_index} 行 塔号 {group.tower_no}：塔型「{group.tower_type}」期望 {expected} 回，"
                f"实际导入 {actual} 回几何，请核对 I/II/III/IV 回相中距/相高或改用 {_suggested_tower_type(actual)}"
            )

    if errors:
        total = len(errors)
        shown = errors[:max_errors]
        detail = (
            f"杆塔导入校验未通过（共 {total} 处错误，以下显示前 {len(shown)} 条）：\n"
            + "\n".join(f"{idx}. {message}" for idx, message in enumerate(shown, start=1))
        )
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=localize_backend_text(detail))


def import_line_towers_from_csv(
    db: Session,
    *,
    line: Line,
    file: UploadFile | None = None,
    temp_file_id: str | None = None,
    actor_user_id: str,
) -> LineTowerImportResponse:
    if temp_file_id:
        from ..core.file_upload import resolve_temp_file

        content, source_name = resolve_temp_file(temp_file_id, actor_user_id)
    else:
        if file is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="缺少文件，请提供 file 或 temp_file_id",
            )
        content = file.file.read()
        source_name = file.filename or ""
    if not content:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件为空")

    # 兼容 csv / xlsx 两种格式：按原始文件名扩展名分流解析，
    # 统一产出二维字符串表（与既有 CSV 行解析共用同一套表头定位/行处理逻辑）。
    extension = (source_name or "").rsplit(".", 1)[-1].lower() if "." in (source_name or "") else ""
    if extension == "xlsx":
        rows = _read_xlsx_rows(content)
    else:
        text = _decode_csv_bytes(content)
        rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件没有数据行")

    # 台账导出文件常以 <TGanTa> 等占位行开头（其后才是真实表头），
    # 向下扫描定位同时包含「序号」「塔号」的表头行（兼容英文导出表头 Seq No./Tower No.），
    # 避免整表解析失败。
    header_index = 0
    is_english_header = False
    while header_index < len(rows):
        candidate = rows[header_index]
        if "序号" in candidate and "塔号" in candidate:
            break
        if "Seq No." in candidate and "Tower No." in candidate:
            is_english_header = True
            break
        header_index += 1
    # 对齐 C# MyLoad_GanTas：整表找不到「序号/塔号」表头时，按固定列序（1-63 列）解析，所有行均视为数据行。
    positional_parsing = header_index >= len(rows)
    if positional_parsing:
        header_index = -1
        raw_header = list(LINE_TOWER_CSV_HEADERS_63)
    else:
        raw_header = rows[header_index]
        if not raw_header:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="CSV header is empty")
        # 英文导出表头 → 按列位置规整为中文列名，保证后续按中文列名取值逻辑一致。
        if is_english_header:
            raw_header = _remap_english_csv_header(raw_header)

    max_row_len = max((len(row) for row in rows[header_index + 1 :]), default=len(raw_header))
    header = list(raw_header)
    extra_headers: list[str] = []
    if max_row_len > len(header):
        extra_count = max_row_len - len(header)
        extra_headers = [f"__extra_col_{idx}" for idx in range(1, extra_count + 1)]
        header.extend(extra_headers)

    stats = CsvImportStats()
    if positional_parsing:
        stats.warnings = stats.warnings or []
        stats.warnings.append(localize_backend_text("未找到「序号/塔号」表头，已按固定列序（1-63 列）解析"))
    existing_towers = db.execute(select(LineTower).where(LineTower.line_id == line.id)).scalars().all()
    tower_by_seq = {item.seq_no: item for item in existing_towers}
    tower_by_no = {item.tower_no: item for item in existing_towers}

    # 先把所有数据行解析成 (行号, 行字典)，写库前整包强校验通过才进入下面的写库循环，
    # 避免塔型/回路错配时产生半截导入。
    parsed_rows: list[tuple[int, dict[str, str]]] = []
    for row_index, source_row in enumerate(rows[header_index + 1 :], start=header_index + 2):
        row_values = source_row + [""] * (len(header) - len(source_row))
        row = {name: row_values[idx] for idx, name in enumerate(header)}
        if all(not str(value).strip() for value in row.values()):
            continue
        parsed_rows.append((row_index, row))

    # 线路级元数据只取真正会入库的杆塔行（有效序号+塔号且无映射冲突），
    # 避免首行说明/占位/被跳过行污染线路级参数（如雷电流幅值默认值）。
    metadata_rows = [
        row
        for _row_index, row in parsed_rows
        if _is_importable_tower_row(row, tower_by_seq=tower_by_seq, tower_by_no=tower_by_no)
    ]

    _validate_tower_import_batch(
        db,
        parsed_rows=parsed_rows,
        tower_by_seq=tower_by_seq,
        tower_by_no=tower_by_no,
    )

    for row_index, row in parsed_rows:
        seq_no = _parse_int(row.get("序号"))
        tower_no = _normalize_str(row.get("塔号"))
        if seq_no is None or not tower_no:
            stats.skipped_count += 1
            if stats.warnings is not None:
                stats.warnings.append(localize_backend_text(f"第 {row_index} 行缺少有效的序号/塔号，已跳过"))
            continue

        tower_from_seq = tower_by_seq.get(seq_no)
        tower_from_no = tower_by_no.get(tower_no)
        if tower_from_seq and tower_from_no and tower_from_seq.id != tower_from_no.id:
            stats.skipped_count += 1
            if stats.warnings is not None:
                stats.warnings.append(localize_backend_text(f"第 {row_index} 行序号/塔号映射冲突，已跳过"))
            continue

        tower = tower_from_seq or tower_from_no

        is_created = tower is None
        if tower is None:
            tower = LineTower(
                line_id=line.id,
                seq_no=seq_no,
                tower_no=tower_no,
                create_user=actor_user_id,
                create_date=utcnow(),
            )
            db.add(tower)

        tower.seq_no = seq_no
        tower.tower_no = tower_no
        source_model_name = _normalize_str(row.get("杆塔模型"))
        model_defaults = _load_tower_model_defaults_from_row(db, source_row=row, source_model_name=source_model_name)
        tower.tower_model = model_defaults.get("tower_model") if model_defaults else source_model_name
        # LP-560：塔形列优先作为完整塔型编码（参照 C# 的 mTaXing_GanTa，如 d500shangzi/s500guxing），
        # 缺省时回退「直线或耐张杆塔」列（仅直线/耐张），保证旧模板数据兼容。
        tower.tower_type = _pick_optional_value(
            _normalize_str(row.get("塔形")),
            _normalize_str(row.get("直线或耐张杆塔")),
        )
        tower.tower_type = _pick_optional_value(
            tower.tower_type,
            model_defaults.get("tower_type") if model_defaults else None,
        )
        tower.longitude = _parse_float(row.get("经度"))
        tower.latitude = _parse_float(row.get("纬度"))
        tower.altitude_m = _pick_optional_value(_parse_float(row.get("海拔m")), model_defaults.get("altitude_m") if model_defaults else None)
        tower.terrain = _pick_optional_value(_normalize_str(row.get("地形")), model_defaults.get("terrain") if model_defaults else None)
        tower.ground_resistance_ohm = _pick_optional_value(_parse_float(row.get("接地电阻")), model_defaults.get("ground_resistance_ohm") if model_defaults else None)
        # 地闪密度/地面倾角（高程回填）可能已有实测/回填值：文件无有效值时保留杆塔
        # 原值，原值也为空时才用塔型模型默认值兜底，避免重导空列把已回填值清成 NULL
        # 或被模型默认值覆盖。
        tower.lightning_density = _pick_optional_value(
            _parse_float(row.get("地闪密度")),
            _pick_optional_value(
                tower.lightning_density,
                model_defaults.get("lightning_density") if model_defaults else None,
            ),
        )
        tower.span_small_m = _pick_optional_value(_parse_float(row.get("小号侧档距")), model_defaults.get("span_small_m") if model_defaults else None)
        tower.span_large_m = _pick_optional_value(_parse_float(row.get("大号侧档距")), model_defaults.get("span_large_m") if model_defaults else None)
        tower.slope_1 = _pick_optional_value(
            _parse_float(row.get("地面倾角1")),
            _pick_optional_value(tower.slope_1, model_defaults.get("slope_1") if model_defaults else None),
        )
        tower.slope_2 = _pick_optional_value(
            _parse_float(row.get("地面倾角2")),
            _pick_optional_value(tower.slope_2, model_defaults.get("slope_2") if model_defaults else None),
        )
        tower.risk_level = _pick_optional_value(_normalize_str(row.get("雷击风险等级")), model_defaults.get("risk_level") if model_defaults else None)
        tower.raw_extra_json = _extract_extra_values(row, extra_headers)
        tower.update_user = actor_user_id
        tower.update_date = utcnow()
        db.flush()
        _upsert_tower_profile_from_legacy_row(
            db,
            tower=tower,
            row=row,
            actor_user_id=actor_user_id,
        )
        _upsert_tower_circuits_from_legacy_row(
            db,
            tower=tower,
            row=row,
            actor_user_id=actor_user_id,
        )
        _upsert_lightning_result_from_legacy_row(
            db,
            tower=tower,
            row=row,
            actor_user_id=actor_user_id,
        )
        _upsert_tower_analysis_from_legacy_row(
            db,
            tower=tower,
            row=row,
            actor_user_id=actor_user_id,
        )

        tower_by_seq[tower.seq_no] = tower
        tower_by_no[tower.tower_no] = tower

        if is_created:
            stats.imported_count += 1
        else:
            stats.updated_count += 1

    _apply_line_metadata_from_csv(
        line,
        metadata_rows,
        actor_user_id=actor_user_id,
        warnings=stats.warnings if stats.warnings is not None else [],
    )

    db.commit()
    tower_count = int(db.scalar(select(func.count()).select_from(LineTower).where(LineTower.line_id == line.id)) or 0)
    _publish_line_change(
        "power-lines.towers.imported",
        {
            "action": "tower_imported",
            "line_id": line.id,
            "imported_count": stats.imported_count,
            "updated_count": stats.updated_count,
            "skipped_count": stats.skipped_count,
        },
    )

    return LineTowerImportResponse(
        line=serialize_line(
            line,
            tower_count=tower_count,
            preparation_json=summarize_line_preparation(db, line, tower_count=tower_count),
        ),
        imported_count=stats.imported_count,
        updated_count=stats.updated_count,
        skipped_count=stats.skipped_count,
        warning_count=len(stats.warnings or []),
        warnings=stats.warnings or [],
    )


# 线路杆塔 CSV 列定义：与 C# 端 GanTaData.MyHead_ToString() 严格对齐（1-63 列同名列序，
# 64/65 列 = 原因分析 / 措施推荐）。导入解析与此常量共用，保证导入导出对称。
LINE_TOWER_CSV_HEADERS_63: tuple[str, ...] = (
    "线路编号",
    "序号",
    "线路名称",
    "电压等级",
    "塔号",
    "杆塔模型",
    "塔形",
    "经度",
    "纬度",
    "I回相序",
    "II回相序",
    "III回相序",
    "IV回相序",
    "A相是否安装避雷器",
    "B相是否安装避雷器",
    "C相是否安装避雷器",
    "接地电阻",
    "左避雷中距m",
    "右避雷中距m",
    "避雷线高度m",
    "绝缘子串长度mm",
    "杆塔呼高m",
    "I回上相中距m",
    "I回中相中距m",
    "I回下相中距m",
    "I回上相高度m",
    "I回中相高度m",
    "I回下相高度m",
    "II回上相中距m",
    "II回中相中距m",
    "II回下相中距m",
    "II回上相高度m",
    "II回中相高度m",
    "II回下相高度m",
    "III回上相中距m",
    "III回中相中距m",
    "III回下相中距m",
    "III回上相高度m",
    "III回中相高度m",
    "III回下相高度m",
    "IV回上相中距m",
    "IV回中相中距m",
    "IV回下相中距m",
    "IV回上相高度m",
    "IV回中相高度m",
    "IV回下相高度m",
    "小号侧档距",
    "大号侧档距",
    "电角度",
    "雷电流幅值a",
    "雷电流幅值b",
    "地面倾角1",
    "地面倾角2",
    "海拔m",
    "地形",
    "地闪密度",
    "直线或耐张杆塔",
    "绕击反击",
    "反击耐雷水平kA",
    "反击跳闸率(次/100km.a)",
    "绕击耐雷水平kA",
    "绕击跳闸率(次/100km.a)",
    "雷击风险等级",
)

# ZV 改造四变量（波速 / 主材、横材、斜材波阻抗）：逐塔注入列，追加在既有列之后
# （前 63 列与 C# GanTaData.MyHead_ToString() 严格对齐，新增列不改变既有列序）。
LINE_TOWER_ZV_CSV_HEADERS: tuple[str, ...] = (
    "波速(m/s)",
    "主材波阻抗(Ω)",
    "横材波阻抗(Ω)",
    "斜材波阻抗(Ω)",
)
# CSV 列 → extra_profile_json.zv_params 键
_ZV_CSV_FIELDS: tuple[tuple[str, str], ...] = (
    ("波速(m/s)", "wave_speed_m_s"),
    ("主材波阻抗(Ω)", "z_1"),
    ("横材波阻抗(Ω)", "z_2"),
    ("斜材波阻抗(Ω)", "z_3"),
)
# LP-146：旧版表头（塔材波阻抗1/2/3）作为导入别名继续接受，避免存量 CSV 重导时静默丢值。
# 导出统一使用新表头；这里只用于导入端按列名取值的兜底。
_ZV_CSV_LEGACY_HEADERS: dict[str, str] = {
    "主材波阻抗(Ω)": "塔材波阻抗1(Ω)",
    "横材波阻抗(Ω)": "塔材波阻抗2(Ω)",
    "斜材波阻抗(Ω)": "塔材波阻抗3(Ω)",
}
# LP-146：旧英文表头同样按别名映射，存量英文 CSV 导入不丢值。
_LEGACY_EN_ZV_HEADER_ALIASES: dict[str, str] = {
    "Tower material surge impedance 1 (ohm)": "主材波阻抗(Ω)",
    "Tower material surge impedance 2 (ohm)": "横材波阻抗(Ω)",
    "Tower material surge impedance 3 (ohm)": "斜材波阻抗(Ω)",
}

LINE_TOWER_CSV_HEADERS: tuple[str, ...] = (
    *LINE_TOWER_CSV_HEADERS_63,
    "原因分析",
    "措施推荐",
    *LINE_TOWER_ZV_CSV_HEADERS,
)


def _remap_english_csv_header(raw_header: list[str]) -> list[str]:
    """英文导出表头 → 中文列名（按列位置对齐）。

    英文表头由 LINE_TOWER_CSV_HEADERS_EN 生成，与中文表头 LINE_TOWER_CSV_HEADERS
    严格按位置对齐；仅当逐列与英文表头一致时才替换为中文列名，避免误伤用户自定义列。
    LP-146 起旧英文表头（Tower material surge impedance 1/2/3）也按别名映射到新中文列名，
    保证存量英文 CSV 重导不丢值。
    """
    en_headers = list(LINE_TOWER_CSV_HEADERS_EN)
    cn_headers = list(LINE_TOWER_CSV_HEADERS)
    remapped: list[str] = []
    for idx, cell in enumerate(raw_header):
        if idx < len(en_headers) and idx < len(cn_headers) and cell == en_headers[idx]:
            remapped.append(cn_headers[idx])
        elif cell in _LEGACY_EN_ZV_HEADER_ALIASES:
            remapped.append(_LEGACY_EN_ZV_HEADER_ALIASES[cell])
        else:
            remapped.append(cell)
    return remapped


_CIRCUIT_KEY_BY_NO: dict[int, str] = {1: "I", 2: "II", 3: "III", 4: "IV"}


def _circuit_layer_has_geometry(layer: Any) -> bool:
    """几何层是否带任一非空值（相间距 / 相高度）。

    导入端为「只有相序、没有几何」的回路也会建 TowerCircuit 行，这类空层不参与
    任何计算，导出时也不应把它当成该塔真实存在的回路。
    """
    if not isinstance(layer, dict):
        return False
    for group_name in ("phase_spacing_m", "phase_height_m"):
        group = layer.get(group_name)
        if isinstance(group, dict) and any(item is not None for item in group.values()):
            return True
    return False


def _export_circuit_phase_sequence(
    circuit_no: int,
    *,
    circuit_by_no: dict[int, Any],
    circuit_geometry: dict[str, Any],
    profile: TowerProfile | None,
    line_phase_sequence: Any,
) -> str:
    """导出某回相序；该塔没有该回实际几何时输出空串。

    历史问题：1 回线路导出时 II/III/IV 列会从 profile.phase_sequence_2/3/4（历史
    遗留的 ABC）兜底填值，导入端只要相序非空就建回路 → 1 回被放大成 4 回，多出
    3 条空几何回路（影响几何层数与前端展示）。
    """
    key = _CIRCUIT_KEY_BY_NO[circuit_no]
    if circuit_no > 1 and circuit_by_no and not _circuit_layer_has_geometry(circuit_geometry.get(key)):
        return ""
    circuit = circuit_by_no.get(circuit_no)
    value = _pick_export_value(
        circuit.phase_sequence if circuit is not None else None,
        getattr(profile, f"phase_sequence_{circuit_no}", None) if profile is not None else None,
        _safe_dict(line_phase_sequence).get(key),
    )
    return _normalize_str(value) or ""


def _pick_positive_float(*values: Any) -> float | None:
    """导出物理距离时把 0 / 负数视为缺失。

    避雷线中距为 0 会让 ATP 地线横担分布参数支路长度为 0（KILL=78）；留空反而能
    触发引擎侧「丢弃非正、保留模型自带值」的兜底。
    """
    for value in values:
        parsed = float(value) if isinstance(value, (int, float)) else _parse_float(value)
        if parsed is not None and parsed > 0:
            return parsed
    return None


def export_line_towers_to_csv(db: Session, *, line: Line, lang: str = "zh") -> tuple[str, bytes]:
    towers = db.execute(
        select(LineTower)
        .where(LineTower.line_id == line.id)
        .order_by(LineTower.seq_no.asc(), LineTower.id.asc())
    ).scalars().all()

    tower_ids = [tower.id for tower in towers]
    profile_map = {
        profile.tower_id: profile
        for profile in (
            db.execute(select(TowerProfile).where(TowerProfile.tower_id.in_(tower_ids))).scalars().all()
            if tower_ids
            else []
        )
    }
    headers = list(LINE_TOWER_CSV_HEADERS_EN) if lang == "en" else list(LINE_TOWER_CSV_HEADERS)

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(headers)

    for tower in towers:
        profile = profile_map.get(tower.id)
        circuit_by_no = {item.circuit_no: item for item in tower.circuits}
        circuit_geometry = _build_circuit_geometry_from_children(tower.circuits)
        extra_profile = _safe_dict(profile.extra_profile_json) if profile is not None else {}
        circuit_phase_sequence = [
            _export_circuit_phase_sequence(
                circuit_no,
                circuit_by_no=circuit_by_no,
                circuit_geometry=circuit_geometry,
                profile=profile,
                line_phase_sequence=line.phase_sequence_json,
            )
            for circuit_no in (1, 2, 3, 4)
        ]
        lightning_result = tower.lightning_result
        analysis = tower.analysis
        row = [
            line.code,
            tower.seq_no,
            line.name,
            line.voltage_kv or "",
            tower.tower_no,
            tower.tower_model or "",
            tower.tower_type or "",
            _to_csv_number(tower.longitude),
            _to_csv_number(tower.latitude),
            circuit_phase_sequence[0],
            circuit_phase_sequence[1],
            circuit_phase_sequence[2],
            circuit_phase_sequence[3],
            _normalize_str(_pick_export_value(profile.arrester_a if profile else None, _safe_dict(line.arrester_install_json).get("A"))) or "",
            _normalize_str(_pick_export_value(profile.arrester_b if profile else None, _safe_dict(line.arrester_install_json).get("B"))) or "",
            _normalize_str(_pick_export_value(profile.arrester_c if profile else None, _safe_dict(line.arrester_install_json).get("C"))) or "",
            _to_csv_number(tower.ground_resistance_ohm),
            # 左/右避雷中距：以 extra_profile_json.lightning_wire 的真实值为准（LP-570 起
            # 的存放位置）；protection_angle_*_deg 仅作历史数据兼容兜底，且 0 视为缺失。
            _to_csv_number(
                _pick_positive_float(
                    _read_nested_value(extra_profile, "lightning_wire", "left_mid_distance_m"),
                    profile.protection_angle_left_deg if profile else None,
                )
            ),
            _to_csv_number(
                _pick_positive_float(
                    _read_nested_value(extra_profile, "lightning_wire", "right_mid_distance_m"),
                    profile.protection_angle_right_deg if profile else None,
                )
            ),
            _to_csv_number(_pick_export_float(profile.shield_wire_height_m if profile else None, _read_nested_value(circuit_geometry, "lightning_wire", "height_m"))),
            _to_csv_number(_pick_export_float(profile.insulator_length_m if profile else None, _read_nested_value(circuit_geometry, "insulator_length_mm"))),
            _to_csv_number(_pick_export_float(profile.call_height_m if profile else None, _read_nested_value(circuit_geometry, "tower_height_m"))),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_spacing_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_spacing_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_spacing_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_height_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_height_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "I", "phase_height_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_spacing_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_spacing_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_spacing_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_height_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_height_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "II", "phase_height_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_spacing_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_spacing_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_spacing_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_height_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_height_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "III", "phase_height_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_spacing_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_spacing_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_spacing_m", "lower")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_height_m", "upper")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_height_m", "middle")),
            _to_csv_number(_read_nested_value(circuit_geometry, "IV", "phase_height_m", "lower")),
            _to_csv_number(tower.span_small_m),
            _to_csv_number(tower.span_large_m),
            _to_csv_number(
                _pick_export_float(
                    profile.angle_deg if profile else None,
                    lightning_result.angle_deg if lightning_result else None,
                    _safe_dict(line.lightning_param_json).get("电角度"),
                )
            ),
            _to_csv_number(
                _pick_export_float(
                    profile.current_a if profile else None,
                    lightning_result.current_a_ka if lightning_result else None,
                    _safe_dict(line.lightning_param_json).get("雷电流幅值a"),
                )
            ),
            _to_csv_number(
                _pick_export_float(
                    profile.current_b if profile else None,
                    lightning_result.current_b_ka if lightning_result else None,
                    _safe_dict(line.lightning_param_json).get("雷电流幅值b"),
                )
            ),
            _to_csv_number(tower.slope_1),
            _to_csv_number(tower.slope_2),
            _to_csv_number(tower.altitude_m),
            tower.terrain or "",
            _to_csv_number(tower.lightning_density),
            _normalize_str(_pick_export_value(profile.structure_kind if profile else None, tower.tower_type)) or "",
            _normalize_str(_pick_export_value(profile.stroke_mode if profile else None, str(lightning_result.counterstroke_indicator) if lightning_result and lightning_result.counterstroke_indicator is not None else None)) or "",
            _to_csv_number(lightning_result.counterstroke_withstand_ka if lightning_result else None),
            _to_csv_number(lightning_result.counterstroke_trip_rate if lightning_result else None),
            _to_csv_number(lightning_result.shielding_withstand_ka if lightning_result else None),
            _to_csv_number(lightning_result.shielding_trip_rate if lightning_result else None),
            _normalize_str(_pick_export_value(tower.risk_level, lightning_result.risk_level if lightning_result else None)) or "",
            _escape_multiline(_normalize_str(analysis.cause_analysis) or "") if analysis else "",
            _escape_multiline(_normalize_str(analysis.mitigation_recommendation) or "") if analysis else "",
            # ZV 改造四变量（逐塔注入值；未注入留空，导入时为空不覆盖）
            *[
                _to_csv_number(_read_nested_value(extra_profile, "zv_params", zv_key))
                for _header, zv_key in _ZV_CSV_FIELDS
            ],
        ]
        if lang == "en":
            # 枚举值列:避雷器(13-15)、地形(54)、直线/耐张(56)、绕击/反击(57)、风险等级(62)
            for idx in (13, 14, 15, 54, 56, 57, 62):
                row[idx] = translate_csv_cell(row[idx], "en")
            # 分析文本列:原因分析(63)、措施推荐(64)
            row[63] = translate_analysis_text(row[63], "en")
            row[64] = translate_analysis_text(row[64], "en")
        writer.writerow(row)

    filename = f"{line.code}_towers_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
    return filename, output.getvalue().encode("utf-8")



def _load_line_estimated_lengths(db: Session, line_ids: list[str]) -> dict[str, float]:
    """Batch load each line's estimated length (km) from tower coordinates.

    Mirrors the frontend `buildRouteSegments` / `estimateRouteLengthKm` logic in
    `web/src/lib/power-line-route.ts` + `web/src/components/power-line-cesium-map.tsx`:
    towers are ordered by seq_no, invalid coordinates break the route into
    segments, and the haversine distance of consecutive towers within each
    segment is summed.
    """
    if not line_ids:
        return {}
    rows = db.execute(
        select(LineTower.line_id, LineTower.seq_no, LineTower.longitude, LineTower.latitude)
        .where(LineTower.line_id.in_(line_ids))
        .order_by(LineTower.line_id.asc(), LineTower.seq_no.asc())
    ).all()

    result: dict[str, float] = {}
    current_line: str | None = None
    valid_points: list[tuple[float, float]] = []

    def flush_segment() -> None:
        nonlocal valid_points
        if current_line is not None and valid_points:
            result[current_line] = result.get(current_line, 0.0) + _sum_consecutive_distances(valid_points)
            valid_points = []

    for line_id, _, longitude, latitude in rows:
        if line_id != current_line:
            flush_segment()
            current_line = line_id
        if _is_valid_geo(longitude, latitude):
            valid_points.append((float(latitude), float(longitude)))
        else:
            flush_segment()
    flush_segment()
    return result


def _is_valid_geo(longitude: float | None, latitude: float | None) -> bool:
    if longitude is None or latitude is None:
        return False
    if math.isnan(longitude) or math.isnan(latitude):
        return False
    if longitude < -180 or longitude > 180:
        return False
    if latitude < -90 or latitude > 90:
        return False
    return True


def _sum_consecutive_distances(points: list[tuple[float, float]]) -> float:
    if len(points) < 2:
        return 0.0
    total = 0.0
    for index in range(1, len(points)):
        lat1, lon1 = points[index - 1]
        lat2, lon2 = points[index]
        total += _haversine_km(lat1, lon1, lat2, lon2)
    return total


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius_km = 6371.0
    lat1_rad = math.radians(lat1)
    lat2_rad = math.radians(lat2)
    delta_lat = lat2_rad - lat1_rad
    delta_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(delta_lat / 2.0) ** 2
        + math.cos(lat1_rad) * math.cos(lat2_rad) * (math.sin(delta_lon / 2.0) ** 2)
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(1.0 - a, 0.0)))
    return radius_km * c


def _is_importable_tower_row(
    row: dict[str, str],
    *,
    tower_by_seq: dict[int, LineTower],
    tower_by_no: dict[str, LineTower],
) -> bool:
    seq_no = _parse_int(row.get("序号"))
    tower_no = _normalize_str(row.get("塔号"))
    if seq_no is None or not tower_no:
        return False
    tower_from_seq = tower_by_seq.get(seq_no)
    tower_from_no = tower_by_no.get(tower_no)
    if tower_from_seq and tower_from_no and tower_from_seq.id != tower_from_no.id:
        return False
    return True


def _first_parseable_float(rows: list[dict[str, str]], key: str) -> float | None:
    for row in rows:
        value = _parse_float(row.get(key))
        if value is not None:
            return value
    return None


def _apply_line_metadata_from_csv(
    line: Line,
    rows: list[dict[str, str]] | None,
    *,
    actor_user_id: str,
    warnings: list[str],
) -> None:
    if not rows:
        return
    row = rows[0]

    csv_line_code = _normalize_str(row.get("线路编号"))
    if csv_line_code and csv_line_code != line.code:
        warnings.append(localize_backend_text(f"CSV 线路编号 {csv_line_code} 与当前线路编码 {line.code} 不一致，已保留当前线路编码"))

    csv_line_name = _normalize_str(row.get("线路名称"))
    if csv_line_name:
        line.name = csv_line_name

    voltage = _parse_int(row.get("电压等级"))
    if voltage is not None:
        line.voltage_kv = voltage

    line.phase_sequence_json = {
        "I": _normalize_str(row.get("I回相序")),
        "II": _normalize_str(row.get("II回相序")),
        "III": _normalize_str(row.get("III回相序")),
        "IV": _normalize_str(row.get("IV回相序")),
    }
    line.arrester_install_json = {
        "A": _normalize_str(row.get("A相是否安装避雷器")),
        "B": _normalize_str(row.get("B相是否安装避雷器")),
        "C": _normalize_str(row.get("C相是否安装避雷器")),
    }
    # 线路级参数逐字段取首个可解析的非空值（首行缺失时后续杆塔行可补齐），
    # 采用 merge 更新，空/非数字不覆盖已有值，保留 preparation_sources 等已有键。
    line_params = dict(line.lightning_param_json or {})
    for key in ("电角度", "雷电流幅值a", "雷电流幅值b"):
        value = _first_parseable_float(rows, key)
        if value is not None:
            line_params[key] = value
    line.lightning_param_json = line_params
    line.update_user = actor_user_id
    line.update_date = utcnow()


def _build_circuit_geometry_from_children(circuits: list[TowerCircuit]) -> dict[str, Any]:
    circuit_key_by_no = {1: "I", 2: "II", 3: "III", 4: "IV"}
    result: dict[str, Any] = {}
    for circuit in circuits:
        circuit_key = circuit_key_by_no.get(circuit.circuit_no)
        if circuit_key is None:
            continue
        result[circuit_key] = {
            "phase_spacing_m": {
                "upper": circuit.spacing_upper_m,
                "middle": circuit.spacing_middle_m,
                "lower": circuit.spacing_lower_m,
            },
            "phase_height_m": {
                "upper": circuit.height_upper_m,
                "middle": circuit.height_middle_m,
                "lower": circuit.height_lower_m,
            },
        }
    return result


def _build_lightning_result_dict(item: TowerLightningResult | None) -> dict[str, Any]:
    if item is None:
        return {}
    return {
        "counterstroke_indicator": item.counterstroke_indicator,
        "counterstroke_withstand_ka": item.counterstroke_withstand_ka,
        "counterstroke_trip_rate": item.counterstroke_trip_rate,
        "shielding_withstand_ka": item.shielding_withstand_ka,
        "shielding_trip_rate": item.shielding_trip_rate,
        "angle_deg": item.angle_deg,
        "current_a_ka": item.current_a_ka,
        "current_b_ka": item.current_b_ka,
        "risk_level": item.risk_level,
    }


def _build_analysis_dict(item: TowerAnalysis | None) -> dict[str, Any]:
    if item is None:
        return {}
    return {
        "cause_analysis": item.cause_analysis,
        "mitigation_recommendation": item.mitigation_recommendation,
    }


def _build_circuit_geometry(row: dict[str, str]) -> dict[str, Any]:
    def value(key: str) -> float | None:
        return _parse_float(row.get(key))

    return {
        "I": {
            "phase_spacing_m": {
                "upper": value("I回上相中距m"),
                "middle": value("I回中相中距m"),
                "lower": value("I回下相中距m"),
            },
            "phase_height_m": {
                "upper": value("I回上相高度m"),
                "middle": value("I回中相高度m"),
                "lower": value("I回下相高度m"),
            },
        },
        "II": {
            "phase_spacing_m": {
                "upper": value("II回上相中距m"),
                "middle": value("II回中相中距m"),
                "lower": value("II回下相中距m"),
            },
            "phase_height_m": {
                "upper": value("II回上相高度m"),
                "middle": value("II回中相高度m"),
                "lower": value("II回下相高度m"),
            },
        },
        "III": {
            "phase_spacing_m": {
                "upper": value("III回上相中距m"),
                "middle": value("III回中相中距m"),
                "lower": value("III回下相中距m"),
            },
            "phase_height_m": {
                "upper": value("III回上相高度m"),
                "middle": value("III回中相高度m"),
                "lower": value("III回下相高度m"),
            },
        },
        "IV": {
            "phase_spacing_m": {
                "upper": value("IV回上相中距m"),
                "middle": value("IV回中相中距m"),
                "lower": value("IV回下相中距m"),
            },
            "phase_height_m": {
                "upper": value("IV回上相高度m"),
                "middle": value("IV回中相高度m"),
                "lower": value("IV回下相高度m"),
            },
        },
        "insulator_length_mm": _parse_float(row.get("绝缘子串长度mm")),
        "tower_height_m": _parse_float(row.get("杆塔呼高m")),
        "lightning_wire": {
            "left_mid_distance_m": _parse_float(row.get("左避雷中距m")),
            "right_mid_distance_m": _parse_float(row.get("右避雷中距m")),
            "height_m": _parse_float(row.get("避雷线高度m")),
        },
    }


def _build_lightning_result(row: dict[str, str]) -> dict[str, Any]:
    return {
        "counterstroke_indicator": _parse_float(row.get("绕击反击")),
        "counterstroke_withstand_ka": _parse_float(row.get("反击耐雷水平kA")),
        "counterstroke_trip_rate": _parse_float(row.get("反击跳闸率(次/100km.a)")),
        "shielding_withstand_ka": _parse_float(row.get("绕击耐雷水平kA")),
        "shielding_trip_rate": _parse_float(row.get("绕击跳闸率(次/100km.a)")),
        "risk_level": _normalize_str(row.get("雷击风险等级")),
    }


def _upsert_tower_profile_from_legacy_row(
    db: Session,
    *,
    tower: LineTower,
    row: dict[str, str],
    actor_user_id: str,
) -> None:
    profile = db.execute(select(TowerProfile).where(TowerProfile.tower_id == tower.id)).scalar_one_or_none()
    now = utcnow()
    if profile is None:
        profile = TowerProfile(
            tower_id=tower.id,
            create_date=now,
            create_user=actor_user_id,
            update_date=now,
            update_user=actor_user_id,
        )
        db.add(profile)

    extra_profile_json = dict(profile.extra_profile_json or {})

    profile.phase_sequence_1 = _pick_optional_value(_normalize_str(row.get("I回相序")), profile.phase_sequence_1)
    profile.phase_sequence_2 = _pick_optional_value(_normalize_str(row.get("II回相序")), profile.phase_sequence_2)
    profile.phase_sequence_3 = _pick_optional_value(_normalize_str(row.get("III回相序")), profile.phase_sequence_3)
    profile.phase_sequence_4 = _pick_optional_value(_normalize_str(row.get("IV回相序")), profile.phase_sequence_4)
    profile.arrester_a = _pick_optional_value(_normalize_str(row.get("A相是否安装避雷器")), profile.arrester_a)
    profile.arrester_b = _pick_optional_value(_normalize_str(row.get("B相是否安装避雷器")), profile.arrester_b)
    profile.arrester_c = _pick_optional_value(_normalize_str(row.get("C相是否安装避雷器")), profile.arrester_c)
    # 注意：CSV 没有「保护角」列（1-63 列与 C# 表头严格对齐），「左/右避雷中距m」只
    # 代表避雷线中距。此处曾把中距写进 protection_angle_*_deg，导致保护角被污染
    # （且该值又是 ATP 中距缺失时的 x = h*tan(alpha) 兜底来源，会二次致错）。
    profile.shield_wire_height_m = _pick_optional_value(_parse_float(row.get("避雷线高度m")), profile.shield_wire_height_m)
    profile.insulator_length_m = _pick_optional_value(_parse_float(row.get("绝缘子串长度mm")), profile.insulator_length_m)
    profile.call_height_m = _pick_optional_value(_parse_float(row.get("杆塔呼高m")), profile.call_height_m)
    profile.angle_deg = _pick_optional_value(_parse_float(row.get("电角度")), profile.angle_deg)
    profile.current_a = _pick_optional_value(_parse_float(row.get("雷电流幅值a")), profile.current_a)
    profile.current_b = _pick_optional_value(_parse_float(row.get("雷电流幅值b")), profile.current_b)
    profile.structure_kind = _pick_optional_value(_normalize_str(row.get("直线或耐张杆塔")), profile.structure_kind)
    profile.stroke_mode = _pick_optional_value(_normalize_str(row.get("绕击反击")), profile.stroke_mode)

    cause_analysis = _normalize_str(row.get("原因分析"))
    mitigation_recommendation = _normalize_str(row.get("措施推荐"))
    if cause_analysis is not None:
        extra_profile_json["cause_analysis"] = cause_analysis
    if mitigation_recommendation is not None:
        extra_profile_json["mitigation_recommendation"] = mitigation_recommendation
    # LP-570 避雷线中距写入 extra_profile_json.lightning_wire：fl-analysis 快照组装
    # (_build_profile_json) 与防雷计算 (_merge_geometry_layers) 依赖该键取真实中距；
    # 此前仅借用 protection_angle_*_deg 字段存储，计算链路拿不到 → 耦合系数偏差。
    lightning_wire = extra_profile_json.get("lightning_wire") if isinstance(extra_profile_json.get("lightning_wire"), dict) else {}
    _lw_left = _parse_float(row.get("左避雷中距m"))
    _lw_right = _parse_float(row.get("右避雷中距m"))
    _lw_height = _parse_float(row.get("避雷线高度m"))
    # 中距 0 / 负数无物理意义（ATP 地线横担支路长度 0 → KILL=78），按缺失处理，
    # 避免旧导出的「0」再次污染计算链路。
    if _lw_left is not None and _lw_left > 0:
        lightning_wire["left_mid_distance_m"] = _lw_left  # type: ignore[index]
    if _lw_right is not None and _lw_right > 0:
        lightning_wire["right_mid_distance_m"] = _lw_right  # type: ignore[index]
    if _lw_height is not None:
        lightning_wire["height_m"] = _lw_height  # type: ignore[index]
    if lightning_wire:
        extra_profile_json["lightning_wire"] = lightning_wire
    # ZV 改造四变量：CSV 新增列（追加在末尾）落到 extra_profile_json.zv_params。
    # 空/非正数视为「未注入」→ 不写不删，避免旧版 65 列文件重导时清掉已有注入值。
    zv_values: dict[str, float] = {}
    for header, zv_key in _ZV_CSV_FIELDS:
        raw_value = row.get(header)
        if raw_value is None or not str(raw_value).strip():
            # LP-146 向后兼容：存量 CSV 仍用旧表头「塔材波阻抗1/2/3(Ω)」
            raw_value = row.get(_ZV_CSV_LEGACY_HEADERS.get(header, header))
        parsed = _parse_float(raw_value)
        if parsed is not None and parsed > 0:
            zv_values[zv_key] = parsed
    if zv_values:
        existing_zv = extra_profile_json.get("zv_params")
        merged_zv = dict(existing_zv) if isinstance(existing_zv, dict) else {}
        merged_zv.update(zv_values)
        extra_profile_json["zv_params"] = merged_zv
    profile.extra_profile_json = extra_profile_json
    profile.update_date = now
    profile.update_user = actor_user_id


def _upsert_tower_circuits_from_legacy_row(
    db: Session,
    *,
    tower: LineTower,
    row: dict[str, str],
    actor_user_id: str,
) -> None:
    geometry = _build_circuit_geometry(row)
    existing = db.execute(select(TowerCircuit).where(TowerCircuit.tower_id == tower.id)).scalars().all()
    existing_by_no = {item.circuit_no: item for item in existing}
    now = utcnow()
    circuit_no_by_key = {"I": 1, "II": 2, "III": 3, "IV": 4}
    for circuit_key in ("I", "II", "III", "IV"):
        layer = geometry.get(circuit_key)
        if not isinstance(layer, dict):
            continue
        spacing = layer.get("phase_spacing_m") if isinstance(layer.get("phase_spacing_m"), dict) else {}
        height = layer.get("phase_height_m") if isinstance(layer.get("phase_height_m"), dict) else {}
        has_value = any(
            _parse_float(item) is not None
            for item in (
                spacing.get("upper"),
                spacing.get("middle"),
                spacing.get("lower"),
                height.get("upper"),
                height.get("middle"),
                height.get("lower"),
            )
        )
        circuit_no = circuit_no_by_key[circuit_key]
        phase_sequence = _normalize_str(row.get(f"{circuit_key}回相序"))
        circuit = existing_by_no.get(circuit_no)
        if not has_value:
            # 无几何的行：不新建空回路（相序已写入 TowerProfile.phase_sequence_N 与线路级
            # phase_sequence_json，新建无几何回路会让 1 回线路在导入/导出往返中放大成 4 回）；
            # 对已有回路也只用它更新相序，绝不拿空值覆盖既有几何。
            if circuit is None or not phase_sequence:
                continue
            circuit.phase_sequence = phase_sequence
            circuit.update_date = now
            continue
        if circuit is None:
            circuit = TowerCircuit(
                tower_id=tower.id,
                circuit_no=circuit_no,
                create_date=now,
                update_date=now,
            )
            db.add(circuit)
        circuit.phase_sequence = phase_sequence
        circuit.spacing_upper_m = _parse_float(spacing.get("upper"))
        circuit.spacing_middle_m = _parse_float(spacing.get("middle"))
        circuit.spacing_lower_m = _parse_float(spacing.get("lower"))
        circuit.height_upper_m = _parse_float(height.get("upper"))
        circuit.height_middle_m = _parse_float(height.get("middle"))
        circuit.height_lower_m = _parse_float(height.get("lower"))
        circuit.update_date = now


def _upsert_lightning_result_from_legacy_row(
    db: Session,
    *,
    tower: LineTower,
    row: dict[str, str],
    actor_user_id: str,
) -> None:
    result = _build_lightning_result(row)
    has_value = any(
        value is not None
        for value in (
            result.get("counterstroke_indicator"),
            result.get("counterstroke_withstand_ka"),
            result.get("counterstroke_trip_rate"),
            result.get("shielding_withstand_ka"),
            result.get("shielding_trip_rate"),
            result.get("risk_level"),
        )
    )
    now = utcnow()
    if not has_value:
        return
    existing = db.execute(select(TowerLightningResult).where(TowerLightningResult.tower_id == tower.id)).scalar_one_or_none()
    if existing is None:
        existing = TowerLightningResult(
            tower_id=tower.id,
            create_date=now,
            update_date=now,
        )
        db.add(existing)
    existing.counterstroke_indicator = result.get("counterstroke_indicator")
    existing.counterstroke_withstand_ka = result.get("counterstroke_withstand_ka")
    existing.counterstroke_trip_rate = result.get("counterstroke_trip_rate")
    existing.shielding_withstand_ka = result.get("shielding_withstand_ka")
    existing.shielding_trip_rate = result.get("shielding_trip_rate")
    existing.risk_level = result.get("risk_level")
    existing.update_date = now


def _upsert_tower_analysis_from_legacy_row(
    db: Session,
    *,
    tower: LineTower,
    row: dict[str, str],
    actor_user_id: str,
) -> None:
    cause_analysis = _normalize_str(row.get("原因分析"))
    mitigation_recommendation = _normalize_str(row.get("措施推荐"))
    if cause_analysis is None and mitigation_recommendation is None:
        return
    now = utcnow()
    existing = db.execute(select(TowerAnalysis).where(TowerAnalysis.tower_id == tower.id)).scalar_one_or_none()
    if existing is None:
        existing = TowerAnalysis(
            tower_id=tower.id,
            create_date=now,
            update_date=now,
        )
        db.add(existing)
    existing.cause_analysis = cause_analysis
    existing.mitigation_recommendation = mitigation_recommendation
    existing.update_date = now


def _apply_circuit_payload(tower: LineTower, circuits: list[Any], *, actor_user_id: str) -> None:
    now = utcnow()
    existing_by_no: dict[int, TowerCircuit] = {}
    for item in tower.circuits:
        existing_by_no[item.circuit_no] = item
    seen: set[int] = set()
    for raw in circuits:
        circuit_no = int(getattr(raw, "circuit_no", None) or (raw.get("circuit_no") if isinstance(raw, dict) else None) or 0)
        if circuit_no <= 0:
            continue
        seen.add(circuit_no)
        circuit = existing_by_no.get(circuit_no)
        if circuit is None:
            circuit = TowerCircuit(
                tower_id=tower.id,
                circuit_no=circuit_no,
                create_date=now,
                update_date=now,
            )
            tower.circuits.append(circuit)
        circuit.phase_sequence = _payload_value(raw, "phase_sequence")
        circuit.spacing_upper_m = _payload_number(raw, "spacing_upper_m")
        circuit.spacing_middle_m = _payload_number(raw, "spacing_middle_m")
        circuit.spacing_lower_m = _payload_number(raw, "spacing_lower_m")
        circuit.height_upper_m = _payload_number(raw, "height_upper_m")
        circuit.height_middle_m = _payload_number(raw, "height_middle_m")
        circuit.height_lower_m = _payload_number(raw, "height_lower_m")
        circuit.update_date = now
    for circuit_no in list(existing_by_no):
        if circuit_no not in seen:
            db_remove = existing_by_no[circuit_no]
            tower.circuits.remove(db_remove)


def _apply_lightning_result_payload(tower: LineTower, payload: Any, *, actor_user_id: str) -> None:
    now = utcnow()
    if payload is None:
        return
    result = tower.lightning_result
    if result is None:
        result = TowerLightningResult(
            tower_id=tower.id,
            create_date=now,
            update_date=now,
        )
        tower.lightning_result = result
    result.counterstroke_indicator = _payload_int(payload, "counterstroke_indicator")
    result.counterstroke_withstand_ka = _payload_number(payload, "counterstroke_withstand_ka")
    result.counterstroke_trip_rate = _payload_number(payload, "counterstroke_trip_rate")
    result.shielding_withstand_ka = _payload_number(payload, "shielding_withstand_ka")
    result.shielding_trip_rate = _payload_number(payload, "shielding_trip_rate")
    result.angle_deg = _payload_number(payload, "angle_deg")
    result.current_a_ka = _payload_number(payload, "current_a_ka")
    result.current_b_ka = _payload_number(payload, "current_b_ka")
    result.risk_level = _payload_value(payload, "risk_level")
    result.update_date = now


def _apply_analysis_payload(tower: LineTower, payload: Any, *, actor_user_id: str) -> None:
    now = utcnow()
    if payload is None:
        return
    analysis = tower.analysis
    if analysis is None:
        analysis = TowerAnalysis(
            tower_id=tower.id,
            create_date=now,
            update_date=now,
        )
        tower.analysis = analysis
    analysis.cause_analysis = _payload_value(payload, "cause_analysis")
    analysis.mitigation_recommendation = _payload_value(payload, "mitigation_recommendation")
    analysis.update_date = now


def _payload_value(payload: Any, key: str) -> Any:
    if isinstance(payload, dict):
        return payload.get(key)
    return getattr(payload, key, None)


def _payload_number(payload: Any, key: str) -> float | None:
    value = _payload_value(payload, key)
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _payload_int(payload: Any, key: str) -> int | None:
    value = _payload_value(payload, key)
    if value is None or value == "":
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _extract_extra_values(row: dict[str, str], extra_headers: list[str]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key in extra_headers:
        value = _normalize_str(row.get(key))
        if value is not None:
            result[key] = value
    return result


def _escape_multiline(value: str) -> str:
    """对齐 C# GanTaData.MyToString()：多行字段（原因分析/措施推荐）内的 CR/LF 转义为字面 \\r \\n。"""

    return value.replace("\r", "\\r").replace("\n", "\\n")


def _decode_csv_bytes(content: bytes) -> str:
    """解码 CSV 字节流。

    对齐 C# MyLoad_GanTas：按 CSV_ENCODINGS 顺序尝试，**取解码后文本包含「塔号」的编码**；
    若都不包含（例如无表头文件），则回退到第一个可成功解码的结果，由上层表头校验决定后续处理。
    """

    first_decoded: str | None = None
    for encoding in CSV_ENCODINGS:
        try:
            text = content.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
        if first_decoded is None:
            first_decoded = text
        if "塔号" in text:
            return text
    if first_decoded is not None:
        return first_decoded
    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="CSV encoding is not supported")


def _read_xlsx_rows(content: bytes) -> list[list[str]]:
    """读取 xlsx 工作簿第一个工作表为二维字符串表（行结构与 csv.reader 输出一致）。

    单元格统一转为字符串（None → 空串），供后续表头定位与字段解析复用；
    数据行长度不足时由调用方按表头补齐，超出时由调用方追加 __extra_col_N 占位列。
    """
    try:
        from openpyxl import load_workbook  # type: ignore
    except ImportError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="读取 XLSX 需要 openpyxl；请使用项目的 Python 运行环境",
        ) from exc
    try:
        workbook = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="XLSX 文件解析失败，请确认为有效的 Excel 文件",
        ) from exc
    try:
        sheet = workbook[workbook.sheetnames[0]]
        return [
            ["" if cell is None else str(cell) for cell in values]
            for values in sheet.iter_rows(values_only=True)
        ]
    finally:
        workbook.close()


def _normalize_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    if text in {"-1", "-1.0"}:
        return None
    return text


def _parse_float(value: Any) -> float | None:
    normalized = _normalize_str(value)
    if normalized is None:
        return None
    try:
        return float(normalized)
    except ValueError:
        return None


def _parse_int(value: Any) -> int | None:
    normalized = _normalize_str(value)
    if normalized is None:
        return None
    try:
        return int(float(normalized))
    except ValueError:
        return None


def _optional_str(value: Any) -> str | None:
    """JSON 值 → str | None（数字、字符串均安全）。"""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return text


def _optional_float(value: Any) -> float | None:
    """JSON 值 → float | None（数字或数字字符串）。"""
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _optional_int(value: Any) -> int:
    """JSON 值 → int（非法或缺省返回 0）。"""
    if value is None or value == "":
        return 0
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def _json_dumps_compact(payload: dict[str, Any]) -> str:
    import json

    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def _safe_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    return {}


def _read_nested_value(value: Any, *keys: str) -> Any:
    current: Any = value
    for key in keys:
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    return current


def _pick_export_value(*values: Any) -> Any:
    for value in values:
        if value is None:
            continue
        if isinstance(value, str) and not value.strip():
            continue
        return value
    return None


def _pick_export_float(*values: Any) -> float | None:
    for value in values:
        if isinstance(value, (int, float)):
            return float(value)
        parsed = _parse_float(value)
        if parsed is not None:
            return parsed
    return None


def _to_csv_number(value: float | None) -> str:
    if value is None:
        return ""
    if float(value).is_integer():
        return str(int(value))
    return f"{value:.6f}".rstrip("0").rstrip(".")


def _publish_line_change(event_name: str, payload: dict[str, Any]) -> None:
    _fire_and_forget(
        publish_topic(
            LINE_TOPIC,
            name=event_name,
            payload=payload,
            requires_refetch=["/api/v1/lines"],
            dedupe_key=f"{event_name}:{payload.get('line_id', 'unknown')}",
        )
    )


def _pick_optional_value(primary: Any, fallback: Any) -> Any:
    if primary is None:
        return fallback
    if isinstance(primary, str) and not primary.strip():
        return fallback
    return primary


def _pick_dict_value(primary: dict[str, Any], fallback: dict[str, Any]) -> dict[str, Any]:
    if _has_meaningful_dict_data(primary):
        return primary
    if fallback:
        return fallback
    return {}


def _has_meaningful_dict_data(value: dict[str, Any] | None) -> bool:
    if not value:
        return False
    for item in value.values():
        if item is None:
            continue
        if isinstance(item, dict):
            if _has_meaningful_dict_data(item):
                return True
            continue
        if isinstance(item, list):
            if len(item) > 0:
                return True
            continue
        return True
    return False


def _load_tower_model_defaults(db: Session, model_code: str | None) -> dict[str, Any] | None:
    normalized = _normalize_str(model_code)
    if normalized is None:
        return None
    model = db.execute(
        select(TowerModel).where(
            func.lower(TowerModel.code) == normalized.lower(),
            TowerModel.is_enabled.is_(True),
        )
    ).scalar_one_or_none()
    if not model:
        return None

    return {
        "tower_model": model.code,
        "tower_type": model.tower_type,
        "altitude_m": model.default_altitude_m,
        "terrain": model.default_terrain,
        "ground_resistance_ohm": model.default_ground_resistance_ohm,
        "lightning_density": model.default_lightning_density,
        "span_small_m": model.default_span_small_m,
        "span_large_m": model.default_span_large_m,
        "slope_1": model.default_slope_1,
        "slope_2": model.default_slope_2,
        "risk_level": model.default_risk_level,
        "raw_json": model.default_raw_json or {},
    }


def _load_tower_model_defaults_from_row(
    db: Session,
    *,
    source_row: dict[str, str],
    source_model_name: str | None,
) -> dict[str, Any] | None:
    from .tower_model_service import derive_tower_model_code_from_legacy, derive_tower_model_default_values_from_legacy_row

    model_code = derive_tower_model_code_from_legacy(source_model_name or "")
    model_defaults = _load_tower_model_defaults(db, model_code)
    if model_defaults:
        return model_defaults

    if not model_code:
        return None

    fallback = derive_tower_model_default_values_from_legacy_row(source_row)
    if not fallback:
        return None
    return {
        "tower_model": model_code,
        "tower_type": fallback.get("tower_type"),
        "altitude_m": fallback.get("altitude_m"),
        "terrain": fallback.get("terrain"),
        "ground_resistance_ohm": fallback.get("ground_resistance_ohm"),
        "lightning_density": fallback.get("lightning_density"),
        "span_small_m": fallback.get("span_small_m"),
        "span_large_m": fallback.get("span_large_m"),
        "slope_1": fallback.get("slope_1"),
        "slope_2": fallback.get("slope_2"),
        "risk_level": fallback.get("risk_level"),
        "raw_json": fallback.get("raw_json") or {},
    }


def _fire_and_forget(coro: object) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    loop.create_task(coro)


def _generate_line_code(db: Session) -> str:
    date_part = utcnow().strftime("%Y%m%d")
    for _ in range(20):
        candidate = f"{LINE_CODE_PREFIX}-{date_part}-{uuid4().hex[:6].upper()}"
        if not get_line_by_code(db, candidate):
            return candidate
    raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to generate unique line code")
