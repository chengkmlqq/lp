"""风电场地闪密度统计 —— 纯函数算法层。

LP-259 起提供两套口径（业务层 ``analyze_inputs`` 默认 ``density_standard='gb2021'``）：

- **gb2021（默认，对齐离线改进包 density.py / risk_map.py）**：只统计 CG
  （``CG_IC == "CG"``）、观测年数取有记录自然年数、网格面积按纬度做球面面积、
  按 GB/T 40621—2021 第 4 章表 1 八级固定着色；
- **legacy（旧口径，灰度回滚用）**：不筛 CG、按覆盖年份跨度或固定 6 年、
  1°=100km 近似（0.01° 格=1km²）、灰→蓝→黄→红连续色带。

两套口径共用：

1. DMS → 十进制度：``d + m/60 + s/3600``，兼容 ``121°11'18.34"`` 合并格式；
2. 统计范围：风机经/纬度 min/max 四周各外扩 ``margin_deg``（默认 0.01°）；
3. 网格：``grid_step_deg`` 固定步长，``arange(min, max+step, step)`` 含终点，
   经纬度独立分箱（等价于 ``numpy.histogram2d``）；
4. 渲染：``origin="lower"``、``aspect="auto"``、``interpolation="bilinear"``、
   ``extent`` 取网格边界；双线性仅用于展示平滑，统计值以网格表为准。

核心程序 file_3/file_4 的网格编号与整度研究区口径保持不变（见 ``core_*``）。
本模块只做纯计算，不读写数据库、不依赖 FastAPI，便于单元测试逐格对拍。
纯函数默认保留旧行为，新口径由显式参数 ``standard=True`` 开启。
"""

from __future__ import annotations

import bisect
import io
import math
import re
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

import numpy as np

# LP-33 起，DMS 解析 / 网格编号 / 逐格落雷聚合统一收敛到公共内核 wind_grid.py，
# 保证本模块与「风电场数据准备」对同一批点位算出完全一致的逐格计数与 grid_id。
from . import wind_grid as _kernel

# 与 density.py 一致的默认参数
DEFAULT_GRID_STEP_DEG = 0.01
DEFAULT_MARGIN_DEG = 0.01
DEFAULT_DATA_YEARS = 6.0
# 单边网格数上限：超过即拒绝（避免前端表格与出图不可用）
MAX_GRID_AXIS = 500
# density.py 的灰→蓝→黄→红线性色带
COLOR_STOPS = ("#D3D3D3", "#0000FF", "#FFFF00", "#FF0000")

# 核心程序按「1° = 100 km」近似（见 dishan_tongji.py），故 0.01° 网格 = 1 km²
DEG_KM_APPROX = 100.0

# ---------------------------------------------------------------------------
# GB/T 40621—2021 新口径（LP-259，与离线包 density.py / risk_map.py 对齐）
# 与旧口径的差异：①只统计 CG（CG_IC == "CG"）；②观测年数=有记录的自然年数；
# ③网格面积按纬度做球面面积；④按标准第 4 章 / 表 1 八级固定着色。
# 这些常量与 lightning_statistics.DENSITY_GRADES 完全一致，保持平台两套地闪密度
# 展示使用同一套国标分级；这里独立定义以免 wind 模块依赖统计模块。
# ---------------------------------------------------------------------------
EARTH_RADIUS_KM = 6371.0088
GB_DENSITY_LIMITS: tuple[float, ...] = (0.8, 2.0, 2.8, 5.0, 8.0, 11.0, 15.5)
GB_DENSITY_GRADES: tuple[str, ...] = ("A", "B1", "B2", "C1", "C2", "D1", "D2", "E")
GB_DENSITY_COLORS: tuple[tuple[int, int, int], ...] = (
    (204, 204, 204),
    (60, 130, 255),
    (0, 255, 255),
    (255, 255, 0),
    (255, 170, 0),
    (255, 0, 255),
    (170, 0, 0),
    (100, 0, 0),
)

# 风机风险等级色（与前端 RISK_COLOR_BY_LEVEL 一致）：I 绿 / II 蓝 / III 橙 / IV 红。
RISK_COLOR_BY_LEVEL: dict[int, str] = {
    1: "#22c55e",
    2: "#3b82f6",
    3: "#f59e0b",
    4: "#ef4444",
}
RISK_LEVEL_LABELS: dict[int, str] = {1: "I", 2: "II", 3: "III", 4: "IV"}


class WindLightningDensityError(ValueError):
    """算法输入不合法（调用方转 400 并给出明确提示）。"""


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------
@dataclass(slots=True)
class TurbinePoint:
    seq: int
    turbine_no: str
    lon: float
    lat: float


@dataclass(slots=True)
class TurbineParseResult:
    points: list[TurbinePoint] = field(default_factory=list)
    skipped: int = 0
    warnings: list[str] = field(default_factory=list)


@dataclass(slots=True)
class LightningParseResult:
    lat: np.ndarray
    lon: np.ndarray
    total_rows: int
    valid_rows: int
    skipped_rows: int
    detected_years: list[int] = field(default_factory=list)
    # GB/T 40621 口径：仅 CG 记录的经纬度 / 条数（旧口径不读这三个字段）。
    cg_lat: np.ndarray = field(default_factory=lambda: np.asarray([], dtype=float))
    cg_lon: np.ndarray = field(default_factory=lambda: np.asarray([], dtype=float))
    cg_count: int = 0

    @property
    def inferred_years(self) -> int | None:
        """按实际覆盖年份推断统计年限（max - min + 1）；无法推断返回 None。"""
        if not self.detected_years:
            return None
        span = max(self.detected_years) - min(self.detected_years) + 1
        if span <= 0 or span > 100:
            return None
        return span


