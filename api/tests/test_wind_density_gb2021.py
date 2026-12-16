"""LP-259：风电场地闪密度 GB/T 40621—2021 新口径回归与对拍。

对拍基准取自离线改进包：
- ``风电场/示例输入/福建B1.csv`` + ``file_4.txt``（首值 2.984287285370）；
- ``风险地图/密度`` 口径：只统计 CG（CG_IC == "CG"）、观测年数=有记录自然年数、
  网格面积按纬度做球面面积、分级配色按 GB/T 40621—2021 第 4 章表 1。

测试用 ``fixtures/wind_lightning_density`` 下福建 B1 的范围内子集复现同一结果，
避免把 6MB 原始雷电文件塞进仓库。
"""

from __future__ import annotations

import bisect
import csv
import io
import math
from pathlib import Path

import numpy as np
import pytest

from app.services import lightning_statistics as gb
from app.services import wind_lightning_density as algo
from app.services.wind_lightning_density_service import analyze_inputs

FIXTURES = Path(__file__).parent / "fixtures" / "wind_lightning_density"
TURBINE_FILE = FIXTURES / "file_2.txt"
FUJIAN_CSV = FIXTURES / "lightning_fujian_in_range.csv"


def _fujian(**kwargs):
    return analyze_inputs(
        turbine_content=TURBINE_FILE.read_bytes(),
        turbine_filename="file_2.txt",
        lightning_content=FUJIAN_CSV.read_bytes(),
        lightning_filename="lightning_fujian_in_range.csv",
        **kwargs,
    )


# ---------------------------------------------------------------------------
# 1) 与离线 density.py / file_4 对拍（核心程序 100×100 整度网格）
# ---------------------------------------------------------------------------
def test_core_density_matches_offline_file4() -> None:
    analysis = _fujian()
    grid = analysis.core_grid
    step = float(grid["step_deg"])
    nx, ny = int(grid["x_count"]), int(grid["y_count"])
    assert (nx, ny) == (100, 100)

    lon_edges = [float(grid["start_lon"]) + c * step for c in range(nx + 1)]
    lat_edges = [float(grid["start_lat"]) + r * step for r in range(ny + 1)]

    # 独立复刻离线 flash_density：CG 过滤 + 有记录自然年数 + 球面面积
    reader = csv.DictReader(io.StringIO(FUJIAN_CSV.read_text(encoding="utf-8-sig")))
    years: set[int] = set()
    counts = np.zeros((ny, nx), dtype=int)
    for row in reader:
        years.add(int(row["DATETIME"][:4]))
        lon, lat = float(row["LONGITUDE"]), float(row["LATITUDE"])
        if not (lon_edges[0] <= lon < lon_edges[-1] and lat_edges[0] <= lat < lat_edges[-1]):
            continue
        if (row.get("CG_IC") or "").strip().upper() != "CG":
            continue
        col = bisect.bisect_right(lon_edges, lon) - 1
        line = bisect.bisect_right(lat_edges, lat) - 1
        counts[line, col] += 1

    radius = 6371.0088
    areas = np.array(
        [
            radius**2
            * math.radians(step)
            * (
                math.sin(math.radians(lat_edges[j + 1]))
                - math.sin(math.radians(lat_edges[j]))
            )
            for j in range(ny)
        ]
    )
    expected = counts.astype(float) / len(years) / areas[:, np.newaxis]

    assert len(years) == 6
    np.testing.assert_allclose(analysis.core_density, expected, rtol=0, atol=1e-9)

    # 离线包示例 file_4.txt 首行（福建 B1 全量数据算得）：2.984287285370。
    first = algo.build_core_files(
        [{"lon": 119.44656, "lat": 25.39299}], grid, analysis.core_density
    )[1][0]
    assert float(first) == pytest.approx(2.984287285370, abs=1e-9)


# ---------------------------------------------------------------------------
# 2) CG 过滤 + 观测年数（有记录自然年数，非连续年份，手动覆盖）
# ---------------------------------------------------------------------------
def test_cg_filter_and_distinct_natural_years() -> None:
    analysis = _fujian()
    assert analysis.years == 6.0
    assert analysis.cg_records == 3024  # 范围内 4252 条中 3024 条为 CG
    assert int(analysis.counts.sum()) == 3024
    assert analysis.stats["cg_records"] == 3024


