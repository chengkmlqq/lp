"""``tower_profile.current_type``（雷电流波形种类）写入侧枚举校验与波形码映射。

该字段是波形种类而非回填状态标记，历史数据里混入了 ``heidler``、
``line_prepared`` 等字符串；写入侧统一校验，拒绝占位串与任意自由文本，
计算侧则用波形码映射容错存量脏值（与 LP-291 的 ``atp_waveform`` 口径一致）。
"""

from __future__ import annotations

from typing import Any

WAVE_HEIDLER = 1
WAVE_DOUBLE_SLOPE = 2
WAVE_DOUBLE_EXPONENTIAL = 3
_VALID_CODES = (WAVE_HEIDLER, WAVE_DOUBLE_SLOPE, WAVE_DOUBLE_EXPONENTIAL)

# 波形别名 → (规范写入值, 波形码)
_ALIASES: dict[str, tuple[str, int]] = {
    "heidler": ("heidler", WAVE_HEIDLER),
    "inphei": ("heidler", WAVE_HEIDLER),
    "1": ("1", WAVE_HEIDLER),
    "双斜角": ("双斜角", WAVE_DOUBLE_SLOPE),
    "double_slope": ("双斜角", WAVE_DOUBLE_SLOPE),
    "inpslo": ("双斜角", WAVE_DOUBLE_SLOPE),
    "2": ("2", WAVE_DOUBLE_SLOPE),
    "双指数": ("双指数", WAVE_DOUBLE_EXPONENTIAL),
    "double_exponential": ("双指数", WAVE_DOUBLE_EXPONENTIAL),
    "inpsur": ("双指数", WAVE_DOUBLE_EXPONENTIAL),
    "3": ("3", WAVE_DOUBLE_EXPONENTIAL),
}

ALLOWED_CURRENT_TYPES: frozenset[str] = frozenset({canonical for canonical, _ in _ALIASES.values()})


def current_type_code(value: Any, default: int = WAVE_HEIDLER) -> int:
    """把任意 current_type 归一为 1/2/3；空值与未知串回退 default（1=Heidler）。"""
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        try:
            code = int(value)
        except (ValueError, OverflowError):
            return default
        return code if code in _VALID_CODES else default
    text = str(value).strip().lower()
    if not text:
        return default
    hit = _ALIASES.get(text)
    if hit is not None:
        return hit[1]
    try:
        code = int(float(text))
    except (ValueError, OverflowError):
        return default
    return code if code in _VALID_CODES else default


def validate_current_type(value: Any) -> str | None:
    """校验并归一写入值；None/空串返回 None，非法值抛 ValueError。"""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(_error_message(value))
    if isinstance(value, (int, float)):
        try:
            code = int(value)
        except (ValueError, OverflowError):
            raise ValueError(_error_message(value)) from None
        if code in _VALID_CODES and float(value) == code:
            return str(code)
        raise ValueError(_error_message(value))
    text = str(value).strip()
    if not text:
        return None
    hit = _ALIASES.get(text.lower())
    if hit is not None:
        return hit[0]
    raise ValueError(_error_message(value))


def _error_message(value: Any) -> str:
    return (
        f"不支持的雷电流波形 current_type={value!r}；"
        "允许 heidler / 1 / 双斜角 / 2 / 双指数 / 3 或留空"
    )


__all__ = [
    "ALLOWED_CURRENT_TYPES",
    "WAVE_DOUBLE_EXPONENTIAL",
    "WAVE_DOUBLE_SLOPE",
    "WAVE_HEIDLER",
    "current_type_code",
    "validate_current_type",
]