@dataclass(slots=True)
class BoundingBox:
    min_lon: float
    max_lon: float
    min_lat: float
    max_lat: float

    def as_dict(self) -> dict[str, float]:
        return {
            "min_lon": self.min_lon,
            "max_lon": self.max_lon,
            "min_lat": self.min_lat,
            "max_lat": self.max_lat,
        }

    def contains(self, lon: float, lat: float) -> bool:
        return (
            self.min_lon <= lon <= self.max_lon
            and self.min_lat <= lat <= self.max_lat
        )


# ---------------------------------------------------------------------------
# 基础解析
# ---------------------------------------------------------------------------
def decode_text_bytes(content: bytes) -> str:
    """按 UTF-8(BOM) → GBK → latin-1 顺序解码（核心程序源数据多为 GBK/UTF-8）。"""
    return _kernel.decode_text_bytes(content)


def dms_to_decimal(deg: float, minute: float, second: float) -> float:
    """度分秒 → 十进制度，与 density.py 的 ``d + m/60 + s/3600`` 完全一致。"""
    return _kernel.dms_to_decimal(deg, minute, second)


def parse_dms_compact(value: Any) -> tuple[float, float, float] | None:
    """从 ``121 11 18.339516`` / ``121°11'18.34"`` 等写法中提取 (度, 分, 秒)。"""
    return _kernel.parse_dms_compact(value)


def _to_float(value: Any) -> float | None:
    return _kernel.to_float(value)


def _coord_from_text(value: Any) -> float | None:
    """Excel 单元格可能是数字，也可能是 ``121°11'18.34"`` 文本。"""
    if value is None:
        return None
    if isinstance(value, (int, float, np.integer, np.floating)):
        return _to_float(value)
    text = str(value).strip()
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        parts = parse_dms_compact(text)
        if parts is None:
            return None
        return dms_to_decimal(*parts)


# ---------------------------------------------------------------------------
# 风机点位解析
# ---------------------------------------------------------------------------
def parse_turbine_file(content: bytes, filename: str) -> TurbineParseResult:
    """按扩展名分派：``.xlsx/.xlsm`` 走 Excel，其余按 11 列空白分隔文本处理。"""
    suffix = (filename or "").lower().rsplit(".", 1)[-1] if "." in (filename or "") else ""
    if suffix in {"xlsx", "xlsm"}:
        return parse_turbine_excel(content)
    return parse_turbine_txt(content)


def parse_turbine_txt(content: bytes) -> TurbineParseResult:
    """解析 ``file_2.txt`` 原格式：11 列空白分隔，前 6 列为经纬度度分秒。

    兼容性：
    - 首行若为表头（含非数字）自动跳过；
    - 少于 6 列时，若前 2 列可解析为十进制度则按 ``经度 纬度`` 处理。
    """
    text = decode_text_bytes(content)
    result = TurbineParseResult()
    seq = 0
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        columns = re.split(r"[\s,;]+", line)
        if line_no == 1 and not _looks_numeric(columns[0]):
            continue  # 表头行
        seq += 1
        lon: float | None = None
        lat: float | None = None
        if len(columns) >= 6:
            try:
                lon = dms_to_decimal(float(columns[0]), float(columns[1]), float(columns[2]))
                lat = dms_to_decimal(float(columns[3]), float(columns[4]), float(columns[5]))
            except ValueError:
                lon = lat = None
        elif len(columns) >= 2:
            lon = _to_float(columns[0])
            lat = _to_float(columns[1])

        if lon is None or lat is None or not _valid_lonlat(lon, lat):
            result.skipped += 1
            if len(result.warnings) < 20:
                result.warnings.append(f"第 {line_no} 行风机坐标无法识别，已跳过")
            continue
        result.points.append(
            TurbinePoint(seq=len(result.points) + 1, turbine_no=str(seq), lon=lon, lat=lat)
        )

    if not result.points:
        raise WindLightningDensityError(
            "风机文件未解析出任何有效点位（需 11 列格式，前 6 列为经纬度度分秒）"
        )
    return result


def parse_turbine_excel(content: bytes) -> TurbineParseResult:
    """解析 Excel 风机表（列名映射：十进制度或度分秒两套写法）。"""
    try:
        from openpyxl import load_workbook  # type: ignore
    except ImportError as exc:  # pragma: no cover - 依赖已固定
        raise WindLightningDensityError("读取 Excel 需要 openpyxl 依赖") from exc

    try:
        workbook = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    except Exception as exc:  # noqa: BLE001 - 统一转业务错误
        raise WindLightningDensityError("Excel 文件无法打开，请确认格式为 .xlsx") from exc

    sheet = workbook.active
    rows = sheet.iter_rows(values_only=True)
    try:
        header = next(rows)
    except StopIteration as exc:
        raise WindLightningDensityError("Excel 文件为空") from exc

    index = _build_excel_index(header)
    if index["lon_dec"] is None and index["lon_dms"] is None:
        raise WindLightningDensityError(
            "Excel 缺少经度列（支持「经度/lon/longitude」或「经度度/经度分/经度秒」）"
        )
    if index["lat_dec"] is None and index["lat_dms"] is None:
        raise WindLightningDensityError(
            "Excel 缺少纬度列（支持「纬度/lat/latitude」或「纬度度/纬度分/纬度秒」）"
        )

    result = TurbineParseResult()
    seq = 0
    for row_no, row in enumerate(rows, start=2):
        if row is None or all(cell is None or str(cell).strip() == "" for cell in row):
            continue
        seq += 1
        lon = _excel_coord(row, index["lon_dec"], index["lon_dms"])
        lat = _excel_coord(row, index["lat_dec"], index["lat_dms"])
        if lon is None or lat is None or not _valid_lonlat(lon, lat):
            result.skipped += 1
            if len(result.warnings) < 20:
                result.warnings.append(f"第 {row_no} 行风机坐标无法识别，已跳过")
            continue
        turbine_no = ""
        if index["no"] is not None and index["no"] < len(row):
            raw_no = row[index["no"]]
            turbine_no = "" if raw_no is None else str(raw_no).strip()
        result.points.append(
            TurbinePoint(
                seq=len(result.points) + 1,
                turbine_no=turbine_no or str(seq),
                lon=lon,
                lat=lat,
            )
        )

    if not result.points:
        raise WindLightningDensityError("Excel 未解析出任何有效风机点位")
    return result


