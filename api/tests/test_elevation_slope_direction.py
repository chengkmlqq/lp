from __future__ import annotations

import math

import pytest

from app.models.line_tower import LineTower
from app.services.elevation_service import (
    _compute_tower_slope_pair,
    _longitude_distance_m,
)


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


def test_slope_samples_follow_line_normal_for_east_west_line() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.01, lat=30.0),
    ]
    points, pair = _capture_samples(towers=towers)
    assert pair == (0.0, 0.0)
    assert len(points) == 8

    tower = towers[0]
    for offset_m, (lon, lat) in zip(
        (-200.0, -150.0, -100.0, -50.0, 50.0, 100.0, 150.0, 200.0), points
    ):
        # 法线为南北向，经度不应沿线路偏移
        assert abs(lon - tower.longitude) < 1e-10
        assert abs((lat - tower.latitude) * 111_320.0 - (-offset_m)) < 1e-6

    # slope_1 对应 C# 的 (-dlat, dlon) 侧，东西向线路下为北侧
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
        north_offset_m = (lat - towers[0].latitude) * 111_320.0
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
        east_offset_m = _longitude_distance_m(
            lon_from=towers[0].longitude,
            lon_to=lon,
            latitude=lat,
        )
        return center_altitude - east_offset_m

    along_pair = _compute_tower_slope_pair(
        towers=towers,
        tower_index=0,
        center_altitude=center_altitude,
        sample_altitude=along_line_dem,
    )
    assert along_pair == (0.0, 0.0)


def test_slope_samples_are_orthogonal_to_diagonal_line() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.005, lat=30.005),
    ]
    points, _ = _capture_samples(towers=towers)
    tower = towers[0]
    dx_m = _longitude_distance_m(
        lon_from=tower.longitude,
        lon_to=towers[1].longitude,
        latitude=tower.latitude,
    )
    dy_m = (towers[1].latitude - tower.latitude) * 111_320.0
    length = math.hypot(dx_m, dy_m)
    unit_x, unit_y = dx_m / length, dy_m / length

    for offset_m, (lon, lat) in zip(
        (-200.0, -150.0, -100.0, -50.0, 50.0, 100.0, 150.0, 200.0), points
    ):
        sample_x_m = _longitude_distance_m(
            lon_from=tower.longitude,
            lon_to=lon,
            latitude=tower.latitude,
        )
        sample_y_m = (lat - tower.latitude) * 111_320.0
        # 与线路方向点积为 0
        assert abs(sample_x_m * unit_x + sample_y_m * unit_y) < 1e-6
        assert abs(math.hypot(sample_x_m, sample_y_m) - abs(offset_m)) < 1e-6
        # 负偏移对应 C# 的 (-dlat, dlon) 侧，正偏移为其反向
        side_dot = sample_x_m * (-unit_y) + sample_y_m * unit_x
        assert (side_dot > 0) if offset_m < 0 else (side_dot < 0)


def test_last_tower_uses_previous_neighbor_normal_direction() -> None:
    towers = [
        _tower(seq_no=1, tower_no="T1", lon=120.0, lat=30.0),
        _tower(seq_no=2, tower_no="T2", lon=120.01, lat=30.0),
    ]
    points, _ = _capture_samples(towers=towers, tower_index=1)
    tower = towers[1]
    # 末基塔取前一座为方向邻居，线路方向反向，因此法线仍为南北向但 slope_1 侧换到南边
    assert all(abs(lon - tower.longitude) < 1e-10 for lon, _ in points)
    assert all(lat < tower.latitude for _, lat in points[:4])
    assert all(lat > tower.latitude for _, lat in points[4:])
