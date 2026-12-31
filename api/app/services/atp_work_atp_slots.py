"""work.atp 里「C# 运行期计算并写回」的槽位改写（对齐 C#）。

C# 在调用 tpbig **之前**会把一批运行期算出的值刷进 work.atp
（`ThreadCompute5_work_atp()` → `Update_work_atp1(strPath+"work.atp", mSet_WorkAtp_Feature, 0)`，
ComputeLightningProtection.cs:6128）。这些值**不是资产数据**，未跑过的资产保持模板原值，
所以「文件里的值不能当权威，公式才是权威」。

本模块补两个此前 LP 缺失的槽位：

1. **`11K0` = 耦合系数 k0（几何系数）**  —— C# `fetch_CouplingCoefficient()`（:11484-11668）
   · 规格（SettingTxtFile/work_atp_model.txt）：`11K0      #10#10#{0,10:F2}#ioType1#耦合系数k0#`
     ⇒ 偏移 10、宽 10、F2、右对齐
   · 公式：
       y1 = 避雷线高度 − 2/3·避雷线弧垂         x1 = 右避雷线中距
       y2 = y1                                   x2 = −|左避雷线中距|
       y3 = ha − 2/3·导线弧垂 − 绝缘子串长        x3/ha = 相导线中距/高度（见 _phase_x3_ha）
       d31=hypot(x1−x3, y1−y3)  D31=hypot(x1−x3, y1+y3)
       d32=hypot(x2−x3, y2−y3)  D32=hypot(x2−x3, y2+y3)
       d12=hypot(x2−x1, y2−y1)  D12=hypot(x2−x1, y2+y1)
       z11=ln(2·y1/rk)  z12=ln(D12/d12)  z31=ln(D31/d31)  z32=ln(D32/d32)   (rk=0.0055)
       k0 = (z31+z32)/(z11+z12)          ← 写进 11K0
       k  = k1·k0                        （k1=电晕系数，本模块不写，供参考）
       guxingd（双回单 66）特例：x1=x2=0 且 k0 = z31/z11
   · 逐塔型不同（220kV 实测）：ganzi 0.38 / guxing 0.35 / jiubei 0.27 / maotou 0.24
     —— 所以**不能把模板的 0.25 改成 0.38**（那只修好 ganzi），必须算。

2. **三相电源卡 = 电源电角度** —— C# :1906-1916 / 读参 :1655（单回 IDin19）
   · 规则：`electricAngle = 电角度(角度制) − 90`；A/B/C = 该值 / 该值−120 / 该值−240
   · 资产模板原值为 `空 / -120 / -240`（= 电角度 0 时未减 90），C# 实跑写 `-90/-210/-330`。
   · 三相整体旋转 90°（1/4 工频周期）会改变雷击注入时刻的相电压 → 足以翻转闪络相。
   · `14XXSS*` 只是老模板的卡名；现网旧版 ATPDraw 导出的真实电源卡名是
     `14X0259A/B/C` 这类按节点编号变化的 14XX 卡（LP-297），必须按
     `/SOURCE` 段内「同基名 A/B/C 成组」通用识别。
"""

from __future__ import annotations

import logging
import math
import re
from typing import Any, Mapping

logger = logging.getLogger(__name__)

RK = 0.0055
"""地线半径（分裂导线取几何均距），C# 常量，不随电压变。"""

# 电压分档：(避雷线弧垂 m, 导线弧垂 m, 电晕系数 k1)
_VOLTAGE_PROFILE = {
    35: (1.1, 1.8, 1.15),
    66: (1.1, 1.8, 1.15),
    110: (2.8, 5.3, 1.20),
    220: (7.0, 12.0, 1.25),
}
_VOLTAGE_PROFILE_HIGH = (9.5, 12.0, 1.28)   # ≥500kV 及直流

_K0_SLOT = ("11K0", 10, 10, 2)              # 名称、偏移、宽、F2
# ⚠️ 2026-09-20 修复：偏移原写成 34（错 2 列）。实测 C# 产物：
#   14XXSS2A …第3字段「-90.」落在第 36..39 列、14XXSS2B「-120.」落在第 35..39 列
#   ⇒ 字段 = 偏移 32、宽 8、右对齐。ATP 是**固定列格式**，错 2 列会被读成别的值，
#     实测导致 220/ganzi 的闪络相由 C1(SWU3) 翻成 B1(SWU2)。
_ANGLE_OFFSET, _ANGLE_WIDTH = 32, 8
# 电源卡在 ATP 卡名里以 `14` 开头（老模板 14XXSS2A、旧版 ATPDraw 14X0259A）；
# 11XX/13XX/15XX 等是支路/开关/TACS 卡，即使末位成 A/B/C 也绝不能当电源卡改写。
_SOURCE_CARD_PREFIX = "14"
_NON_SOURCE_CARD_PREFIXES = ("11", "13", "15")
_PHASE_AXIS = ("A", "B", "C")
_PHASE_ANGLE_OFFSET = {"A": 0.0, "B": -120.0, "C": -240.0}

