"""LP-292：波形码/塔型归一、current_type 写入校验、降级可观测回归。"""

from __future__ import annotations

import logging

import pytest
from pydantic import ValidationError

from app.schemas.tower_profile import TowerProfileUpsertRequest
from app.services import atp_param_config
from app.services.atp_current_type import (
    WAVE_DOUBLE_EXPONENTIAL,
    WAVE_DOUBLE_SLOPE,
    WAVE_HEIDLER,
    current_type_code,
    validate_current_type,
)
from app.services.atp_degradation import (
    collect_degradations,
    param_path,
    record_degradation,
    reset_degradations,
)
from app.services.atp_param_registry import DefinitionError
from app.services.atp_param_resolver import (
    MappingRules,
    Rule,
    _resolve_rule_for,
    load_mappings,
    normalize_tower_kind,
    resolve_params,
)
from app.services.atp_tower_kind import normalize_tower_marker
from app.services import fl_analysis_external
from app.services.fl_analysis_external import (
    compute_csharp_atp_params,
    override_numeric_current_params,
)
from app.services.fl_analysis_rules import _csharp_beishu_multiplier_rules


@pytest.fixture(autouse=True)
def _clean_degradations():
    reset_degradations()
    yield
    reset_degradations()


# ─────────────────── 非数值 current_type 各别名 ───────────────────


@pytest.mark.parametrize(
    "raw",
    [None, "", " ", 0, 1, "1", 1.0, "heidler", "Heidler", "inphei", "line_prepared", "unknown"],
)
def test_current_type_code_defaults_to_heidler(raw) -> None:
    assert current_type_code(raw) == WAVE_HEIDLER


@pytest.mark.parametrize("raw", [2, "2", "2.0", "双斜角", "double_slope", "inpslo"])
def test_current_type_code_double_slope(raw) -> None:
    assert current_type_code(raw) == WAVE_DOUBLE_SLOPE


@pytest.mark.parametrize("raw", [3, "3", "双指数", "double_exponential", "inpsur"])
def test_current_type_code_double_exponential(raw) -> None:
    assert current_type_code(raw) == WAVE_DOUBLE_EXPONENTIAL


# ─────────────────── current_type 写入校验 ───────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, None),
        ("", None),
        ("heidler", "heidler"),
        ("1", "1"),
        (1, "1"),
        ("双斜角", "双斜角"),
        ("double_slope", "双斜角"),
        ("2", "2"),
        ("双指数", "双指数"),
        ("3", "3"),
    ],
)
def test_validate_current_type_accepts_enum(raw, expected) -> None:
    assert validate_current_type(raw) == expected


@pytest.mark.parametrize("raw", ["line_prepared", "random", 4, 1.5, True, "heidler_extra"])
def test_validate_current_type_rejects_placeholders(raw) -> None:
    with pytest.raises(ValueError, match="current_type"):
        validate_current_type(raw)


def test_upsert_schema_rejects_placeholder_current_type() -> None:
    with pytest.raises(ValidationError):
        TowerProfileUpsertRequest(current_type="line_prepared")
    assert TowerProfileUpsertRequest(current_type="双斜角").current_type == "双斜角"


# ─────────────────── 塔型 marker 归一（三处共用） ───────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("s500guxing", "guxing"),
        ("s500guxingd", "guxingd"),
        ("d500guxingd", "guxingd"),
        ("guxingd", "guxingd"),
        ("d500ganzi", "ganzi"),
        ("zhiliu500", "zhiliu"),
        ("v800zhiliu", "vzhiliu"),
        ("s220jiubeino", "jiubei"),
        ("unknown_tower", None),
        (None, None),
    ],
)
def test_normalize_tower_marker(raw, expected) -> None:
    assert normalize_tower_marker(raw) == expected


