"""雷电流波形种类解析（C# switch：1 Heidler / 2 双斜角 / 3 双指数）。

``profile.current_type`` 在历史数据与回填流程中既可能是数值（1/2/3、'1'），
也可能是英文/中文别名（'heidler'、'双斜角'、'double_slope' …），以及
回填占位串 'line_prepared'。旧代码直接 ``int(current_type or 1)`` 会对非数值
字符串抛 ValueError，打断配置化参数解析链路并静默回退到旧代码路径。
所有无法识别的值统一回退 Heidler(1)，与 C# 默认分支一致。
"""

from __future__ import annotations

from typing import Any

WAVE_HEIDLER = 1
WAVE_DOUBLE_SLOPE = 2
WAVE_DOUBLE_EXPONENTIAL = 3
_VALID_CODES = (WAVE_HEIDLER, WAVE_DOUBLE_SLOPE, WAVE_DOUBLE_EXPONENTIAL)

_WAVE_ALIASES = {
    "heidler": WAVE_HEIDLER,
    "inphei": WAVE_HEIDLER,
    "1": WAVE_HEIDLER,
    "双斜角": WAVE_DOUBLE_SLOPE,
    "double_slope": WAVE_DOUBLE_SLOPE,
    "inpslo": WAVE_DOUBLE_SLOPE,
    "2": WAVE_DOUBLE_SLOPE,
    "双指数": WAVE_DOUBLE_EXPONENTIAL,
    "double_exponential": WAVE_DOUBLE_EXPONENTIAL,
    "inpsur": WAVE_DOUBLE_EXPONENTIAL,
    "3": WAVE_DOUBLE_EXPONENTIAL,
}


def normalize_waveform_code(value: Any, default: int = WAVE_HEIDLER) -> int:
    """把任意 current_type 归一为 1/2/3；未知/空值回退 default（默认 1=Heidler）。"""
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
    if text in _WAVE_ALIASES:
        return _WAVE_ALIASES[text]
    try:
        code = int(float(text))
    except (ValueError, OverflowError):
        return default
    return code if code in _VALID_CODES else default


__all__ = [
    "WAVE_DOUBLE_EXPONENTIAL",
    "WAVE_DOUBLE_SLOPE",
    "WAVE_HEIDLER",
    "normalize_waveform_code",
]
