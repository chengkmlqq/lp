"""LP-294：ATP 渲染链路模板值残留清理与降级可观测回归。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.services import atp_param_config
from app.services.atp_degradation import collect_degradations, reset_degradations
from app.services.atp_geometry_pipeline import regenerate_line_models
from app.services.fl_analysis_external import (
    _geometry_storage_segments,
    apply_coupling_k0_slot,
    apply_electric_angle_slot,
    compute_csharp_atp_params,
    override_numeric_current_params,
)


@pytest.fixture(autouse=True)
def _clean_state():
    reset_degradations()
    yield
    reset_degradations()
    atp_param_config.invalidate()


def _set_mode(monkeypatch, mode: str) -> None:
    monkeypatch.setenv("ATP_MAPPING_MODE", mode)
    atp_param_config.invalidate()


def _param_value(text: str, name: str) -> str:
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith(name) and "=" in stripped:
            return stripped.split("=", 1)[1].split("$$")[0].strip()
    raise AssertionError(f"未找到参数 {name}")


def _template(*names_and_values: tuple[str, str]) -> str:
    body = "\n".join(f"{name}={value} $$" for name, value in names_and_values)
    return f"BEGIN NEW DATA CASE\n$PARAMETER\n{body}\nBLANK\n$END\n"


def _sihuita_profile(*, with_geometry: bool = True) -> dict:
    profile = {
        "tower_kind": "sihuita",
        "shield_wire_height_m": 55.0,
        "insulator_length_m": 4500.0,
        "call_height_m": 40.0,
        "current_type": "heidler",
        "current_a": 100.0,
    }
    if with_geometry:
        profile["geometry_layers_json"] = {
            "I": {
                "phase_height_m": {"upper": 50.0, "middle": 45.0, "lower": 40.0},
                "phase_spacing_m": {"upper": 10.0, "middle": 9.0, "lower": 8.0},
            },
            "II": {
                "phase_height_m": {"upper": 49.0, "middle": 44.0, "lower": 39.0},
                "phase_spacing_m": {"upper": 10.5, "middle": 9.5, "lower": 8.5},
            },
            "III": {
                "phase_height_m": {"upper": 38.0, "middle": 33.0, "lower": 28.0},
                "phase_spacing_m": {"upper": 11.0, "middle": 10.0, "lower": 9.0},
            },
            "IV": {
                "phase_height_m": {"upper": 48.0, "middle": 43.0, "lower": 38.0},
                "phase_spacing_m": {"upper": 11.5, "middle": 10.5, "lower": 9.5},
            },
            "lightning_wire": {
                "left_mid_distance_m": 8.0, "right_mid_distance_m": 8.0, "height_m": 55.0,
            },
        }
    return profile


def _sihuita_base() -> dict:
    return {
        "tower_type": "sihuita",
        "line_voltage_kv": 220,
        "ground_resistance_ohm": 10.0,
        "circuit_geometry_json": {"tower_height_m": 40.0},
    }


@pytest.mark.parametrize("mode", ["code", "config"])
def test_sihuita_numeric_template_overrides_rehc4_5_6(monkeypatch, mode) -> None:
    """第 1 条：四回塔 III 回相平均高度必须被逐塔真实几何覆盖，不再使用模板 25.17/22.67/20.17。"""
    _set_mode(monkeypatch, mode)
    template = _template(
        ("RER001", "1000."),
        ("REHC4_____", "25.17"),
        ("REHC5_____", "22.67"),
        ("REHC6_____", "20.17"),
        ("REHG______", "1.0"),
        ("REHC1_____", "1.0"),
    )
    rendered, _notes = override_numeric_current_params(
        template,
        base_tower=_sihuita_base(),
        profile=_sihuita_profile(),
        execution_options={"tower_kind": "sihuita", "binary_search_current_ka": 100.0},
        include_geometry=True,
    )
    # 220kV 修正量 14/3≈4.667、绝缘子串长 4.5m
    assert _param_value(rendered, "REHC4_____") == "28.83"
    assert _param_value(rendered, "REHC5_____") == "23.83"
    assert _param_value(rendered, "REHC6_____") == "18.83"
    assert "REHC4_____=25.17" not in rendered


@pytest.mark.parametrize("mode", ["code", "config"])
def test_dc_numeric_template_overrides_hg_hc1_hc2(monkeypatch, mode) -> None:
    """第 1 条：直流塔 HG/HC1/HC2 进入几何白名单，逐塔实际几何可覆盖模板值。"""
    _set_mode(monkeypatch, mode)
    template = _template(
        ("RER001", "1000."),
        ("HG________", "30.5"),
        ("HC1_______", "30.5"),
        ("HC2_______", "30.5"),
    )
    base = {
        "tower_type": "zhiliu",
        "line_voltage_kv": 500,
        "ground_resistance_ohm": 10.0,
        "circuit_geometry_json": {"tower_height_m": 40.0},
    }
    profile = {
        "tower_kind": "zhiliu",
        "shield_wire_height_m": 50.0,
        "insulator_length_m": 4000.0,
        "call_height_m": 40.0,
        "current_type": "heidler",
        "geometry_layers_json": {
            "I": {
                "phase_height_m": {"upper": 40.0, "lower": 25.0},
                "phase_spacing_m": {"upper": 10.0, "lower": 8.0},
            },
            "lightning_wire": {
                "left_mid_distance_m": 8.0, "right_mid_distance_m": 8.0, "height_m": 50.0,
            },
        },
    }
    rendered, _notes = override_numeric_current_params(
        template,
        base_tower=base,
        profile=profile,
        execution_options={"tower_kind": "zhiliu", "binary_search_current_ka": 100.0},
        include_geometry=True,
    )
    assert _param_value(rendered, "HG________") == "45."
    assert _param_value(rendered, "HC1_______") == "31."
    assert _param_value(rendered, "HC2_______") == "16."


def _k0_inputs():
    profile = {
        "tower_kind": "ganzi",
        "shield_wire_height_m": 50.0,
        "insulator_length_m": 3000.0,
        "geometry_layers_json": {
            "I": {
                "phase_height_m": {"upper": 40.0},
                "phase_spacing_m": {"upper": 10.0},
            },
            "lightning_wire": {
                "left_mid_distance_m": 8.0, "right_mid_distance_m": 8.0, "height_m": 50.0,
            },
        },
    }
    base = {"tower_type": "ganzi", "line_voltage_kv": 220}
    return base, profile, {"tower_kind": "ganzi"}


def test_k0_missing_geometry_records_degradation() -> None:
    """第 2 条：k0 算不出来不得静默保留模板 11K0。"""
    base, profile, options = _k0_inputs()
    profile.pop("shield_wire_height_m")
    text = "11K0      .25\n"
    new_text, note = apply_coupling_k0_slot(text, base_tower=base, profile=profile, execution_options=options)
    assert new_text == text
    assert note and "ATP降级" in note
    assert any("coupling_k0_unavailable" in item and "避雷线高度" in item for item in collect_degradations())


def test_k0_slot_not_found_records_degradation() -> None:
    """第 2 条：work.atp 无 11K0 槽位时记录降级，不再只记 info。"""
    base, profile, options = _k0_inputs()
    text = "BEGIN NEW DATA CASE\nNO_COUPLING_SLOT .25\n"
    new_text, note = apply_coupling_k0_slot(text, base_tower=base, profile=profile, execution_options=options)
    assert new_text == text
    assert note and "未找到槽位" in note
    assert any("coupling_k0_slot_not_found" in item for item in collect_degradations())


def test_k0_valid_geometry_writes_slot() -> None:
    base, profile, options = _k0_inputs()
    text = "11K0      .25\n"
    new_text, note = apply_coupling_k0_slot(text, base_tower=base, profile=profile, execution_options=options)
    assert new_text != text
    assert note and "已写入" in note
    assert not collect_degradations()


def test_angle_missing_slot_records_degradation() -> None:
    """第 3 条：无 14XXSS 槽位且 angle_deg 非空时记录降级并告警。"""
    text = "BEGIN NEW DATA CASE\n$SOURCE\nSWU1 A1 -90. 100.\n"
    new_text, changed = apply_electric_angle_slot(text, 15.0, asset_code="ATP115-sihuita-raoji3-M12")
    assert changed is False
    assert new_text == text
    degradations = collect_degradations()
    assert any(
        "angle_slot_not_found" in item
        and "ATP115-sihuita-raoji3-M12" in item
        and "15.0" in item
        for item in degradations
    )


def test_angle_with_slot_still_rewrites_without_degradation() -> None:
    text = (
        "BEGIN NEW DATA CASE\n"
        "/SOURCE\n"
        "14XXSS2A  89814.6239       50.      -90.                           -1.      100.\n"
        "14XXSS2B  89814.6239       50.     -210.                           -1.      100.\n"
        "14XXSS2C  89814.6239       50.     -330.                           -1.      100.\n"
        "BLANK SOURCE\n"
    )
    new_text, changed = apply_electric_angle_slot(text, 0.0, asset_code="legacy")
    assert changed is True
    assert "-90." in new_text or "-210." in new_text
    assert not collect_degradations()


@pytest.mark.parametrize("mode", ["code", "config"])
def test_unresolved_placeholder_not_written_to_numeric_template(monkeypatch, mode) -> None:
    """第 4 条：配置/代码路径产出 "1." 占位时不写进 work.atp，并记录降级。"""
    _set_mode(monkeypatch, mode)
    template = _template(
        ("RER001", "1000."),
        ("REHC4_____", "25.17"),
        ("REHC5_____", "22.67"),
        ("REHC6_____", "20.17"),
    )
    rendered, _notes = override_numeric_current_params(
        template,
        base_tower=_sihuita_base(),
        profile=_sihuita_profile(with_geometry=False),
        execution_options={"tower_kind": "sihuita", "binary_search_current_ka": 100.0},
        include_geometry=True,
    )
    assert "REHC4_____=1." not in rendered
    assert _param_value(rendered, "REHC4_____") == "25.17"
    assert any("param_unresolved_placeholder:REHC4_____" in item for item in collect_degradations())


def test_hardcoded_geometry_fallback_records_degradation(monkeypatch) -> None:
    """第 8 条：jiubei 缺几何时 RELE05/06 的 "1." 兜底改为记录降级且不写入模板。"""
    _set_mode(monkeypatch, "code")
    template = _template(("RELE05", "7.5"), ("RELE06", "8.5"))
    base = {"tower_type": "s500jiubei", "line_voltage_kv": 500, "ground_resistance_ohm": 10.0}
    profile = {"tower_kind": "s500jiubei", "current_a": 100.0, "current_type": "heidler"}
    rendered, _notes = override_numeric_current_params(
        template,
        base_tower=base,
        profile=profile,
        execution_options={"tower_kind": "jiubei", "binary_search_current_ka": 100.0},
        include_geometry=True,
    )
    degradations = collect_degradations()
    assert any("geometry_fallback_placeholder:RELE05" in item for item in degradations)
    assert any("geometry_fallback_placeholder:RELE06" in item for item in degradations)
    assert _param_value(rendered, "RELE05") == "7.5"
    assert "RELE05=1." not in rendered


def test_no_dat_geometry_template_fallback_records_degradation(tmp_path) -> None:
    """第 5 条：模型无 .dat（几何内嵌模板）时记录降级，不再只 print。"""
    result = regenerate_line_models(
        engine_dir=tmp_path,
        tower_kind="ganzi",
        voltage_kv=110,
        params={},
        profile={},
        base_tower={},
        build_command=lambda **_kwargs: ["true"],
        env={},
        timeout_seconds=5,
    )
    assert result == []
    assert any("geometry_template_fallback" in item for item in collect_degradations())


def test_empty_storage_path_records_geometry_skip_degradation() -> None:
    """第 5 条：存储路径为空跳过几何改写时记录降级。"""
    assert _geometry_storage_segments(SimpleNamespace(storage_root_path="")) == []
    assert any("geometry_skipped" in item for item in collect_degradations())

    reset_degradations()
    segments = _geometry_storage_segments(SimpleNamespace(storage_root_path="atp-assets/110/ganzi"))
    assert segments == ["110", "ganzi"]
    assert not collect_degradations()


@pytest.mark.parametrize("mode", ["code", "config"])
def test_missing_voltage_records_fallback_degradation(monkeypatch, mode) -> None:
    """第 6 条：缺电压回退 500kV 档时必须记录降级。"""
    _set_mode(monkeypatch, mode)
    base = {"tower_type": "s500ganzi", "ground_resistance_ohm": 10.0}
    profile = {"tower_kind": "s500ganzi", "current_a": 100.0, "current_type": "heidler"}
    compute_csharp_atp_params(
        base_tower=base,
        profile=profile,
        execution_options={"tower_kind": "ganzi", "binary_search_current_ka": 100.0},
    )
    assert any("voltage_missing_fallback_500kv" in item for item in collect_degradations())


@pytest.mark.parametrize("mode", ["code", "config"])
def test_missing_ground_resistance_records_placeholder_degradation(monkeypatch, mode) -> None:
    """第 6 条：接地电阻缺失时 RER001 占位必须记录降级。"""
    _set_mode(monkeypatch, mode)
    base = {"tower_type": "s500ganzi", "line_voltage_kv": 500}
    profile = {"tower_kind": "s500ganzi", "current_a": 100.0, "current_type": "heidler"}
    compute_csharp_atp_params(
        base_tower=base,
        profile=profile,
        execution_options={"tower_kind": "ganzi", "binary_search_current_ka": 100.0},
    )
    assert any("param_unresolved_placeholder:RER001" in item for item in collect_degradations())


def test_template_without_parameter_section_records_degradation(monkeypatch) -> None:
    """第 7 条：shuzhi-noM 等无 $PARAMETER 段模板不得静默使用固化参数。"""
    _set_mode(monkeypatch, "code")
    template = "BEGIN NEW DATA CASE\nRER001=1000.\n$END\n"
    rendered, notes = override_numeric_current_params(
        template,
        base_tower=_sihuita_base(),
        profile=_sihuita_profile(),
        execution_options={"tower_kind": "sihuita", "binary_search_current_ka": 100.0},
        include_geometry=True,
    )
    assert rendered == template
    assert any("template_missing_parameter_section" in item for item in collect_degradations())
    assert any("ATP降级" in note for note in notes)