def test_display_multiplier_uses_shared_normalizer() -> None:
    # 35kV 鼓型（含 guxingd）反击倍率 0.7；500kV 鼓型绕击 1.1
    assert _csharp_beishu_multiplier_rules(
        tower_type="s35guxingd", structure_kind="", voltage_kv=35, is_counterstrike=True
    ) == 0.7
    assert _csharp_beishu_multiplier_rules(
        tower_type="s500guxingd", structure_kind="", voltage_kv=500, is_counterstrike=False
    ) == 1.1
    # 直流塔型归一后不应误命中交流倍率
    assert _csharp_beishu_multiplier_rules(
        tower_type="v800zhiliu", structure_kind="", voltage_kv=800, is_counterstrike=False
    ) == 1.0


def test_config_normalizer_uses_shared_marker_and_warns_on_unknown(caplog) -> None:
    rules = load_mappings()
    # 配置路径无独立 guxingd 规则时归入 guxing.json（不得误落 ganzi 默认分支）
    assert normalize_tower_kind("s500guxingd", rules) == "guxing"
    assert normalize_tower_kind("d500ganzi", rules) == "ganzi"
    with caplog.at_level(logging.WARNING, logger="app.services.atp_param_resolver"):
        assert normalize_tower_kind("weird_unknown_tower", rules) == "ganzi"
    assert "无法识别塔型" in caplog.text
    assert any("unknown_tower_kind" in item for item in collect_degradations())


def test_fallback_disabled_by_default_and_warns_when_enabled(caplog) -> None:
    rules = MappingRules(
        rules={
            "guxing": Rule(name="guxing", dimensions={"tower_type": "guxing"}, fallback_to="ganzi"),
            "ganzi": Rule(name="ganzi", dimensions={"tower_type": "ganzi"}, slots={"RELE01": {"value": "1."}}),
        },
        default_marker="ganzi",
    )
    assert rules.rules["guxing"].fallback_enabled is False
    rule, effective, _chain = _resolve_rule_for(rules, "guxing", allow_fallback=True)
    assert effective == "guxing"
    assert rule is rules.rules["guxing"]

    rules.rules["guxing"].fallback_enabled = True
    with caplog.at_level(logging.WARNING, logger="app.services.atp_param_resolver"):
        _rule, effective, chain = _resolve_rule_for(rules, "guxing", allow_fallback=True)
    assert effective == "ganzi"
    assert "wine 回退" in chain[-1]
    assert "按配置回退" in caplog.text
    assert any("tower_fallback:guxing→ganzi" in item for item in collect_degradations())


def test_guxing_json_fallback_disabled() -> None:
    assert load_mappings().rules["guxing"].fallback_enabled is False


def test_tower_type_definition_does_not_override_normalized_context() -> None:
    """tower_type 定义返回原始编码（s500guxing）时，覆盖 ctx 前仍归一为 guxing。"""
    from app.services.atp_param_registry import Definition

    definition = Definition(
        code="tower_type",
        name="塔型",
        source_type="script",
        script_code='result = "s500guxing"',
    )
    rules = MappingRules(
        rules={
            "guxing": Rule(
                name="guxing",
                dimensions={"tower_type": "guxing"},
                slots={"RELE01": {"value": "42.", "when": "tower_type == 'guxing'", "else": "999."}},
            )
        },
        exact_canonical=["guxing", "ganzi"],
        marker_order=["guxing", "ganzi"],
        default_marker="ganzi",
        definitions=[definition],
    )
    result = resolve_params({"tower_type": "guxing"}, rules)
    assert result.values["RELE01"] == "42."


# ─────────────────── 定义/规则失败降级标记 ───────────────────


