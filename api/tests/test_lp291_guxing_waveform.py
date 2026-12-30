"""LP-291：guxing 鼓型塔参数不再被回退为 ganzi，波形种类兼容非数值字符串。

回归点：
1. profile.current_type 为 'heidler' / 'line_prepared' / '双斜角' 等字符串时，
   配置化参数路径不再抛 ValueError，也不再静默回退代码路径；
2. guxing 塔（默认）按 C# 鼓型分支写出 RELE01~RELE12，而非 ganzi 分支；
3. 仅在显式设置 ATP_GUXING_FALLBACK_GANZI 时才启用旧兼容回退。
"""

from __future__ import annotations

import os

import pytest

os.environ.setdefault("ATP_MAPPING_MODE", "code")

from app.services import atp_param_config  # noqa: E402
from app.services.atp_param_definition_seed import build_seed_definition_objects  # noqa: E402
from app.services.atp_param_registry import Definition, resolve_definitions  # noqa: E402
from app.services.atp_param_resolver import build_context, load_mappings  # noqa: E402
from app.services.atp_param_script import evaluate_script  # noqa: E402
from app.services.atp_waveform import normalize_waveform_code  # noqa: E402
from app.services.fl_analysis_external import compute_csharp_atp_params  # noqa: E402

# 220kV 吉东线 2 号塔（SZC221）：与 C# guxing 分支 work.atp 对拍值一致
_EXPECTED_GUXING_RELE = {
    "RELE01": "45.",
    "RELE02": "67.5",
    "RELE03": "5.",
    "RELE04": "6.5",
    "RELE05": "9.75",
    "RELE06": "6.",
    "RELE07": "8.",
    "RELE08": "12.",
    "RELE09": "4.9",
    "RELE10": "3.5",
    "RELE11": "5.25",
    "RELE12": "6.",
}


def _tower() -> tuple[dict, dict, dict]:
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
        "current_type": "heidler",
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
    return base_tower, profile, options


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, 1),
        ("", 1),
        (1, 1),
        ("1", 1),
        ("2", 2),
        ("3", 3),
        ("2.0", 2),
        ("heidler", 1),
        ("Heidler", 1),
        ("line_prepared", 1),
        ("双斜角", 2),
        ("double_slope", 2),
        ("双指数", 3),
        ("double_exponential", 3),
        ("unknown", 1),
    ],
)
def test_normalize_waveform_code(raw, expected: int) -> None:
    assert normalize_waveform_code(raw) == expected


def test_wave_type_seed_script_handles_string_values() -> None:
    defs = {d.code: d for d in build_seed_definition_objects()}
    script = defs["wave_type"].script_code
    assert script is not None
    for raw, expected in (("heidler", 1), ("line_prepared", 1), ("双斜角", 2), ("双指数", 3), (None, 1)):
        value, errors = evaluate_script(script, {"profile": {"current_type": raw}, "voltage": 220})
        assert errors == []
        assert value == expected


def test_registry_legacy_int_script_tolerates_string_current_type() -> None:
    """存量库未刷新 wave_type 脚本时，注册表也须把 current_type 归一再交给沙箱。"""
    legacy = Definition(
        code="wave_type",
        source_type="script",
        script_code='v = pick("profile", "current_type")\nresult = int(v or 1)',
    )
    resolved = resolve_definitions(
        definitions=[legacy], profile={"current_type": "heidler"}, requested=["wave_type"]
    )
    assert resolved["wave_type"] == 1
    assert build_context(base_tower={}, profile={"current_type": "双斜角"})["wave_type"] == 2


@pytest.mark.parametrize("current_type", ["heidler", "line_prepared", 1, None])
def test_config_and_code_path_use_guxing_formula(current_type) -> None:
    base_tower, profile, options = _tower()
    profile["current_type"] = current_type

    rules = load_mappings()
    rules.definitions = build_seed_definition_objects()
    ctx = build_context(base_tower=base_tower, profile=profile, execution_options=options)
    configured = atp_param_config.resolve_params(ctx, rules, base_tower=base_tower, profile=profile, execution_options=options)
    for slot, expected in _EXPECTED_GUXING_RELE.items():
        assert configured.values.get(slot) == expected, f"{current_type}: {slot}"

    # 代码路径（ATP_MAPPING_MODE=code）应与配置路径、C# 鼓型分支逐字节一致
    assert compute_csharp_atp_params(
        base_tower=base_tower, profile=profile, execution_options=options
    ) == configured.values


def test_guxing_fallback_is_explicit_opt_in(monkeypatch: pytest.MonkeyPatch) -> None:
    base_tower, profile, options = _tower()
    monkeypatch.delenv("ATP_GUXING_FALLBACK_GANZI", raising=False)
    default_params = compute_csharp_atp_params(
        base_tower=base_tower, profile=profile, execution_options=options
    )
    assert default_params["RELE01"] == _EXPECTED_GUXING_RELE["RELE01"]

    monkeypatch.setenv("ATP_GUXING_FALLBACK_GANZI", "1")
    legacy_params = compute_csharp_atp_params(
        base_tower=base_tower, profile=profile, execution_options=options
    )
    assert legacy_params["RELE01"] == "59.5"
    assert legacy_params["RELE07"] == "11.5"
