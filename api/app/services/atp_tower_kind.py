"""塔型 marker 统一归一（配置路径 / 代码路径 / 显示倍率三处共用）。

C# 式塔型编码带电压/回路前缀（如 ``s500guxing`` / ``d500guxingd`` /
``zhiliu500``），且 ``guxingd`` 必须优先于 ``guxing`` 命中。此前三处各自维护
marker 列表且顺序/集合不一致，导致倍率表漏掉 zhiliu/vzhiliu、公式表漏掉
guxingd 精确项。这里收敛为唯一实现。
"""

from __future__ import annotations

import re
from typing import Any

# 顺序即子串匹配优先级：长名在前（guxingd 先于 guxing，vzhiliu 先于 zhiliu）
TOWER_MARKERS: tuple[str, ...] = (
    "guxingd",
    "guxing",
    "jiubei",
    "maotou",
    "ganzi",
    "shangzi",
    "sihuita",
    "vzhiliu",
    "zhiliu",
    "menxing",
)
DEFAULT_TOWER_MARKER = "ganzi"

_PREFIX_RE = re.compile(r"^[a-z]{0,2}\d+")
_SUFFIX_RE = re.compile(r"\d+$")


def normalize_tower_marker(raw: Any) -> str | None:
    """把塔型编码归一为规范 marker；无法识别返回 None（绝不静默猜默认塔型）。

    支持：``s500guxing`` → ``guxing``、``s500guxingd`` → ``guxingd``、
    ``d500ganzi`` → ``ganzi``、``zhiliu500`` → ``zhiliu``、``guxing`` → ``guxing``。
    """
    if raw is None or isinstance(raw, bool):
        return None
    text = re.sub(r"[^a-z0-9]", "", str(raw).strip().lower())
    if not text:
        return None
    stripped = _PREFIX_RE.sub("", text)
    # V 型直流塔编码（如 v800zhiliu）剥前缀后应保留 v → vzhiliu
    if stripped == "zhiliu" and text.startswith("v"):
        return "vzhiliu"
    candidates = (stripped, text)
    for candidate in candidates:
        if candidate in TOWER_MARKERS:
            return candidate
    for candidate in candidates:
        without_suffix = _SUFFIX_RE.sub("", candidate)
        if without_suffix in TOWER_MARKERS:
            return without_suffix
    # 子串兜底：最长命中优先（guxingd 优先于 guxing，vzhiliu 优先于 zhiliu）
    hits = [marker for marker in TOWER_MARKERS if any(marker in candidate for candidate in candidates)]
    if hits:
        return max(hits, key=len)
    return None


__all__ = ["DEFAULT_TOWER_MARKER", "TOWER_MARKERS", "normalize_tower_marker"]