def test_definition_failure_marks_config_to_code_degradation(monkeypatch, caplog) -> None:
    def _boom(**_kwargs):
        raise DefinitionError("wave_type: 非法波形码")

    monkeypatch.setenv("ATP_MAPPING_MODE", "config_db")
    monkeypatch.setattr(atp_param_config, "compute_params_from_runtime", _boom)
    with caplog.at_level(logging.WARNING, logger="app.services.fl_analysis_external"):
        params = compute_csharp_atp_params(base_tower={}, profile={}, execution_options={})
    assert params["RER001"] is not None  # 代码路径仍产出参数
    assert param_path() == "code"
    assert any(item.startswith("config_params_failed:") for item in collect_degradations())
    assert "配置化参数解析失败" in caplog.text


def test_geometry_failure_records_degradation_note(monkeypatch, caplog) -> None:
    def _boom(**_kwargs):
        raise DefinitionError("coupling_k0 缺几何")

    monkeypatch.setattr(fl_analysis_external, "compute_csharp_atp_params", _boom)
    template = "$PARAMETER\nREIAMP____=-1000.\nBLANK\n"
    with caplog.at_level(logging.WARNING, logger="app.services.fl_analysis_external"):
        _text, notes = override_numeric_current_params(
            template, base_tower={}, profile={}, execution_options={}, include_geometry=True
        )
    assert any("[ATP降级] geometry_params_failed" in item for item in notes)
    assert any("geometry_params_failed" in item for item in collect_degradations())
    assert "几何参数计算失败" in caplog.text


def test_rule_load_failure_logs_warning(monkeypatch, caplog) -> None:
    monkeypatch.setenv("ATP_MAPPING_MODE", "config")
    atp_param_config.invalidate()

    def _boom():
        raise RuntimeError("mapping json 损坏")

    monkeypatch.setattr(atp_param_config, "load_mappings", _boom)
    with caplog.at_level(logging.WARNING, logger="app.services.atp_param_config"):
        assert atp_param_config.get_rules(force=True) is None
    assert "加载 JSON 参数规则失败" in caplog.text


@pytest.mark.parametrize("current_type", ["heidler", "line_prepared", "1"])
def test_guxing_config_path_with_dirty_current_type_has_no_degradation(monkeypatch, current_type) -> None:
    """33.2 现网样本形态：非数值 current_type 的 guxing 塔配置路径应完整产出 RELE01~12。"""
    monkeypatch.setenv("ATP_MAPPING_MODE", "config")
    from app.services.atp_param_config import compute_params_detailed_from_runtime

    base_tower = {
        "tower_type": "s220guxing",
        "line_voltage_kv": 220,
        "ground_resistance_ohm": 10.0,
        "circuit_geometry_json": {"tower_height_m": 45.0},
    }
    profile = {
        "tower_kind": "s220guxing",
        "shield_wire_height_m": 63.0,
        "insulator_length_m": 2500.0,
        "call_height_m": 45.0,
        "current_a": 100.0,
        "current_type": current_type,
        "geometry_layers_json": {
            "I": {
                "phase_height_m": {"upper": 59.5, "middle": 51.5, "lower": 45.0},
                "phase_spacing_m": {"upper": 4.9, "middle": 6.0, "lower": 5.0},
            },
            "lightning_wire": {
                "left_mid_distance_m": 6.0,
                "right_mid_distance_m": 6.0,
                "height_m": 63.0,
            },
        },
    }
    options = {"tower_kind": "guxing", "binary_search_current_ka": 100.0}
    resolved = compute_params_detailed_from_runtime(
        base_tower=base_tower, profile=profile, execution_options=options
    )
    assert resolved is not None
    assert resolved.tower_kind == "guxing"
    assert resolved.degradations == []
    assert resolved.values["REHHEI____"] == "1."
    assert resolved.values["RELE01"] == "45."
    assert resolved.values["RELE07"] == "8."
    assert resolved.values["RELE11"] == "5.25"
    assert resolved.values["RELE12"] == "6."


def test_degradation_recorder_deduplicates() -> None:
    record_degradation("a:1")
    record_degradation("a:1")
    record_degradation("b:2")
    assert collect_degradations() == ["a:1", "b:2"]