def test_non_continuous_years_counted_by_recorded_years() -> None:
    rows = [
        "LONGITUDE,LATITUDE,DATETIME,CG_IC",
        "119.44,25.39,2019-05-01 10:00:00,CG",
        "119.44,25.39,2021-05-01 10:00:00,CG",  # 中间缺 2020 年
        "119.44,25.39,2021-06-01 10:00:00,IC",  # 非 CG，不计密度
    ]
    content = "\n".join(rows).encode("utf-8")
    analysis = analyze_inputs(
        turbine_content=TURBINE_FILE.read_bytes(),
        turbine_filename="file_2.txt",
        lightning_content=content,
        lightning_filename="sparse.csv",
    )
    assert analysis.detected_years == [2019, 2021]
    assert analysis.years == 2.0  # 有记录的自然年数，而非 max-min+1=3
    assert analysis.cg_records == 2
    assert any("年份不连续" in warning for warning in analysis.warnings)


def test_manual_years_override_and_missing_date_error() -> None:
    rows = (
        "LONGITUDE,LATITUDE,CG_IC\n"
        "119.44,25.39,CG\n"
        "119.45,25.40,CG\n"
    ).encode("utf-8")

    manual = analyze_inputs(
        turbine_content=TURBINE_FILE.read_bytes(),
        turbine_filename="file_2.txt",
        lightning_content=rows,
        lightning_filename="no-date.csv",
        years_source="manual",
        manual_years=5.5,
    )
    assert manual.years == 5.5
    assert manual.years_source == "manual"

    with pytest.raises(algo.WindLightningDensityError, match="日期列"):
        analyze_inputs(
            turbine_content=TURBINE_FILE.read_bytes(),
            turbine_filename="file_2.txt",
            lightning_content=rows,
            lightning_filename="no-date.csv",
        )


# ---------------------------------------------------------------------------
# 3) 球面面积、国标八级与平台既有 GB/T 40621 分级保持一致
# ---------------------------------------------------------------------------
def test_spherical_area_varies_with_latitude() -> None:
    bins = np.array([25.0, 25.01, 26.0, 26.01])
    areas = algo.spherical_cell_areas(bins, 0.01)
    assert areas.shape == (3,)
    # 纬度越高，同样 0.01° 的纬带面积越小
    assert areas[0] > areas[2]
    expected_0 = (
        6371.0088**2
        * math.radians(0.01)
        * (math.sin(math.radians(25.01)) - math.sin(math.radians(25.0)))
    )
    assert areas[0] == pytest.approx(expected_0, rel=1e-12)


def test_grade_table_matches_platform_gb_implementation() -> None:
    for value in (0, 0.5, 0.8, 1.4, 2.0, 2.8, 5.0, 8.0, 11.0, 15.5, 30.0):
        assert algo.density_grade(value) == gb.density_grade(value)
    assert algo.GB_DENSITY_COLORS == tuple(
        tuple(gb.grade_rgb(g)) for g in algo.GB_DENSITY_GRADES
    )
    legend = algo.gb_legend()
    assert [item["grade"] for item in legend] == list(algo.GB_DENSITY_GRADES)
    assert legend[0]["color"] == "#cccccc"


# ---------------------------------------------------------------------------
# 4) legacy 口径保持旧行为（灰度回滚）
# ---------------------------------------------------------------------------
def test_legacy_standard_preserves_old_behaviour() -> None:
    analysis = _fujian(density_standard="legacy")
    assert analysis.density_standard == "legacy"
    assert int(analysis.counts.sum()) == 4252  # 不筛 CG
    assert analysis.stats["grid_x_count"] > 0
    np.testing.assert_allclose(
        analysis.per_km2, analysis.per_cell, rtol=0, atol=1e-12
    )  # 旧口径 0.01° 格 = 1 km²

    with pytest.raises(algo.WindLightningDensityError, match="口径"):
        _fujian(density_standard="bad")


def test_gb_png_renders_with_eight_level_colormap() -> None:
    counts = np.array([[0, 1, 2], [3, 8, 20], [40, 0, 5]])
    lon_bins = np.array([119.0, 119.01, 119.02, 119.03])
    lat_bins = np.array([25.0, 25.01, 25.02, 25.03])
    png = algo.render_batch_png(
        counts=counts,
        lon_bins=lon_bins,
        lat_bins=lat_bins,
        data_years=6,
        step_deg=0.01,
        title="GB",
        unit="km2",
        interpolation="nearest",
        standard=True,
    )
    assert png.startswith(b"\x89PNG")
    assert len(png) > 5000