def _normalize_header(value: Any) -> str:
    return re.sub(r"[\s_\-()（）]", "", str(value or "")).lower()


def _build_excel_index(header: Sequence[Any]) -> dict[str, Any]:
    """列名映射：十进制度（经度/lon）与度分秒（经度度/经度分/经度秒）两套写法。"""
    normalized = [_normalize_header(cell) for cell in header]

    def find(candidates: Iterable[str]) -> int | None:
        wanted = {_normalize_header(item) for item in candidates}
        for position, name in enumerate(normalized):
            if name in wanted:
                return position
        return None

    def find_dms(axis_cn: str, axis_en: str) -> tuple[int, int, int] | None:
        deg = find([f"{axis_cn}度", f"{axis_cn}d", f"{axis_cn}deg", f"{axis_en}d", f"{axis_en}deg", f"{axis_en}degree"])
        minute = find([f"{axis_cn}分", f"{axis_cn}m", f"{axis_cn}min", f"{axis_en}m", f"{axis_en}min", f"{axis_en}minute"])
        second = find([f"{axis_cn}秒", f"{axis_cn}s", f"{axis_cn}sec", f"{axis_en}s", f"{axis_en}sec", f"{axis_en}second"])
        if deg is not None and minute is not None and second is not None:
            return deg, minute, second
        return None

    return {
        "lon_dec": find(["经度", "lon", "longitude", "lng"]),
        "lat_dec": find(["纬度", "lat", "latitude"]),
        "lon_dms": find_dms("经度", "lon"),
        "lat_dms": find_dms("纬度", "lat"),
        "no": find(["风机编号", "机位号", "机组编号", "turbine_no", "turbineno", "编号", "no", "name"]),
    }


def _excel_coord(
    row: Sequence[Any],
    decimal_index: int | None,
    dms_index: tuple[int, int, int] | None,
) -> float | None:
    if dms_index is not None:
        deg_i, min_i, sec_i = dms_index
        if max(deg_i, min_i, sec_i) < len(row):
            try:
                return dms_to_decimal(
                    float(row[deg_i] or 0), float(row[min_i] or 0), float(row[sec_i] or 0)
                )
            except (TypeError, ValueError):
                return None
    if decimal_index is not None and decimal_index < len(row):
        return _coord_from_text(row[decimal_index])
    return None


def _looks_numeric(value: str) -> bool:
    try:
        float(value)
        return True
    except (TypeError, ValueError):
        return False


def _valid_lonlat(lon: float, lat: float) -> bool:
    return -180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0


# ---------------------------------------------------------------------------
# 雷电定位 CSV 解析
# ---------------------------------------------------------------------------
def parse_lightning_csv(content: bytes) -> LightningParseResult:
    """解析雷电定位 CSV（至少含 ``LONGITUDE`` / ``LATITUDE`` 两列）。

    只保留坐标可解析的记录；不做 CG/IC 类型筛选（与 density.py 一致）。
    """
    try:
        shared = _kernel.parse_lightning_csv(content)
    except _kernel.WindGridError as exc:
        raise WindLightningDensityError(str(exc)) from exc
    return LightningParseResult(
        lat=shared.lat,
        lon=shared.lon,
        total_rows=shared.total_rows,
        valid_rows=shared.valid_rows,
        skipped_rows=shared.skipped_rows,
        detected_years=shared.detected_years,
        cg_lat=shared.cg_lat,
        cg_lon=shared.cg_lon,
        cg_count=shared.cg_count,
    )


# ---------------------------------------------------------------------------
# 范围、网格与统计
# ---------------------------------------------------------------------------
def compute_bbox(points: Sequence[TurbinePoint], margin_deg: float) -> BoundingBox:
    """风机经/纬度 min/max 四周各外扩 ``margin_deg``。"""
    if not points:
        raise WindLightningDensityError("风机点位为空，无法确定统计范围")
    if margin_deg < 0:
        raise WindLightningDensityError("外扩边距不能为负数")
    lons = [p.lon for p in points]
    lats = [p.lat for p in points]
    return BoundingBox(
        min_lon=min(lons) - margin_deg,
        max_lon=max(lons) + margin_deg,
        min_lat=min(lats) - margin_deg,
        max_lat=max(lats) + margin_deg,
    )


