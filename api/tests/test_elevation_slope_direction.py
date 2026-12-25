from __future__ import annotations

import math

import pytest

from app.models.line_tower import LineTower
from app.services.elevation_service import _compute_tower_slope_pair

OFFSETS_M = (-200.0, -150.0, -100.0, -50.0, 50.0, 100.0, 150.0, 200.0)


def _tower(*, seq_no: int, tower_no: str, lon: float, lat: float) -> LineTower:
    return LineTower(
        line_id="line-1",
        seq_no=seq_no,
        tower_no=tower_no,
        longitude=lon,
        latitude=lat,
    )


def _capture_samples(
    *,
    towers: list[LineTower],
    tower_index: int = 0,
    center_altitude: float = 100.0,
) -> tuple[list[tuple[float, float]], tuple[float, float]]:
    points: list[tuple[float, float]] = []

    def sample_altitude(lon: float, lat: float) -> float:
        points.append((lon, lat))
        return center_altitude

    pair = _compute_tower_slope_pair(
        towers=towers,
        tower_index=tower_index,
        center_altitude=center_altitude,
        sample_altitude=sample_altitude,
    )
    assert pair is not None
    return points, pair


def _csharp_reference_points(tower: LineTower, neighbor: LineTower) -> list[tuple[float, float]]:
    """C# FormDiMianQingJiao.cs 的采样点口径（atan 象限 + 100000 换算）。"""
    ang = math.atan(
        (float(neighbor.latitude) - float(tower.latitude))
        / (float(neighbor.longitude) - float(tower.longitude))
    )
    return [
        (
            float(tower.longitude) + off * math.sin(ang) / 100000.0,
            float(tower.latitude) - off * math.cos(ang) / 100000.0,
        )
        for off in OFFSETS_M
    ]


def test_slope_samples_match_csharp_formula_for_east_west_line() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.01, lat=30.0),
    ]
    points, pair = _capture_samples(towers=towers)
    assert pair == (0.0, 0.0)
    assert points == _csharp_reference_points(towers[0], towers[1])

    tower = towers[0]
    for offset_m, (lon, lat) in zip(OFFSETS_M, points):
        assert abs(lon - tower.longitude) < 1e-10
        assert abs((lat - tower.latitude) * 100000.0 + offset_m) < 1e-6

    # C# 的 atan(dlat/dlon) 下 cos(ang) >= 0，负偏移恒为北侧（slope_1），正偏移恒为南侧
    assert all(lat > tower.latitude for _, lat in points[:4])
    assert all(lat < tower.latitude for _, lat in points[4:])


def test_slope_values_use_perpendicular_terrain_not_along_line() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.01, lat=30.0),
    ]
    center_altitude = 100.0
    north_slope_deg = 10.0
    south_slope_deg = 20.0

    def perpendicular_dem(lon: float, lat: float) -> float:
        north_offset_m = (lat - towers[0].latitude) * 100000.0
        if north_offset_m >= 0:
            return center_altitude - 50.0 * math.tan(math.radians(north_slope_deg))
        return center_altitude - 50.0 * math.tan(math.radians(south_slope_deg))

    pair = _compute_tower_slope_pair(
        towers=towers,
        tower_index=0,
        center_altitude=center_altitude,
        sample_altitude=perpendicular_dem,
    )
    assert pair is not None
    assert pair[0] == pytest.approx(north_slope_deg)
    assert pair[1] == pytest.approx(south_slope_deg)

    def along_line_dem(lon: float, lat: float) -> float:
        east_offset_m = (lon - towers[0].longitude) * 100000.0
        return center_altitude - east_offset_m

    along_pair = _compute_tower_slope_pair(
        towers=towers,
        tower_index=0,
        center_altitude=center_altitude,
        sample_altitude=along_line_dem,
    )
    assert along_pair == (0.0, 0.0)