_DOUBLE_CIRCUIT = {"guxing", "guxingd", "sihuita", "sihuitano", "guxingno"}
_GUXINGD = {"guxingd"}


def _voltage_profile(voltage_kv: float, is_dc: bool) -> tuple[float, float, float]:
    if is_dc:
        return _VOLTAGE_PROFILE_HIGH
    v = int(voltage_kv)
    if v in _VOLTAGE_PROFILE:
        return _VOLTAGE_PROFILE[v]
    return _VOLTAGE_PROFILE_HIGH


def _f(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _normalize_sequence(phase_sequence: Any) -> list[str]:
    """把相序规整成 ['A','B','C'] 形式的 3 字母表。

    兼容三种输入：`"BCA"`、`["B","C","A"]`、`["BCA"]`（case.json 的 `raw.相序.相序` 形态）。
    """
    if not phase_sequence:
        return ["A", "B", "C"]
    raw = phase_sequence[0] if isinstance(phase_sequence, (list, tuple)) and phase_sequence else phase_sequence
    letters = [c for c in str(raw).strip().upper() if c in ("A", "B", "C")]
    return letters if len(letters) >= 3 else ["A", "B", "C"]


def _phase_x3_ha(
    tower_kind: str, geometry: Mapping[str, Any], phase_sequence: list[str] | None = None
) -> tuple[float | None, float | None]:
    """取 (x3, ha)：单回/直流取**物理上相**；双回/四回取**物理上相**（C# :11560-11613 的 switch）。

    C# 双回用 `m上相中距sh_m[0]` / `m上相高度sh_m[0]`，单回用 `m左相导线中距_m` /
    `m左相导线高度_m` —— 而 `m左相导线中距_m ≡ m上相中距`（win-csharp #0010 核实），
    所以两种情况**都取物理上相**。
    ⚠️ 2026-11-06 修复（220kV 承福甲线 252 塔 C#/Web 对拍）：**不再按相序重排**。
    桌面版 AllCall_CS(101) → ShangZhongXia=true（Method.cs:127-136），
    m上相中距sh_m[0] 收到的就是台账「上相中距」列（shCheckThreePhaseAndSetPhase
    3532 起直读分支），物理上相 = geometry["upper"] 本身。
    （此前按相序取列对齐的是 C# mode<100 的 A/B/C 相命名入口，对桌面 101 是错的。）
    """
    layer = geometry
    spacing = (layer or {}).get("phase_spacing_m") or {}
    height = (layer or {}).get("phase_height_m") or {}
    return _f(spacing.get("upper")), _f(height.get("upper"))


def coupling_k0(
    *,
    tower_kind: str,
    voltage_kv: float,
    shield_wire_height_m: float | None,
    left_mid_distance_m: float | None,
    right_mid_distance_m: float | None,
    insulator_length_m: float | None,
    phase_geometry: Mapping[str, Any],
    is_dc: bool = False,
    phase_sequence: list[str] | None = None,
) -> float | None:
    """算几何耦合系数 k0（= C# `fetch_CouplingCoefficient()` 的 `k0`）。取不到输入返回 None。"""
    if (
        shield_wire_height_m is None
        or left_mid_distance_m is None
        or right_mid_distance_m is None
        or insulator_length_m is None
    ):
        return None
    x3, ha = _phase_x3_ha(tower_kind, phase_geometry, phase_sequence)
    if x3 is None or ha is None:
        return None

    # ⚠️ 单位防御：绝缘子串长必须是**米**。杆塔 profile 里存的是毫米（1142.85），
    # 调用方需自行 /1000；此处对明显是毫米的值直接报错，避免静默算出错误 k0。
    if insulator_length_m > 20.0:
        raise ValueError(
            f"coupling_k0 的 insulator_length_m 需要「米」，收到 {insulator_length_m}（疑似毫米）。"
            "请调用方按 profile.insulator_length_m / 1000 转换。"
        )

    blx_vertical, dx_vertical, _k1 = _voltage_profile(voltage_kv, is_dc)
    y1 = shield_wire_height_m - blx_vertical * 2.0 / 3.0
    x1 = right_mid_distance_m
    x2 = -abs(left_mid_distance_m)
    y2 = y1
    y3 = ha - dx_vertical * 2.0 / 3.0 - insulator_length_m
    if y1 <= 0:
        return None

    if tower_kind in _GUXINGD:
        x1 = 0.0
        x2 = 0.0

    d31 = math.hypot(x1 - x3, y1 - y3)
    d31i = math.hypot(x1 - x3, y1 + y3)
    d32 = math.hypot(x2 - x3, y2 - y3)
    d32i = math.hypot(x2 - x3, y2 + y3)
    d12 = math.hypot(x2 - x1, y2 - y1)
    d12i = math.hypot(x2 - x1, y2 + y1)
    if min(d31, d31i, d32, d32i, d12) <= 0:
        return None

    z11 = math.log(2.0 * y1 / RK)
    z12 = math.log(d12i / d12)
    z31 = math.log(d31i / d31)
    z32 = math.log(d32i / d32)
    if tower_kind in _GUXINGD:
        return z31 / z11 if z11 else None
    denom = z11 + z12
    if math.isclose(denom, 0.0, abs_tol=1e-12):
        return None
    return (z31 + z32) / denom


def _write_slot(line: str, offset: int, width: int, digits: int, value: float) -> str:
    """按「右对齐、去尾零、F{digits}」写槽位（C# FeatureSetOfATP 语义）。"""
    from .atp_dat_writer import _fmt  # 复用同一套槽位格式化（.dat 侧已验证）

    field = _fmt(value, digits, width)
    padded = line.ljust(offset + width)
    return padded[:offset] + field + padded[offset + width:]


def rewrite_coupling_k0(text: str, k0: float | None) -> tuple[str, bool]:
    """把 k0 写进 `11K0` 槽位。返回 (新文本, 是否改写)。"""
    if k0 is None:
        return text, False
    name, offset, width, digits = _K0_SLOT
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.startswith(name):
            lines[i] = _write_slot(line, offset, width, digits, k0)
            return "\n".join(lines), True
    return text, False


def _source_section_bounds(lines: list[str]) -> tuple[int, int] | None:
    """返回 `/SOURCE` 段内容行区间 `[start, end)`；没有该段时返回 None。"""
    start: int | None = None
    for i, line in enumerate(lines):
        if line.strip().upper() == "/SOURCE":
            start = i + 1
            break
    if start is None:
        return None
    end = len(lines)
    for j in range(start, len(lines)):
        stripped = lines[j].strip()
        upper = stripped.upper()
        if (
            upper == "BLANK"
            or upper.startswith("BLANK ")
            or stripped.startswith("/")
            or upper.startswith("BEGIN NEW DATA CASE")
        ):
            end = j
            break
    return start, end


def _find_three_phase_source_groups(
    lines: list[str], start: int, end: int
) -> list[tuple[str, dict[str, int]]]:
    """在 `/SOURCE` 段内找完整的 A/B/C 三相电源卡组。

    卡名 = 行前 8 列，末位 A/B/C、前三相共用一个 7 列基名且三张齐全才算一组。
    """
    by_base: dict[str, dict[str, int]] = {}
    order: list[str] = []
    for idx in range(start, end):
        line = lines[idx]
        if len(line) < 8:
            continue
        name = line[:8]
        if name[-1] not in _PHASE_AXIS:
            continue
        if any(ch.isspace() for ch in name):
            continue
        if name[:2] in _NON_SOURCE_CARD_PREFIXES:
            continue
        if not name.startswith(_SOURCE_CARD_PREFIX):
            continue
        base, phase = name[:-1], name[-1]
        phase_slots = by_base.setdefault(base, {})
        if not phase_slots:
            order.append(base)
        phase_slots.setdefault(phase, idx)

    groups: list[tuple[str, dict[str, int]]] = []
    for base in order:
        phase_slots = by_base[base]
        if all(phase in phase_slots for phase in _PHASE_AXIS):
            groups.append((base, phase_slots))
    return groups


def rewrite_electric_angle(text: str, angle_deg: float | None) -> tuple[str, bool]:
    """按 C# 规则写三相电源卡电角度：A=angle−90、B=angle−210、C=angle−330。

    兼容两类卡名（LP-297）：
    - 老模板 `14XXSS2A/1A/...`；
    - 旧版 ATPDraw 导出的真实三相电源卡，如 220kV guxing noM 的
      `14X0259A/B/C`（卡名按节点编号变化，不再硬编码 `14XXSS*`）。

    只在 `/SOURCE` 到 `BLANK SOURCE`/下一段之间扫描，避免误改 `/TACS`、`/BRANCH`。
    兼容两种槽位形态（2026-11-06 修复 115/230 全量 fmt 假失败的根因）：

    - **老模板**（槽位是字面量角度，如 110/220/500）：直接覆写槽位
      （偏移 32、宽 8、右对齐；对 C# 对拍已验证）。
    - **ATPDraw 7.2+ 新模板**（槽位是 `PHAGA_____` 变量引用，真实角度在
      `$PARAMETER` 的别名/中间变量里）：盲目覆写槽位会把变量名砸烂成
      `50.PH     -90`，tpbig 直接 `fmt: read unexpected character` 退出码 3。
      此时改为沿 `卡片变量 → 别名行 → (中间变量行)` 链改写数值。
    """
    if angle_deg is None:
        return text, False
    base = float(angle_deg) - 90.0
    lines = text.split("\n")
    bounds = _source_section_bounds(lines)
    if bounds is None:
        return text, False
    groups = _find_three_phase_source_groups(lines, *bounds)
    if not groups:
        return text, False

    logger.info(
        "[ATP] 相角识别到 %d 组三相电源卡：%s",
        len(groups),
        ", ".join(f"{group_base}A/{group_base}B/{group_base}C" for group_base, _ in groups),
    )
    var_targets: dict[str, float] = {}   # 卡片引用的变量名 -> 期望值
    for _group_base, phase_slots in groups:
        for phase in _PHASE_AXIS:
            idx = phase_slots[phase]
            line = lines[idx]
            value = base + _PHASE_ANGLE_OFFSET[phase]
            # 变量引用检测：卡名之后区域内出现 `NAME___` 形态（下划线填充别名）
            m = _ANGLE_VAR_RE.search(line[8:])
            if m:
                var_targets[m.group(0)] = value
            else:
                lines[idx] = _write_slot(line, _ANGLE_OFFSET, _ANGLE_WIDTH, 1, value)
    if var_targets:
        lines = _rewrite_angle_param_values(lines, var_targets)
    return "\n".join(lines), True


# 卡片相角槽位上的变量引用：`PHAGA_____`（≥3 个下划线结尾的别名形态）
_ANGLE_VAR_RE = re.compile(r"\b([A-Z][A-Z0-9]{1,8}_{3,})")
_ANGLE_PARAM_VALUE_RE = re.compile(r"^([A-Z][A-Z0-9_]*\s*=)([^=\n]*)$")


def _rewrite_angle_param_values(lines: list[str], targets: dict[str, float]) -> list[str]:
    """把 $PARAMETER 里 `卡片变量` 的数值改成目标值（兼容 别名→中间变量 链）。"""
    pending = dict(targets)
    resolved: dict[str, str] = {}      # 中间变量名 -> 已写入的文本值
    for _pass in range(3):             # 别名链最多两层：PHAGA_=PHAGAI, PHAGAI=0
        for name, value in list(pending.items()):
            # 必须带小数点：裸整数（如 `-330`）会让 ATP 的 JTOKEN 参数解析
            # 溢出（Halt in POCKET. JTOKEN overflows limit KONST）
            val_text = f"{value:g}"
            if "." not in val_text and "e" not in val_text.lower():
                val_text += "."
            for i, ln in enumerate(lines):
                m = _ANGLE_PARAM_VALUE_RE.match(ln)
                if not m or m.group(1).split("=")[0].strip() != name:
                    continue
                rhs = m.group(2).split("$$")[0].strip()
                try:
                    float(rhs)
                    lines[i] = f"{name}={val_text}" + (" $$" if "$$" in ln else "")
                except ValueError:
                    # RHS 是中间变量（如 PHAGAI）：改写中间变量行
                    resolved.setdefault(rhs, val_text)
                    if resolved[rhs] != val_text:
                        raise RuntimeError(
                            f"电角度改写冲突：变量 {rhs} 同时被要求为 "
                            f"{resolved[rhs]} 与 {val_text}"
                        )
                    done = False
                    for j, ln2 in enumerate(lines):
                        m2 = _ANGLE_PARAM_VALUE_RE.match(ln2)
                        if m2 and m2.group(1).split("=")[0].strip() == rhs:
                            lines[j] = f"{rhs}={val_text}" + (" $$" if "$$" in ln2 else "")
                            done = True
                            break
                    if not done:
                        raise RuntimeError(
                            f"电角度改写失败：{name} 引用的中间变量 {rhs} 无赋值行"
                        )
                pending.pop(name)
                break
        if not pending:
            break
    if pending:
        raise RuntimeError(
            f"电角度改写失败：$PARAMETER 中找不到 {sorted(pending)} 的赋值行"
            "（14XXSS 相角为变量引用的新模板必须能解析参数链）"
        )
    return lines
