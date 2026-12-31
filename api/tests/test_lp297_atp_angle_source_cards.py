"""LP-297：防雷相角识别支持旧版 ATPDraw 真实三相电源卡（按 /SOURCE 成组通用识别）。"""

from __future__ import annotations

import pytest

from app.services.atp_degradation import collect_degradations, reset_degradations
from app.services.atp_work_atp_slots import rewrite_electric_angle
from app.services.fl_analysis_external import apply_electric_angle_slot


@pytest.fixture(autouse=True)
def _clean_degradations():
    reset_degradations()
    yield
    reset_degradations()


_TAIL = "                           -1.      100."


def _card(name: str, angle: str = "") -> str:
    """生成与旧版 ATPDraw 固定列一致的电源卡（卡名 8 列，相角 32:40）。"""
    line = f"{name:<8}  89814.6239       50.  {angle:>8}{_TAIL}"
    assert line[32:40] == f"{angle:>8}"
    assert len(line) == 80
    return line


def _card_angle(line: str) -> str:
    return line[32:40].strip()


def _angle_by_name(text: str) -> dict[str, str]:
    return {line[:8]: _card_angle(line) for line in text.splitlines() if len(line) >= 8}


def test_real_220kv_guxing_nom_style_source_cards_rewritten() -> None:
    groups = ("14X0259", "14X0265", "14X0222", "14X0223")
    source_cards = [
        _card(f"{base}{phase}", angle)
        for base in groups
        for phase, angle in zip(("A", "B", "C"), ("-90.", "-210.", "-330."))
    ]
    non_source_cards = [
        line
        for prefix in ("11XX001", "13XX001", "15XX001")
        for line in (
            _card(f"{prefix}A", "-90."),
            _card(f"{prefix}B", "-210."),
            _card(f"{prefix}C", "-330."),
        )
    ]
    # /TACS 与 /BRANCH 里也放一组 14XX 卡，验证只扫描 /SOURCE 段
    outside_cards = [
        _card("14X0999A", "-90."),
        _card("14X0999B", "-210."),
        _card("14X0999C", "-330."),
    ]
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "/TACS",
            *outside_cards,
            "BLANK TACS",
            "/BRANCH",
            *outside_cards,
            "BLANK BRANCH",
            "/SOURCE",
            "C < n 1><>< Ampl.  >< Freq.  ><Phase/T0><   A1   ><   T1   >< TSTART >< TSTOP  >",
            *source_cards,
            *non_source_cards,
            "BLANK SOURCE",
            "/OUTPUT",
        ]
    )

    new_text, changed = apply_electric_angle_slot(
        text, 15.0, asset_code="ATP220-guxing-fanji-noM"
    )

    assert changed is True
    assert not collect_degradations()
    angles = _angle_by_name(new_text)
    for base in groups:
        assert angles[f"{base}A"] == "-75."
        assert angles[f"{base}B"] == "-195."
        assert angles[f"{base}C"] == "-315."
    # 非电源卡（11/13/15 前缀）与 /SOURCE 之外的同名形态卡均保持原样
    for line in (*outside_cards, *non_source_cards):
        assert line in new_text.splitlines()
    # 其它列（幅值/频率/TSTART/TSTOP）逐行保持不变
    old_lines = text.splitlines()
    new_lines = new_text.splitlines()
    for old, new in zip(old_lines, new_lines):
        if old[:8] in angles and old[:2] == "14" and old in source_cards:
            assert old[:32] == new[:32]
            assert old[40:] == new[40:]


def test_legacy_14xxss_cards_still_rewritten() -> None:
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "/SOURCE",
            *[
                _card(f"14XXSS{idx}{phase}", angle)
                for idx in ("2", "1")
                for phase, angle in zip(("A", "B", "C"), ("-90.", "-210.", "-330."))
            ],
            "BLANK SOURCE",
        ]
    )

    new_text, changed = apply_electric_angle_slot(text, 15.0, asset_code="legacy")

    assert changed is True
    angles = _angle_by_name(new_text)
    for idx in ("2", "1"):
        assert angles[f"14XXSS{idx}A"] == "-75."
        assert angles[f"14XXSS{idx}B"] == "-195."
        assert angles[f"14XXSS{idx}C"] == "-315."
    assert not collect_degradations()


def test_230_guxing_blank_phase_a_and_template_values_rewritten() -> None:
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "/SOURCE",
            _card("14X0254A", ""),
            _card("14X0254B", "-120."),
            _card("14X0254C", "-240."),
            "BLANK SOURCE",
        ]
    )

    new_text, changed = apply_electric_angle_slot(text, 0.0, asset_code="ATP230-guxing-noM")

    assert changed is True
    angles = _angle_by_name(new_text)
    assert angles["14X0254A"] == "-90."
    assert angles["14X0254B"] == "-210."
    assert angles["14X0254C"] == "-330."
    assert not collect_degradations()


def test_no_complete_three_phase_group_records_degradation() -> None:
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "/SOURCE",
            _card("14X0259A", "-90."),
            _card("14X0259B", "-210."),  # 缺 C 相，不构成完整三相组
            "BLANK SOURCE",
        ]
    )

    new_text, changed = apply_electric_angle_slot(
        text, 15.0, asset_code="ATP220-guxing-fanji-noM"
    )

    assert changed is False
    assert new_text == text
    degradations = collect_degradations()
    assert any(
        "angle_slot_not_found" in item
        and "ATP220-guxing-fanji-noM" in item
        and "15.0" in item
        for item in degradations
    )


def test_no_source_section_records_degradation() -> None:
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "/TACS",
            _card("14X0259A", "-90."),
            _card("14X0259B", "-210."),
            _card("14X0259C", "-330."),
            "BLANK TACS",
        ]
    )
    new_text, changed = apply_electric_angle_slot(text, 0.0, asset_code="no-source")
    assert changed is False
    assert new_text == text
    assert any("angle_slot_not_found" in item for item in collect_degradations())


def test_variable_reference_angle_slots_not_broken() -> None:
    text = "\n".join(
        [
            "BEGIN NEW DATA CASE",
            "$PARAMETER",
            "PHAGA_____=PHAGAI",
            "PHAGB_____=PHAGBI",
            "PHAGC_____=PHAGCI",
            "PHAGAI=0.",
            "PHAGBI=-120.",
            "PHAGCI=-240.",
            "BLANK",
            "/SOURCE",
            "14XXSS2A  89814.6239       50.  PHAGA_____                           -1.      100.",
            "14XXSS2B  89814.6239       50.  PHAGB_____                           -1.      100.",
            "14XXSS2C  89814.6239       50.  PHAGC_____                           -1.      100.",
            "BLANK SOURCE",
        ]
    )

    new_text, changed = rewrite_electric_angle(text, 30.0)

    assert changed is True
    lines = new_text.splitlines()
    # 卡片仍引用变量，不能把变量名砸成数字
    for name, var in (
        ("14XXSS2A", "PHAGA_____"),
        ("14XXSS2B", "PHAGB_____"),
        ("14XXSS2C", "PHAGC_____"),
    ):
        card = next(line for line in lines if line.startswith(name))
        assert var in card
    # 沿别名 -> 中间变量链改写数值，且必须带小数点
    assert "PHAGA_____=PHAGAI" in lines
    assert "PHAGB_____=PHAGBI" in lines
    assert "PHAGC_____=PHAGCI" in lines
    assert "PHAGAI=-60." in lines
    assert "PHAGBI=-180." in lines
    assert "PHAGCI=-300." in lines
    assert not collect_degradations()