@pytest.mark.parametrize(
    ("dlon", "dlat"),
    [
        (0.01, 0.005),    # 东北
        (0.01, -0.005),   # 东南
        (-0.01, 0.005),   # 西北
        (-0.01, -0.005),  # 西南
    ],
)
def test_slope_samples_match_csharp_atan_quadrants(dlon: float, dlat: float) -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.0 + dlon, lat=30.0 + dlat),
    ]
    points, _ = _capture_samples(towers=towers)
    expected = _csharp_reference_points(towers[0], towers[1])
    assert len(points) == len(expected)
    for (lon, lat), (exp_lon, exp_lat) in zip(points, expected):
        assert lon == pytest.approx(exp_lon, abs=1e-12)
        assert lat == pytest.approx(exp_lat, abs=1e-12)

    # 与 atan2 几何法线不同：C# 的 atan 丢失象限，cos(ang) 始终为正，
    # 负偏移侧恒在北、正偏移侧恒在南；经度偏移方向才随 dlat/dlon 符号变化。
    assert all(lat > towers[0].latitude for _, lat in points[:4])
    assert all(lat < towers[0].latitude for _, lat in points[4:])
    expected_lon_sign = 1.0 if dlat * dlon > 0 else -1.0
    assert all((lon - towers[0].longitude) * expected_lon_sign < 0 for lon, _ in points[:4])
    assert all((lon - towers[0].longitude) * expected_lon_sign > 0 for lon, _ in points[4:])


def test_southwest_line_matches_csharp_reference_values() -> None:
    # 白暮易 #001 -> #002：dlon = -0.000724, dlat = -0.000382（atan 与 atan2 相差 180°）
    towers = [
        _tower(seq_no=1, tower_no="#001", lon=113.069673, lat=27.911154),
        _tower(seq_no=2, tower_no="#002", lon=113.068949, lat=27.910772),
    ]
    points, pair = _capture_samples(towers=towers)
    assert pair == (0.0, 0.0)
    assert points == _csharp_reference_points(towers[0], towers[1])

    # C# 负偏移 200m 侧采样点：lon = 113.068740, lat = 27.912923
    assert points[0][0] == pytest.approx(113.068740, abs=1e-6)
    assert points[0][1] == pytest.approx(27.912923, abs=1e-6)

    center_altitude = 100.0
    north_slope_deg = 12.0
    south_slope_deg = 25.0

    def southwest_dem(lon: float, lat: float) -> float:
        # C# 负偏移侧在西北（lat 更大），对应 slope_1
        if lat > towers[0].latitude:
            return center_altitude - 50.0 * math.tan(math.radians(north_slope_deg))
        return center_altitude - 50.0 * math.tan(math.radians(south_slope_deg))

    slope_pair = _compute_tower_slope_pair(
        towers=towers,
        tower_index=0,
        center_altitude=center_altitude,
        sample_altitude=southwest_dem,
    )
    assert slope_pair is not None
    assert slope_pair[0] == pytest.approx(north_slope_deg)
    assert slope_pair[1] == pytest.approx(south_slope_deg)


def test_last_tower_uses_previous_neighbor_direction() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.01, lat=30.0),
    ]
    points, _ = _capture_samples(towers=towers, tower_index=1)
    assert points == _csharp_reference_points(towers[1], towers[0])
    # C# atan 丢失象限：东西向线路两端塔的 slope_1 均在北侧，不会互换
    assert all(lat > towers[1].latitude for _, lat in points[:4])
    assert all(lat < towers[1].latitude for _, lat in points[4:])


def test_north_south_line_and_identical_towers() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.0, lat=30.01),
    ]
    points, _ = _capture_samples(towers=towers)
    for offset_m, (lon, lat) in zip(OFFSETS_M, points):
        assert abs(lon - (120.0 + offset_m / 100000.0)) < 1e-10
        assert abs(lat - 30.0) < 1e-12

    identical = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.0, lat=30.0),
    ]
    assert _compute_tower_slope_pair(
        towers=identical,
        tower_index=0,
        center_altitude=100.0,
        sample_altitude=lambda _lon, _lat: 100.0,
    ) is None
