"""LP-298：绕击 EGM 的 Ic 必须使用倍率前原始二分上界（对齐 C# (int)mRaojiCurrent）。

问题：Web 顶层绕击耐雷显示值带 1.1 显示倍率时，若直接传给 EGM 做 int() 截断，
多数塔 Ic 会被多算 1 kA，EGM 积分下限抬高 → 绕击跳闸率系统性偏低。
修复：EGM 取各相 shielding_withstand_raw_ka / shielding_binary_search.high_ka
（倍率前原始值）的最小值，显示值口径保持不变。
"""
from __future__ import annotations

from types import SimpleNamespace

from app.services import fl_analysis_service as svc
from app.services import fl_analysis_external as ext
from app.services.atp_egm_trip_rate import build_ic


def test_egm_ic_prefers_raw_value_over_multiplied_display() -> None:
    phases = {
        "A相": {
            "shielding_withstand_ka": 9.3158,  # 显示值=high_ka（不乘倍率）
            "shielding_withstand_raw_ka": 8.469,
            "shielding_binary_search": {"high_ka": 9.3158, "multiplier": 1.1},
        },
        "B相": {
            "shielding_withstand_ka": 9.9,
            "shielding_binary_search": {"high_ka": 9.9, "multiplier": 1.1},
        },
        "C相": {"shielding_withstand_ka": 10.12, "shielding_binary_search": {"high_ka": 9.2}},
    }
    values = {k: v["shielding_withstand_ka"] for k, v in phases.items()}
    raw = svc._resolve_egm_shielding_withstand_ka(phases, values)
    assert raw == 8.469
    # display 仍取三相显示值最小值（不改变原有口径）
    assert min(values.values()) == 9.3158


def test_egm_ic_single_phase_with_display_multiplier_uses_raw() -> None:
    phase = {
        "shielding_withstand_ka": 9.3158,
        "shielding_binary_search": {"high_ka": 9.3158, "final_withstand_ka": 10.2474, "multiplier": 1.1},
    }
    raw = svc._egm_raoji_raw_withstand_from_phase(phase)
    assert raw is not None and round(raw, 4) == 8.4689
    assert int(raw) == 8


def test_egm_ic_fallback_uses_plain_withstand_when_no_binary_search() -> None:
    phases = {"A相": {"shielding_withstand_ka": 8.469}, "B相": {"shielding_withstand_ka": 9.0}}
    assert svc._resolve_egm_shielding_withstand_ka(phases, None) == 8.469


def test_egm_ic_220kv_jidong_tower_samples_match_csharp() -> None:
    # 220kV 吉东线实测（LP-300）：Web high_ka / 1.1 → C# 绕击耐雷，int() 即 C# EGM Ic
    samples = {
        "2": (9.3158, 8),
        "3": (9.621, 8),
        "14": (9.621, 8),
        "15": (9.4379, 8),
        "25": (10.3534, 9),
    }
    for tower_no, (high_ka, expected_ic) in samples.items():
        phases = {
            f"{p}相": {
                "shielding_withstand_ka": high_ka,
                "shielding_binary_search": {"high_ka": high_ka, "multiplier": 1.1},
            }
            for p in ("A", "B", "C")
        }
        raw = svc._resolve_egm_shielding_withstand_ka(phases, None)
        assert raw is not None, tower_no
        assert int(raw) == expected_ic, tower_no


def test_egm_ic_falls_back_to_phase_values_when_results_empty() -> None:
    assert svc._resolve_egm_shielding_withstand_ka({}, {"A相": 9.3158, "B相": 9.0}) == 9.0


def test_build_ic_truncates_raw_withstand_like_csharp() -> None:
    base_tower = {"lightning_density": 3.5}
    profile = {"current_a": 11.738, "current_b": 2.461}
    text = build_ic(
        base_tower=base_tower,
        profile=profile,
        voltage_kv=220.0,
        slope_deg=10.0,
        raoji_withstand_ka=8.469,
    )
    rows = text.split()
    assert rows[4] == "8"
    assert rows[5] == "8"


def test_execute_shielding_persists_raw_withstand_for_egm() -> None:
    captured = {}

    def fake_binary_search(*args, **kwargs):
        return SimpleNamespace(
            result_json={
                "binary_search": {
                    "high_ka": 9.3158,
                    "final_withstand_ka": 10.2474,
                    "multiplier": 1.1,
                },
                "result_warnings": [],
            },
            engine_command="",
            working_dir="",
            stdout_text=None,
            stderr_text=None,
        )

    orig = ext.execute_binary_search_external
    ext.execute_binary_search_external = fake_binary_search
    try:
        res = ext.execute_shielding_binary_search_external(
            SimpleNamespace(asset=None),
            db=None,
            job=SimpleNamespace(line=None),
            snapshot=SimpleNamespace(tower_no="2"),
            execution_options={},
            baseline_result={},
            payload={},
        )
    finally:
        ext.execute_binary_search_external = orig
    captured = res.result_json
    assert captured["shielding_withstand_raw_ka"] == 8.4689
    # 顶层显示保持 high_ka（不乘 1.1），EGM 读取还原 multiplier 后的原始字段
    assert captured["shielding_withstand_ka"] == 9.3158
    assert (captured.get("shielding_binary_search") or {}).get("high_ka") == 9.3158
