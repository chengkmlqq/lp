"""base_tower / profile 装配器（真实线路杆塔路径的唯一出口）。

下游防雷计算需要 base_tower + profile 两份 JSON；历史上有「真实线路杆塔」
与「测试线路（单塔基准）」两条装配路径，模型测试下线后仅保留真实杆塔路径，
所有字段仍集中在此模块装配，避免多处实现漂移。

单位口径：insulator_length_m 在 TowerProfile 按毫米入库，下游按「值 > 100
视为毫米」换算；其余长度一律米，角度一律度。
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Mapping

_CIRCUIT_KEYS = {1: "I", 2: "II", 3: "III", 4: "IV"}


# --------------------------------------------------------------------------------------
# 历史脏数据兼容：*_json 字段可能被误存为 JSON 字符串（如导入链路 json.dumps 落库），
# 装配 base_tower 时统一归一化为 dict，避免下游 raw_extra.get() 抛
# 'str' object has no attribute 'get'（对齐 fl_analysis_service._ensure_json_object，
# 此处独立定义以避免循环导入）。
# --------------------------------------------------------------------------------------


def _ensure_json_object(value: Any) -> dict[str, Any]:
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return {}
        return dict(parsed) if isinstance(parsed, Mapping) else {}
    return {}


# --------------------------------------------------------------------------------------
# 几何组装（按字段协议装配，接受任何具备同名属性的对象）
# --------------------------------------------------------------------------------------


def build_geometry_layers(circuits: Iterable[Any] | None) -> dict[str, Any]:
    """``circuits`` → ``{"I": {phase_spacing_m, phase_height_m}, "II": ...}``。

    接受任何具备 ``circuit_no`` / ``spacing_*_m`` / ``height_*_m`` 的对象。
    """
    layers: dict[str, Any] = {}
    for circuit in circuits or ():
        key = _CIRCUIT_KEYS.get(int(getattr(circuit, "circuit_no", 0) or 0))
        if key is None:
            continue
        layers[key] = {
            "phase_spacing_m": {
                "upper": getattr(circuit, "spacing_upper_m", None),
                "middle": getattr(circuit, "spacing_middle_m", None),
                "lower": getattr(circuit, "spacing_lower_m", None),
            },
            "phase_height_m": {
                "upper": getattr(circuit, "height_upper_m", None),
                "middle": getattr(circuit, "height_middle_m", None),
                "lower": getattr(circuit, "height_lower_m", None),
            },
        }
    return layers


def _merge_lightning_wire(
    layers: dict[str, Any], extra_profile_json: Mapping[str, Any] | None
) -> dict[str, Any]:
    """把 ``extra_profile_json.lightning_wire``（避雷线中距/高度）并入几何层。

    LP-570 修复：此前计算链路拿不到真实避雷线中距，回填 10m 默认值。
    """
    merged = dict(layers)
    lightning_wire = (extra_profile_json or {}).get("lightning_wire")
    if isinstance(lightning_wire, dict):
        merged["lightning_wire"] = dict(lightning_wire)
    return merged


# --------------------------------------------------------------------------------------
# profile 装配
# --------------------------------------------------------------------------------------

# profile 输出的固定字段集（新增字段只改这里）
_PROFILE_FIELDS: tuple[str, ...] = (
    "phase_sequence_1",
    "phase_sequence_2",
    "phase_sequence_3",
    "phase_sequence_4",
    "arrester_a",
    "arrester_b",
    "arrester_c",
    "protection_angle_left_deg",
    "protection_angle_right_deg",
    "shield_wire_height_m",
    "insulator_length_m",
    "call_height_m",
    "angle_deg",
    "current_a",
    "current_b",
    "structure_kind",
    "stroke_mode",
    "current_type",
    "current_head_time_us",
    "current_tail_time_us",
)


def _assemble_profile(
    *,
    fields: Mapping[str, Any],
    extra_profile_json: Mapping[str, Any] | None,
    circuits: Iterable[Any] | None,
    with_geometry_layers: bool,
) -> dict[str, Any]:
    result: dict[str, Any] = {name: fields.get(name) for name in _PROFILE_FIELDS}
    result["extra_profile_json"] = dict(extra_profile_json or {})
    if with_geometry_layers:
        result["geometry_layers_json"] = _merge_lightning_wire(
            build_geometry_layers(circuits), extra_profile_json
        )
    return result


def build_profile_from_tower_profile(
    profile: Any, tower: Any | None = None
) -> dict[str, Any]:
    """从 ``TowerProfile`` ORM 对象装配 profile（``tower`` 给定时附带几何层）。"""
    if profile is None:
        return {}
    fields = {name: getattr(profile, name, None) for name in _PROFILE_FIELDS}
    extra = getattr(profile, "extra_profile_json", None) or {}
    result = _assemble_profile(
        fields=fields,
        extra_profile_json=extra,
        circuits=getattr(tower, "circuits", None) if tower is not None else None,
        with_geometry_layers=tower is not None,
    )
    if tower is not None:
        analysis = getattr(tower, "analysis", None)
        if analysis is not None:
            result["cause_analysis"] = getattr(analysis, "cause_analysis", None)
            result["mitigation_recommendation"] = getattr(
                analysis, "mitigation_recommendation", None
            )
    return result


# --------------------------------------------------------------------------------------
# base_tower 装配
# --------------------------------------------------------------------------------------

_BASE_TOWER_FIELDS: tuple[str, ...] = (
    "tower_id",
    "line_id",
    "line_name",
    "line_voltage_kv",
    "line_phase_sequence_json",
    "line_arrester_install_json",
    "line_lightning_param_json",
    "seq_no",
    "tower_no",
    "tower_model",
    "tower_type",
    "longitude",
    "latitude",
    "altitude_m",
    "terrain",
    "ground_resistance_ohm",
    "lightning_density",
    "span_small_m",
    "span_large_m",
    "slope_1",
    "slope_2",
    "risk_level",
    "circuit_geometry_json",
    "lightning_result_json",
    "raw_extra_json",
)


def build_base_tower_from_line_tower(tower: Any, line: Any | None) -> dict[str, Any]:
    """从 ``LineTower`` + ``Line`` 装配 base_tower（真实杆塔路径）。"""
    lightning_result = getattr(tower, "lightning_result", None)
    return {
        "tower_id": tower.id,
        "line_id": tower.line_id,
        "line_name": line.name if line else None,
        "line_voltage_kv": line.voltage_kv if line else None,
        "line_phase_sequence_json": _ensure_json_object(line.phase_sequence_json if line else None),
        "line_arrester_install_json": _ensure_json_object(line.arrester_install_json if line else None),
        "line_lightning_param_json": _ensure_json_object(line.lightning_param_json if line else None),
        "seq_no": tower.seq_no,
        "tower_no": tower.tower_no,
        "tower_model": tower.tower_model,
        "tower_type": tower.tower_type,
        "longitude": tower.longitude,
        "latitude": tower.latitude,
        "altitude_m": tower.altitude_m,
        "terrain": tower.terrain,
        "ground_resistance_ohm": tower.ground_resistance_ohm,
        "lightning_density": tower.lightning_density,
        "span_small_m": tower.span_small_m,
        "span_large_m": tower.span_large_m,
        "slope_1": tower.slope_1,
        "slope_2": tower.slope_2,
        "risk_level": tower.risk_level,
        "circuit_geometry_json": build_geometry_layers(getattr(tower, "circuits", None)),
        "lightning_result_json": build_lightning_result_json(lightning_result),
        "raw_extra_json": _ensure_json_object(getattr(tower, "raw_extra_json", None)),
    }


def build_lightning_result_json(item: Any | None) -> dict[str, Any]:
    if item is None:
        return {}
    return {
        "counterstroke_indicator": getattr(item, "counterstroke_indicator", None),
        "counterstroke_withstand_ka": getattr(item, "counterstroke_withstand_ka", None),
        "counterstroke_trip_rate": getattr(item, "counterstroke_trip_rate", None),
        "shielding_withstand_ka": getattr(item, "shielding_withstand_ka", None),
        "shielding_trip_rate": getattr(item, "shielding_trip_rate", None),
        "angle_deg": getattr(item, "angle_deg", None),
        "current_a": getattr(item, "current_a_ka", None),
        "current_b": getattr(item, "current_b_ka", None),
        "risk_level": getattr(item, "risk_level", None),
    }


# --------------------------------------------------------------------------------------
# 统一出口
# --------------------------------------------------------------------------------------


__all__ = [
    build_base_tower_from_line_tower,
    build_geometry_layers,
    build_lightning_result_json,
    build_profile_from_tower_profile,
]