def build_bins(bbox: BoundingBox, step_deg: float) -> tuple[np.ndarray, np.ndarray]:
    """``np.arange(min, max + step, step)`` 含终点，与 density.py 完全一致。"""
    if step_deg <= 0:
        raise WindLightningDensityError("网格步长必须大于 0")
    lon_bins = np.arange(bbox.min_lon, bbox.max_lon + step_deg, step_deg)
    lat_bins = np.arange(bbox.min_lat, bbox.max_lat + step_deg, step_deg)
    return lon_bins, lat_bins


def grid_shape(lon_bins: np.ndarray, lat_bins: np.ndarray) -> tuple[int, int]:
    """返回 (x_count 经度列数, y_count 纬度行数)。"""
    return max(len(lon_bins) - 1, 0), max(len(lat_bins) - 1, 0)


def validate_grid(bbox: BoundingBox, step_deg: float) -> tuple[int, int]:
    """校验网格规模，返回 (x_count, y_count)；超限抛业务错误。"""
    lon_bins, lat_bins = build_bins(bbox, step_deg)
    x_count, y_count = grid_shape(lon_bins, lat_bins)
    if x_count <= 0 or y_count <= 0:
        raise WindLightningDensityError("网格行列数不足，请检查风机范围与网格步长")
    if x_count > MAX_GRID_AXIS or y_count > MAX_GRID_AXIS:
        raise WindLightningDensityError(
            f"网格数 {x_count}×{y_count} 超过单边 {MAX_GRID_AXIS} 的上限，请增大网格步长或缩小范围"
        )
    return x_count, y_count


def cell_area_km2(step_deg: float) -> float:
    """单个网格面积（km²）：旧口径按 1° = 100 km 近似，0.01° → 1 km²。"""
    return (float(step_deg) * DEG_KM_APPROX) ** 2


def spherical_cell_areas(lat_bins: np.ndarray, step_deg: float) -> np.ndarray:
    """GB/T 40621 口径：按纬度计算每条纬带的球面网格面积（km²）。

    与离线包 ``risk_map.flash_density`` 一致：
    ``R² · radians(step) · (sin(north) − sin(south))``。
    返回长度 ``len(lat_bins) - 1`` 的数组，下标与纬度行 j 对应。
    """
    edges = np.asarray(lat_bins, dtype=float)
    if edges.size < 2:
        raise WindLightningDensityError("纬度网格边界不足，无法计算球面面积")
    north = edges[1:]
    south = edges[:-1]
    areas = (
        EARTH_RADIUS_KM ** 2
        * np.radians(float(step_deg))
        * (np.sin(np.radians(north)) - np.sin(np.radians(south)))
    )
    return np.maximum(areas, 1e-12)


def observation_years_count(
    detected_years: Sequence[int] | set[int], override: float | None = None
) -> float:
    """GB/T 40621 口径的观测年数：有记录的不同自然年数（首尾不满年各计 1 年）。

    ``override`` 为前端/命令行显式指定的有效观测年数（对应 --lightning-years），
    必须是有限正数。无法从事件表推断设备停测或无闪年份，故按"有记录的年份"计数。
    """
    if override is not None:
        try:
            value = float(override)
        except (TypeError, ValueError) as exc:
            raise WindLightningDensityError("统计年数须为有限正数") from exc
        if not math.isfinite(value) or value <= 0:
            raise WindLightningDensityError("统计年数须为有限正数")
        return value
    years = set(int(year) for year in detected_years)
    if not years:
        raise WindLightningDensityError(
            "雷电 CSV 缺少可识别的日期列，无法自动统计观测年数，请指定统计年限"
        )
    return float(len(years))


