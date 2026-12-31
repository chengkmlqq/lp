"""LP-293：.dat 档距槽不能被导体数过滤误删，四个 .dat 档距对齐 C#。"""

from __future__ import annotations

import pytest

from app.services.atp_dat_writer import load_spec, rewrite_dat_text
from app.services.atp_geometry_pipeline import span_km_for

# 8 导体 guxing 资产 .dat（导体卡 8~15 行，频率卡 17~19 行，档距列 offset 44 宽 8）
_TEMPLATE_8 = "\r\n".join([
    "BEGIN NEW DATA CASE",
    "JMARTI SETUP",
    "$ERASE",
    "BRANCH  IN___AOUT__AIN___BOUT__BIN___COUT__CIN___DOUT__DIN___EOUT__EIN___FOUT__F",
    "BRANCH  IN___GOUT__GIN___HOUT__H",
    "LINE CONSTANTS",
    "METRIC",
    "  1  0.5 0.07389 4            2.68      7.    17.6    17.6     40.   0.0       2",
    "  2  0.5 0.07389 4            2.68      5.    24.1    24.1     40.   0.0       2",
    "  3  0.5 0.07389 4            2.68      6.    11.1    11.1     40.   0.0       2",
    "  4  0.5 0.07389 4            2.68     -7.    17.6    17.6     40.   0.0       2",
    "  5  0.5 0.07389 4            2.68     -5.    24.1    24.1     40.   0.0       2",
    "  6  0.5 0.07389 4            2.68     -6.    11.1    11.1     40.   0.0       2",
    "  7  0.5  0.2952 4           1.575    -3.6    29.7    29.7      0.0   0.0       0",
    "  8  0.5  0.2952 4           1.575     3.6    29.7    29.7      0.0   0.0       0",
    "BLANK CARD ENDING CONDUCTOR CARDS",
    "    120.      1.E4                                5.                 1  ",
    "    120.       50.                                5.                 1  ",
    "    120.      0.01                                5.         9 10    1  ",
    "BLANK CARD ENDING FREQUENCY CARDS",
    "BLANK CARD ENDING LINE CONSTANT",
    "DEFAULT",
]) + "\r\n"

_LAYOUT_8 = {"conductor_start": 8, "conductor_count": 8, "span_rows": [17, 18, 19]}


def _span_field(rewritten: str, row_1based: int) -> str:
    line = rewritten.splitlines()[row_1based - 1]
    return line[44:52]


def _values_for_section(section: str, max_conductor: int | None = None) -> dict[str, float]:
    return {
        name: 1.0
        for name, slot in load_spec()[section]
        if not slot.is_span and (max_conductor is None or slot.conductor <= max_conductor)
    }


def test_rewrite_dat_keeps_span_slots_when_filtered_by_conductor_count() -> None:
    """档距槽 conductor=500/120/20 是电压组标识，不能按实际导体数 8 滤掉。"""
    out = rewrite_dat_text(
        _TEMPLATE_8, section="guxing", values=_values_for_section("guxing"),
        span_km=0.035, layout=_LAYOUT_8,
    )
    # C# F2 + ROUND_HALF_UP：0.035 km → "    0.04"（右对齐宽 8）
    assert [_span_field(out, r) for r in (17, 18, 19)] == ["    0.04"] * 3
    # 几何槽仍按行号写入，未受档距槽独立分支影响
    assert out.splitlines()[7][34:42] == "      1."


def test_rewrite_dat_12_conductor_skips_shield_slots_but_writes_span() -> None:
    """无避雷线四回塔（12 导体）跳过 13/14 导体槽，同时档距槽必须保留。"""
    lines = _TEMPLATE_8.split("\r\n")[:7] + [f"  {i}  0.5 0.07389 4  2.68  0.  10.  10.  0. 0.  1"
                                             for i in range(1, 13)]
    lines += [
        "BLANK CARD ENDING CONDUCTOR CARDS",
        "    120.      1.E4                                5.                 1  ",
        "    120.       50.                                5.                 1  ",
        "    120.      0.01                                5.         9 10    1  ",
        "BLANK CARD ENDING FREQUENCY CARDS",
    ]
    template = "\r\n".join(lines) + "\r\n"
    layout = {"conductor_start": 8, "conductor_count": 12, "span_rows": [20, 21, 22]}
    # 只给导体 1..12 的取值，提供 13/14 的取值应被忽略（不能报错或越界写频率卡）
    values = _values_for_section("sihuita", max_conductor=12)
    out = rewrite_dat_text(template, section="sihuita", values=values,
                           span_km=0.45, layout=layout)
    assert [_span_field(out, r) for r in (20, 21, 22)] == ["    0.45"] * 3


@pytest.mark.parametrize(
    ("name", "base_tower", "expected"),
    [
        ("xiaohao", {"span_small_m": 35, "span_large_m": 368}, 0.035),
        ("dahao", {"span_small_m": 35, "span_large_m": 368}, 0.368),
        ("xiaohao", {"span_small_span_m": 300}, 0.3),
        ("dahao", {"span_large_span_m": 450}, 0.45),
    ],
)
def test_span_km_for_matches_csharp(name, base_tower, expected) -> None:
    assert span_km_for(name, base_tower) == pytest.approx(expected)


@pytest.mark.parametrize("name", ["long", "short"])
def test_span_km_for_long_short_keeps_template(name) -> None:
    """LP-295：C# 无 NoRelease_long/short.txt 时不写 long/short，保持模板 5.0/0.5 km。"""
    assert span_km_for(name, {"span_small_m": 35, "span_large_m": 368}) is None


def test_rewrite_dat_span_none_preserves_template_value() -> None:
    """span_km=None 时不改档距槽，模板原值保持不变。"""
    out = rewrite_dat_text(
        _TEMPLATE_8, section="guxing", values=_values_for_section("guxing"),
        span_km=None, layout=_LAYOUT_8,
    )
    for r in (17, 18, 19):
        assert _span_field(out, r) == _TEMPLATE_8.splitlines()[r - 1][44:52]


@pytest.mark.parametrize("raw", [None, "", " ", 0, -10, "abc"])
@pytest.mark.parametrize("name", ["xiaohao", "dahao"])
def test_span_km_for_missing_span_falls_back_explicitly(name, raw) -> None:
    key = "span_small_m" if name == "xiaohao" else "span_large_m"
    assert span_km_for(name, {key: raw}) == 0.5


def test_span_km_for_unknown_name_raises() -> None:
    with pytest.raises(ValueError, match="未知几何"):
        span_km_for("unknown", {})