def density_grade(value: float) -> str:
    """按 GB/T 40621—2021 第 4 章把 Ng（次/(km²·年)）映射到八级之一。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = 0.0
    if not math.isfinite(number) or number < 0:
        number = 0.0
    index = bisect.bisect_right(GB_DENSITY_LIMITS, number)
    return GB_DENSITY_GRADES[index]


def grade_color(grade: str) -> tuple[int, int, int]:
    """返回国标级别的标准 RGB；未知级别回落到 A 级灰色。"""
    if grade in GB_DENSITY_GRADES:
        return GB_DENSITY_COLORS[GB_DENSITY_GRADES.index(grade)]
    return GB_DENSITY_COLORS[0]


def gb_legend() -> list[dict[str, Any]]:
    """八级图例数据（前端直接渲染）：级别、区间下界、标准色。"""
    lows = (0.0,) + GB_DENSITY_LIMITS
    return [
        {
            "grade": grade,
            "min": low,
            "max": GB_DENSITY_LIMITS[i] if i < len(GB_DENSITY_LIMITS) else None,
            "color": "#%02x%02x%02x" % color,
        }
        for i, (grade, low, color) in enumerate(
            zip(GB_DENSITY_GRADES, lows, GB_DENSITY_COLORS)
        )
    ]


def filter_in_range(
    lon: np.ndarray, lat: np.ndarray, bbox: BoundingBox
) -> tuple[np.ndarray, np.ndarray, int]:
    """只保留落在统计范围内的记录，返回 (lon, lat, 范围内条数)。"""
    mask = (
        (lon >= bbox.min_lon)
        & (lon <= bbox.max_lon)
        & (lat >= bbox.min_lat)
        & (lat <= bbox.max_lat)
    )
    return lon[mask], lat[mask], int(mask.sum())


def histogram2d(
    lon: np.ndarray, lat: np.ndarray, lon_bins: np.ndarray, lat_bins: np.ndarray
) -> np.ndarray:
    """落雷计数矩阵（行=y 纬度，列=x 经度），等价 ``np.histogram2d``。"""
    counts, _, _ = np.histogram2d(lat, lon, bins=[lat_bins, lon_bins])
    return counts


def density_from_counts(
    counts: np.ndarray,
    *,
    data_years: float,
    step_deg: float,
    lat_bins: np.ndarray | None = None,
    standard: bool = False,
) -> tuple[np.ndarray, np.ndarray]:
    """计数矩阵 → (次/(格·年), 次/(km²·年))。

    ``standard=True`` 且给出 ``lat_bins`` 时按纬度球面面积（GB/T 40621 口径），
    否则沿用旧口径的固定 1 km²/格。纯函数默认保持旧行为，避免静默改变既有调用方。
    """
    years = float(data_years) if data_years and data_years > 0 else DEFAULT_DATA_YEARS
    per_cell = counts.astype(float) / years
    if standard and lat_bins is not None:
        areas = spherical_cell_areas(lat_bins, step_deg)
        if areas.shape[0] != per_cell.shape[0]:
            raise WindLightningDensityError("纬度网格边界与计数矩阵行数不一致")
        per_km2 = per_cell / areas[:, np.newaxis]
    else:
        per_km2 = per_cell / max(cell_area_km2(step_deg), 1e-12)
    return per_cell, per_km2


def cell_index(value: float, edges: np.ndarray) -> int:
    """数值 → 网格下标（与 ``np.histogram2d`` 的 ``[left, right)`` 含右端闭区间一致）。"""
    position = int(np.searchsorted(edges, value, side="right")) - 1
    last = len(edges) - 2
    if position < 0:
        return 0
    if position > last:
        return last
    return position


def build_cells(
    counts: np.ndarray,
    lon_bins: np.ndarray,
    lat_bins: np.ndarray,
    *,
    data_years: float,
    step_deg: float,
    turbine_counts: dict[tuple[int, int], int] | None = None,
    standard: bool = False,
) -> list[dict[str, Any]]:
    """把计数矩阵展开为网格明细。

    只返回「有落雷或有风机」的网格，避免 500×500 时写入 25 万行空值；
    完整矩阵可随时由 counts 重建（出图与逐格校验走矩阵本身）。
    """
    per_cell, per_km2 = density_from_counts(
        counts,
        data_years=data_years,
        step_deg=step_deg,
        lat_bins=lat_bins,
        standard=standard,
    )
    turbine_counts = turbine_counts or {}
    rows: list[dict[str, Any]] = []
    y_count, x_count = counts.shape
    for i in range(x_count):
        for j in range(y_count):
            strike_count = int(counts[j, i])
            turbine_count = int(turbine_counts.get((i, j), 0))
            if strike_count == 0 and turbine_count == 0:
                continue
            min_lon = float(lon_bins[i])
            max_lon = float(lon_bins[i + 1])
            min_lat = float(lat_bins[j])
            max_lat = float(lat_bins[j + 1])
            rows.append(
                {
                    "cell_i": i,
                    "cell_j": j,
                    "center_lon": (min_lon + max_lon) / 2.0,
                    "center_lat": (min_lat + max_lat) / 2.0,
                    "min_lon": min_lon,
                    "max_lon": max_lon,
                    "min_lat": min_lat,
                    "max_lat": max_lat,
                    "strike_count": strike_count,
                    "density_per_cell_year": float(per_cell[j, i]),
                    "density_per_km2_year": float(per_km2[j, i]),
                    "turbine_count": turbine_count,
                }
            )
    return rows


def assign_turbines(
    points: Sequence[TurbinePoint],
    lon_bins: np.ndarray,
    lat_bins: np.ndarray,
    per_km2: np.ndarray,
) -> tuple[list[dict[str, Any]], dict[tuple[int, int], int]]:
    """风机 → 所在网格下标与网格密度；返回 (明细, 每格风机数)。"""
    rows: list[dict[str, Any]] = []
    turbine_counts: dict[tuple[int, int], int] = {}
    for point in points:
        i = cell_index(point.lon, lon_bins)
        j = cell_index(point.lat, lat_bins)
        turbine_counts[(i, j)] = turbine_counts.get((i, j), 0) + 1
        rows.append(
            {
                "seq": point.seq,
                "turbine_no": point.turbine_no,
                "lon": point.lon,
                "lat": point.lat,
                "cell_i": i,
                "cell_j": j,
                "cell_density": float(per_km2[j, i]),
            }
        )
    return rows, turbine_counts


def compute_stats(
    counts: np.ndarray,
    *,
    data_years: float,
    step_deg: float,
    total_records: int,
    valid_records: int,
    skipped_records: int,
    turbine_count: int,
    years_source: str,
    lat_bins: np.ndarray | None = None,
    standard: bool = False,
) -> dict[str, Any]:
    """批次统计卡数据（整体/峰值密度、面积、年限来源等）。"""
    x_count, y_count = counts.shape[1], counts.shape[0]
    if standard and lat_bins is not None:
        area = float(spherical_cell_areas(lat_bins, step_deg).sum() * x_count)
    else:
        area = x_count * y_count * cell_area_km2(step_deg)
    per_cell, per_km2 = density_from_counts(
        counts,
        data_years=data_years,
        step_deg=step_deg,
        lat_bins=lat_bins,
        standard=standard,
    )
    total_strikes = int(counts.sum())
    overall = float(total_strikes / (data_years * area)) if area > 0 else 0.0
    if counts.size and total_strikes > 0:
        flat_index = int(np.argmax(per_km2))
        peak_j, peak_i = divmod(flat_index, x_count)
        peak = float(per_km2[peak_j, peak_i])
    else:
        peak, peak_i, peak_j = 0.0, -1, -1
    return {
        "turbine_count": turbine_count,
        "total_records": total_records,
        "valid_records": valid_records,
        "skipped_records": skipped_records,
        "in_range_strikes": valid_records,
        "total_strikes": total_strikes,
        "grid_x_count": x_count,
        "grid_y_count": y_count,
        "cell_count": x_count * y_count,
        "cell_area_km2": cell_area_km2(step_deg),
        "area_km2": area,
        "data_years": data_years,
        "years_source": years_source,
        "overall_density": overall,
        "peak_density": peak,
        "peak_cell_i": peak_i,
        "peak_cell_j": peak_j,
        "non_empty_cells": int(np.count_nonzero(per_cell > 0)),
    }


# ---------------------------------------------------------------------------
# 核心程序文件（file_3 / file_4）
# ---------------------------------------------------------------------------
def core_grid(bbox: BoundingBox, step_deg: float) -> dict[str, float | int]:
    """核心程序风电场研究区域网格（与 file_1.txt 口径一致）。

    ``fengji_bianhao.py`` 的网格编号以**整度**为原点：``start_lon = int(119.34…) = 119``、
    ``x_count = (int(max_lon) + 1 - start_lon) / step``。样例 ``file_1.txt`` 的
    ``119 / 25 / 100 / 100`` 正是该口径的结果，故这里保持一致，保证导出的 grid_id
    与既有核心程序逐行对应。
    """
    start_lon = float(int(bbox.min_lon))
    start_lat = float(int(bbox.min_lat))
    if step_deg <= 0:
        raise WindLightningDensityError("网格步长必须大于 0")
    x_count = int(round((int(bbox.max_lon) + 1 - start_lon) / step_deg))
    y_count = int(round((int(bbox.max_lat) + 1 - start_lat) / step_deg))
    if x_count <= 0 or y_count <= 0:
        raise WindLightningDensityError("核心程序网格行列数计算异常，请检查风机范围")
    return {
        "start_lon": start_lon,
        "start_lat": start_lat,
        "x_count": x_count,
        "y_count": y_count,
        "step_deg": float(step_deg),
    }


def core_bins(grid: dict[str, float | int]) -> tuple[np.ndarray, np.ndarray]:
    """核心程序网格边界（整度起点 + 固定步长的等距坐标）。"""
    step = float(grid["step_deg"])
    x_count = int(grid["x_count"])
    y_count = int(grid["y_count"])
    start_lon = float(grid["start_lon"])
    start_lat = float(grid["start_lat"])
    lon_edges = start_lon + np.arange(x_count + 1) * step
    lat_edges = start_lat + np.arange(y_count + 1) * step
    return lon_edges, lat_edges


def core_density_matrix(
    lon: np.ndarray,
    lat: np.ndarray,
    grid: dict[str, float | int],
    data_years: float,
    standard: bool = False,
) -> np.ndarray:
    """研究区域网格上的密度矩阵（次/(km²·年)），逐格计数走公共内核 wind_grid。

    ``standard=True`` 时按纬度球面面积（GB/T 40621 口径）；默认保持旧口径。
    """
    step = float(grid["step_deg"])
    counts, _, _ = _kernel.aggregate_flashes(
        lon,
        lat,
        float(grid["start_lon"]),
        float(grid["start_lat"]),
        int(grid["x_count"]),
        int(grid["y_count"]),
        step,
    )
    if standard:
        _, lat_edges = core_bins(grid)
        per_cell, per_km2 = density_from_counts(
            counts,
            data_years=data_years,
            step_deg=step,
            lat_bins=lat_edges,
            standard=True,
        )
    else:
        per_cell, per_km2 = density_from_counts(
            counts, data_years=data_years, step_deg=step
        )
    return per_km2


def core_grid_id(lon: float, lat: float, grid: dict[str, float | int]) -> tuple[int, int, int]:
    """风机 → (grid_id, i, j)，与 ``fengji_bianhao.py`` 完全一致（floor + 1 起编号）。"""
    i, j, grid_id, _ = _kernel.grid_cell(
        lon,
        lat,
        float(grid["start_lon"]),
        float(grid["start_lat"]),
        int(grid["x_count"]),
        int(grid["y_count"]),
        float(grid["step_deg"]),
    )
    return grid_id, i, j


def build_core_files(
    turbines: Sequence[dict[str, Any]],
    grid: dict[str, float | int],
    core_density: np.ndarray,
) -> tuple[list[str], list[str]]:
    """生成 ``file_3.txt`` / ``file_4.txt`` 的行内容。

    - file_3：``grid_id  0 0.2 0.2 0.2 0.2 0.1 0.1``，``grid_id = j * x_count + i + 1``，
      ``i = int(lon*100) - int(start_lon*100)``、``j = int(lat*100) - int(start_lat*100)``
      （与 ``fengji_bianhao.py`` 一致）；
    - file_4：与 file_3 的 grid_id 逐行对应的该网格密度（次/(km²·年)），
      与核心程序 ``Nl`` 口径一致。
    """
    y_count, x_count = core_density.shape
    file3: list[str] = []
    file4: list[str] = []
    for turbine in turbines:
        grid_id, i, j = core_grid_id(float(turbine["lon"]), float(turbine["lat"]), grid)
        density = (
            float(core_density[j, i]) if 0 <= i < x_count and 0 <= j < y_count else 0.0
        )
        file3.append(f"{grid_id}\t0\t0.2\t0.2\t0.2\t0.2\t0.1\t0.1\n")
        file4.append(f"{density}\n")
    if len(file3) != len(file4):
        raise WindLightningDensityError("file_3 与 file_4 行数不一致，已中止导出")
    return file3, file4


# ---------------------------------------------------------------------------
# 出图
# ---------------------------------------------------------------------------
def build_colormap():  # type: ignore[no-untyped-def]
    """灰 → 蓝 → 黄 → 红 线性色带（旧口径 density.py 同款 4 个色标，256 级）。"""
    from matplotlib.colors import LinearSegmentedColormap

    return LinearSegmentedColormap.from_list("gray_blue_yellow_red", list(COLOR_STOPS), N=256)


def build_gb_colormap(max_value: float = 20.0):  # type: ignore[no-untyped-def]
    """GB/T 40621—2021 八级固定色表 + 分级边界（用于 ListedColormap/BoundaryNorm）。

    BoundaryNorm 不接受 inf，最后一档的上界取有限值（至少 20），超过该值的网格
    仍落入最高级 E；分级边界本身仍按国标 15.5 划分。
    """
    from matplotlib.colors import BoundaryNorm, ListedColormap

    colors = [tuple(channel / 255.0 for channel in rgb) for rgb in GB_DENSITY_COLORS]
    cmap = ListedColormap(colors, name="gb40621_8level")
    upper = max(20.0, float(max_value) * 1.05)
    boundaries = list(GB_DENSITY_LIMITS) + [upper]
    norm = BoundaryNorm(boundaries, ncolors=len(colors))
    return cmap, norm


def _safe_title(title: str, fallback: str = "Wind Farm") -> str:
    ascii_title = "".join(ch for ch in (title or "") if ord(ch) < 128).strip()
    return ascii_title or fallback


def _gb_density_legend_handles():  # type: ignore[no-untyped-def]
    """GB/T 40621—2021 八级离散图例色块，与 render_risk_map_png 共用。"""
    from matplotlib.patches import Patch

    edges = (0.0,) + GB_DENSITY_LIMITS
    return [
        Patch(
            facecolor="#%02x%02x%02x" % rgb,
            edgecolor="#1f1f1f",
            linewidth=0.8,
            label=(
                f"{grade} [{edges[i]:g}, {edges[i + 1]:g})"
                if i < len(GB_DENSITY_LIMITS)
                else f"{grade} ≥{edges[-1]:g}"
            ),
        )
        for i, (grade, rgb) in enumerate(zip(GB_DENSITY_GRADES, GB_DENSITY_COLORS))
    ]


def render_density_png(
    matrix: np.ndarray,
    *,
    lon_bins: np.ndarray,
    lat_bins: np.ndarray,
    title: str,
    colorbar_label: str,
    interpolation: str = "bilinear",
    standard: bool = False,
) -> bytes:
    """按 density.py 的渲染参数输出 PNG 字节。

    ``origin="lower"``、``aspect="auto"``、``extent`` 取网格边界。旧口径用连续
    线性色带；``standard=True`` 时（GB/T 40621 口径）用国标八级固定着色 +
    离散 Patch 图例（无连续 colorbar）+ 中文经纬度轴，风格与离线包 risk_map 一致；
    双线性插值仅用于展示平滑，统计数值仍以网格 CSV 为准。
    """
    import matplotlib

    matplotlib.use("Agg", force=True)
    import matplotlib.pyplot as plt

    if interpolation not in {"bilinear", "nearest"}:
        interpolation = "bilinear"

    extent = [
        float(lon_bins.min()),
        float(lon_bins.max()),
        float(lat_bins.min()),
        float(lat_bins.max()),
    ]
    buffer = io.BytesIO()
    if standard:
        has_cjk = _configure_map_font()
        finite = np.asarray(matrix, dtype=float)
        cmap, norm = build_gb_colormap(float(finite.max()) if finite.size else 20.0)
        figure, axis = plt.subplots(figsize=(10, 7))
        try:
            axis.imshow(
                matrix,
                origin="lower",
                extent=extent,
                aspect="auto",
                cmap=cmap,
                norm=norm,
                interpolation=interpolation,
            )
            axis.set_xlabel("经度 (°E)" if has_cjk else "Longitude (°E)")
            axis.set_ylabel("纬度 (°N)" if has_cjk else "Latitude (°N)")
            axis.legend(
                handles=_gb_density_legend_handles(),
                title="地闪密度 次/(km²·a)" if has_cjk else "Flash density (flashes/km²·a)",
                loc="center left",
                bbox_to_anchor=(1.02, 0.5),
                frameon=True,
                fontsize=8,
                title_fontsize=9,
            )
            figure.tight_layout()
            figure.savefig(buffer, format="png", dpi=150)
            return buffer.getvalue()
        finally:
            plt.close(figure)

    figure = plt.figure(figsize=(9, 7))
    try:
        axis = figure.add_subplot(1, 1, 1)
        image = axis.imshow(
            matrix,
            origin="lower",
            extent=extent,
            aspect="auto",
            cmap=build_colormap(),
            interpolation=interpolation,
        )
        figure.colorbar(image, ax=axis, label=colorbar_label)
        axis.set_xlabel("Longitude (°)")
        axis.set_ylabel("Latitude (°)")
        axis.set_title(_safe_title(title, fallback="Wind Farm Ground Flash Density"))
        figure.tight_layout()
        figure.savefig(buffer, format="png")
        return buffer.getvalue()
    finally:
        plt.close(figure)


def render_batch_png(
    *,
    counts: np.ndarray,
    lon_bins: np.ndarray,
    lat_bins: np.ndarray,
    data_years: float,
    step_deg: float,
    title: str,
    unit: str = "km2",
    interpolation: str = "bilinear",
    standard: bool = False,
) -> bytes:
    """按单位（per cell / per km²）渲染密度图。"""
    per_cell, per_km2 = density_from_counts(
        counts,
        data_years=data_years,
        step_deg=step_deg,
        lat_bins=lat_bins,
        standard=standard,
    )
    if unit == "cell":
        matrix = per_cell
        label = "Ground Flash Density (count / (cell·year))"
    else:
        matrix = per_km2
        label = "Ground Flash Density (count / (km²·year))"
    return render_density_png(
        matrix,
        lon_bins=lon_bins,
        lat_bins=lat_bins,
        title=title,
        colorbar_label=label,
        interpolation=interpolation,
        # 国标八级只定义在「次/(km²·年)」量纲，cell 视图继续使用连续色带。
        standard=standard and unit == "km2",
    )


def _configure_map_font() -> bool:
    """配置 matplotlib 中文字体；返回是否可用中文。无 CJK 字体时调用方改用英文标签。"""
    import matplotlib

    matplotlib.rcParams["axes.unicode_minus"] = False
    try:
        import matplotlib.font_manager as font_manager

        names = {font.name for font in font_manager.fontManager.ttflist}
    except Exception:  # pragma: no cover - 字体管理器异常时回退英文
        return False
    for candidate in ("Noto Sans CJK SC", "Microsoft YaHei", "SimHei", "WenQuanYi Zen Hei", "PingFang SC", "CJK"):
        matched = next((name for name in names if candidate.lower() in name.lower()), None)
        if matched:
            matplotlib.rcParams["font.sans-serif"] = [matched, "DejaVu Sans"]
            return True
    return False


def render_risk_map_png(
    matrix: np.ndarray,
    *,
    lon_bins: np.ndarray,
    lat_bins: np.ndarray,
    risk_points: Sequence[tuple[float, float, int]],
    risk_colors: dict[int, str] | None = None,
) -> bytes:
    """GB/T 40621 八级密度底图 + 按风险等级着色的风机点，对齐离线包 risk_map.py。

    密度底图复用 ``build_gb_colormap``（同 risk_map.py 的 DENSITY_COLORS/DENSITY_LIMITS），
    双线性插值仅用于展示平滑；风机点按风险等级着色，色值与前端一致。图例分列于图幅
    右侧：上为地闪密度八级区间，下为风机风险等级。无 CJK 字体时标签自动降级为英文。
    """
    import matplotlib

    matplotlib.use("Agg", force=True)
    import matplotlib.pyplot as plt
    from matplotlib.lines import Line2D
    from matplotlib.patches import Patch

    colors = risk_colors or RISK_COLOR_BY_LEVEL
    has_cjk = _configure_map_font()

    extent = [
        float(lon_bins.min()),
        float(lon_bins.max()),
        float(lat_bins.min()),
        float(lat_bins.max()),
    ]
    finite = np.asarray(matrix, dtype=float)
    cmap, norm = build_gb_colormap(float(finite.max()) if finite.size else 20.0)

    figure, axis = plt.subplots(figsize=(10, 7))
    try:
        axis.imshow(
            matrix,
            origin="lower",
            extent=extent,
            aspect="auto",
            cmap=cmap,
            norm=norm,
            interpolation="bilinear",
        )

        for level in sorted(colors):
            points = [(lon, lat) for lon, lat, lvl in risk_points if lvl == level]
            if not points:
                continue
            lons, lats = zip(*points)
            axis.scatter(
                lons,
                lats,
                s=48,
                c=colors[level],
                edgecolors="white",
                linewidths=0.9,
                zorder=5,
            )

        axis.set_xlabel("经度 (°E)" if has_cjk else "Longitude (°E)")
        axis.set_ylabel("纬度 (°N)" if has_cjk else "Latitude (°N)")

        density_legend = axis.legend(
            handles=_gb_density_legend_handles(),
            title="地闪密度 次/(km²·a)" if has_cjk else "Flash density (flashes/km²·a)",
            loc="upper left",
            bbox_to_anchor=(1.02, 1.0),
            frameon=True,
            fontsize=8,
            title_fontsize=9,
        )
        axis.add_artist(density_legend)

        risk_handles = [
            Line2D(
                [0],
                [0],
                marker="o",
                color="w",
                markerfacecolor=colors[level],
                markeredgecolor="#1f1f1f",
                markersize=8,
                label=RISK_LEVEL_LABELS.get(level, str(level)),
            )
            for level in sorted(colors)
        ]
        axis.legend(
            handles=risk_handles,
            title="风机风险等级" if has_cjk else "Turbine risk level",
            loc="lower left",
            bbox_to_anchor=(1.02, 0.0),
            frameon=True,
            fontsize=9,
            title_fontsize=9,
        )

        figure.tight_layout()
        buffer = io.BytesIO()
        figure.savefig(buffer, format="png", dpi=150)
        return buffer.getvalue()
    finally:
        plt.close(figure)


def matrix_from_cells(
    cells: Sequence[dict[str, Any]], x_count: int, y_count: int
) -> np.ndarray:
    """由网格明细（只存非空格）重建完整计数矩阵，用于重新出图。"""
    matrix = np.zeros((y_count, x_count), dtype=float)
    for cell in cells:
        i = int(cell["cell_i"])
        j = int(cell["cell_j"])
        if 0 <= i < x_count and 0 <= j < y_count:
            matrix[j, i] = float(cell["strike_count"])
    return matrix
