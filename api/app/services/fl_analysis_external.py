from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import struct
import subprocess
import time
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)


class _AtpSimulationHalt(RuntimeError):
    """ATP 仿真未真正运行（lis 报 Halt / 模型残缺）——必须显式失败，不得当作"0 闪络"。

    2026-11-06 115/230 INSERT 资产实测：$PARAMETER 段未规范化时引擎一启动就
    `Halt in POCKET. JTOKEN overflows limit KONST = 120`，work.lis 无 Close switch
    行 → 原实现判 0 闪络 → 二分法顶到 2000kA 上限且任务标记 success。
    """

# C# 桌面版倍率表（BeiShu.txt，2025-11-20 执行目录 SettingTxtFile/BeiShu.txt 实测）：
# - 反击 fanji：除 35kV guxing/guxingd=0.7 外，全部 1.0（含 500kV guxing）
# - 绕击 raoji：110/220/500kV 且塔型∈{menxing,ganzi,guxing,guxingd,maotou,jiubei} 取 1.1；
#   sihuita 35/110/220 取 1.1；shangzi 与直流塔型恒 1.0；其余 1.0
# 注意：MyConst.cs 默认 mBeiShu_fanji=0.7 会被 LoadFromSettingFile_BeiShu 覆盖，
# 不能拿默认常量当最终倍率（曾因此误把 ATP 500kV fanji 输出 ×0.7，系统性低 30%）。
_CSHARP_BEISHU_RAOJI_110_220_500 = {"menxing", "ganzi", "guxing", "guxingd", "maotou", "jiubei"}


def csharp_beishu_multiplier(*, tower_kind: str, voltage_kv: int | None, is_counterstrike: bool) -> float:
    """按 C# BeiShu.txt 查显示倍率（mBeiShu_fanji / mBeiShu_raoji）。"""
    kind = str(tower_kind or "").strip().lower()
    voltage = int(voltage_kv) if voltage_kv else 0
    if is_counterstrike:
        # fanji：仅 35kV 鼓型（guxing/guxingd）取 0.7，其余 1.0
        if voltage <= 35 and kind in ("guxing", "guxingd"):
            return 0.7
        return 1.0
    # raoji
    if kind == "sihuita":
        return 1.1 if voltage in (35, 110, 220) else 1.0
    if voltage in (110, 220, 500) and kind in _CSHARP_BEISHU_RAOJI_110_220_500:
        return 1.1
    return 1.0

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models.atp_asset import AtpAssetVersion
from ..models.base import utcnow
from ..models.fl_analysis import FlAnalysisJob, FlAnalysisTowerSnapshot
from .atp_asset_service import (
    _normalize_optional_str,
    _normalize_relative_path,
    _resolve_engine_workdir,
    _resolve_mount,
    _resolve_native_engine_executable,
    _resolve_timeout,
    _resolve_wine_engine_executable,
    _truncate_output,
    _walk_storage_tree,
)
from .atp_degradation import (
    collect_degradations,
    param_path,
    record_degradation,
    record_param_path,
    reset_degradations,
)
from .atp_param_dsl import PlaceholderValue
from .atp_tower_kind import DEFAULT_TOWER_MARKER, normalize_tower_marker
from .atp_waveform import normalize_waveform_code
from .storage_driver import (
    StorageDriverError,
    build_storage_driver,
    normalize_virtual_path,
)

PLACEHOLDER_PATTERN = re.compile(r"{{\s*([^{}]+?)\s*}}")


def _circuit_count_for_snapshot(snapshot: FlAnalysisTowerSnapshot) -> int:
    """判定杆塔回路数（对齐 C# Method.cs mNumber_HuiLu 赋值）。

    C# 依据塔型设置（Method.cs 633/636/770/906）：
      - guxing / guxingd → 2（双回路，ThreadCompute5_work_atp 双回分支 1..6 独立折半）
      - sihuita → 4（四回路，但 ThreadCompute5_work_atp 用 ==1||==4 单回分支，非双回 6 相独立）
      - 其余（ganzi/maotou/jiubei/menxing/shangzi…）→ 1（单回路，1..3 独立 + 4-6 顺带）
    返回 2 = 需走 6 相独立折半双回路径；否则按原单回逻辑。

    ⚠️ 塔型编码带电压前缀（真实数据如 's500guxing'/'d500guxing'/'s500guxingd'），
    必须用「包含基名」判断而非精确匹配（e57168b 曾因精确匹配把 s500guxing 误判成 1，
    导致双回路修复实际未生效——数值无变化但也没风险）。
    """
    tt = (snapshot.tower_type or "").strip().lower()
    # guxing 与 guxingd 均为双回路，且 AC 塔型中仅这两个名含 "guxing"，用包含判断安全
    if "guxing" in tt:
        return 2
    if "sihui" in tt:  # sihuita（四回塔）
        return 4
    return 1



def _optional_float(value: Any) -> float | None:
    """宽松取浮点；不可解析返回 None（用于区分"有值"与"无值"）。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _correct_flashover_phase_order(
    slots: dict[int, dict[str, Any]], count: int, raw_phases: str
) -> str:
    """C# 闪络相序纠正（ComputeLightningProtection.cs:7417-7434，双回 6 相分支）。

    C# 逻辑：把本档（存到第 count 槽）的相序串里，凡是「前一个已填槽」已含的相删掉，
    再把前一个槽的相序串**前置**，最后截断到 count*2 个字符（每相 2 字符）。
    这一步是 C# 导出"单相 A1 / 双相 A1A2 / 三相 A1A2B2 …"这种递进相序的来源。
    """
    if count <= 1:
        return raw_phases[: count * 2]
    prev = ""
    # C#: for (kk = count-2; kk >= 0; kk--) → 1-based 槽号 count-1 .. 1
    for idx in range(count - 1, 0, -1):
        cand = slots.get(idx) or {}
        if cand.get("phases"):
            prev = str(cand["phases"])
            break
    if not prev:
        return raw_phases[: count * 2]
    cur = raw_phases
    for i in range(0, len(prev) - 1, 2):
        cur = cur.replace(prev[i : i + 2], "")
    return (prev + cur)[: count * 2]


def execute_multi_phase_binary_search_external(
    resolved_job: ResolvedExternalWaveformJob,
    *,
    db: Session,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    execution_options: dict[str, Any],
    baseline_result: dict[str, Any],
    payload: dict[str, Any] | None = None,
    max_phases: int = 6,
    on_step: Callable[[int, int, str], None] | None = None,
) -> ExternalTowerExecutionResult:
    """LP-570 同跳多相二分：对齐 C# ThreadCompute5_work_atp 双回 level_lightning=1..N 循环。

    C# 逻辑（ComputeLightningProtection.cs 2025-09-29 region）：
    - 对每个目标闪络相数 level（1..6）独立折半二分：numLightning >= level 视为闪络
    - 每档得闪络电流 → 单/双/三..N相反击耐雷水平（mArray_Current_kV）
    - fjType=1（guxing 等配置）：每档用 fjtzlDanXiang((int)current) 算该档跳闸率（mArray_TZL）
    - 主输出"反击跳闸率"取第一 ready 档（count==0 → danXiang_tzl，即单相档）
    - 高档未 ready（二分到上限仍未闪络够数）→ mArray_ShanLuoXiang_Ready[i]=false 跳过
    Web 对齐：level 从低到高依次二分（low 从上一档结果起搜，与 C# currentLeft 推进一致）；
    每档跳闸率用 baseline_result 里已对齐的规程公式输入重算（fjtzlDanXiang 同源），
    输出 multi_phase_results 对齐 C# arrayStringCurrent/TZL 列（单相..六相）。
    """
    from .fl_analysis_rules import _counterstrike_trip_arc_rate, _trip_span_factor  # noqa: PLC0415
    from .fl_analysis_rules import _is_gentle_slope, _normalize_lightning_inputs  # noqa: PLC0415

    if payload is None:
        payload = {
            "base_tower_json": baseline_result.get("base_tower_json") or {},
            "profile_json": baseline_result.get("profile_json") or {},
        }
    normalized = _normalize_lightning_inputs(payload)

    # 与单档二分一致的参数
    default_low = _coerce_positive_float(execution_options.get("binary_search_low_ka"), default=0.1)
    default_high_raw = _coerce_positive_float(execution_options.get("binary_search_high_ka"), default=2000.0)
    default_high: float | None = default_high_raw if (default_high_raw is None or default_high_raw > 0) else 2000.0

    phase_labels = ["单相", "双相", "三相", "四相", "五相", "六相"]
    # C# ThreadCompute5_work_atp：回路数决定独立折半档数
    #   - 单回路(==1)/四回路(==4)分支：只对 1/2/3 相独立二分（level_lightning<=3）
    #   - 双回路(==2)分支（ComputeLightningProtection.cs:7251-7454）：level_lightning=1..6
    if _circuit_count_for_snapshot(snapshot) == 2:
        max_binary_phases = min(max_phases, 6)
    else:
        max_binary_phases = min(max_phases, 3)

    # ── C# 多相语义（★必须顺序执行：结果依赖二分路径，禁止并行）──────────────
    # ① 接力：本档二分下界 = 上一档收敛上界（currentLeft=currentRight），上界每次复位到默认上限
    # ② 存槽：收敛值与相序存到"本次收敛时 lis 实际闪络相数"的槽位（mArray_Current_kV[count-1]，
    #    7413 行），不是目标档位 → 高档搜索会覆盖低档槽位，低档可能永远为 0（C# 塔61 五相=0）
    # ③ 跳档：count > level 时，下一档直接从 count+1 开始（7453 行）
    # ④ 相序纠正：本档相序 = 前一个已填槽的相序作前缀 + 本档新增相（去重后拼接），截断 count*2
    #    （7417-7434 行，仅双回 6 相分支有）
    # ⚠️ 实测：lis 的 Close switch 计数在边界附近非单调（同一电流可出现 5 或 6），
    #    独立起搜/并行会得到与 C# 不同的数字——必须逐档复刻路径。
    slots: dict[int, dict[str, Any]] = {
        i: {"value": None, "phases": "", "level": None, "search": None} for i in range(1, 7)
    }
    level_executions: list[ExternalTowerExecutionResult] = []
    last_execution: ExternalTowerExecutionResult | None = None
    carry_low: float | None = default_low
    level = 1
    guard = 0
    level_trace: list[dict[str, Any]] = []
    while level <= max_binary_phases and guard < 12:
        guard += 1
        level_options = dict(execution_options)
        # 每档独立运行子目录，避免 work.atp/work.lis 互相覆盖
        level_options["_run_subdir"] = f"level{level}"
        level_options["binary_search_low_ka"] = carry_low
        level_options["binary_search_high_ka"] = default_high
        # 上限封顶跳档（对齐 C# mArray_ShanLuoXiang_Ready=false）：上一档二分在搜索上限
        # 收敛（high_ka → default_high，如 2000 kA 仍闪络不够数）时，更高档所需的闪络
        # 电流必然超过上限，继续搜索只会 low>=high 抛错。C# ThreadCompute5_work_atp
        # 在此情形把高档标为未 ready 并跳过输出，此处保持同语义：记录 trace 后终止。
        if (
            default_high is not None
            and carry_low is not None
            and carry_low >= default_high
        ):
            level_trace.append(
                {
                    "level": level,
                    "loop_low_ka": carry_low,
                    "count": 0,
                    "slot": None,
                    "value_ka": None,
                    "next_level": None,
                    "skipped": "cap_reached",
                }
            )
            break
        execution = execute_binary_search_external(
            resolved_job,
            db=db,
            job=job,
            snapshot=snapshot,
            execution_options=level_options,
            baseline_result=baseline_result,
            payload=payload,
            target_flashover_phases=level,
            on_step=on_step,
        )
        last_execution = execution
        level_executions.append(execution)
        merged_level = execution.result_json if isinstance(execution.result_json, dict) else {}
        search = merged_level.get("binary_search") or {}
        # C# mCount_ShanLuoXiang = 最后一次「达标探点」的相数（无达标探点则退回最后探点相数）
        qualified = _optional_float(search.get("qualified_flashover_count"))
        count = int(
            qualified if qualified is not None else (_optional_float(search.get("final_flashover_count")) or 0)
        )
        high_ka = _optional_float(search.get("high_ka"))
        value = _optional_float(search.get("final_withstand_ka"))
        probe_phases = str(
            search.get("flashover_phases_qualified") or search.get("flashover_phases_last") or ""
        )
        # C# mArray_ShanLuoXiang_Ready 语义：本档二分顶到搜索上限（high_ka → default_high）
        # 且达标相数仍少于本档目标时，属于「上限未 ready」——不产出该档值，也不允许
        # 顶格值（如 2000）经 mCount_ShanLuoXiang 旧值覆盖低档已收敛槽位
        # （ComputeLightningProtection.cs：num7<num34 时 mCount_ShanLuoXiang 不更新，
        # 高档顶格轮空后 mArray_Current_kV 不写 cap 值）。
        _capped_not_ready = (
            default_high is not None
            and high_ka is not None
            and high_ka >= default_high - 1e-6
            and (qualified is None or qualified < level)
        )
        if count > 0 and value is not None and not _capped_not_ready:
            slot = slots[count]
            slot["value"] = value
            slot["level"] = level
            slot["search"] = search
            # ④ 相序纠正（仅双回 6 相分支，对齐 C# 7417-7434）
            raw = probe_phases or str(search.get("flashover_phases") or "")
            slot["phases"] = (
                _correct_flashover_phase_order(slots, count, raw)
                if max_binary_phases == 6
                else raw[: count * 2]
            )
        # ① 接力：下一档下界 = 本档收敛上界（未乘倍率的搜索变量），上界复位
        if high_ka is not None and carry_low is not None and high_ka > carry_low:
            carry_low = min(high_ka, default_high) if default_high else high_ka
        level_trace.append(
            {
                "level": level,
                "loop_low_ka": level_options["binary_search_low_ka"],
                "count": count,
                "slot": count if (count > 0 and not _capped_not_ready) else None,
                "value_ka": value if not _capped_not_ready else None,
                "next_level": (count if count > level else level) + 1,
                **({"capped_not_ready": True} if _capped_not_ready else {}),
            }
        )
        # ③ 跳档
        if count > level:
            level = count
        level += 1
    # ── 组装各相结果（槽位语义，对齐 C# mArray_Current_kV / mArray_ShanLuoXiang）──
    # C#：未填槽保持 0（导出列显示 0，如塔61 五相=0）——不再用"最高档前缀"伪造相序。
    phase_entries: list[dict[str, Any]] = []
    for lvl in range(1, max_binary_phases + 1):
        slot = slots[lvl]
        search = slot.get("search") or {}
        value = slot.get("value")
        entry: dict[str, Any] = {
            "phase_count": lvl,
            "label": phase_labels[lvl - 1] if lvl <= len(phase_labels) else f"{lvl}相",
            "counterstrike_withstand_ka": value if value is not None else 0.0,
            "converged": value is not None,
            "final_flashover_count": lvl if value is not None else None,
            "ready": value is not None,
            "flashover_phase": str(slot.get("phases") or ""),
            "search_history": list(search.get("search_history") or []),
            "source_level": slot.get("level"),
            # 2026-11-06：槽位没填 ≠ 耐雷水平为 0。
            # 同跳按"≥N 相闪络"逐档搜索，某档可能被**跳档**（如 220kV guxing 实测：
            # 99.14kA 是 2 相、下一个落点 218.11kA 直接 4 相，3 相档无落点）。
            # C# 语义是"未填槽导出 0"，为保持对拍一致**不改数值**，但补明确标注，
            # 避免前端/报表把 0 读成"零电流即可闪络"。
            "unfilled": value is None,
        }
        if value is None:
            entry["note"] = (
                f"搜索跳档：未出现恰好{entry['label']}闪络的落点，按 C# 槽位语义导出 0"
                "（该档耐雷水平应参照相邻档位理解）"
            )
        if value:
            # fjtzlDanXiang 同源公式（对齐 C# mArray_TZL[i] = fjtzlDanXiang((int)current)）
            entry["trip_rate"] = None
            if normalized is not None:
                denominator = 6.0 if _is_gentle_slope(normalized) else 4.0
                withstood_int = float(int(value))
                span = _trip_span_factor(normalized)
                density = normalized.lightning_density or 0.0
                a_param = normalized.current_a
                b_param = normalized.current_b
                if span > 0 and density > 0 and a_param > 0 and b_param > 0:
                    import math as _math  # noqa: PLC0415

                    trip_rate = (
                        0.1
                        * density
                        * span
                        * _counterstrike_trip_arc_rate(normalized)
                        / denominator
                        / (1.0 + _math.pow(withstood_int / a_param, b_param))
                    )
                    entry["trip_rate"] = round(max(trip_rate, 0.0), 6)
        else:
            # C# 未填槽 → 导出 0
            entry["trip_rate"] = 0.0
        phase_entries.append(entry)

    ready_entries = [item for item in phase_entries if item.get("ready")]
    # C# danXiang_tzl：第一档（单相槽）作为主输出
    dominant = next((item for item in phase_entries if item["phase_count"] == 1), None)
    if dominant is None or not dominant.get("ready"):
        dominant = ready_entries[0] if ready_entries else None
    first_search = dict(slots[1].get("search") or {})
    merged = dict(last_execution.result_json) if last_execution is not None else dict(baseline_result)
    if first_search:
        merged["binary_search"] = first_search
    merged["multi_phase_binary_search"] = {
        "phase_entries": phase_entries,
        "ready_count": len(ready_entries),
        "max_phases": max_phases,
        "level_trace": level_trace,
        "sequential": True,
    }
    # 兼容 tongtiao 结果列：multi_phase_results（保留 C# 列语义：单相..N相耐雷+跳闸率）
    merged["multi_phase_results"] = [
        {
            "phase_count": item["phase_count"],
            "label": item["label"],
            "flashover_phase": item.get("flashover_phase") or "",
            "counterstrike_withstand_ka": item.get("counterstrike_withstand_ka"),
            "trip_rate": item.get("trip_rate"),
            # 未填槽（搜索跳档）时显式标注，避免 0 被读成"零电流闪络"
            "unfilled": item.get("unfilled", False),
            **({"note": item["note"]} if item.get("note") else {}),
        }
        for item in phase_entries
    ]
    if dominant is not None and dominant.get("counterstrike_withstand_ka") is not None:
        merged["counterstrike_withstand_ka"] = dominant["counterstrike_withstand_ka"]
        merged["counterstrike_trip_rate"] = dominant.get("trip_rate")
        # 顶层"闪络相"= 单相档闪络相（对齐 C# 导出的"单相闪络相"列）
        if dominant.get("flashover_phase"):
            merged["flashover_phase"] = dominant["flashover_phase"]
    # 逐档二分的可信性告警汇总（某档贴搜索上限/未收敛 → 该档耐雷为边界截断值）
    trust_warnings: list[str] = list(merged.get("result_warnings") or [])
    for _level_exec in level_executions:
        for _warn in (_level_exec.result_json.get("result_warnings") or []):
            _text = str(_warn).strip()
            if _text and _text not in trust_warnings:
                trust_warnings.append(_text)
    merged["result_warnings"] = trust_warnings
    merged["result_trustworthy"] = not trust_warnings
    return ExternalTowerExecutionResult(
        result_json=merged,
        engine_command=last_execution.engine_command if last_execution is not None else "",
        working_dir=last_execution.working_dir if last_execution is not None else "",
        stdout_text=last_execution.stdout_text if last_execution is not None else None,
        stderr_text=last_execution.stderr_text if last_execution is not None else None,
    )


def execute_shielding_binary_search_external(
    resolved_job: ResolvedExternalWaveformJob,
    *,
    db: Session,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    execution_options: dict[str, Any],
    baseline_result: dict[str, Any],
    payload: dict[str, Any] | None = None,
    on_step: Callable[[int, int, str], None] | None = None,
) -> ExternalTowerExecutionResult:
    """LP-570 绕击耐雷水平 ATP 二分（对齐 C# 任务2 绕击=ATP raoji 模板）。

    C# 普通计算（任务2 反ATP/绕ATP）：绕击耐雷水平 = ATP 二分单相档
    （raoji 模板，判据 Close switch >= 1）。Web 端此前把反击二分值
    直接塞 shielding_withstand_ka（511 异常），现用独立 raoji 资产二分。
    绕击倍率查 BeiShu（500kV guxing raoji=1.1），绕击跳闸率由 rules
    的 EGM/规程公式重算（_calculate_shielding_trip_rate 已验证 P3 0.149）。
    """
    execution = execute_binary_search_external(
        resolved_job,
        db=db,
        job=job,
        snapshot=snapshot,
        execution_options=execution_options,
        baseline_result=baseline_result,
        target_flashover_phases=1,
        on_step=on_step,
    )
    merged = dict(baseline_result)
    search = dict(execution.result_json.get("binary_search") or {})
    # ⚠️ 绕击显示不乘 BeiShu：C# AC 绕击耐雷（OneRecord P1=24.210）与 raoji 二分 raw
    # 一致（24.2077），C# EGM/ATP 绕击路径实际倍率=1.0（BeiShu.txt raoji 1.1 未作用于
    # AC 绕击耐雷显示）。乘 1.1 会得到 26.7 偏离基准。
    # final_withstand_ka 是乘倍率后的值，raw 用二分原始上界 high_ka（C# currentRight 语义）。
    # LP-298：EGM 的 Ic=(int)mRaojiCurrent 必须取这个倍率前原始值；显式落
    # shielding_withstand_raw_ka，供 service 侧调 EGM 时与显示值解耦，避免再次拿
    # 带倍率的顶层值 int 截断。
    # LP-300：顶层显示值保持不乘倍率的 high_ka（设计口径，见上），但 EGM 的
    # Ic=(int)mRaojiCurrent 需要 C# 口径——Web 二分 high_ka 实测是 C# mRaojiCurrent
    # 的 multiplier 倍（220kV 吉东线 2 号塔 high_ka=9.3158 = C# 8.469×1.1），必须
    # 除以 multiplier 还原后再交给 build_ic 截断。shielding_withstand_raw_ka 存这个
    # 还原后的值（不再与显示值同值），避免后续再次取错字段。
    raw_high = search.get("high_ka")
    try:
        high_float = float(raw_high) if raw_high is not None else None
    except (TypeError, ValueError):
        high_float = None
    multiplier = _optional_float(search.get("multiplier"))
    if multiplier is None or multiplier <= 0:
        multiplier = 1.0
    raw_withstand = round(high_float / multiplier, 4) if high_float is not None else None
    withstand = round(high_float, 4) if high_float is not None else None
    merged["shielding_withstand_ka"] = withstand
    merged["shielding_withstand_raw_ka"] = raw_withstand
    merged["binary_search"] = merged.get("binary_search") or {}
    # 绕击跳闸率用 rules 公式重算（对齐 C# EGM/规程跳闸率，avoid 511 残留值）
    from .fl_analysis_rules import _calculate_shielding_trip_rate  # noqa: PLC0415
    from .fl_analysis_rules import _normalize_lightning_inputs  # noqa: PLC0415

    if payload is None:
        payload = {
            "base_tower_json": baseline_result.get("base_tower_json") or {},
            "profile_json": baseline_result.get("profile_json") or {},
        }
    try:
        normalized = _normalize_lightning_inputs(payload)
        if normalized is None:
            merged["shielding_trip_rate"] = None
        else:
            trip_rate, alpha = _calculate_shielding_trip_rate(normalized, withstand)
            merged["shielding_trip_rate"] = trip_rate
            merged["shielding_alpha_deg"] = alpha
    except Exception:
        merged["shielding_trip_rate"] = None
    merged["shielding_binary_search"] = search
    # 绕击二分的可信性告警（贴上下限/未收敛）透传到绕击结果，
    # 由任务层汇总进整塔 result_warnings（页面「可信性提示」用）。
    _search_warnings = [str(item) for item in (execution.result_json.get("result_warnings") or [])]
    merged["result_warnings"] = _search_warnings
    merged["result_trustworthy"] = not _search_warnings
    return ExternalTowerExecutionResult(
        result_json=merged,
        engine_command=execution.engine_command,
        working_dir=execution.working_dir,
        stdout_text=execution.stdout_text,
        stderr_text=execution.stderr_text,
    )


def _normalize_tower_shape_code(value: str) -> str:
    """规范化塔型编码用于资产子目录名（LP-560）。

    C# 式塔型编码如 d500shangzi/s500guxing/zhiliu500 仅含字母数字；
    中文「直线/耐张」或空值返回空串，调用方回退到资产根目录模板。
    """
    if not value:
        return ""
    normalized = re.sub(r"[^a-z0-9]", "", value.lower())
    if not normalized or not re.search(r"[a-z]", normalized):
        return ""
    # ⚠️ 2026-09-13 修复：C# 式编码带电压/回路前缀（s500guxing / d500ganzi /
    # 500-guxing / s110guxing），必须剥掉前缀才能与资产 tower_type
    # （guxing/ganzi/jiubei/... 纯基名）匹配。此前不剥前缀 →
    # _auto_resolve_asset 查不到塔型专属资产 → 静默回退到错误塔型（ganzi）。
    stripped = re.sub(r"^[a-z]{0,2}\d+", "", normalized)   # s500guxing → guxing
    if stripped == normalized:
        stripped = re.sub(r"\d+$", "", normalized)          # zhiliu500 → zhiliu
    return stripped or normalized


# ---------------------------------------------------------------------------
# C# 桌面版 work.atp 参数计算（参照 lp-knowledge V1_Invoke_CircuitLightningProtection_Base
# / ComputeLightningProtection.cs 的 500kV 公式）。
# work.atp 的 $PARAMETER 区是 NAME=占位符 格式（如 REHG______=REHGI），必须逐参数
# 替换为「带小数点」的数值，否则 tpbig 报 TACS/JTOKEN 错误。
# ---------------------------------------------------------------------------
CSHARP_PARAM_ORDER = [
    "RER001", "RELENS____",
    "RELE01", "RELE02", "RELE03", "RELE04", "RELE05", "RELE06",
    "RELE07", "RELE08", "RELE09", "RELE10",
    "REHG______", "REHC1_____", "REHC2_____", "REHC3_____",
    "REIGAN____", "REIAMP____", "HIAMP_____",
    "REAA______", "REBB______", "REAA1_____", "REBB1_____",
    "REHSUR____", "REHSLO____", "REHHEI____",
]


def _as_float(value: Any) -> float | None:
    """宽松转 float，None/空/非法返回 None。"""
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _resolve_head_tail_ms(
    profile: dict[str, Any], execution_options: dict[str, Any]
) -> tuple[float | None, float | None]:
    """解析雷电流波头/波尾（毫秒语义，C# 数值直接用）。

    ⚠️ C# 语义（LP_Task.txt 波头=2.6）：配置值直接当毫秒数值使用（REBB=-1E6/2.6、
    REAA1=2.6E-6），不能除以 1000：否则 REBB 差 1000 倍、波形时间≈0 → 恒闪络。
    """
    f = _as_float

    def _one(raw_ms_key: str, raw_us_key: str, option_key: str, default: float) -> float | None:
        raw_ms = f(profile.get(raw_ms_key))
        if raw_ms is not None:
            return raw_ms
        raw_us = f(profile.get(raw_us_key))
        if raw_us is None:
            raw_us = f(execution_options.get(option_key))
        return raw_us if raw_us is not None else default

    head_t_ms = _one("current_head_time_ms", "current_head_time_us", "head_time_min_us", 2.6)
    tail_t_ms = _one("current_tail_time_ms", "current_tail_time_us", "tail_time_min_us", 50.0)
    return head_t_ms, tail_t_ms


def _csharp_current_waveform_params(
    *,
    profile: dict[str, Any],
    execution_options: dict[str, Any],
) -> dict[str, str]:
    """按 C# 公式计算雷电流幅值/波形参数（与模板形态无关，两路渲染共用）。

    - 电流（C# 2052-2056）：REIGAN=|I|(kA)、REIAMP=-|I|×1000(A)、HIAMP=-|I|×500(A)
    - 波形（C# 2058-2065）：REAA/REBB 衰减率=-1E6/时间ms；REAA1/REBB1=时间ms×1E-6
    - 波形种类（C# 2066-2087）：1 Heidler 2 双斜角 3 双指数
    """
    f = _as_float
    fmt = _format_csharp_value

    # 二分法迭代电流优先（kA）；profile.current_a 仅作初值
    current_ka = (
        f(execution_options.get("binary_search_current_ka"))
        or f(profile.get("current_a"))
        or 0.0
    )
    head_t_ms, tail_t_ms = _resolve_head_tail_ms(profile, execution_options)

    p: dict[str, str] = {}
    p["REIGAN____"] = fmt(abs(current_ka), 1)
    p["REIAMP____"] = fmt(-abs(current_ka) * 1000.0, 1)
    p["HIAMP_____"] = fmt(-abs(current_ka) * 1000.0 * 0.5, 1)

    if head_t_ms is not None and head_t_ms > 0:
        p["REBB______"] = fmt(-1.0E6 / head_t_ms, 1)
        p["REAA1_____"] = fmt(head_t_ms * 1.0E-6, 7)
    else:
        p["REBB______"] = "1."
        p["REAA1_____"] = "1."
    if tail_t_ms is not None and tail_t_ms > 0:
        p["REAA______"] = fmt(-1.0E6 / tail_t_ms, 1)
        p["REBB1_____"] = fmt(tail_t_ms * 1.0E-6, 7)
    else:
        p["REAA______"] = "1."
        p["REBB1_____"] = "1."

    wf = normalize_waveform_code(profile.get("current_type"))
    if wf == 2:
        p["REHHEI____"] = "0."
        p["REHSLO____"] = "1."
        p["REHSUR____"] = "0."
    elif wf == 3:
        p["REHHEI____"] = "0."
        p["REHSLO____"] = "0."
        p["REHSUR____"] = "1."
    else:
        p["REHHEI____"] = "1."
        p["REHSLO____"] = "0."
        p["REHSUR____"] = "0."
    return p


def _format_csharp_value(v, digits: int = 2) -> str | None:
    if v is None:
        return None
    from .atp_param_dsl import format_value as _fv

    return _fv(v, digits)


# 数值型 $PARAMETER 模板允许覆写的电流/波形参数。
_NUMERIC_CURRENT_PARAM_NAMES = (
    "REIGAN____", "REIAMP____", "HIAMP_____",
    "REAA______", "REBB______", "REAA1_____", "REBB1_____",
    "REHSUR____", "REHSLO____", "REHHEI____",
)
# 数值型模板允许覆写的几何参数名（逐塔数据决定，与 C# Update_work_atp3 一致）。
# C# 对**所有**模板都按特征表（Setting/work_atp_model.txt）逐行覆写这些变量，
# 与模板是等号占位符还是烤死数值无关。缺此步则模板默认值（RER001=1000.、
# RELE01-11=500.、REHG/REHC=1.）直接进模型 → 反击耐雷与逐塔接地电阻/几何脱钩，
# 表现为 web 侧耐雷水平恒定（2026-11-05 35kV shangzi：11 塔恒 41.36kA，
# C# 逐塔 26.9~55.4kA）。
_NUMERIC_GEOMETRY_PARAM_NAMES = (
    "RER001", "RELENS____",
    "RELE01", "RELE02", "RELE03", "RELE04", "RELE05", "RELE06",
    "RELE07", "RELE08", "RELE09", "RELE10", "RELE11", "RELE12",
    "RELE13", "RELE14", "RELE15", "RELE16", "RELE17", "RELE18",
    "RELE19", "RELE20", "RELE21", "RELE22", "RELE23", "RELE24",
    "RELE25", "RELE26",
    "REHG______", "REHC1_____", "REHC2_____", "REHC3_____",
    # LP-294：四回塔 III 回（上下中）相平均高度（sihuita 数值模板烤死 25.17/22.67/20.17）
    # 与直流塔避雷线/左右相平均高度。此前漏在白名单外 → 永远用模板值。
    "REHC4_____", "REHC5_____", "REHC6_____",
    "HG________", "HC1_______", "HC2_______",
)
# 上面这组里"长度/高度类"的参数：它们只能是正数，写成 0 会让 ATP 直接崩。
# 典型现场：快照没有回路几何（台账未填/非标准塔型），兜底公式算出 0.，
#   `RELE09: 2.7 -> 0.` → 分布参数线长度 0 →
#   `KILL = 78. A non-positive length of 0.00000000E+00 has just been read ...`
#   → 整基塔算不出结果（2026-11-06 35kV shangzi 实测）。
# 处理口径与 `has_phase_geometry()` 一致：**宁可保留模型自带数值，也不写 0**。
# RER001（接地电阻）不在其中——0Ω 有物理意义且不参与长度字段。
_POSITIVE_ONLY_PARAM_NAMES = tuple(
    n for n in _NUMERIC_GEOMETRY_PARAM_NAMES if n != "RER001"
)
# 参数行形态：`名字 = 数值 [$$注释]`。
# ATPDraw 7.2+ 生成的模板（115/230kV 新模型）在 $PARAMETER 区写作
#   `RER001I =1000 $$`（名字后一个空格、值后缀 `$$` 说明），
# 而老模板（≤110kV）是 `RER001=1000.`。两种形态都要能吃下，
# 且改写时**只替换数值**，保留原有空白与尾部注释（改动整行会破坏模板注释对齐，
# 也会丢掉 $$ 里的单位说明）。
_NUMERIC_PARAM_LINE_RE = re.compile(
    r"^([A-Za-z][A-Za-z0-9_]*)(\s*=\s*)"
    r"([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)"
    r"(\s*(?:\$\$.*)?)$"
)


def _numeric_param_key(name: str) -> str:
    """参数名归一：去尾部下划线填充、转大写。

    老模板 `RER001` / `RELENS____`，新模板 `RER001I` / `RELENSI`。
    """
    return str(name or "").strip().upper().rstrip("_")


def _numeric_param_name_map(wanted: dict[str, str]) -> dict[str, str]:
    """把 C# 老参数名映射到模板里可能出现的写法 → {模板名键: 老名}。

    新模板（ATPDraw 7.2+）在 $PARAMETER 真值行给变量加 `I` 后缀，
    由别名行 `RER001=RER001I` 供卡片引用。只按老名精确匹配会 0 命中
    （115kV ganzi 实测 92 个参数一个都没覆盖，落回模板烤死的 RER001=1000Ω）。
    """
    exact: dict[str, str] = {}
    suffixed: dict[str, str] = {}
    for name in wanted:
        key = _numeric_param_key(name)
        if not key:
            continue
        exact.setdefault(key, name)
        suffixed.setdefault(key + "I", name)
    # 精确名优先：真实存在同名参数时不被 `xxI` 形态抢占
    for key, name in suffixed.items():
        exact.setdefault(key, name)
    return exact

# 渲染/覆写链路代码版本标记。写入结果 JSON 的 external_execution 里，
# 用于判定「远端执行端跑的是哪一版代码」——ATP 由独立 wine worker 执行，
# 只 git pull 不重启进程时新代码不会生效，而结果表面上完全正常（2026-11-05 踩过）。
# 每次改动渲染/覆写逻辑时同步递增。
ATP_RENDER_CODE_VERSION = "2026-11-26a-zv-injection"


def _render_fingerprint(text: str) -> dict[str, Any]:
    """渲染结果的指纹：参数区摘要 + 关键参数值，用于核对真正进了模型的参数。"""
    import hashlib

    in_blk = False
    block_lines: list[str] = []
    wanted = {
        "RER001", "RELENS____", "REHG______", "REHC1_____", "REHC2_____",
        "REHC3_____", "RELE01", "REIAMP____", "REIGAN____", "11K0", "K0",
    }
    picked: dict[str, str] = {}
    # 新模板 $PARAMETER 里参数名带 I 后缀（RER001I =1000 $$），
    # 指纹按 C# 老名归一，否则 115/230 模板取不到任何关键值、无法核对。
    alias_map = _numeric_param_name_map({n: n for n in wanted})
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.upper().startswith("$PARAMETER"):
            in_blk = True
            continue
        if in_blk and stripped.upper().startswith("BLANK"):
            break
        if not in_blk:
            continue
        block_lines.append(stripped)
        if "=" in stripped:
            name, _, value = stripped.partition("=")
            name = name.strip()
            # 去掉 `$$` 尾部注释，只留数值
            clean = value.split("$$", 1)[0].strip()
            target = name if name in wanted else alias_map.get(_numeric_param_key(name))
            if target:
                # 参数区块尾有别名行（`RER001=RER001I`），值是变量名不是数值；
                # 只让数值形态覆盖，避免指纹里关键参数被别名行顶掉。
                try:
                    float(clean)
                    is_num = True
                except (TypeError, ValueError):
                    is_num = False
                if is_num or target not in picked:
                    picked[target] = clean
    digest = hashlib.sha1("\n".join(block_lines).encode("utf-8", "replace")).hexdigest()[:16]
    return {"param_block_sha1": digest, "params": picked}


def _numeric_geometry_override_enabled() -> bool:
    """数值型模板是否连几何参数一起覆写（默认开启）。

    ATP_NUMERIC_GEOM_OVERRIDE=0 可临时回退到「仅电流/波形」行为，
    用于线上出现几何回归时快速止血（无需重新发版）。
    """
    raw = os.environ.get("ATP_NUMERIC_GEOM_OVERRIDE", "1").strip().lower()
    return raw not in ("0", "false", "off", "no")


def _zv_injection_snapshot(profile: dict[str, Any]) -> dict[str, Any]:
    """ZV 四变量注入快照（随任务结果落 external_execution / execution_options，便于追溯）。"""
    from .atp_zv_params import (  # noqa: PLC0415
        ZV_SLOT_BY_KEY,
        extract_zv_params,
        resolve_zv_params,
    )

    extracted = extract_zv_params(profile)
    effective = resolve_zv_params(profile)
    return {
        "injected": {key: value for key, value in extracted.items() if value is not None},
        "effective": dict(effective),
        "slots": {ZV_SLOT_BY_KEY[key]: effective[key] for key in effective},
        "source": "injected" if any(value is not None for value in extracted.values()) else "default",
    }


def override_numeric_current_params(
    template: str,
    *,
    base_tower: dict[str, Any],
    profile: dict[str, Any],
    execution_options: dict[str, Any],
    include_geometry: bool = True,
) -> tuple[str, list[str]]:
    """数值型 $PARAMETER 模板（如 REIAMP____=10000.）的逐行参数覆写。

    背景（2026-11-05 35kV shangzi 实测教训）：C# 桌面版对所有模板都用特征表
    按行覆写（Update_work_atp3/FeatureSetOfATP），与模板是「等号占位符」还是
    「数值」形态无关。LP 此前只支持等号占位符形态（render_csharp_equality_
    template），数值形态模板的雷电流从未写入 → 二分每个探点都跑模板默认电流
    （35kV shangzi 默认 10kA 恒三相闪络），flashover_count 恒定、二分退化到
    下界 0.161kA，任务却照常 success。

    ``include_geometry=True``（默认）：除电流/波形外，连同逐塔几何参数
    （RER001 接地电阻、RELENS 绝缘子串长、RELE01-26、REHG、REHC1-3）一并覆写，
    与 C# 特征表 Setting/work_atp_model.txt 的变量集对齐。这些参数在模板里
    是烤死的默认值（RER001=1000.、RELE01-11=500.、REHG/REHC=1.），不覆写则
    耐雷水平与逐塔接地电阻/几何完全脱钩（11 塔恒 41.36kA 的根因）。
    ``include_geometry=False``：退回仅电流/波形覆写（环境变量
    ATP_NUMERIC_GEOM_OVERRIDE=0 时使用，用于快速回退）。

    逐行匹配 $PARAMETER 区 `NAME=数值` 行，命中允许集即替换为 C# 公式值。
    返回 (新模板, 覆写说明列表)。
    """
    wanted: dict[str, str] = {}

    if include_geometry:
        try:
            full = compute_csharp_atp_params(
                base_tower=base_tower, profile=profile,
                execution_options=execution_options,
            )
            allowed = set(_NUMERIC_GEOMETRY_PARAM_NAMES) | set(_NUMERIC_CURRENT_PARAM_NAMES)
            # LP-294 第 4 条：PlaceholderValue 是「缺数据 → "1." 占位」，不是真实几何值。
            # 不写进 work.atp（保留模板自带值），并且在 compute_csharp_atp_params /
            # compute_params_from_runtime 已记降级，结果 result_warnings 可见。
            placeholders: list[str] = []
            for k, v in (full or {}).items():
                if k not in allowed:
                    continue
                if isinstance(v, PlaceholderValue):
                    placeholders.append(k)
                    continue
                if v:
                    wanted[k] = str(v)
            if placeholders:
                logger.info(
                    "[ATP] 跳过缺数据占位参数（保留模型自带值）：%s",
                    ", ".join(sorted(placeholders)),
                )
            # 长度/高度类参数写 0 会让 ATP 报 KILL=78 直接崩（常见于快照缺相几何、
            # 兜底公式算出 0.）。这类值丢弃，保留模板自带数值。
            dropped: list[tuple[str, str]] = []
            for name in list(wanted):
                if name not in _POSITIVE_ONLY_PARAM_NAMES:
                    continue
                try:
                    if float(str(wanted[name]).strip()) <= 0:
                        dropped.append((name, wanted.pop(name)))
                except (TypeError, ValueError):
                    continue
            if dropped:
                logger.info(
                    "[ATP] 丢弃非正的几何参数（保留模型自带值，避免 KILL=78）：%s",
                    ", ".join(f"{n}={v}" for n, v in dropped),
                )
                for n, v in dropped:
                    record_degradation(
                        f"geometry_param_non_positive:{n}={v}（保留模型自带值）"
                    )
        except Exception as exc:  # noqa: BLE001 - 兜底：几何计算失败仍保证电流写入
            logger.warning("[ATP] 几何参数计算失败，回退为仅覆写电流/波形参数：%s", exc, exc_info=True)
            record_degradation(f"geometry_params_failed:{exc}")

    computed = _csharp_current_waveform_params(
        profile=profile, execution_options=execution_options,
    )
    for name in _NUMERIC_CURRENT_PARAM_NAMES:
        if computed.get(name):
            # 几何路径已给出值时以几何路径为准（两者公式一致，仅作兜底）
            wanted.setdefault(name, computed[name])

    # ZV 改造四变量：只覆写**用户显式注入**的项（与几何覆写开关解耦）。
    # 未注入时保留模型自带字面量（默认 150/200/1350/2.5E8 已烤在模型里，
    # guxing 个别模型的 255000000. 也不会被默认 2.5E8 覆盖）。
    from .atp_param_dsl import format_value as _format_value  # noqa: PLC0415
    from .atp_zv_params import ZV_SLOT_BY_KEY, extract_zv_params  # noqa: PLC0415

    injected = extract_zv_params(profile)
    for key, slot in ZV_SLOT_BY_KEY.items():
        value = injected.get(key)
        if value is not None:
            wanted[slot] = _format_value(value, 0 if key == "wave_speed_m_s" else 2)

    from .atp_param_resolver import is_forbidden_angle_slot  # noqa: PLC0415

    angle_keys = [k for k in list(wanted) if is_forbidden_angle_slot(k, None)]
    for k in angle_keys:
        wanted.pop(k, None)
        record_degradation(
            f"angle_template_slot_ignored:{k}（参数模板不再写相角，该槽位已跳过；"
            "相角仅由 apply_electric_angle_slot 后置覆盖）"
        )
    if not wanted:
        return template, []

    lines = template.splitlines(keepends=True)
    name_map = _numeric_param_name_map(wanted)
    in_param_block = False
    has_param_section = any(
        ln.strip().upper().startswith("$PARAMETER") for ln in template.splitlines()
    )
    notes: list[str] = [f"[ATP降级] {reason}" for reason in collect_degradations()]
    changed = False
    angle_line_skipped = False
    for i, line in enumerate(lines):
        stripped = line.strip()
        if stripped.upper().startswith("$PARAMETER"):
            in_param_block = True
            continue
        if in_param_block and stripped.upper().startswith("BLANK"):
            in_param_block = False
            continue
        if not in_param_block:
            continue
        if "=" in stripped and is_forbidden_angle_slot(stripped.split("=", 1)[0].strip(), None):
            # 14XXSS* 相角行即使出现在 $PARAMETER 也一律不由参数模板写入
            if not angle_line_skipped:
                reason_hint = (
                    f"angle_template_slot_ignored:{stripped.split('=', 1)[0].strip()}"
                    "（参数模板不再写相角，该槽位已跳过；相角仅由 apply_electric_angle_slot 后置覆盖）"
                )
                record_degradation(reason_hint)
                note = f"[ATP降级] {reason_hint}"
                if note not in notes:
                    notes.append(note)
                angle_line_skipped = True
            continue
        match = _NUMERIC_PARAM_LINE_RE.match(line.rstrip("\r\n"))
        if not match:
            continue
        name = match.group(1)
        # 模板名 → C# 老参数名（新模板带 I 后缀，见 _numeric_param_name_map）
        target = name_map.get(_numeric_param_key(name))
        if target is None:
            continue
        new_value = wanted[target]
        # 只替换数值，保留 `=` 两侧空白与 `$$` 尾部注释与原行格式
        new_line = f"{name}{match.group(2)}{new_value}{match.group(4)}"
        if line.endswith("\r\n"):
            new_line += "\r\n"
        elif line.endswith("\n"):
            new_line += "\n"
        if new_line != line:
            notes.append(f"{name}: {match.group(3)} -> {new_value}")
            lines[i] = new_line
            changed = True
    if not has_param_section:
        # LP-294 第 7 条：shuzhi-noM 等数值化模板没有 $PARAMETER 段，电流/相角/支路长度
        # 全部写死在卡片里，所有逐塔覆写都不生效 → 必须标记不可信，不得静默。
        reason = (
            f"template_missing_parameter_section：work.atp 无 $PARAMETER 段，"
            f"{len(wanted)} 个逐塔参数未写入，模型使用模板固化值"
        )
        record_degradation(reason)
        note = f"[ATP降级] {reason}"
        if note not in notes:
            notes.append(note)
    return ("".join(lines), notes) if changed else (template, notes)


def apply_coupling_k0_slot(
    text: str,
    *,
    base_tower: dict[str, Any],
    profile: dict[str, Any],
    execution_options: dict[str, Any],
) -> tuple[str, str | None]:
    """把逐塔几何耦合系数 k0 写回 `11K0` 槽位（对齐 C# Update_work_atp1）。

    C# `fetch_CouplingCoefficient()` 在调 tpbig 前按避雷线/相导线几何 + 镜像距离
    算出 k0 并写入 work.atp 的 11K0 槽位。模板里的值（.25）只是上次运行残留，
    k0 实际随塔型/电压在 0.1~0.4 间变化 —— 不覆写会让反击耐雷系统性偏移。

    返回 (新文本, 说明或 None)。k0 算不出来（缺几何）时原样返回。
    """
    if os.environ.get("ATP_COUPLING_K0_OVERRIDE", "1").strip().lower() in ("0", "false", "off", "no"):
        return text, None
    try:
        from .atp_work_atp_slots import coupling_k0, rewrite_coupling_k0

        layer = (base_tower.get("circuit_geometry_json") or {}).get("I") \
            or (profile.get("geometry_layers_json") or {}).get("I") or {}
        lw = (base_tower.get("circuit_geometry_json") or {}).get("lightning_wire") \
            or (profile.get("geometry_layers_json") or {}).get("lightning_wire") or {}
        kind = str(
            execution_options.get("tower_kind")
            or profile.get("tower_kind")
            or base_tower.get("tower_kind")
            or base_tower.get("tower_type")
            or ""
        ).strip().lower()
        kind = normalize_tower_marker(kind) or ""
        insul_raw = _as_float(profile.get("insulator_length_m"))
        insul_m = (insul_raw / 1000.0) if insul_raw and insul_raw > 100 else insul_raw
        shield_h_m = _as_float(profile.get("shield_wire_height_m"))
        left_mid = _as_float(lw.get("left_mid_distance_m"))
        right_mid = _as_float(lw.get("right_mid_distance_m"))
        k0 = coupling_k0(
            tower_kind=kind,
            voltage_kv=_as_float(base_tower.get("line_voltage_kv")) or 0.0,
            shield_wire_height_m=shield_h_m,
            left_mid_distance_m=left_mid,
            right_mid_distance_m=right_mid,
            insulator_length_m=insul_m,
            phase_geometry=layer,
            is_dc=kind in ("zhiliu", "vzhiliu"),
            phase_sequence=[
                str(profile.get(f"phase_sequence_{i}"))
                for i in range(1, 5)
                if profile.get(f"phase_sequence_{i}")
            ] or None,
        )
        if k0 is None:
            # LP-294 第 2 条：k0 算不出来时不能静默保留模板残值（如 .25）。
            missing: list[str] = []
            if shield_h_m is None:
                missing.append("避雷线高度")
            if left_mid is None:
                missing.append("左避雷线中距")
            if right_mid is None:
                missing.append("右避雷线中距")
            if insul_m is None:
                missing.append("绝缘子串长")
            ph = (layer or {}).get("phase_height_m") or {}
            sp = (layer or {}).get("phase_spacing_m") or {}
            if _as_float(ph.get("upper")) is None or _as_float(sp.get("upper")) is None:
                missing.append("相导线几何")
            reason = "/".join(missing) or "几何输入不完整"
            record_degradation(f"coupling_k0_unavailable：缺 {reason}，11K0 保留模板值")
            return text, f"[ATP降级] k0 缺 {reason}，保留模板值"
        new_text, ok = rewrite_coupling_k0(text, k0)
        if not ok:
            # 第 2 条：槽位未找到时此前只记 info，等于静默沿用模板值。
            record_degradation("coupling_k0_slot_not_found：work.atp 无 11K0 槽位，耦合系数沿用模板值")
            return new_text, f"11K0={round(k0, 6)}（未找到槽位，保留模板值）"
        return new_text, f"11K0={round(k0, 6)}（已写入）"
    except Exception as exc:  # noqa: BLE001 - k0 属于精度增强项，失败不应影响分析
        logger.warning("[ATP] 耦合系数计算/写入失败，保留模板值：%s", exc, exc_info=True)
        record_degradation(f"coupling_k0_failed:{exc}")
        return text, "[ATP降级] k0 计算失败，保留模板值"


def apply_electric_angle_slot(
    text: str,
    angle_deg: float | None,
    *,
    asset_code: str = "",
) -> tuple[str, bool]:
    """按 C# 规则把三相电源卡相角写进 work.atp，并在无完整三相组时记录降级（LP-294/297）。

    LP-296：本函数是相角的唯一写入来源，取值直接来自快照
    profile.angle_deg（线路导入「电角度」），缺省 0.0；参数模板不再做相角插值。
    LP-297：识别范围从硬编码 `14XXSS*` 扩展为 `/SOURCE` 段内任意成组的
    14XX 三相电源卡（如旧版 ATPDraw 的 `14X0259A/B/C`）；仍找不到完整三相组
    时相角沿用模板 /SOURCE 原值，angle_deg 不生效 —— 必须可观测，不能静默。
    """
    from .atp_work_atp_slots import rewrite_electric_angle as _rewrite_electric_angle

    effective_angle = 0.0 if angle_deg is None else float(angle_deg)
    changed_text, changed = _rewrite_electric_angle(text, effective_angle)
    if changed:
        logger.info(
            "[ATP] 14XXSS 电角度已按 C# 规则改写：A=%.1f B=%.1f C=%.1f",
            effective_angle - 90.0,
            effective_angle - 210.0,
            effective_angle - 330.0,
        )
        return changed_text, True
    record_degradation(
        f"angle_slot_not_found：{asset_code or '模型'} 的 work.atp 无完整三相电源卡组，"
        f"angle_deg={effective_angle} 未生效，相角沿用模板值"
    )
    logger.warning(
        "[ATP] 未找到完整三相电源卡组（%s），angle_deg=%s 未写入模型，相角沿用模板值",
        asset_code or "模型", effective_angle,
    )
    return changed_text, False


def _geometry_storage_segments(resolved_job: ResolvedExternalWaveformJob) -> list[str]:
    """解析资产存储路径段；为空时记录「跳过几何改写」降级（LP-294 第 5 条）。"""
    segments = [
        seg for seg in (resolved_job.storage_root_path or "").strip("/").split("/") if seg
    ]
    if segments and segments[0] == "atp-assets":
        segments = segments[1:]
    if not segments:
        record_degradation(
            "geometry_skipped：资产存储路径为空，跳过 .dat 改写与 .lib 重生成，沿用模板几何"
        )
    return segments


def compute_csharp_atp_params(*, base_tower: dict[str, Any], profile: dict[str, Any],
                             execution_options: dict[str, Any]) -> dict[str, str]:
    """按 C# 桌面版公式计算 work.atp $PARAMETER 全部参数值。

    公式对齐 ComputeLightningProtection.cs 的 ganzi/maotou/jiubei/guxing 塔型分支
    （各电压等级 mDYDJ 分级修正）。返回 {参数名: 字符串值}，值统一带小数点。
    """
    import math

    def f(v):
        return _as_float(v)

    insul_mm = f(profile.get("insulator_length_m"))
    insul_m = insul_mm / 1000.0 if insul_mm and insul_mm > 100 else insul_mm
    shield_h = f(profile.get("shield_wire_height_m"))
    # 二分法迭代电流优先（kA）；profile.current_a 仅作初值
    current_ka = f(execution_options.get("binary_search_current_ka")) or f(profile.get("current_a")) or 0.0
    head_t_ms, tail_t_ms = _resolve_head_tail_ms(profile, execution_options)
    ground_r = f(base_tower.get("ground_resistance_ohm"))

    cg = base_tower.get("circuit_geometry_json") or {}
    lightning_wire = cg.get("lightning_wire") or {}
    mid_l = f(lightning_wire.get("left_mid_distance_m"))
    mid_r = f(lightning_wire.get("right_mid_distance_m"))
    if mid_l is None:
        mid_l = f(cg.get("left_mid_distance_m"))
    if mid_r is None:
        mid_r = f(cg.get("right_mid_distance_m"))
    # LP-570：快照的避雷线中距在 profile.geometry_layers_json.lightning_wire
    # （base.circuit_geometry_json 常只有 I/II/III/IV 回路，无 lightning_wire 键）
    profile_geometry = profile.get("geometry_layers_json") or {}
    profile_lw = profile_geometry.get("lightning_wire") or {}
    if mid_l is None:
        mid_l = f(profile_lw.get("left_mid_distance_m"))
    if mid_r is None:
        mid_r = f(profile_lw.get("right_mid_distance_m"))
    tower_h = f(cg.get("tower_height_m")) or f(profile.get("call_height_m"))

    geometry = profile.get("geometry_layers_json") or {}
    # ⚠️ 2026-11-06 修复（220kV 承福甲线 252 塔 C#/Web 对拍）：**不再按相序置换**。
    # 桌面版台账计算走 AllCall_CS(101)（MyFunction.cs:2483）→ ShangZhongXia=true
    # （Method.cs:127-136）→ 台账「上/中/下相中距(高度)」列即物理位置直读
    # （MyParamClass.shCheckThreePhaseAndSetPhase 3532 起分支）。
    # 相序串只用于输出闪络相命名。详见 atp_geometry_pipeline.build_dat_values 内注释。
    layer_i = geometry.get("I") or {}
    ph = layer_i.get("phase_height_m") or {}
    spacing = layer_i.get("phase_spacing_m") or {}
    left_h = f(ph.get("upper"))
    mid_h = f(ph.get("middle"))
    right_h = f(ph.get("lower"))
    left_spacing = f(spacing.get("upper"))
    right_spacing = f(spacing.get("lower"))
    voltage_raw = f(base_tower.get("line_voltage_kv"))
    if voltage_raw is None:
        # LP-294 第 6 条：缺电压时按 500kV 档修正量兜底不得静默。
        record_degradation("voltage_missing_fallback_500kv：线路电压缺失，按 500kV 档修正计算，结果可能失真")
    voltage = voltage_raw or 500.0
    # 115/230 是 110/220 系统的设备额定电压，必须先归并到 C# 档位，
    # 否则 115 会落进 220 档、230 落进 330 档（修正量全错）。
    from .atp_geometry_pipeline import voltage_grade_kv as _vg

    voltage_grade = _vg(voltage)

    # 电压分级 → C# switch(mDYDJ) 修正量（ganzi 段 2005-2048）
    def vadj(series):
        g = voltage_grade
        if g <= 35: return series[0]
        if g <= 66: return series[1]
        if g <= 110: return series[2]
        if g <= 220: return series[3]
        if g <= 330: return series[4]
        if g <= 500: return series[5]
        if g <= 750: return series[6]
        return series[7]

    rehg_adj = vadj([2.0, 1.2, 2.0, 10.0 / 3.0, 10.0 / 3.0, 8.0, 10.0 / 3.0, 0.0])   # REHG 避雷线平均高度修正
    rehc_adj = vadj([10.0 / 3.0, 1.5, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 6.0, 14.0 / 3.0, 0.0])  # REHC1/2/3 相高修正
    rel01_adj = vadj([3.5, 8.6, 8.6, 8.5, 10.5, 14.0, 20.0, 28.9])  # RELE01 呼高修正（ganzi 2637-2645）

    def fmt(v, digits=2):
        # 与配置路径共用同一实现（atp_param_dsl.format_value）：
        # 对齐 C# ToString("F{精度}") + 去尾随零 + 至少保留小数点。
        from .atp_param_dsl import format_value as _fv

        return _fv(v, digits)

    # 配置化参数模板（ATP_MAPPING_MODE=config|config_db，默认 config_db）：
    # 优先走配置路径；任何异常/不可用都自动回落本函数的代码路径，保证不影响计算。
    try:
        from . import atp_param_config as _atp_cfg

        if _atp_cfg.mode() != "code":
            configured = _atp_cfg.compute_params_from_runtime(
                base_tower=base_tower, profile=profile, execution_options=execution_options
            )
            if configured:
                record_param_path("config")
                return configured
    except Exception as exc:  # noqa: BLE001 - 兜底：配置不可用即回到代码路径（显式记日志，禁静默）
        logger.warning("[ATP] 配置化参数解析失败，回退代码路径：%s", exc, exc_info=True)
        record_degradation(f"config_params_failed:{exc}")

    record_param_path("code")
    p: dict[str, str] = {}
    p["RER001"] = fmt(ground_r, 1)
    p["RELENS____"] = fmt(insul_m, 2)

    tower_kind_raw = (
        execution_options.get("tower_kind")
        or profile.get("tower_kind")
        or str(base_tower.get("tower_type") or "").strip().lower()
        or "ganzi"
    )
    # LP-291：塔形按 C# 语义提取（s500guxing → guxing），默认走对应塔型分支公式，
    # 不再无条件把 guxing 降级成 ganzi（该降级会让 RELE01~RELE12 全错，反击耐雷水平
    # 系统性偏低 17%~42%）。若需复现旧 wine 兼容行为，显式设置 ATP_GUXING_FALLBACK_GANZI=1。
    tower_kind = normalize_tower_marker(tower_kind_raw) or DEFAULT_TOWER_MARKER
    if tower_kind in ("guxing", "guxingd") and os.environ.get("ATP_GUXING_FALLBACK_GANZI", "").strip().lower() in ("1", "true", "yes"):
        logger.warning("[ATP] 显式启用 guxing→ganzi 兼容回退（ATP_GUXING_FALLBACK_GANZI=1），参数口径与 C# 鼓型塔不一致")
        record_degradation("guxing_to_ganzi_env_fallback")
        tower_kind = "ganzi"
    if tower_kind in ("guxing", "guxingd"):
        # === guxing 鼓型双回塔（C# 2104-2244）===
        # 数据语义：双回塔几何存于 geometry_layers_json.I（左回路）
        # RELE01 下相高度（左回路下相）
        p["RELE01"] = fmt(right_h, 2)
        p["RELE02"] = fmt(right_h * 1.5 if right_h is not None else None, 2)
        # RELE03 下相左侧中距（spacing.lower）
        p["RELE03"] = fmt(abs(right_spacing) if right_spacing is not None else None, 2)
        # RELE04 中相下相高度差绝对值（<1.5 钳 1.5）
        h4 = abs(mid_h - right_h) if (mid_h is not None and right_h is not None) else None
        if h4 is not None and h4 < 1.5:
            h4 = 1.5
        p["RELE04"] = fmt(h4, 2)
        p["RELE05"] = fmt(h4 * 1.5 if h4 is not None else None, 2)
        # RELE06 中相左侧中距 = 中相中距（C# m中相中距sh_m[0]）
        # ⚠️ left_spacing 变量存的是 spacing.upper（上相），中相要用 spacing.middle（P1=10.5）
        mid_spacing = f(spacing.get("middle"))
        p["RELE06"] = fmt(abs(mid_spacing) if mid_spacing is not None else None, 2)
        # RELE07 上相中相高度差绝对值（<1.5 钳 1.5）
        h7 = abs(left_h - mid_h) if (left_h is not None and mid_h is not None) else None
        if h7 is not None and h7 < 1.5:
            h7 = 1.5
        p["RELE07"] = fmt(h7, 2)
        p["RELE08"] = fmt(h7 * 1.5 if h7 is not None else None, 2)
        # RELE09 上相左侧中距
        p["RELE09"] = fmt(abs(left_spacing) if left_spacing is not None else None, 2)
        # RELE10 避雷线上相高度差绝对值（<1.5 钳 1.5）
        h10 = abs(shield_h - left_h) if (shield_h is not None and left_h is not None) else None
        if h10 is not None and h10 < 1.5:
            h10 = 1.5
        p["RELE10"] = fmt(h10, 2)
        # RELE11 一点五倍RELE10
        p["RELE11"] = fmt(h10 * 1.5 if h10 is not None else None, 2)
        # RELE12 左避雷线中距
        p["RELE12"] = fmt(abs(mid_l) if mid_l is not None else None, 2)
        # REHG 避雷线平均高度 = |避雷线高度 - 修正|（500kV: -6）
        p["REHG______"] = fmt(abs(shield_h - vadj([2.0, 1.2, 2.0, 10.0 / 3.0, 10.0 / 3.0, 6.0, 10.0 / 3.0, 0.0])) if shield_h is not None else None, 2)
        # REHC1/2/3 上/中/下相平均高度 = |相高 - 绝缘子串长 - 修正|（500kV: -8）
        for name, h in (("REHC1_____", left_h), ("REHC2_____", mid_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - vadj([10.0 / 3.0, 1.5, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 8.0, 14.0 / 3.0, 0.0])) if (h is not None and insul_m is not None) else None, 2)
    elif tower_kind in ("jiubei", "jiubeino"):
        # === jiubei 酒杯型塔（C# 2548-2750）===
        # RELE01 第一节主材 = |呼高 - 电压修正|（35:3.5 66/110:8.6 220:8.5 330:10.5 500:14 750:20 1000:28.9）
        rel01 = abs(tower_h - rel01_adj) if tower_h else None
        p["RELE01"] = fmt(rel01, 2)
        p["RELE02"] = fmt(rel01 * 1.5 if rel01 is not None else None, 2)
        # RELE03/04 左/右波阻抗 = |相中距 - 修正|（C# 2612-2634）
        p["RELE03"] = fmt(abs(left_spacing - vadj([2.45, 2.9, 2.9, 3.7, 5.0, 5.0, 7.75, 9.7])) if left_spacing is not None else None, 2)
        p["RELE04"] = fmt(abs(right_spacing - vadj([2.45, 2.9, 2.9, 3.7, 5.0, 5.0, 7.75, 9.7])) if right_spacing is not None else None, 2)
        # RELE05/06 左/右避雷线斜线距离 = sqrt((|避雷中距|-c1)² + (避雷线高-相高-c2)²)（C# 2555-2610）
        if mid_l is not None and shield_h is not None and left_h is not None:
            d5 = math.sqrt((abs(mid_l) - vadj([2.45, 2.2, 2.9, 3.7, 5.0, 3.7, 7.75, 9.7])) ** 2
                           + (shield_h - left_h - vadj([0.0, 1.0, 1.0, 1.0, 1.2, 1.7, -0.5, 0.0])) ** 2)
            p["RELE05"] = fmt(abs(d5), 2)
        else:
            p["RELE05"] = PlaceholderValue("1.")
            record_degradation("geometry_fallback_placeholder:RELE05（jiubei 缺避雷线/相几何，未写入 1. 占位）")
        if mid_r is not None and shield_h is not None and right_h is not None:
            d6 = math.sqrt((abs(mid_r) - vadj([2.45, 2.2, 2.9, 3.7, 5.0, 3.7, 7.75, 9.7])) ** 2
                           + (shield_h - right_h - vadj([0.0, 1.0, 1.0, 1.0, 1.2, 1.7, -0.5, 0.0])) ** 2)
            p["RELE06"] = fmt(abs(d6), 2)
        else:
            p["RELE06"] = PlaceholderValue("1.")
            record_degradation("geometry_fallback_placeholder:RELE06（jiubei 缺避雷线/相几何，未写入 1. 占位）")
        # REHG = |避雷线高 - 修正|（C# 2652-2661：35:-1.2 66/110:-2 220/330:-10/3 500:-6 750:-10/3 1000:0）
        p["REHG______"] = fmt(abs(shield_h - vadj([1.2, 2.0, 2.0, 10.0 / 3.0, 10.0 / 3.0, 6.0, 10.0 / 3.0, 0.0])) if shield_h is not None else None, 2)
        # REHC1/2/3 = 相高 - 绝缘子 - 修正（C# 2664-2698：35:-1.0 66/110:-10/3 220/330:-14/3 500:-8 750:-14/3 1000:0）
        for name, h in (("REHC1_____", left_h), ("REHC2_____", mid_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - vadj([1.0, 10.0 / 3.0, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 8.0, 14.0 / 3.0, 0.0])) if (h is not None and insul_m is not None) else None, 2)
    elif tower_kind in ("maotou", "maotouno"):
        # === maotou 猫头型塔（C# 2392-2544）——与 jiubei 公式完全不同 ===
        vv = int(voltage_grade)
        # 电压分级系数：(RELE01乘数k1, RELE03除数k2, RELE05修正, REHG修正, REHC1/3修正, REHC2分子修正)
        if vv == 750:
            # C# 750 无定义 → 不做任何调整
            rel01 = tower_h
            rel03 = abs(mid_l) if mid_l is not None else None
            sub3 = sub4 = sub5 = sub6 = 0.0
        elif vv == 1000:
            base_l = (abs(mid_l) - 3.5) if mid_l is not None else None
            rel01 = abs(tower_h - base_l * 1.19) if (tower_h is not None and base_l is not None) else None
            rel03 = (base_l / 0.6428) if base_l is not None else None
            sub3, sub4, sub5, sub6 = 3.5, 0.0, 0.0, 3.5
        else:
            k1, k2, sub3, sub4, sub5, sub6 = {
                35: (0.4245, 0.9205, 1.5, 2.0, 10.0 / 3.0, 1.5),
                66: (0.4245, 0.9205, 1.5, 2.0, 10.0 / 3.0, 1.5),
                110: (0.4245, 0.9205, 1.5, 2.0, 10.0 / 3.0, 1.5),
                220: (0.7954, 0.7826, 2.7, 10.0 / 3.0, 14.0 / 3.0, 2.0),
                330: (0.7954, 0.7826, 1.9, 10.0 / 3.0, 14.0 / 3.0, 2.0),
                500: (0.6249, 0.8480, 3.6, 6.0, 8.0, 1.6),
            }[vv]
            rel01 = abs(tower_h - abs(mid_l) * k1) if (tower_h is not None and mid_l is not None) else None
            rel03 = abs(mid_l) / k2 if mid_l is not None else None
        # RELE01/02 第一节主材/斜材
        p["RELE01"] = fmt(rel01, 2)
        p["RELE02"] = fmt(rel01 * 1.5 if rel01 is not None else None, 2)
        # RELE03/04 左侧波阻抗 / 右侧=左侧×1.5（C# 2407-2418）
        p["RELE03"] = fmt(rel03, 2)
        p["RELE04"] = fmt(rel03 * 1.5 if rel03 is not None else None, 2)
        # RELE05/06 中间主材/斜材长度 = |避雷线高-左相高-sub3|，<1.5 钳 1.5（C# 2419-2440）
        h5 = abs(shield_h - left_h - sub3) if (shield_h is not None and left_h is not None) else None
        if h5 is not None:
            h5 = round(h5, 2)
            if h5 < 1.5:
                h5 = 1.5
        p["RELE05"] = fmt(h5, 2)
        p["RELE06"] = fmt(h5 * 1.5 if h5 is not None else None, 2)
        # RELE07/08 左/右避雷线中距（C# 2441-2452，原值；1000kV 减 3.5）
        tweak = 3.5 if vv == 1000 else 0.0
        p["RELE07"] = fmt((mid_l - tweak) if mid_l is not None else None, 2)
        p["RELE08"] = fmt((mid_r - tweak) if mid_r is not None else None, 2)
        # REHG = |避雷线高 - sub4|（C# 2455-2464）
        p["REHG______"] = fmt(abs(shield_h - sub4) if shield_h is not None else None, 2)
        # REHC1/3 = 左/右相高 - 绝缘子 - sub5（C# 2465-2492）
        for name, h in (("REHC1_____", left_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - sub5) if (h is not None and insul_m is not None) else None, 2)
        # REHC2 = |(左相高 + 避雷线高 - sub6)/2 - sub5|（C# 2475-2483 特殊公式）
        if left_h is not None and shield_h is not None:
            rehc2 = abs((left_h + shield_h - sub6) / 2.0 - sub5)
        else:
            rehc2 = None
        p["REHC2_____"] = fmt(rehc2, 2)
    elif tower_kind in ("menxing", "menxingd"):
        # === menxing 门型塔（C# 1818-1925）===
        p["RELE01"] = fmt(tower_h if tower_h is not None else None, 2)
        p["RELE02"] = fmt(tower_h * 1.5 if tower_h is not None else None, 2)
        p["RELE03"] = fmt(abs(left_spacing) / 2.0 if left_spacing is not None else None, 2)
        p["RELE04"] = fmt(abs(right_spacing) / 2.0 if right_spacing is not None else None, 2)
        if mid_l is not None and left_spacing is not None and shield_h is not None and left_h is not None:
            d5 = math.sqrt((abs(mid_l) - abs(left_spacing) / 2.0) ** 2 + (shield_h - left_h - 1.0) ** 2)
            p["RELE05"] = fmt(abs(d5), 2)
        else:
            p["RELE05"] = PlaceholderValue("1.")
            record_degradation("geometry_fallback_placeholder:RELE05（menxing 缺避雷线/相几何，未写入 1. 占位）")
        p["REHG______"] = fmt(abs(shield_h - vadj([0.0, 0.0, 2.0, 10.0 / 3.0, 10.0 / 3.0, 6.0, 10.0 / 3.0, 0.0])) if shield_h is not None else None, 2)
        for name, h in (("REHC1_____", left_h), ("REHC2_____", mid_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - vadj([0.0, 0.0, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 8.0, 14.0 / 3.0, 0.0])) if (h is not None and insul_m is not None) else None, 2)
    elif tower_kind in ("shangzi", "shangzino"):
        # === shangzi 上字型塔（C# 2754-2861）===
        p["RELE01"] = fmt(left_h if left_h is not None else None, 2)
        p["RELE02"] = fmt(left_h * 1.5 if left_h is not None else None, 2)
        p["RELE03"] = fmt(abs(left_spacing) if left_spacing is not None else None, 2)
        p["RELE04"] = fmt(abs(right_spacing) if right_spacing is not None else None, 2)
        h5 = abs(mid_h - left_h) if (mid_h is not None and left_h is not None) else None
        if h5 is not None and h5 < 1.5:
            h5 = 1.5
        p["RELE05"] = fmt(h5, 2)
        p["RELE06"] = fmt(h5 * 1.5 if h5 is not None else None, 2)
        h7 = abs(shield_h - mid_h) if (shield_h is not None and mid_h is not None) else None
        if h7 is not None and h7 < 1.5:
            h7 = 1.5
        p["RELE07"] = fmt(h7, 2)
        p["RELE08"] = fmt(h7 * 1.5 if h7 is not None else None, 2)
        p["RELE09"] = fmt(abs(mid_l) if mid_l is not None else None, 2)
        p["RELE10"] = fmt(abs(mid_r) if mid_r is not None else None, 2)
        mid_spacing = f(spacing.get("middle"))
        p["RELE11"] = fmt(abs(mid_spacing) if mid_spacing is not None else None, 2)
        # C# shangzi REHG 固定 -1.2（2790-2791），REHC 固定 -1.5（2801-2812）
        p["REHG______"] = fmt(abs(shield_h - 1.2) if shield_h is not None else None, 2)
        for name, h in (("REHC1_____", left_h), ("REHC2_____", mid_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - 1.5) if (h is not None and insul_m is not None) else None, 2)
    elif tower_kind in ("sihui", "sihuitano", "sihuita"):
        # === sihui 四回路塔（C# 2865-3035）===
        # 四回路 sh_m[0..3] = I/II/III/IV 回路线路，各回路上中下相
        # 从 geometry_layers_json 读 I/II/III/IV 回路 phase_height_m + phase_spacing_m
        # 读取四个回路的上下中相高（C# 四回路 sh_m[0..3] = I/II/III/IV）
        hu = [None]*4; hm = [None]*4; hl = [None]*4
        su = [None]*4; sm = [None]*4; sl = [None]*4
        for idx, cid in enumerate(["I", "II", "III", "IV"]):
            c = geometry.get(cid) or {}
            phc = c.get("phase_height_m") or {}
            spc = c.get("phase_spacing_m") or {}
            hu[idx] = f(phc.get("upper")); hm[idx] = f(phc.get("middle")); hl[idx] = f(phc.get("lower"))
            su[idx] = f(spc.get("upper")); sm[idx] = f(spc.get("middle")); sl[idx] = f(spc.get("lower"))
        def cover(v, low=1.5):
            return v if v is None or v >= low else low
        # RELE01/02 = III回下相高 及其1.5倍
        p["RELE01"] = fmt(hl[2], 2)
        p["RELE02"] = fmt(hl[2] * 1.5 if hl[2] is not None else None, 2)
        # RELE03/04 = III/IV 下相中距
        p["RELE03"] = fmt(abs(sl[2]) if sl[2] is not None else None, 2)
        p["RELE04"] = fmt(abs(sl[3]) if sl[3] is not None else None, 2)
        # RELE05/06 = III 中下相差 及其1.5倍
        h5 = cover(abs(hm[2] - hl[2]) if (hm[2] is not None and hl[2] is not None) else None)
        p["RELE05"] = fmt(h5, 2)
        p["RELE06"] = fmt(h5 * 1.5 if h5 is not None else None, 2)
        # RELE07/08 = III/IV 中相中距
        p["RELE07"] = fmt(abs(sm[2]) if sm[2] is not None else None, 2)
        p["RELE08"] = fmt(abs(sm[3]) if sm[3] is not None else None, 2)
        # RELE09/10 = III 上中相差 及其1.5倍
        h9 = cover(abs(hu[2] - hm[2]) if (hu[2] is not None and hm[2] is not None) else None)
        p["RELE09"] = fmt(h9, 2)
        p["RELE10"] = fmt(h9 * 1.5 if h9 is not None else None, 2)
        # RELE11/12 = III/IV 上相中距
        p["RELE11"] = fmt(abs(su[2]) if su[2] is not None else None, 2)
        p["RELE12"] = fmt(abs(su[3]) if su[3] is not None else None, 2)
        # RELE13/14 = |I下相-III上相| 及其1.5倍（C# 2898-2903）
        h13 = abs(hl[0] - hu[2]) if (hl[0] is not None and hu[2] is not None) else None
        p["RELE13"] = fmt(h13, 2)
        p["RELE14"] = fmt(h13 * 1.5 if h13 is not None else None, 2)
        # RELE15/16 = I/II 下相中距
        p["RELE15"] = fmt(abs(sl[0]) if sl[0] is not None else None, 2)
        p["RELE16"] = fmt(abs(sl[1]) if sl[1] is not None else None, 2)
        # RELE17/18 = I 中下相差 及其1.5倍
        h17 = cover(abs(hm[0] - hl[0]) if (hm[0] is not None and hl[0] is not None) else None)
        p["RELE17"] = fmt(h17, 2)
        p["RELE18"] = fmt(h17 * 1.5 if h17 is not None else None, 2)
        # RELE19/20 = I/II 中相中距
        p["RELE19"] = fmt(abs(sm[0]) if sm[0] is not None else None, 2)
        p["RELE20"] = fmt(abs(sm[1]) if sm[1] is not None else None, 2)
        # RELE21/22 = I 上中相差 及其1.5倍
        h21 = cover(abs(hu[0] - hm[0]) if (hu[0] is not None and hm[0] is not None) else None)
        p["RELE21"] = fmt(h21, 2)
        p["RELE22"] = fmt(h21 * 1.5 if h21 is not None else None, 2)
        # RELE23/24 = I/II 上相中距
        p["RELE23"] = fmt(abs(su[0]) if su[0] is not None else None, 2)
        p["RELE24"] = fmt(abs(su[1]) if su[1] is not None else None, 2)
        # RELE25 = I 上相左避雷线斜距 = sqrt((避雷线高-I上相高)^2 + (左避雷线中距-I上相中距)^2)（C# 2928-2931）
        if shield_h is not None and hu[0] is not None and mid_l is not None and su[0] is not None:
            d25 = math.sqrt((shield_h - hu[0]) ** 2 + (mid_l - su[0]) ** 2)
            p["RELE25"] = fmt(abs(d25), 2)
        else:
            p["RELE25"] = PlaceholderValue("1.")
            record_degradation("geometry_fallback_placeholder:RELE25（sihui 缺避雷线/III 回相几何，未写入 1. 占位）")
        # RELE26 = II 上相右避雷线斜距（C# 2932-2935）
        if shield_h is not None and hu[1] is not None and mid_r is not None and su[1] is not None:
            d26 = math.sqrt((shield_h - hu[1]) ** 2 + (mid_r - su[1]) ** 2)
            p["RELE26"] = fmt(abs(d26), 2)
        else:
            p["RELE26"] = PlaceholderValue("1.")
            record_degradation("geometry_fallback_placeholder:RELE26（sihui 缺避雷线/II 回相几何，未写入 1. 占位）")
        # REHG = 避雷线高 - 修正（C# 2939-2944：35:-2 110:-2 220:-10/3 500:-6）
        p["REHG______"] = fmt(abs(shield_h - vadj([2.0, 0.0, 2.0, 10.0 / 3.0, 10.0 / 3.0, 6.0, 10.0 / 3.0, 0.0])) if shield_h is not None else None, 2)
        # REHC1/2/3 = I 上/中/下相平均高度 = 相高 - 绝缘子 - 修正（C# 2946-2966：35:-10/3 110:-10/3 220:-14/3 500:-8）
        for name, h in (("REHC1_____", hu[0]), ("REHC2_____", hm[0]), ("REHC3_____", hl[0])):
            p[name] = fmt(abs(h - insul_m - vadj([10.0 / 3.0, 0.0, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 8.0, 14.0 / 3.0, 0.0])) if (h is not None and insul_m is not None) else None, 2)
        # REHC4/5/6 = III 上/中/下相平均高度（C# 2967-2987）
        for name, h in (("REHC4_____", hu[2]), ("REHC5_____", hm[2]), ("REHC6_____", hl[2])):
            p[name] = fmt(abs(h - insul_m - vadj([10.0 / 3.0, 0.0, 10.0 / 3.0, 14.0 / 3.0, 14.0 / 3.0, 8.0, 14.0 / 3.0, 0.0])) if (h is not None and insul_m is not None) else None, 2)
    elif tower_kind in ("zhiliu", "vzhiliu"):
        # === 直流型塔（zhiliu / vzhiliu，C# :3559-3693，两分支公式完全一致）===
        # 直流 2 相：左相 = 物理 upper（left_h/left_spacing）、右相 = 物理 lower（right_h/right_spacing）
        # 输入（C# zhiliuIDin03-12）：接地电阻/左避雷线中距/右避雷线中距/避雷线高度/
        #   绝缘子串长mm/杆塔呼高/左相导线中距/右相导线中距/左相导线高度/右相导线高度
        # RELE01 第一节主材长度 = 杆塔呼高（C# :3591）
        p["RELE01"] = fmt(tower_h, 2)
        # RELE02 一点五倍RELE01 = 呼高 × 1.5（C# :3593-3594）
        p["RELE02"] = fmt(tower_h * 1.5 if tower_h is not None else None, 2)
        # RELE03 第二节主材长度 = |避雷线高度 − 呼高|（C# :3596-3597）
        rel03 = abs(shield_h - tower_h) if (shield_h is not None and tower_h is not None) else None
        p["RELE03"] = fmt(rel03, 2)
        # RELE04 一点五倍RELE03 = 第二节主材 × 1.5（C# :3599-3600）
        p["RELE04"] = fmt(rel03 * 1.5 if rel03 is not None else None, 2)
        # RELE05/06 右/左避雷线中距（C# :3602-3604，直取）
        p["RELE05"] = fmt(mid_r, 2)
        p["RELE06"] = fmt(mid_l, 2)
        # RELE07/08 右/左相导线中距（C# :3606-3608，直取；右=lower、左=upper）
        p["RELE07"] = fmt(right_spacing, 2)
        p["RELE08"] = fmt(left_spacing, 2)
        # HG________ 避雷线平均高度 = |避雷线高度 − 5|（C# :3610-3611）
        p["HG________"] = fmt(abs(shield_h - 5) if shield_h is not None else None, 2)
        # HC1_______ 左相平均高度 = |左相高度 − 绝缘子串长 − 5|（C# :3613-3614）
        p["HC1_______"] = fmt(abs(left_h - insul_m - 5) if (left_h is not None and insul_m is not None) else None, 2)
        # HC2_______ 右相平均高度 = |右相高度 − 绝缘子串长 − 5|（C# :3616-3617）
        p["HC2_______"] = fmt(abs(right_h - insul_m - 5) if (right_h is not None and insul_m is not None) else None, 2)
    else:
        # === ganzi 干字型塔（C# 1936-2100）===
        # RELE01 第一节主材 = 左相高度（C# 1937）
        rel01 = left_h
        p["RELE01"] = fmt(rel01, 2)
        p["RELE02"] = fmt(rel01 * 1.5 if rel01 is not None else None, 2)
        # RELE03 左波阻抗 = |左相中距|（ganzi 段减 0）
        p["RELE03"] = fmt(abs(left_spacing) if left_spacing is not None else None, 2)
        p["RELE04"] = fmt(abs(right_spacing) if right_spacing is not None else None, 2)
        # RELE05 中相左相高度差（<1.5 钳到 1.5）
        h5 = abs(mid_h - left_h) if (mid_h is not None and left_h is not None) else None
        if h5 is not None and h5 < 1.5:
            h5 = 1.5
        p["RELE05"] = fmt(h5, 2)
        p["RELE06"] = fmt(h5 * 1.5 if h5 is not None else None, 2)
        # RELE07 避雷线高度与中相高度之差（<1.5 钳到 1.5）
        h7 = abs(shield_h - mid_h) if (shield_h is not None and mid_h is not None) else None
        if h7 is not None and h7 < 1.5:
            h7 = 1.5
        p["RELE07"] = fmt(h7, 2)
        p["RELE08"] = fmt(h7 * 1.5 if h7 is not None else None, 2)
        # RELE09/10 左/右避雷线中距绝对值（C# 1996/2000）
        # 优先用 circuit_geometry.lightning_wire 中距；缺失时用保护角推导 x = h*tan(alpha) 回退
        angle_l = f(profile.get("protection_angle_left_deg"))
        angle_r = f(profile.get("protection_angle_right_deg"))
        if mid_l is None and angle_l is not None and shield_h:
            mid_l = shield_h * math.tan(math.radians(angle_l))
        if mid_r is None and angle_r is not None and shield_h:
            mid_r = shield_h * math.tan(math.radians(angle_r))
        p["RELE09"] = fmt(abs(mid_l) if mid_l is not None else None, 2)
        p["RELE10"] = fmt(abs(mid_r) if mid_r is not None else None, 2)

        # REHG 避雷线平均高度 = |避雷线高度 - 修正|
        p["REHG______"] = fmt(abs(shield_h - rehg_adj) if shield_h is not None else None, 2)
        # REHC1/2/3 相平均高度 = |相高 - 绝缘子串长 - 修正|
        for name, h in (("REHC1_____", left_h), ("REHC2_____", mid_h), ("REHC3_____", right_h)):
            p[name] = fmt(abs(h - insul_m - rehc_adj) if (h is not None and insul_m is not None) else None, 2)

    # 雷电流幅值（C# 2052-2056）：current_ka(kA) → REIGAN=|c|/1000? 不——current_ka 已是 kA
    # C# current 单位 A：REIGAN=|current|/1000(kA)、REIAMP=-|current|(A)、HIAMP=-|current|*0.5(A)
    # 我们 current_ka 单位 kA：REIGAN=current_ka(kA)、REIAMP=-current_ka*1000(A)、HIAMP=-current_ka*500(A)
    p["REIGAN____"] = fmt(abs(current_ka), 1)
    p["REIAMP____"] = fmt(-abs(current_ka) * 1000.0, 1)
    p["HIAMP_____"] = fmt(-abs(current_ka) * 1000.0 * 0.5, 1)

    # 雷电流波形参数（C# 2058-2065）：REAA/REBB 衰减率(s^-1)=-1E6/时间ms；REAA1/REBB1 时间(s)=ms*1E-6
    # 格式：REAA/REBB 用 {0,10:F1}，REAA1/REBB1 用 {0,10:F7}（work_atp_model.txt）
    if head_t_ms is not None and head_t_ms > 0:
        p["REBB______"] = fmt(-1.0E6 / head_t_ms, 1)
        p["REAA1_____"] = fmt(head_t_ms * 1.0E-6, 7)
    else:
        p["REBB______"] = "1."
        p["REAA1_____"] = "1."
    if tail_t_ms is not None and tail_t_ms > 0:
        p["REAA______"] = fmt(-1.0E6 / tail_t_ms, 1)
        p["REBB1_____"] = fmt(tail_t_ms * 1.0E-6, 7)
    else:
        p["REAA______"] = "1."
        p["REBB1_____"] = "1."

    # 波形种类（C# 2066-2087 switch）：1 Heidler(INPhei) 2 双斜角(INPslo) 3 双指数(INPsur)
    wf = normalize_waveform_code(profile.get("current_type"))
    if wf == 2:
        p["REHHEI____"] = "0."
        p["REHSLO____"] = "1."
        p["REHSUR____"] = "0."
    elif wf == 3:
        p["REHHEI____"] = "0."
        p["REHSLO____"] = "0."
        p["REHSUR____"] = "1."
    else:
        p["REHHEI____"] = "1."
        p["REHSLO____"] = "0."
        p["REHSUR____"] = "0."
    # ZV 改造四变量（波速 / 主材、横材、斜材波阻抗）：逐塔注入，未注入回退默认值
    # 150 / 200 / 1350 / 2.5E8（与配置路径槽位 default 逐字节一致）。
    from .atp_zv_params import resolve_zv_slots as _resolve_zv_slots  # noqa: PLC0415

    zv_slots = _resolve_zv_slots(profile)
    p["ZRE01_"] = fmt(zv_slots["ZRE01_"], 2)
    p["ZRE02_"] = fmt(zv_slots["ZRE02_"], 2)
    p["ZRE03_"] = fmt(zv_slots["ZRE03_"], 2)
    p["VRE___"] = fmt(zv_slots["VRE___"], 0)
    for _key, _val in p.items():
        if isinstance(_val, PlaceholderValue):
            record_degradation(
                f"param_unresolved_placeholder:{_key}（缺实际输入，未写入 1. 占位，保留模板值）"
            )
    return p


_CSHARP_EQUALS_PARAM_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_]*)\s*=\s*([A-Za-z0-9_]+)\s*$")


def _looks_like_csharp_equality_template(template: str) -> bool:
    """检测模板是否为 C# 等号占位符格式（$PARAMETER 区 NAME=NAMEI 行）。

    特征：$PARAMETER 区内存在形如 `RER001=RER001I` / `REHG______=REHGI` 的等号行，
    且等号右侧是字母数字下划线（占位符）而非数字。返回 True 时走 C# 渲染。

    ⚠️ 2026-11-05 修复：只扫 $PARAMETER 区。此前全文扫描，会被 /TACS 区的
    `98VGAN1 = VMGAN1 * FUN12`、`98XX0001 =FUN1` 之类行误判成等号模板
    （RHS 恰好是纯标识符），导致数值型模板（35kV shangzi 等）走错分支、
    电流参数从未写入 → 二分闪络判据失效（fc 恒定、耐雷收敛到下界 0.161kA）。
    """
    sample = 0
    in_param_block = False
    for line in template.splitlines():
        line = line.strip()
        if not line:
            continue
        upper = line.upper()
        if upper.startswith("$PARAMETER"):
            in_param_block = True
            continue
        if in_param_block and upper.startswith("BLANK"):
            in_param_block = False
            continue
        if not in_param_block or "=" not in line:
            continue
        name, sep, value = line.partition("=")
        name = name.strip()
        value = value.strip()
        if not name or not value:
            continue
        # 右侧是数字（含小数点/科学计数）→ 已渲染或非占位符
        if re.fullmatch(r"[-+]?\d*\.?\d+([eE][-+]?\d+)?", value):
            continue
        # 右侧是字母开头占位符（REHGI / RER001I / RELENSI ...）
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", value):
            sample += 1
            if sample >= 2:
                return True
    return False


def render_csharp_equality_template(
    template: str,
    *,
    base_tower: dict[str, Any],
    profile: dict[str, Any],
    execution_options: dict[str, Any],
    params_override: dict[str, str] | None = None,
) -> str:
    """渲染 C# 桌面版等号格式模板（$PARAMETER 区 NAME=占位符）。

    将 `REHG______=REHGI` 替换为 `REHG______=31.1`（带小数点），与 C# DLL
    Update_work_atp3 的行为一致。返回渲染后的完整文本。

    ``params_override``：直接使用给定参数（「无杆塔测试」用参数模板默认值算出的结果），
    不再从 base_tower/profile 计算 —— 避免缺上下文时静默退化成 "1." 占位。
    """
    params = (
        dict(params_override)
        if params_override is not None
        else compute_csharp_atp_params(
            base_tower=base_tower, profile=profile, execution_options=execution_options
        )
    )
    if params_override is None:
        # ZV 四变量只写**已注入**项：未注入时保留模型自带字面量/别名行，
        # 保证非注入模型的 work.atp 与改造前逐字节一致（guxing 的 255000000. 等）。
        from .atp_zv_params import ZV_SLOT_BY_KEY, injected_zv_keys  # noqa: PLC0415

        injected_slots = {ZV_SLOT_BY_KEY[key] for key in injected_zv_keys(profile)}
        for slot in ZV_SLOT_BY_KEY.values():
            if slot not in injected_slots:
                params.pop(slot, None)
    from .atp_param_resolver import is_forbidden_angle_slot  # noqa: PLC0415

    for name in [k for k in list(params) if is_forbidden_angle_slot(k, None)]:
        params.pop(name, None)
        record_degradation(
            f"angle_template_slot_ignored:{name}（参数模板不再写相角，该槽位已跳过；"
            "相角仅由 apply_electric_angle_slot 后置覆盖）"
        )
    lines = template.splitlines(keepends=True)
    rendered: list[str] = []
    for line in lines:
        stripped = line.strip()
        if "=" in stripped and is_forbidden_angle_slot(stripped.split("=", 1)[0].strip(), None):
            rendered.append(line)
            record_degradation(
                f"angle_template_slot_ignored:{stripped.split('=', 1)[0].strip()}"
                "（参数模板不再写相角，该槽位已跳过；相角仅由 apply_electric_angle_slot 后置覆盖）"
            )
            continue
        match = _CSHARP_EQUALS_PARAM_RE.match(line.rstrip("\r\n"))
        if match and match.group(1) in params:
            new_line = f"{match.group(1)}={params[match.group(1)]}"
            if line.endswith("\r\n"):
                new_line += "\r\n"
            elif line.endswith("\n"):
                new_line += "\n"
            rendered.append(new_line)
        else:
            rendered.append(line)
    return "".join(rendered)


DEFAULT_JSON_MARKERS = ("FL_ANALYSIS_RESULT_BEGIN", "FL_ANALYSIS_RESULT_END")
LEGACY_RESULT_KEY_MAP = {
    "反击耐雷水平": "counterstrike_withstand_ka",
    "反击跳闸率": "counterstrike_trip_rate",
    "绕击耐雷水平": "shielding_withstand_ka",
    "绕击跳闸率": "shielding_trip_rate",
    "雷击风险等级": "risk_grade",
    "风险等级": "risk_grade",
    "单相闪络相": "flashover_phase",
    "闪络相": "flashover_phase",
    "主导相组": "dominant_phase_set",
    "同跳跳闸率": "counterstrike_trip_rate",
}
NUMERIC_RESULT_KEYS = {
    "counterstrike_withstand_ka",
    "counterstrike_trip_rate",
    "shielding_withstand_ka",
    "shielding_trip_rate",
    "score",
    "risk_grade",
}


def get_asset_by_id(db: Session, asset_id: str) -> AtpAssetVersion | None:
    """Get ATP asset by ID."""
    return db.execute(select(AtpAssetVersion).where(AtpAssetVersion.id == asset_id)).scalar_one_or_none()


# 每基塔 A/B/C 相避雷器配置字段（值与 C# 输入 CSV「A相/B相/C相是否安装避雷器」一致）
ARRESTER_PHASE_KEYS: tuple[str, ...] = ("arrester_a", "arrester_b", "arrester_c")
ARRESTER_PHASE_DIGITS: tuple[str, ...] = ("1", "2", "3")
_ARRESTER_INSTALLED_VALUES = {"是", "y", "yes", "true", "1", "装", "安装"}


def _arrester_phase_installed(value: Any) -> bool:
    """判断单相避雷器是否安装。兼容 "是"/"否"、0/1、"true"/"false" 与布尔值。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value == 1
    return str(value or "").strip().lower() in _ARRESTER_INSTALLED_VALUES


def derive_arrester_config_from_profile(tower_profile: Mapping[str, Any] | None) -> str:
    """A/B/C 三相避雷器安装状态 → ATP 模型避雷器配置码（对齐 C# 桌面版口径）。

    装了哪几相就拼哪几个数字：A→1、B→2、C→3，全不装为 noM。
    例：A 是 → M1；A/B 是 → M12；A/B/C 是 → M123；B/C 是 → M23；A/C 是 → M13。
    """
    if not isinstance(tower_profile, Mapping):
        return "noM"
    digits = "".join(
        digit
        for key, digit in zip(ARRESTER_PHASE_KEYS, ARRESTER_PHASE_DIGITS, strict=True)
        if _arrester_phase_installed(tower_profile.get(key))
    )
    return f"M{digits}" if digits else "noM"


def resolve_arrester_config(
    adapter_config_json: Mapping[str, Any] | None,
    tower_profile: Mapping[str, Any] | None,
) -> tuple[str, str]:
    """按分级优先级确定避雷器配置，返回 (配置码, 来源)。

    1. adapter_config_json.arrester_config 显式指定（接口/测试指定，最高优先）；
    2. 当前塔 profile 的 arrester_a/b/c 推导（逐塔不同）；
    3. 兜底 noM（历史数据无该字段时行为不变）。
    """
    explicit = str((adapter_config_json or {}).get("arrester_config") or "").strip()
    if explicit:
        return explicit, "adapter_config"
    if isinstance(tower_profile, Mapping) and any(key in tower_profile for key in ARRESTER_PHASE_KEYS):
        return derive_arrester_config_from_profile(tower_profile), "tower_profile"
    return "noM", "default"


def _auto_resolve_asset(
    db: Session,
    *,
    tower_type: str | None,
    line_voltage_kv: int | None,
    scene_type: str | None,
    adapter_config_json: dict[str, Any],
    tower_profile: Mapping[str, Any] | None = None,
) -> AtpAssetVersion:
    """按线路杆塔参数自动选 ATP 资产（对齐 C# 桌面版 match_model 自动匹配模板）。

    匹配优先级（按维度组定位）：
      1. (voltage_level, tower_type, scene_type, arrester_config) 精确
      2. (voltage_level, tower_type, scene_type) 任意避雷器配置
      3. (voltage_level, scene_type) 任意塔型
    避雷器配置按分级取值：adapter_config_json 显式指定 > 当前塔 profile 的
    arrester_a/b/c 推导 > 兜底 noM（对齐 C# 任务输入 A/B/C 相=否，即无避雷器）。
    塔型支持 C# 式编码（s500guxing→guxing）与 DB 规范编码（500-guxing）归一。

    版本选择（LP-226）：同维度组内按「生效版本」定位，且要求该版本同时已发布
    （is_active=true AND is_published=true）。一个模型允许多个已发布历史版本，
    唯一生效版本由 publish_asset / activate_asset 的互斥切换与数据库部分唯一索引保证；
    只看 is_published 会让 limit(1) 在多个已发布版本间随机命中历史版本（防雷选错模型）。
    """
    from ..models.atp_asset import AtpAssetVersion  # noqa: PLC0415

    config = dict(adapter_config_json or {})
    voltage_kv = line_voltage_kv
    if voltage_kv is None:
        # 2026-11-05 修复：adapter_config 未传 voltage_level 时旧代码 `or 0` 兜底成 0，
        # 随后按 voltage_level=="0" 过滤资产必然失配（创建期校验报"电压=0 找不到资产"）。
        # 未知电压应保持 None（不过滤），而不是编造一个 0。
        raw_voltage = config.get("voltage_level")
        if raw_voltage not in (None, "", 0, "0"):
            try:
                voltage_kv = int(float(str(raw_voltage)))
            except (TypeError, ValueError):
                voltage_kv = None
    scene = str(scene_type or config.get("scene_type") or "").strip().lower()
    if not scene:
        # 缺省按反击 fanji（普通计算主场景）
        scene = "fanji"
    arrester, arrester_source = resolve_arrester_config(config, tower_profile)
    # 避雷线配置差异已改为同一模型下的不同版本（同一时间只一个版本生效），
    # 选模不再依赖 shield_wire 字段；提交任务无需传该字段。
    # 塔型归一：s500guxing / 500-guxing / guxing → guxing
    tower = _normalize_tower_shape_code(tower_type or "") or str(config.get("tower_type") or "").strip()

    def _query(tower_filter: str | None, arrester_filter: str | None) -> AtpAssetVersion | None:
        # LP-226：多发布版本并存，必须按「生效版本」选取并校验其已发布，
        # 否则同模型多个已发布版本会让 limit(1) 随机命中历史版本（防雷选错模型）。
        stmt = (
            select(AtpAssetVersion)
            .where(AtpAssetVersion.is_active.is_(True))
            .where(AtpAssetVersion.is_published.is_(True))
        )
        if voltage_kv is not None:
            stmt = stmt.where(AtpAssetVersion.voltage_level == str(voltage_kv))
        if tower_filter:
            stmt = stmt.where(AtpAssetVersion.tower_type == tower_filter)
        stmt = stmt.where(AtpAssetVersion.scene_type == scene)
        if arrester_filter:
            stmt = stmt.where(AtpAssetVersion.arrester_config == arrester_filter)
        return db.execute(stmt.limit(1)).scalar_one_or_none()

    def _dim_has_arrester_config(tower_filter: str | None) -> bool:
        """该 (电压,塔型,场景) 维度组是否已按 arrester_config 区分资产（忽略生效/发布态）。

        LP-246：只有当维度组里存在「非空避雷器配置」的资产时，才说明该维度组已经启用
        了 arrester_config 维度；此时按配置精确查询必须命中，不允许换配置兜底。
        老资产 arrester_config 为 NULL/空串（没有该维度）才需要保留兜底兼容。
        """
        stmt = (
            select(AtpAssetVersion.id)
            .where(AtpAssetVersion.arrester_config.is_not(None))
            .where(AtpAssetVersion.arrester_config != "")
        )
        if voltage_kv is not None:
            stmt = stmt.where(AtpAssetVersion.voltage_level == str(voltage_kv))
        if tower_filter:
            stmt = stmt.where(AtpAssetVersion.tower_type == tower_filter)
        stmt = stmt.where(AtpAssetVersion.scene_type == scene)
        return db.execute(stmt.limit(1)).scalar_one_or_none() is not None

    if tower:
        # ⚠️ 2026-09-13 修复：指定塔型时必须命中「该塔型」的资产；查不到就抛错，
        # 绝不回退到「任意塔型」（原实现会退到 _query(None,...) 任取一条，比如把
        # s500guxing 静默换成 ganzi 模板 → 用错模型算出错误结果）。
        # ⚠️ LP-246 修复：避雷器配置是电气实质差异（noM 三相无避雷器 ≠ M1 装 A 相），
        # 维度组已按 arrester_config 区分时，精确查询查不到说明该配置「无生效版本」，
        # 必须报错，绝不静默换成其它避雷器配置的模型（原实现 _query(tower, None) 会把
        # noM 静默换成 M1 → 用错模型算出错误结果，且用户无感知）。
        asset = _query(tower, arrester)
        if asset is None:
            if _dim_has_arrester_config(tower):
                raise RuntimeError(
                    f"未找到匹配的 ATP 资产：避雷器配置={arrester} 无「生效+已发布」版本，"
                    f"请先发布并生效后再计算（电压={voltage_kv} 塔型={tower} 场景={scene}，来源={arrester_source}）"
                )
            # 真·老资产（维度组无 arrester_config 维度）才允许兜底任取一个。
            asset = _query(tower, None)
        if asset is None:
            raise RuntimeError(
                f"未找到匹配的 ATP 资产（电压={voltage_kv} 塔型={tower} 场景={scene} 避雷器={arrester}），"
                f"请先在资产库导入对应塔型模板并发布"
            )
    else:
        # 未指定塔型（仅创建期适配器校验等无塔型上下文场景）：按电压+场景任取一个可用资产。
        asset = _query(None, arrester)
        if asset is None:
            asset = _query(None, None)
        if asset is None:
            raise RuntimeError(
                f"未找到匹配的 ATP 资产（电压={voltage_kv} 场景={scene} 避雷器={arrester}），请先在资产库导入对应模板并发布"
            )
    logger.info(
        "[ATP] 自动选资产：电压=%s 塔型=%s 场景=%s 避雷器=%s(来源=%s,命中=%s) → asset=%s (%s)",
        voltage_kv,
        tower,
        scene,
        arrester,
        arrester_source,
        asset.arrester_config,
        asset.code,
        asset.id,
    )
    return asset





@dataclass(slots=True)
class ResolvedExternalWaveformJob:
    adapter: str
    asset: AtpAssetVersion
    entry_file: str
    result_file: str | None
    storage_mount_code: str
    storage_root_path: str
    atp_text: str
    timeout_seconds: int
    extra_args: list[str]
    environment: dict[str, str]
    contract: dict[str, Any]
    parameter_bindings: dict[str, Any]
    # 本次实际解析使用的避雷器配置码（A/B/C 相推导或显式指定）及其来源，供结果落库核对。
    arrester_config: str = "noM"
    arrester_source: str = "default"


@dataclass(slots=True)
class ExternalTowerExecutionResult:
    result_json: dict[str, Any]
    engine_command: str
    working_dir: str
    stdout_text: str | None
    stderr_text: str | None





def _resolve_asset_worktree(
    db: Session,
    *,
    asset: AtpAssetVersion,
    tower_type: str | None = None,
) -> dict[str, Any]:
    """Resolve an executable file tree directly from the asset's own storage.

    Assets are created by uploading files straight into the asset root
    (``/atp-assets/<code>``). This helper walks that root and auto-detects
    the entry ``.atp`` file.

    LP-560：支持按塔型编码细分 —— 优先查找 ``<root>/<塔型编码>/work.atp``，
    找不到时回退资产根目录 ``<root>/work.atp``（兼容旧布局）。

    Returns a dict compatible with the run payload::

        {
            "entry_file": str,
            "result_file": str | None,
            "storage_mount_code": str,
            "storage_root_path": str,
            "atp_text": str,
            "manifest": dict,
            "warnings": list[str],
        }
    """
    mount_code = _normalize_optional_str(asset.storage_mount_code) or "main"
    root_path = normalize_virtual_path(
        _normalize_optional_str(asset.storage_root_path) or f"/atp-assets/{asset.code.strip()}"
    )
    mount = _resolve_mount(db, mount_code)
    driver = build_storage_driver(mount.backend, mount)

    search_roots = [root_path]
    shape_code = _normalize_tower_shape_code(str(tower_type or "").strip())
    if shape_code:
        search_roots.insert(0, normalize_virtual_path(f"{root_path.rstrip('/')}/{shape_code}"))

    tree = None
    root = root_path
    for candidate_root in search_roots:
        tree = None
        for attempt in range(1, 4):
            try:
                tree = _walk_storage_tree(driver, candidate_root)
                break
            except HTTPException as exc:
                # LP-261：502 是底层存储暂态错误（如 MinIO SlowDownRead/超时），重试；
                # 404/400 表示路径不存在或不合法，换下一个候选根即可。
                if exc.status_code >= 500 and attempt < 3:
                    logger.warning(
                        "[ATP] 列举资产目录失败 %s（%d/3），重试：%s",
                        candidate_root, attempt, str(exc.detail)[:160],
                    )
                    time.sleep(0.5 * attempt)
                    continue
                break
        if tree is not None and any(path.lower().endswith(".atp") for path in tree.file_paths):
            root = candidate_root
            break

    if tree is None:
        raise RuntimeError(
            f"ATP 资产缺少可执行模板文件: {asset.code}（{root_path} 无可用文件）"
        )

    atp_files = sorted(path for path in tree.file_paths if path.lower().endswith(".atp"))
    entry_file = "work.atp" if "work.atp" in tree.file_paths else (atp_files[0] if atp_files else None)
    if entry_file is None:
        raise RuntimeError(f"ATP 资产缺少可执行模板文件: {asset.code}（{root} 未找到 work.atp 或 .atp 文件）")

    warnings: list[str] = []
    result_file = _normalize_relative_path(
        next(
            (path for path in ("work.lis", "work.pl4") if path in tree.file_paths),
            None,
        )
    )

    entry_path = normalize_virtual_path(f"{root.rstrip('/')}/{entry_file}")
    try:
        _raw = _read_asset_file_with_retry(driver, entry_path, entry_file)
    except Exception as exc:
        raise RuntimeError(f"ATP 资产缺少可执行模板: {asset.code}（{entry_file}）") from exc
    # ⚠️ 2026-09-20 修复（对拍 C# 的 work.atp 发现）：work.atp 模板是 **GBK**
    # （C# 侧 ATP 产物一律 GBK），旧实现用 `utf-8 + errors="replace"` 解码 →
    # 模板里的中文注释全部变成 "?"，渲染后又按 GBK 写回，于是 "?" 被原样带进产物
    # → work.atp / work.lis 与 C# 逐字节不一致（实测第 3/5/44/46/55 行等）。
    # 改为「UTF-8 严格优先，失败回退 GBK」：纯 ASCII 与 UTF-8 资产不受影响，
    # GBK 资产（含中文注释）不再被破坏。
    try:
        atp_text = _raw.decode("utf-8")
    except UnicodeDecodeError:
        atp_text = _raw.decode("gbk", errors="replace")
    # ⚠️ 2026-11-06 修复（115kV 主任务 fmt: read unexpected character 复盘）：
    # ATPDraw 产出的模板是 CRLF，二进制读+decode 后 \r 原样保留，主链路
    # write_text（Linux 无换行转换）把 CRLF 原样落盘 → wine 下 gfortran
    # 顺序读的 E10.0 字段吃到行尾 \r → "fmt: read unexpected character" 退出码 3。
    # Windows 原生 runtime 自动剥 \r 所以本地复现不了；230 成功案例恰是 LF 资产。
    # 统一在模板读入处归一为 LF（normalize/渲染/写出全链路随之干净）。
    atp_text = atp_text.replace("\r\n", "\n").replace("\r", "\n")
    if not atp_text.strip():
        raise RuntimeError(f"ATP 资产缺少可执行模板: {asset.code}（{entry_file}）")

    manifest = {
        "file_count": len(tree.files),
        "directory_count": len(tree.directories),
        "max_depth": tree.max_depth,
        "detected_entry_file": entry_file,
        "detected_root": root,
        "sample_files": [path for path in sorted(tree.file_paths)[:20]],
        "storage_mount_code": mount.code,
        "storage_root_path": root,
    }
    return {
        "entry_file": entry_file,
        "result_file": result_file,
        "storage_mount_code": mount.code,
        "storage_root_path": root,
        "atp_text": atp_text,
        "manifest": manifest,
        "warnings": warnings,
    }


# LP-267 测试集版本组：四场景的 asset_id 由用例 adapter_config_json.model_version_group 指定。
MODEL_VERSION_GROUP_SCENES: tuple[str, ...] = ("fanji", "raoji1", "raoji2", "raoji3")


def version_group_asset_id(
    config: Mapping[str, Any] | None, scene_type: str | None
) -> str | None:
    """按场景从 ATP 模型版本组取 asset_id；未配置版本组时返回 None。

    版本组只在测试集用例保存时写入 adapter_config_json，正常防雷计算页不带该字段，
    行为完全不变。取出的 asset_id 复用下面的「显式资产」链路：get_asset_by_id 不检查
    is_active/is_published，因此未发布/未生效的历史版本同样可执行。若版本组已配置但
    当前场景缺资产，必须报错，绝不静默回退到自动选模（自动选模只会认生效版本）。
    """
    group = _read_object((config or {}).get("model_version_group"))
    if not group:
        return None
    scene = str(scene_type or (config or {}).get("scene_type") or "").strip().lower() or "fanji"
    if scene not in MODEL_VERSION_GROUP_SCENES:
        return None
    asset_id = str(group.get(scene) or "").strip()
    if not asset_id:
        raise RuntimeError(
            f"ATP 模型版本组缺少场景 {scene} 的资产，请配齐 "
            f"{'/'.join(MODEL_VERSION_GROUP_SCENES)}（绕击需三相齐全）"
        )
    return asset_id


def resolve_external_waveform_job(
    db: Session,
    *,
    external_adapter: str,
    adapter_config_json: dict[str, Any],
    tower_type: str | None = None,
    line_voltage_kv: int | None = None,
    scene_type: str | None = None,
    tower_profile: Mapping[str, Any] | None = None,
) -> ResolvedExternalWaveformJob:
    adapter = str(external_adapter or "").strip().lower()
    if adapter not in {"atp", "wine"}:
        raise RuntimeError(f"Unsupported external adapter: {external_adapter}")

    config = dict(adapter_config_json or {})
    # 避雷器配置分级：显式 adapter_config > 当前塔 A/B/C 相推导 > noM
    effective_arrester, arrester_source = resolve_arrester_config(config, tower_profile)
    # LP-267：版本组优先于普通 asset_id —— 测试集用例可为四场景分别钉死任意版本，
    # 反击主场景与绕击三相都经由本函数解析，无需改动选模引擎与调用方。
    asset_id = version_group_asset_id(config, scene_type) or str(
        config.get("asset_id") or config.get("model_id") or ""
    ).strip()
    if asset_id:
        asset = get_asset_by_id(db, asset_id)
        if asset is None:
            raise RuntimeError(f"指定的 ATP 资产不存在: {asset_id}")
        # 接口/测试显式指定资产时，以资产自带的避雷器配置为准，不被逐塔推导覆盖
        effective_arrester = str(getattr(asset, "arrester_config", "") or effective_arrester)
        arrester_source = "asset_id"
    else:
        # LP-xxx 自动选资产（对齐 C# 桌面版：不选资产，按线路电压等级 + 塔型 + 场景自动匹配模板）
        asset = _auto_resolve_asset(
            db,
            tower_type=tower_type,
            line_voltage_kv=line_voltage_kv,
            scene_type=scene_type,
            adapter_config_json=config,
            tower_profile=tower_profile,
        )

    worktree = _resolve_asset_worktree(db, asset=asset, tower_type=tower_type)
    atp_text = worktree["atp_text"]
    entry_file = worktree["entry_file"]
    result_file = worktree["result_file"]
    storage_mount_code = worktree["storage_mount_code"]
    storage_root_path = worktree["storage_root_path"]
    manifest_contract = _read_object(worktree.get("manifest", {}).get("fl_analysis"))

    adapter_contract = {
        key: value
        for key, value in config.items()
        if key
        in {
            "result_file",
            "result_format",
            "result_labels",
            "result_json_pointer",
            "result_key_map",
            "stdout_json_markers",
        }
    }
    parameter_bindings = {
        **_read_object(manifest_contract.get("parameter_bindings")),
        **_read_object(config.get("parameter_bindings")),
    }
    # Some ATP templates use fixed parameter names like REHG______=28.8.
    # If parameter_bindings also contains REHGI, the template renderer will
    # replace the REHGI token with the string "REHG______", breaking the
    # assignment. Drop REHGI from bindings so the template's fixed value wins.
    parameter_bindings.pop("REHGI", None)
    contract = {
        **manifest_contract,
        **adapter_contract,
    }
    contract["parameter_bindings"] = parameter_bindings

    timeout_seconds = _resolve_timeout(_coerce_positive_int(config.get("timeout_seconds")))
    extra_args = [str(item).strip() for item in list(config.get("extra_args") or []) if str(item).strip()]
    environment = {
        str(key): str(value)
        for key, value in _read_object(config.get("environment")).items()
        if str(key).strip()
    }
    return ResolvedExternalWaveformJob(
        adapter=adapter,
        asset=asset,
        entry_file=entry_file,
        result_file=result_file,
        storage_mount_code=storage_mount_code,
        storage_root_path=storage_root_path,
        atp_text=atp_text,
        timeout_seconds=timeout_seconds,
        extra_args=extra_args,
        environment=environment,
        contract=contract,
        parameter_bindings=parameter_bindings,
        arrester_config=effective_arrester,
        arrester_source=arrester_source,
    )


def render_atp_template(
    template: str,
    *,
    context: dict[str, Any],
    parameter_bindings: dict[str, Any] | None = None,
) -> str:
    bindings = parameter_bindings or {}

    def replace_placeholder(match: re.Match[str]) -> str:
        expression = match.group(1).strip()
        return _render_placeholder(expression, context=context, parameter_bindings=bindings)

    return PLACEHOLDER_PATTERN.sub(replace_placeholder, template)


def execute_external_waveform_tower_analysis(
    resolved_job: ResolvedExternalWaveformJob,
    *,
    db: Session,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    execution_options: dict[str, Any],
    baseline_result: dict[str, Any],
) -> ExternalTowerExecutionResult:
    reset_degradations()
    context = _build_template_context(
        job=job,
        snapshot=snapshot,
        execution_options=execution_options,
        baseline_result=baseline_result,
    )
    atp_text = resolved_job.atp_text
    parameter_bindings = {
        **_read_object(resolved_job.parameter_bindings),
        **_build_method_parameter_bindings(execution_options),
    }
    parameter_bindings.pop("REHGI", None)
    logger.info(
        "[ATP] 开始执行外部波形分析：job=%s, 杆塔=%s(%s), 模型=%s, 适配器=%s",
        job.id,
        snapshot.tower_no,
        snapshot.id,
        resolved_job.asset.code,
        resolved_job.adapter,
    )

    rendered_text = render_atp_template(
        atp_text,
        context=context,
        parameter_bindings=parameter_bindings,
    )
    # C# 桌面版等号格式模板（$PARAMETER 区 NAME=占位符）支持：
    # 检测到等号占位符（如 REHG______=REHGI）时，按 C# 公式逐参数替换为带小数点的数值，
    # 否则 tpbig 会报 TACS/JTOKEN 错误。
    if _looks_like_csharp_equality_template(rendered_text):
        rendered_text = render_csharp_equality_template(
            rendered_text,
            base_tower=snapshot.base_tower_json or {},
            profile=snapshot.profile_json or {},
            execution_options=execution_options,
        )
    # 数值型电流/波形参数覆写（两种模板形态都要跑）：
    # C# 桌面版对所有模板都用特征表按行覆写电流/波形参数（Update_work_atp3），
    # 与模板形态无关。占位符行由 render_csharp_equality_template 处理；
    # 数值行（如上传模板里烤死的 REIAMP____=-52580.，52.58kA 常量）由本函数处理。
    # 缺此步时雷电流从未写入模型，二分每个探点跑同一电流 → flashover_count 恒定、
    # 二分退化到下界（2026-11-05 35kV shangzi：12 塔 fc 恒=3、耐雷全=0.161kA）。
    rendered_text, _num_override_notes = override_numeric_current_params(
        rendered_text,
        base_tower=snapshot.base_tower_json or {},
        profile=snapshot.profile_json or {},
        execution_options=execution_options,
        include_geometry=_numeric_geometry_override_enabled(),
    )
    if _num_override_notes:
        logger.info(
            "[ATP] 数值参数覆写（%s）：%s",
            snapshot.tower_no,
            "; ".join(_num_override_notes[:6]),
        )
    logger.info(
        "[ATP] 模板渲染完成，输入文件大小=%d 字节，代码版本=%s，几何覆写=%s，覆写项=%d",
        len(rendered_text), ATP_RENDER_CODE_VERSION,
        _numeric_geometry_override_enabled(), len(_num_override_notes),
    )

    # ── 方案 A：任务级私有引擎目录（默认开）──
    # 支持并发：每个任务/快照的 .lib 物化+重生成到独立 D:\ATP\.runs\{job}\{snap}\...，
    # work.atp 的 $INCLUDE 改为指向私有目录 → 跨进程/跨任务不共享 .lib，天然并发安全。
    # 用 ATP_PRIVATE_ENGINE_DIR=0 可退回共享引擎目录（仅诊断回退）。
    _priv_engine = _private_engine_dir(
        job=job, snapshot=snapshot, resolved_job=resolved_job,
    ) if _use_private_engine_dir() else None

    # 改写 $INCLUDE 前缀为私有目录（仅在启用私有时；否则模板原路径/共享引擎目录）
    if _priv_engine is not None:
        rendered_text = _rewrite_includes(
            rendered_text,
            job=job, snapshot=snapshot, resolved_job=resolved_job,
        )

    # ── 按 C# 规则写回 14XXSS 三相电角度（对齐 C# :1906-1916）──
    # LP-296：这是相角的唯一写入来源（后置覆盖），直接读取快照 profile.angle_deg；
    # 参数模板/全局槽位不再写 14XXSS* 相角（模板侧插值已移除/停用）。
    # angle_deg 缺失时照 C# 语义用 0.0（无条件改写；模板已是 −90/−210/−330 时值不变，幂等）。
    # ── 11K0 几何耦合系数槽位（对齐 C# Update_work_atp1 运行期写入）──
    # C# 在调 tpbig 前用 fetch_CouplingCoefficient() 算出逐塔 k0 写回 work.atp；
    # 主链路此前缺失此步 → 模型恒用模板残值（.25），而实际 k0 随塔型几何在
    # 0.1~0.4 间变化，直接放大反击耐雷偏差。模型测试链路早已改写，此处补齐。
    rendered_text, _k0_note = apply_coupling_k0_slot(
        rendered_text,
        base_tower=snapshot.base_tower_json or {},
        profile=snapshot.profile_json or {},
        execution_options=execution_options,
    )
    if _k0_note:
        logger.info("[ATP] 耦合系数槽位（%s）：%s", snapshot.tower_no, _k0_note)

    _angle_raw = (snapshot.profile_json or {}).get("angle_deg")
    if _angle_raw is None:
        _angle_raw = (snapshot.base_tower_json or {}).get("angle_deg")
    _angle_val = _optional_float(_angle_raw) if _angle_raw is not None else None
    rendered_text, _angle_changed = apply_electric_angle_slot(
        rendered_text, _angle_val, asset_code=resolved_job.asset.code,
    )

    # ── $PARAMETER 段规范化（2026-11-06 115/230 实测）──
    # 按与 C# 参数段处理一致的口径。LP 引擎是 2003-09-19 的 tpbig，
    # 不认 ATPDraw 7.2+ 的三样写法：`$$` 行尾注释、整数写法、超过 List31 的中间变量引用。
    # 不规范化时的实测表现（115/230 全部 INSERT 形态资产）：
    #   `Halt in POCKET. JTOKEN overflows limit KONST = 120.`
    #   → work.pl4 0 字节、work.lis 无 `Close switch` 行
    #   → 闪络判据恒为 0 → 二分法一路顶到 2000kA 上限（0 闪络却判"耐雷水平 2000kA"）
    # 老版模型（无中间变量）该函数原样返回，对既有链路零影响。
    from .atp_model_format import normalize_parameter_section as _normalize_params

    # 悬空引用走 C#(mingw tpbig) 同款缺省规则：沿用上一个已解析参数的数值
    # （2026-11-08 实测：220/sihuita M123 的 REHE25~28 沿用 REHG=49.34，C# 照算不误）。
    # 无前值可沿用的仍报错。
    rendered_text, _param_diag = _normalize_params(
        rendered_text, undefined_policy="carry_forward"
    )
    if _param_diag.get("defaulted"):
        _d_preview = "；".join(
            f"{item['name']} ← 缺 {item['ref']}，沿用前值 {item['value']}"
            for item in _param_diag["defaulted"][:6]
        )
        logger.warning(
            "[ATP] $PARAMETER 悬空引用按 C# 缺省规则定值（%s，共 %d 个）：%s",
            snapshot.tower_no, len(_param_diag["defaulted"]), _d_preview,
        )
    if _param_diag.get("unresolved"):
        _preview = "；".join(
            f"{item['name']} ← 缺 {item['ref']}" for item in _param_diag["unresolved"][:6]
        )
        raise RuntimeError(
            f"{snapshot.tower_no} work.atp 的 $PARAMETER 段有 "
            f"{len(_param_diag['unresolved'])} 个参数引用不到定义且无前值可沿用：{_preview}"
        )
    if _param_diag.get("rewritten"):
        logger.info(
            "[ATP] $PARAMETER 规范化（%s）：中间变量 %s → 别名 %s，重写 %s 行",
            snapshot.tower_no, _param_diag.get("intermediates"),
            _param_diag.get("aliases"), _param_diag.get("resolved"),
        )

    # ── dT 自适应（2026-11-04 35kV 实测教训）──
    # 短横臂（0.45~0.8m，行程 1.7~3.2ns）小于模板 dT=5ns 时引擎 KILL=29 拒跑；
    # C# 桌面版靠 NoRelease_work.txt 人工覆写且不校验产物。此处扫描 /BRANCH 段
    # 分布参数支路自动收窄 dT（只收窄不放宽；低于硬下限直接报错，绝不让引擎
    # 静默拒跑后出假结果）。
    # ⚠️ 2026-11-13 复验：本段原先放在 normalize 之前，35kV 模板的 RELE13~16
    # （0.45m）当时仍是悬空引用、长度查不到值 → 该 4 条最短支路被跳过 →
    # t_min 虚高到 12.55ns → dT 不收窄 → 引擎照旧 KILL=29。必须先完成
    # $PARAMETER 规范化，保证长度/波速变量都能解析，t_min 才是真实值。
    from .atp_deltat_adapter import AtpDataError, adapt_deltat as _adapt_deltat

    try:
        _adapted = _adapt_deltat(rendered_text)
    except AtpDataError as exc:
        raise RuntimeError(f"{snapshot.tower_no} 步长自适应失败：{exc}") from exc
    for _note in _adapted.notes:
        logger.info("[ATP] dT 自适应（%s）：%s", snapshot.tower_no, _note)
    if _adapted.changed:
        rendered_text = _adapted.atp_text
        logger.info(
            "[ATP] dT 自适应生效（%s）：%.2g s → %.2g s（最短支路行程 %.2f ns）",
            snapshot.tower_no, _adapted.original_dt, _adapted.new_dt,
            (_adapted.t_min or 0.0) * 1e9,
        )
        execution_options["_dt_adaptation"] = {
            "original_dt": _adapted.original_dt,
            "new_dt": _adapted.new_dt,
            "t_min": _adapted.t_min,
            "branch_count": len(_adapted.lines),
        }

    run_dir = _prepare_run_directory(
        job=job, snapshot=snapshot, resolved_job=resolved_job,
        subdir=str(execution_options.get("_run_subdir") or ""),
    )
    input_path = run_dir / resolved_job.entry_file
    input_path.write_text(rendered_text, encoding="gbk", errors="replace")
    logger.info("[ATP] 输入文件已写入：%s", input_path)
    # 诊断开关（默认关）：ATP_DEBUG_DUMP=1 时把渲染后的 work.atp 与覆写说明落到
    # /tmp/atp-dbg/，用于排查「参数是否真的进了模型」。
    if os.environ.get("ATP_DEBUG_DUMP", "").strip().lower() in ("1", "true", "yes", "on"):
        try:
            dbg = Path("/tmp/atp-dbg")
            dbg.mkdir(parents=True, exist_ok=True)
            (dbg / f"{snapshot.tower_no}.atp").write_text(rendered_text, encoding="gbk", errors="replace")
            (dbg / f"{snapshot.tower_no}.notes.txt").write_text(
                "\n".join(_num_override_notes) or "(no overrides)", encoding="utf-8",
            )
        except Exception:  # noqa: BLE001 - 仅调试用途
            logger.warning("[ATP] 调试 dump 失败", exc_info=True)

    # 物化资产 lib/dat 文件并改写 INCLUDE 路径（tpbig 依赖同目录 lib 文件）
    # ⚠️ 并行二分：物化与几何重生成写同一批引擎目录文件（.dat/.lib），
    # 必须与 regenerate_line_models 共用同一把锁串行化，否则读半截文件（2026-09-14 实测）。
    from .atp_geometry_pipeline import GEOMETRY_LOCK as _geom_lock
    from ..core.db_retry import retry_on_db_error as _retry_on_db_error

    with _geom_lock:
        # LP-253：批量并发下 DB 可能瞬断（server closed / lost synchronization），
        # 物化阶段只做只读查询 + 幂等写文件，整段可安全重试。
        _retry_on_db_error(
            lambda: _materialize_asset_files(
                db=db,
                run_dir=run_dir,
                resolved_job=resolved_job,
                private_engine_dir=_priv_engine,
            ),
            attempts=3,
            base_delay=1.5,
            label=f"物化 ATP 资产 {snapshot.tower_no}",
            on_retry=lambda _exc: db.rollback(),
        )

    env = os.environ.copy()
    env.update(resolved_job.environment)
    # Wine 在容器环境需要 XDG_RUNTIME_DIR，否则 wineserver 启动失败
    env.setdefault("XDG_RUNTIME_DIR", "/tmp/.xdg")

    # ── 按塔几何改写 4 个 .dat 并重生成 .lib（对齐 C#：C# 每塔都执行这两步）──
    # 不做的后果：主仿真 work.atp 引用的仍是资产里那份「别的塔」的静态几何
    # → .lib 线路模型几何错误 → 多相/仿真数值系统性偏差（2026-09-13 查明）。
    # 每塔只需一次（几何与雷电流无关，二分期间复用同一份 .lib）。
    from .atp_geometry_pipeline import GEOMETRY_LOCK, regenerate_line_models

    _segs = _geometry_storage_segments(resolved_job)
    if _segs:
        # 方案 A：私有引擎目录优先（物化/重生成放到任务级私有目录，并发不覆盖共享 .lib）
        if _priv_engine is not None:
            _engine_dir = _priv_engine
        else:
            _engine_dir = Path("/app/data/wine/ATP").joinpath(*_segs)
        _voltage_kv = (snapshot.base_tower_json or {}).get("line_voltage_kv")
        if _voltage_kv is None:
            # 并行绕击线程预先取好的标量，避免在子线程里访问 ORM 关系触发懒加载。
            _voltage_kv = execution_options.get("_line_voltage_kv")
        if _voltage_kv is None and job.line is not None:
            _voltage_kv = job.line.voltage_kv
        _params = compute_csharp_atp_params(
            base_tower=snapshot.base_tower_json or {},
            profile=snapshot.profile_json or {},
            execution_options=execution_options,
        )
        regenerate_line_models(
            engine_dir=_engine_dir,
            tower_kind=str(snapshot.tower_type or ""),
            voltage_kv=_voltage_kv,
            params=_params,
            profile=snapshot.profile_json or {},
            base_tower=snapshot.base_tower_json or {},
            build_command=lambda *, input_path: _build_command(
                adapter=resolved_job.adapter,
                input_path=input_path,
                extra_args=resolved_job.extra_args,
            ),
            env=env,
            timeout_seconds=resolved_job.timeout_seconds,
        )
    else:
        logger.warning(
            "[ATP] 存储路径为空（%s），跳过 .dat 改写与 .lib 重生成，沿用模板几何",
            snapshot.tower_no,
        )

    # ⚠️ 传相对文件名（cwd 已是 run_dir）——2026-09-15 LCC 同款坑，2026-09-17 主仿真补齐：
    # ATP 的 Fortran 代码会把命令行传入的文件名整串小写化后在（大小写敏感的）Linux/Wine 上打开。
    # 绝对路径含大写段时（/app/data/wine/ATP/...、atp-models 目录名若含大写）会被小写成
    # …/atp/… 而打不开 → ATP 报 `File ... cannot be opened / Halt in SYSDEP`（rc=3）。
    # 36 实测：220 鼓型塔任务主仿真绝对路径必失败，同目录相对名 work.atp 秒成功（RC=0）。
    command = _build_command(
        adapter=resolved_job.adapter,
        input_path=input_path if resolved_job.adapter not in ("atp", "wine") else input_path.name,
        extra_args=resolved_job.extra_args,
    )
    logger.info("[ATP] 执行命令：%s，工作目录：%s", " ".join(command), run_dir)
    # 同时输出到 stderr，确保 docker logs 可见
    print(f"[ATP][STDOUT] 执行命令：{' '.join(command)}，工作目录：{run_dir}", file=sys.stdout, flush=True)

    # 持久化修复：Wine 配置初始化 + D: 盘映射 + D:\ATP 双层链接。
    # LP-253：共享链接由 ensure_shared_wine_links 在 fcntl 文件锁内原子维护
    # （只重建缺失/断链项，不动仍有效的链接），并发任务不会互相 unlink 造成断链。
    from .atp_geometry_pipeline import (
        atomic_copy_file,
        atomic_write_bytes,
        ensure_shared_wine_links,
        ensure_symlink,
        is_usable_engine_file,
    )

    wine_prefix = os.environ.get("WINEPREFIX") or str(Path(os.path.expanduser("~")) / ".wine")
    atp_root = Path("/app/data/wine/ATP")
    ensure_shared_wine_links(atp_root=atp_root, wine_prefix=Path(wine_prefix))
    # 兼容模板 INCLUDE 路径：D:\\ATP\\500\\ganzi\\fanji\\M1\\*.lib
    # 以及 D:\\ATP\\35\\ganzi\\raoji1\\M123\\*.lib 等任意电压等级/塔型路径
    # ⚠️ 必须用渲染后的文本（含真实电压/塔型），模板原文里可能是占位符。
    include_dirs: set[str] = set()
    for line in (rendered_text or atp_text or "").splitlines():
        if not line.strip().upper().startswith("$INCLUDE"):
            continue
        raw_path = line.split(",", 1)[1].strip() if "," in line else ""
        raw_path = raw_path.strip().split()[0].strip("$ ") if raw_path else ""
        if raw_path:
            dir_path = str(Path(raw_path).parent)
            include_dirs.add(dir_path)
    for include_dir in include_dirs:
        native_dir = Path(include_dir.replace("D:", "/app/data/wine/ATP").replace("\\", "/"))
        native_dir.mkdir(parents=True, exist_ok=True)
        for lib_name in ("short.lib", "dahao.lib", "long.lib", "xiaohao.lib"):
            target = native_dir / lib_name
            if target.exists():
                continue
            # 优先从同模板目录 symlink（只建缺失/断链项，不 unlink 有效链接）
            for template_dir in atp_root.glob("templates/*"):
                src = template_dir / lib_name
                if src.exists():
                    try:
                        ensure_symlink(target, src.resolve())
                    except (OSError, RuntimeError):
                        pass
                    break
    # 确保运行目录有 startup，ATP 启动必需（原子写，避免半截文件）
    startup_src = atp_root / "startup"
    startup_dst = run_dir / "startup"
    if is_usable_engine_file(startup_src) and not is_usable_engine_file(startup_dst):
        atomic_copy_file(startup_src, startup_dst)

    try:
        # 长耗时引擎调用（单次数分钟、capture_output 期间无输出）→
        # 交给 run_with_heartbeat 周期性打心跳日志，避免前端看起来"日志停了/卡死"。
        # LP-253：wine/atp 适配器子进程统一走全局并发闸门（默认上限 3）。
        from ..core.subprocess_heartbeat import run_with_heartbeat
        from .atp_engine_guard import engine_execution_slot

        with engine_execution_slot(
            label=f"杆塔 {snapshot.tower_no}（{run_dir.name}）tpbig 仿真"
        ):
            result = run_with_heartbeat(
                command,
                cwd=str(run_dir),
                env=env,
                timeout=resolved_job.timeout_seconds,
                label=f"杆塔 {snapshot.tower_no}（{run_dir.name}）tpbig 仿真",
            )
    except subprocess.TimeoutExpired as exc:
        logger.error("[ATP] 执行超时：%s，超时时间=%ds", snapshot.tower_no, resolved_job.timeout_seconds)
        print(f"[ATP][TIMEOUT] 杆塔 {snapshot.tower_no} 超时，超时时间={resolved_job.timeout_seconds}s", file=sys.stdout, flush=True)
        raise RuntimeError(
            f"{snapshot.tower_no} 外部 ATP/Wine 执行超时（{resolved_job.timeout_seconds}s）"
        ) from exc
    except OSError as exc:
        logger.error("[ATP] 启动失败：%s，错误=%s", snapshot.tower_no, exc)
        print(f"[ATP][ERROR] 杆塔 {snapshot.tower_no} 启动失败: {exc}", file=sys.stdout, flush=True)
        raise RuntimeError(f"{snapshot.tower_no} 外部 ATP/Wine 启动失败: {exc}") from exc

    logger.info(
        "[ATP] 执行完成：%s，退出码=%d",
        snapshot.tower_no,
        result.returncode,
    )
    print(f"[ATP] 执行完成：{snapshot.tower_no}，退出码={result.returncode}", file=sys.stdout, flush=True)
    stdout_text = _truncate_output(result.stdout)
    stderr_text = _truncate_output(result.stderr) or ""
    if stdout_text:
        logger.debug("[ATP] 标准输出（%s 前200行）：\n%s", snapshot.tower_no, stdout_text[:2000])
        print(f"[ATP][STDOUT] {snapshot.tower_no}:\n{stdout_text[:500]}", file=sys.stdout, flush=True)
    if stderr_text:
        logger.debug("[ATP] 错误输出（%s 前200行）：\n%s", snapshot.tower_no, stderr_text[:2000])
        print(f"[ATP][STDERR] {snapshot.tower_no}:\n{stderr_text[:500]}", file=sys.stdout, flush=True)

    if result.returncode != 0:
        logger.error("[ATP] 执行失败：%s，退出码=%d，stderr=%s", snapshot.tower_no, result.returncode, stderr_text[:500])
        raise RuntimeError(
            f"{snapshot.tower_no} 外部 ATP/Wine 执行失败，退出码 {result.returncode}"
        )

    if resolved_job.result_file:
        logger.info("[ATP] 开始解析结果：%s，结果文件=%s", snapshot.tower_no, resolved_job.result_file)
    else:
        # 资产目录只有模板（work.atp/lib/dat），无 work.lis/pl4 契约——
        # 属正常情况：运行产物在 run_dir 生成，闪络判据直接用 work.lis 的 Close switch。
        # 明确提示而非显示 None，避免误以为资产配置缺失。
        logger.info("[ATP] 开始解析结果：%s，资产无结果契约，使用 lis 闪络检测", snapshot.tower_no)
    # ATP 模板无结果契约时（result_file=None 且 stdout 为 tpbig 文本日志），
    # 解析会失败；此时降级为 pl4 闪络检测结果，保证二分法可运行。
    try:
        parsed_payload = _read_external_result_payload(
            contract=resolved_job.contract,
            stdout_text=result.stdout,
            run_dir=run_dir,
            result_file=resolved_job.result_file,
        )
    except Exception as exc:
        # 无契约资产必然走到这里（降级是预期路径，非异常）
        logger.debug("[ATP] 结果契约解析降级（%s）：%s", snapshot.tower_no, exc)
        parsed_payload = {}
    # 闪络判据（对齐 C# Check_Lightning_work_lis = 读 work.lis "Close switch" 行数）：
    # tpbig 用 both 参数跑后生成 work.lis，绝缘子闪络时模型闭合开关，
    # lis 逐相输出 `*** Close switch "SWUx" to "XX.." after ... sec.`。
    # 每一行计 1 相闪络。该判据随雷电流单调（实测 guxing-fanji-M1：≤300kA=0、
    # 500kA=2、800kA=4），二分法可据此收敛。
    # ⚠️ 不用 Type-99 "begins operation"（恒=2 不随电流变）也不以 pl4 阈值覆盖——
    # 两者都会把闪络判成恒定值，令二分法空转。
    try:
        lis_detail = _read_lis_flashover_detail(run_dir)
        if lis_detail is not None:
            lis_flash, lis_phases = lis_detail
            # ⚠️ 2026-11-06：lis 存在但仿真根本没跑完（Halt/error stop）时，
            # "无 Close switch" ≠ "无闪络"。115/230 INSERT 资产实测：$PARAMETER 段
            # 未规范化 → `Halt in POCKET. JTOKEN overflows limit KONST = 120`
            # → 每个电流探点都判 0 闪络 → 二分法顶到 2000kA 上限还标记 success。
            # 这种「无计算条件」必须显式失败，绝不让二分法拿假 0 收敛。
            halt_marker = None
            if lis_flash == 0:
                try:
                    _lis_path = run_dir / "work.lis"
                    _lis_txt = _lis_path.read_bytes().decode("gbk", errors="replace") if _lis_path.is_file() else ""
                except Exception:  # noqa: BLE001
                    _lis_txt = ""
                for _m in (
                    "You lose, fella",          # ATP 致命错误总标志（KILL 系列）
                    "KILL = ",                  # 数据卡级致命错误（KILL=12 未定义节点等）
                    "Temporary error stop",
                    "Halt in",
                    "Failure to connect disk file",
                    "cannot be opened",         # $INSERT/$INCLUDE 目标文件缺失
                ):
                    if _m in _lis_txt:
                        halt_marker = _m
                        break
            if halt_marker:
                # 把 KILL 码与出事卡片名带进报错——2026-11-06 实测：115/230 的
                # guxing/jiubei/maotou/shangzi/sihuita 资产 pch 是「占位节点」版本
                # （`-1IN___AOUT__A`），$INSERT 无节点列表 → 线路模型节点不存在 →
                # ATP 读源卡即 `KILL = 12`（bus name unrecognizable）退出。
                # 此时 work.lis 已生成、退出码仍为 0，旧逻辑只看 "Halt in" 漏判，
                # 于是每个探点都判 0 闪络、二分顶到 2000kA 上界还标 success。
                _detail = ""
                _km = re.search(r"KILL\s*=\s*(\d+)", _lis_txt)
                if _km:
                    _detail = f"，KILL={_km.group(1)}"
                _nm = re.search(r"The name read from the data card is\s+\"?([A-Za-z0-9_]+)\"?", _lis_txt)
                if _nm:
                    _detail += f"，未定义节点/卡片={_nm.group(1)}"
                raise _AtpSimulationHalt(
                    f"{snapshot.tower_no} ATP 仿真未真正运行（work.lis 含 `{halt_marker}`{_detail}），"
                    "闪络判据不可用；请检查模型完整性（pch 是否带真实节点名、$PARAMETER 段是否规范化）"
                )
            parsed_payload["flashover_count"] = lis_flash
            if lis_phases:
                # 闪络相名（按 .lis 闭合顺序，如 ["A1","C1","C2",...]）——对齐 C# strXiang
                parsed_payload["flashover_phases"] = lis_phases
            logger.info("[ATP] lis 闪络检测（Close switch）：%s，闪络相数=%d，相=%s",
                        snapshot.tower_no, lis_flash, ",".join(lis_phases) or "-")
    except _AtpSimulationHalt:
        raise
    except Exception as exc:
        logger.warning("[ATP] lis 闪络检测失败（%s）：%s", snapshot.tower_no, exc)
    # 仅当 lis 判据不可用（work.lis 缺失/无 Close switch 信息）时，才回退到
    # ATP 二进制波形（work.pl4）闪络检测（复刻 C# pl4Class.flashNumber()）。
    # 注意：pl4 阈值法对部分模板判恒值，不能覆盖 lis 的 Close switch 权威结果。
    if "flashover_count" not in parsed_payload:
        try:
            flashover_count = _read_pl4_flashover_count(
                run_dir, resolved_job.storage_root_path,
                private_engine_dir=_priv_engine,
            )
            if flashover_count is not None:
                parsed_payload["flashover_count"] = flashover_count
                logger.info("[ATP] pl4 闪络检测（回退）：%s，闪络相数=%d", snapshot.tower_no, flashover_count)
        except Exception as exc:
            logger.warning("[ATP] pl4 闪络检测失败（%s）：%s", snapshot.tower_no, exc)
        if "flashover_count" not in parsed_payload:
            # 引擎"跑完"却拿不到任何闪络判据 = 环境/路径问题（引擎文件缺失、D:\ATP 双层链接缺失、
            # $INCLUDE 打不开…）。2026-09-15 实测教训：36 环境曾在此静默继续——每轮都判
            # "闪络"，二分退化到下界，耐雷水平算成 0.161kA 而任务仍标记 success。
            # 按「不具备计算条件必须抛错」原则：这里直接失败，绝不静默代入默认值。
            produced = sorted(p.name for p in run_dir.glob("work.*")) or ["（无 work.* 文件）"]
            raise RuntimeError(
                f"{snapshot.tower_no} ATP 未产出闪络判据：运行目录 {run_dir} 内既无 work.lis"
                f"（Close switch 行）也无 work.pl4，现有文件={produced}。常见原因：引擎辅助文件缺失、"
                "D:\\ATP 双层链接缺失（/app/data/wine/ATP/ATP 应指向 /app/data/wine/ATP）、"
                "$INCLUDE 的 .lib 打不开。"
            )
    logger.info("[ATP] 结果解析完成：%s，payload_keys=%s", snapshot.tower_no, list(parsed_payload.keys())[:10])
    merged_result = _merge_external_result(
        baseline_result=baseline_result,
        external_payload=parsed_payload,
        resolved_job=resolved_job,
        engine_command=" ".join(command),
        working_dir=str(run_dir),
    )
    # 渲染链路自证：把代码版本、几何覆写开关、渲染指纹、逐塔覆写记录写进结果。
    # 远端 wine worker 若仍在跑旧进程，这里的版本号/指纹会暴露出来。
    execution_info = dict(merged_result.get("external_execution") or {})
    execution_info["render_code_version"] = ATP_RENDER_CODE_VERSION
    execution_info["render_geometry_override"] = bool(_numeric_geometry_override_enabled())
    execution_info["render_override_count"] = len(_num_override_notes)
    execution_info["render_override_notes"] = _num_override_notes[:24]
    execution_info["render_fingerprint"] = _render_fingerprint(rendered_text)
    # ZV 四变量注入快照（逐塔）：注入值 / 生效值 / 是否为默认回退，便于追溯。
    _zv_snapshot = _zv_injection_snapshot(snapshot.profile_json or {})
    execution_info["zv_injection"] = _zv_snapshot
    execution_options["_zv_injection"] = _zv_snapshot
    # 降级可观测：明确记录实际走的是配置路径还是代码路径，以及所有降级原因。
    degradations = collect_degradations()
    execution_info["param_path"] = param_path()
    execution_info["degradations"] = degradations
    if degradations:
        warnings = [str(item).strip() for item in (merged_result.get("result_warnings") or []) if str(item).strip()]
        for reason in degradations:
            text = f"[ATP降级] {reason}"
            if text not in warnings:
                warnings.append(text)
        merged_result["result_warnings"] = warnings
        merged_result["result_trustworthy"] = False
        logger.warning("[ATP] 杆塔 %s 参数/规则降级：%s", snapshot.tower_no, "; ".join(degradations))
    merged_result["external_execution"] = execution_info
    return ExternalTowerExecutionResult(
        result_json=merged_result,
        engine_command=" ".join(command),
        working_dir=str(run_dir),
        stdout_text=stdout_text,
        stderr_text=stderr_text,
    )


def execute_binary_search_external(
    resolved_job: ResolvedExternalWaveformJob,
    *,
    db: Session,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    execution_options: dict[str, Any],
    baseline_result: dict[str, Any],
    payload: dict[str, Any] | None = None,
    target_flashover_phases: int = 1,
    on_step: Callable[[int, int, str], None] | None = None,
) -> ExternalTowerExecutionResult:
    low = _coerce_positive_float(execution_options.get("binary_search_low_ka"), default=0.1)
    high = _coerce_positive_float(execution_options.get("binary_search_high_ka"), default=2000.0)
    tolerance = _coerce_positive_float(execution_options.get("binary_search_tolerance_ka"), default=0.1)
    max_iterations = int(execution_options.get("binary_search_max_iterations") or 20)
    # LP-570 多相二分：C# ThreadCompute5_work_atp 双回循环 level_lightning=1..6，
    # 判据 numLightning >= level_lightning（Check_Lightning_work_lis 返回总闪络相数）。
    # target=1 即原单相档（flashover_count > 0）。
    # 显示倍率对齐 C# BeiShu.txt（ComputeLightningProtection.cs:6685 × mBeiShu_fanji/raoji）。
    # ⚠️ 不能硬编码 0.7：MyConst 默认 mBeiShu_fanji=0.7 会被 BeiShu.txt 覆盖，
    #    500kV fanji 实际为 1.0（仅 35kV guxing 为 0.7）；raoji 500kV 多数塔型为 1.1。
    #    从资产 scene_type 判断反击/绕击，从 asset.tower_type+voltage_level 查倍率表。
    _asset_scene = ""
    try:
        _asset_scene = str(getattr(resolved_job.asset, "scene_type", "") or "").strip().lower()
    except Exception:
        _asset_scene = ""
    _stroke = (execution_options.get("stroke_mode") or "").strip().lower()
    _is_counterstrike = _asset_scene.startswith("fanji") or _stroke in {"反击", "counterstrike"}
    _asset_tower_kind = ""
    _asset_voltage = None
    try:
        _asset_tower_kind = str(getattr(resolved_job.asset, "tower_type", "") or "").strip().lower()
    except Exception:
        _asset_tower_kind = _asset_tower_kind
    try:
        _v = getattr(resolved_job.asset, "voltage_level", None)
        if _v is not None:
            _asset_voltage = int(float(str(_v)))
    except (TypeError, ValueError):
        _asset_voltage = None
    multiplier = csharp_beishu_multiplier(
        tower_kind=_asset_tower_kind,
        voltage_kv=_asset_voltage,
        is_counterstrike=_is_counterstrike,
    )
    if low is None or high is None or tolerance is None or low < 0 or high <= 0 or tolerance <= 0:
        raise RuntimeError("二分迭代参数无效：电流上下限与精度阈值必须为正数")
    if high <= low:
        raise RuntimeError("二分迭代参数无效：上限电流必须大于下限电流")

    search_history: list[dict[str, Any]] = []
    iteration = 0
    final_flashover_count: int | None = None
    final_phases: list[str] = []
    last_probe_phases: list[str] = []
    qualified_count: int | None = None
    final_execution: ExternalTowerExecutionResult | None = None
    # 可信性判定基准：二分只会「下压 high（达标）」或「上抬 low（未达标）」，
    # 循环结束后仍等于初值即说明该侧边界从未被跨越 → 结果贴边、不可信。
    # 2026-11-08 实测：ATP220-sihuita-fanji/raoji1-shuzhi-noM 两个「数值化」测试模型
    # 的 $PARAMETER 被删且闪络通道改成 98XX0245=REOUT，全程 flashover_count=0，
    # 二分从 1000→2000 kA 一路顶格收敛，最终输出 2000×倍率 的假耐雷水平。
    initial_low = low
    initial_high = high

    while (high - low) >= tolerance and iteration < max_iterations:
        iteration += 1
        candidate = (low + high) / 2
        adjusted_execution_options = _with_binary_search_current(execution_options, current_ka=candidate)
        execution = execute_external_waveform_tower_analysis(
            resolved_job,
            db=db,
            job=job,
            snapshot=snapshot,
            execution_options=adjusted_execution_options,
            baseline_result=baseline_result,
        )
        flashover_count = _coerce_flashover_count(execution.result_json)
        search_history.append(
            {
                "iteration": iteration,
                "current_ka": candidate,
                "flashover_count": flashover_count,
                "low": low,
                "high": high,
            }
        )
        # 本探点（无论是否达标）的闪络相序：C# 用的是最后一次 Check_Lightning_work_lis 的结果，
        # 即最后一个探点（不一定是达标点）——多相算法的"按实际闪络数存槽 + 相序纠正"要用它。
        _probe_phases = execution.result_json.get("flashover_phases") if isinstance(execution.result_json, dict) else None
        if _probe_phases:
            last_probe_phases = list(_probe_phases)
        if flashover_count is not None and flashover_count >= target_flashover_phases:
            high = candidate
            # 达标档：记录该电流下的闪络相名（对齐 C# strXiang）
            if _probe_phases:
                final_phases = list(_probe_phases)
            # ⚠️ C# mCount_ShanLuoXiang 只在 valueRet >= level 时更新
            # （ComputeLightningProtection.cs:11946-11962）→ 最后一次「达标探点」的相数，
            # 多相算法用它决定存到哪个槽（不是最后探点的相数！）
            qualified_count = flashover_count
        else:
            low = candidate
        final_flashover_count = flashover_count
        final_execution = execution
        # 塔内子步骤进度：每次 ATP 仿真完成即上报一次（on_step(done, total_estimate, step_label)）
        if on_step is not None:
            try:
                on_step(iteration, max_iterations, f"二分搜索 第 {target_flashover_phases} 相")
            except Exception:
                logger.debug("[ATP] on_step 上报失败 tower=%s", snapshot.tower_no, exc_info=True)

    # C# 桌面版：折半收敛后 current = currentRight（闪络边界高值），
    # showCurrent_kV = |currentRight|/1000 * mBeiShu（ComputeLightningProtection.cs:6685）。
    # 故 withstand = high(对应 currentRight) × multiplier（kA）。⚠️ 勿用 max(min(high*多,high),low)
    # ——low 是未乘倍率的原始下界，会把结果钳回未乘倍率值、抵消 multiplier（实测 P1=269.86×0.7=188.9
    # 却被钳回 269.8）。直接 high*multiplier 即与 C# 一致。
    withstand_ka = round(high * multiplier, 4)
    # ── 可信性判定（2026-11-08）───────────────────────────────────────────────
    # upper_bound_hit：全程没有任何探点达到目标闪络相数 → high 从未被下压，
    #   耐雷水平被搜索上限截断（真实值 ≥ 上限，未知），属不可信结果。
    # lower_bound_hit：全程每个探点都达标 → low 从未上抬，耐雷水平被下界截断。
    upper_bound_hit = iteration > 0 and qualified_count is None
    lower_bound_hit = iteration > 0 and abs(low - initial_low) <= 1e-9
    converged = (high - low) < tolerance
    _stroke_label = "反击" if _is_counterstrike else "绕击"
    result_warnings: list[str] = []
    if upper_bound_hit:
        result_warnings.append(
            f"{_stroke_label}二分全程未达到 {target_flashover_phases} 相闪络"
            f"（探点上限 {initial_high:g} kA 仍未闪络），耐雷水平贴搜索上限 "
            f"{withstand_ka:g} kA，结果为边界截断值，不可信"
        )
    if lower_bound_hit:
        result_warnings.append(
            f"{_stroke_label}二分全程闪络（探点下限 {initial_low:g} kA 即闪络），"
            f"耐雷水平贴搜索下限 {withstand_ka:g} kA，结果为边界截断值，不可信"
        )
    if not converged and not upper_bound_hit and not lower_bound_hit:
        result_warnings.append(
            f"{_stroke_label}二分在 {max_iterations} 次迭代内未收敛"
            f"（剩余区间 {round(high - low, 4):g} kA），精度不足"
        )
    binary_search_payload = {
        "low_ka": low,
        "high_ka": high,
        "tolerance_ka": tolerance,
        "max_iterations": max_iterations,
        "multiplier": multiplier,
        "iteration_count": iteration,
        "search_history": search_history,
        "converged": converged,
        "final_flashover_count": final_flashover_count,
        "target_flashover_phases": target_flashover_phases,
        "final_withstand_ka": withstand_ka,
        # 边界截断诊断（见上：shuzhi-noM 数值化测试模型的假耐雷水平根因）
        "initial_low_ka": initial_low,
        "initial_high_ka": initial_high,
        "upper_bound_hit": upper_bound_hit,
        "lower_bound_hit": lower_bound_hit,
        # 闪络相名（达标档，按闭合顺序取前 target 个）——对齐 C# 单/双/三..相闪络相列
        "flashover_phases": "".join(final_phases[:target_flashover_phases]),
        # 最后一次「达标探点」的完整相序（不截断）与相数：多相算法存槽用
        # （C# mArray_TeZheng1stTo6th / mCount_ShanLuoXiang 语义）
        "flashover_phases_qualified": "".join(final_phases),
        "qualified_flashover_count": qualified_count,
        # 最后一个探点（不论达标）的完整相序 —— 仅供诊断
        "flashover_phases_last": "".join(last_probe_phases),
    }
    merged = dict(final_execution.result_json) if final_execution is not None else dict(baseline_result)
    merged["binary_search"] = binary_search_payload
    merged["counterstrike_withstand_ka"] = withstand_ka
    merged["shielding_withstand_ka"] = withstand_ka
    # 结果可信性：供页面「可信性提示」与报告/导出使用（true 时不出告警）
    # LP-294：保留最后一次探点渲染/参数链路记录的降级告警（不得被二分告警列表覆盖）。
    _exec_warnings = []
    if final_execution is not None and isinstance(final_execution.result_json, dict):
        _exec_warnings = [
            str(item).strip()
            for item in (final_execution.result_json.get("result_warnings") or [])
            if str(item).strip()
        ]
    for _w in _exec_warnings:
        if _w not in result_warnings:
            result_warnings.append(_w)
    merged["result_trustworthy"] = not result_warnings
    merged["result_warnings"] = list(result_warnings)
    # LP-570 反跳率用 ATP 二分耐雷重算：C# 任务2/3（反击耐雷=ATP）的反跳率
    # = fjtzlDanXiang((int)ATP耐雷)，不是规程耐雷。此前 external 路径保留 baseline
    # （规程耐雷 109.45）算的 0.1428，与 C# ATP 基准 0.0906 不符。
    if _is_counterstrike:
        from .fl_analysis_rules import _calculate_counterstrike_trip_rate  # noqa: PLC0415
        from .fl_analysis_rules import _normalize_lightning_inputs  # noqa: PLC0415

        if payload is None:
            payload = {
                "base_tower_json": baseline_result.get("base_tower_json") or {},
                "profile_json": baseline_result.get("profile_json") or {},
            }
        try:
            normalized = _normalize_lightning_inputs(payload)
            if normalized is not None:
                trip_rate = _calculate_counterstrike_trip_rate(normalized, withstand_ka)
                if trip_rate is not None:
                    merged["counterstrike_trip_rate"] = trip_rate
        except Exception:
            pass
    return ExternalTowerExecutionResult(
        result_json=merged,
        engine_command=final_execution.engine_command if final_execution is not None else "",
        working_dir=final_execution.working_dir if final_execution is not None else "",
        stdout_text=final_execution.stdout_text if final_execution is not None else None,
        stderr_text=final_execution.stderr_text if final_execution is not None else None,
    )


def _with_binary_search_current(execution_options: dict[str, Any], *, current_ka: float) -> dict[str, Any]:
    updated = dict(execution_options)
    updated["binary_search_current_ka"] = current_ka
    return updated


def _coerce_flashover_count(result_json: dict[str, Any]) -> int:
    for key in {"flashover_count", "闪络相数"}:
        if key in result_json:
            return _coerce_positive_int(result_json.get(key)) or 0
    flashover_phase = result_json.get("flashover_phase")
    if isinstance(flashover_phase, str) and flashover_phase.strip():
        return max(1, len([item for item in flashover_phase.split(",") if str(item).strip()]))
    return 0


def _coerce_positive_float(value: Any, *, default: float) -> float | None:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


def _build_template_context(
    *,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    execution_options: dict[str, Any],
    baseline_result: dict[str, Any],
) -> dict[str, Any]:
    return {
        "job": {
            "id": job.id,
            "job_name": job.job_name,
            "job_type": job.job_type,
            "external_adapter": job.external_adapter,
        },
        "snapshot": {
            "id": snapshot.id,
            "seq_no": snapshot.seq_no,
            "tower_no": snapshot.tower_no,
            "tower_model": snapshot.tower_model,
            "tower_type": snapshot.tower_type,
            "longitude": snapshot.longitude,
            "latitude": snapshot.latitude,
            "altitude_m": snapshot.altitude_m,
            "terrain": snapshot.terrain,
        },
        "base_tower": snapshot.base_tower_json or {},
        "profile": snapshot.profile_json or {},
        "execution_options": execution_options,
        "workflow": baseline_result.get("workflow") or {},
        "baseline_result": baseline_result,
    }


# ⚠️ 2026-11-08：_INCLUDE_PATH_RE 已废弃不再使用——它硬要求 `D:\ATP\` 前缀，
# 对 115/230 升压模型的原始 C# 路径（C:\ATP60work\batch\...）不匹配，导致
# INCLUDE 改写失效（详见 _rewrite_includes 内注释）。$INCLUDE 现按文件名重构。
_INCLUDE_PATH_RE = re.compile(r"D:\\ATP\\[^,]+?\\?([A-Za-z0-9_]+\.(?:lib|pch))")


def _use_private_engine_dir() -> bool:
    """是否启用「任务级私有引擎目录」（方案 A：支持并发，跨进程不覆盖共享 .lib）。

    默认开启：每个任务/快照的 .lib 物化+重生成到独立短目录（D:\\ATP\\.runs\\{snap短}{scene短}\\），
    work.atp 的 $INCLUDE 改为指向私有目录 → 天然并发安全。
    用环境变量 ATP_PRIVATE_ENGINE_DIR=0 可临时关闭（退回共享引擎目录，仅用于诊断回退）。
    """
    val = os.environ.get("ATP_PRIVATE_ENGINE_DIR", "1").strip().lower()
    return val not in ("0", "false", "no", "")


def _scene_short_code(resolved_job: ResolvedExternalWaveformJob) -> str:
    """从 storage_root 提取场景短码，用于私有引擎目录短命名。

    storage_root 形如 /atp-assets/500/guxing/fanji/noM，scene 段在倒数第二段。
    返回短唯一码：fanji→f、raoji1→r1、raoji2→r2、raoji3→r3；未知→x{idx}。
    ⚠️ ATP $INCLUDE 卡片是 80 列固定宽，私有路径必须足够短（共享式 dahao.lib 起始列
    39、整行 75 列可运行；加前缀后超过 80 列会 KILL=79、last card in error——
    2026-09-15 真机实测，完整 job_id+snapshot_id 前缀把行拉到 147 列即崩）。
    """
    segs = [seg for seg in (resolved_job.storage_root_path or "").strip("/").split("/") if seg]
    if segs and segs[0] == "atp-assets":
        segs = segs[1:]
    # scene 段 = 电压/塔型/场景/组合 中的第 3 段（电压,塔型,场景,组合）
    if len(segs) >= 3:
        scene = segs[2].lower()
    else:
        scene = ""
    mapping = {
        "fanji": "f", "raoji1": "r1", "raoji2": "r2", "raoji3": "r3",
        "fanji1": "f", "fanji2": "f2", "fanji3": "f3",
    }
    if scene in mapping:
        return mapping[scene]
    return "x"  # 未知场景兜底（单任务内唯一即可）


def _private_engine_dir_name(
    *,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    resolved_job: ResolvedExternalWaveformJob,
) -> str:
    """生成任务级私有引擎目录名（≤10 字符，满足 $INCLUDE 卡 80 列硬限制）。

    LP-253：原命名仅用 ``snapshot.id[:8]`` + 场景短码，不含 job.id —— 同一用例
    的普通/同跳任务、失败重跑任务若共享 snapshot 就会命中同一 ``.runs`` 目录，
    并发时互相覆盖 ``.lib/.dat/.pch/work.atp``。现改用
    ``sha1(job.id:snapshot.id)[:8] + 场景短码``：任务级唯一（不同 job 必不同）、
    同任务不同塔也不同，且总长度与旧命名一致（8~10 字符），不增加 INCLUDE 列宽。
    """
    seed = f"{job.id or ''}:{snapshot.id or ''}".encode("utf-8", errors="replace")
    short = hashlib.sha1(seed).hexdigest()[:8]
    return short + _scene_short_code(resolved_job)


def _private_engine_dir(
    *,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    resolved_job: ResolvedExternalWaveformJob,
) -> Path:
    """计算任务级私有引擎目录：D:\\ATP\\.runs\\{任务短哈希+场景短码}\\。

    短命名（见 _private_engine_dir_name / _scene_short_code）保证 $INCLUDE 卡
    ≤80 列（ATP 硬限制）。.lib/.dat/.pch 平铺该目录；不同任务、不同塔或不同
    场景 → 目录不同 → 完全不共享（并发安全）。单任务多塔/多场景天然隔离。
    """
    atp_root = Path("/app/data/wine/ATP")
    name = _private_engine_dir_name(job=job, snapshot=snapshot, resolved_job=resolved_job)
    return atp_root / ".runs" / name


def _split_atp_trailing_note(field: str) -> tuple[str, str]:
    """拆出 ATP 卡片的行尾 `$$` 注释（ATPDraw 7.2+ 语法）。

    ⚠️ 2026-11-08 修复（115/230 guxing、maotou 共 31 个资产全塔失败根因）：
    这批模型的 `$INCLUDE` 卡**不带节点参数**，只有行尾注释：
        `$INCLUDE, C:\\ATP60work\\batch\\110_guxing_fanji\\dahao.lib $$`
    旧实现把整个字段当路径取 basename，得到 `dahao.lib $$`，
    `endswith(".lib")` 判假 → 不重写 → 引擎去读 `D:\\ATP\\115\\guxing\\...`（Wine 下
    不存在）→ ATP 读 504 卡后 rc=0 空转退出，无 work.lis/work.pl4。

    返回 (字段值, 注释含前导空格)；无注释时注释为空串。
    """
    idx = field.find("$$")
    if idx < 0:
        return field.strip(), ""
    return field[:idx].strip(), " " + field[idx:].strip()


def _rewrite_includes(
    rendered_text: str,
    *,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    resolved_job: ResolvedExternalWaveformJob,
) -> str:
    """把 work.atp 的 $INCLUDE 绝对路径前缀从共享引擎目录改为任务私有目录。

    模板 INCLUDE 形如：$INCLUDE, D:\\ATP\\500\\guxing\\fanji\\noM\\dahao.lib, LINE1A,...
    目标：       $INCLUDE, D:\\ATP\\.runs\\{snap短}{scene短}\\dahao.lib, LINE1A,...
    ⚠️ 短命名（见 _private_engine_dir）：保持 ≤80 列（ATP 卡片硬限制，超列会
    KILL=79、last card in error —— 2026-09-15 真机实测）。
    只改第一个 D:\\ATP\\ 前缀；其余（文件名、父节点名、参数）原样保留。
    """
    if not (resolved_job.storage_root_path or "").strip():
        return rendered_text
    priv_win = (
        "D:\\ATP\\.runs\\"
        + _private_engine_dir_name(job=job, snapshot=snapshot, resolved_job=resolved_job)
        + "\\"
    )
    out_lines = []
    # ⚠️ 2026-09-20 修复（对拍 C# 发现）：原实现用 `splitlines()` + `"\n".join()`，
    # 会把 CRLF **折成 LF**。C# 的 work.atp 是 CRLF（实测 384 个 CR），
    # 而 ATP 是**固定列格式**读取，行尾虽不改列位，但为与 C# 产物逐字节一致、
    # 并排除"行尾差异是否影响解析"的干扰，这里改为保留原行尾。
    # 实测证据：LP 渲染产物 CR=0 / C# CR=384，改用 keepends 后一致。
    for raw_line in rendered_text.splitlines(keepends=True):
        line = raw_line.rstrip("\r\n")
        ending = raw_line[len(line):]
        # ⚠️ 2026-09-29 修复（无避雷线变体 ganzino/guxingno/... 全失败根因）：
        # 这些资产的 work.atp 用 `$INSERT, D:\ATP\...\short1.pch` 引用几何，
        # 而旧实现只重写 `$INCLUDE ... .lib` → $INSERT 保持 C# Windows 本地路径，
        # ATP 在 Wine 下打不开 → `Failure to connect disk file in CIMAGE. Halt.`
        # → time-step loop = 0 → simulate 判 work.pl4 0 字节失败。
        # 这里与 $INCLUDE 同口径重写 $INSERT 的 D:\ATP\ 前缀（文件名原样保留）。
        if line.strip().upper().startswith("$INSERT") and ".pch" in line.lower():
            # ⚠️ 2026-11-02：不再用 _INCLUDE_PATH_RE（它硬要求 `D:\ATP\` 前缀）。
            # 7.2+ 的 pch 落在 ATPDraw.ini 的 `[Directories] ATP=` 目录，实测有
            # `C:\ATP\work\results\` 与 `D:\ATP\work\results\` 两种盘符写法；
            # 原正则对 C 盘不匹配 → 不重写 → 引擎去读共享目录里**别的工程**的 pch
            # （204 个工程共用同 8 个文件名，最后写入者赢）→ 仿真照跑但几何是错的。
            # $INSERT 只有一个路径参数，直接按文件名重构最稳。
            head, sep, rest = line.partition(",")
            value, note = _split_atp_trailing_note(rest)
            name = value.replace("/", "\\").rsplit("\\", 1)[-1].strip()
            if sep and name.lower().endswith(".pch"):
                out_lines.append(f"{head},{priv_win}{name}{note}" + ending)
            else:
                out_lines.append(line + ending)
        elif line.strip().upper().startswith("$INCLUDE") and ".lib" in line:
            # ⚠️ 2026-11-08 修复（115/230 升压模型 24 任务全失败根因）：原
            # _INCLUDE_PATH_RE 硬要求 `D:\ATP\` 前缀，而 115/230 资产的 INCLUDE
            # 仍是原始 C# 机器路径 `C:\ATP60work\batch\110_ganzi_fanji\short.lib`
            # （升压自 110/220 工程、从未归一）→ 不匹配 → INCLUDE 保持 C: 路径
            # → Wine 下打不开 lib → ATP 读 ~359 卡后空转退出（rc=0）且无
            # work.lis/work.pl4。与上方 $INSERT 同口径：按「最后一个 \ 之后的
            # 文件名」重构路径指向私有目录，节点名等参数原样保留；对
            # D:\ATP\、C:\ATP60work\、C:\ATP\ 等任意盘符前缀幂等。
            head, sep, rest = line.partition(",")
            if sep:
                first, sep2, tail = rest.partition(",")
                value, note = _split_atp_trailing_note(first)
                name = value.replace("/", "\\").rsplit("\\", 1)[-1].strip()
                if name.lower().endswith(".lib"):
                    new_line = f"{head},{priv_win}{name}{note}"
                    if sep2:
                        new_line += f",{tail}"
                    out_lines.append(new_line + ending)
                else:
                    out_lines.append(line + ending)
            else:
                out_lines.append(line + ending)
        else:
            out_lines.append(raw_line)
    return "".join(out_lines)


def _normalize_atp_text_bytes(content: bytes) -> bytes:
    """把 ATP 文本文件（.atp/.dat/.pch/.lib 等）的行尾归一为 LF。

    wine 下 gfortran 顺序读吃到行尾 \\r 会报 `fmt: read unexpected character`
    （Windows 原生 runtime 会自动剥 \\r，所以本地复现不了）。资产/模板里 CRLF、
    LF 混杂，落盘到 wine 引擎目录前统一归一。含 NUL 的按二进制处理不动。
    """
    if b"\x00" in content:
        return content
    if b"\r" not in content:
        return content
    return content.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _prepare_run_directory(
    *,
    job: FlAnalysisJob,
    snapshot: FlAnalysisTowerSnapshot,
    resolved_job: ResolvedExternalWaveformJob,
    subdir: str = "",
) -> Path:
    base_dir = _resolve_engine_workdir() / "fl-analysis" / job.id / snapshot.id
    if subdir:
        base_dir = base_dir / subdir
    base_dir.mkdir(parents=True, exist_ok=True)
    return base_dir


def _read_asset_file_with_retry(driver: Any, path: str, label: str, *, attempts: int = 4) -> bytes:
    """读取资产文件，对 S3 节流/超时等瞬态错误做指数退避重试（LP-261）。

    33.2 批量补跑时 7 个 worker 同时反复物化同一批资产，MinIO 返回
    SlowDownRead / Read timeout；原实现只记 warning 就继续，导致引擎缺 .dat/.lib
    后报「未找到 .dat」「无 work.lis」，或读到半套资产。这里重试失败后抛出，
    让任务明确失败并可由重跑恢复。
    """
    delay = 0.5
    last_exc: Exception | None = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            result = driver.read_file(path)
            return result.content if hasattr(result, "content") else result
        except Exception as exc:  # noqa: BLE001 —— 存储驱动错误统一重试
            last_exc = exc
            if attempt >= attempts:
                break
            logger.warning(
                "[ATP] 物化读取 %s 失败（%d/%d），%.1fs 后重试：%s",
                label, attempt, attempts, delay, str(exc)[:200],
            )
            time.sleep(delay)
            delay *= 2
    assert last_exc is not None
    raise last_exc


def _materialize_asset_files(
    *,
    db: Session,
    run_dir: Path,
    resolved_job: ResolvedExternalWaveformJob,
    private_engine_dir: Path | None = None,
) -> None:
    """把资产目录的全部文件从存储物化到 Wine D 盘引擎目录。

    tpbig 通过 $INCLUDE 引用 D:\\ATP\\500\\ganzi\\fanji\\M1\\short.lib 等绝对路径
    （经 Wine D: 盘映射到 /app/data/wine/ATP）。因此资产文件必须落在
    /app/data/wine/ATP/<storage_root相对路径>，而非运行目录。
    渲染后的 work.atp 已写入 run_dir，这里把它复制到引擎目录覆盖模板占位符版。

    private_engine_dir 非空时（方案 A 启用）物化到任务级私有目录（D:\\ATP\\.runs\\{job}\\{snap}\\...），
    不同任务不共享 .lib → 支持并发不覆盖。
    """
    from .atp_asset_service import _resolve_mount, _build_driver_or_400
    from .atp_geometry_pipeline import (
        atomic_copy_file,
        atomic_write_bytes,
        is_usable_engine_file,
        write_if_changed,
    )

    atp_root = Path("/app/data/wine/ATP")
    rendered_atp = run_dir / resolved_job.entry_file

    def _copy_rendered_entry_and_startup(target_engine_dir: Path) -> None:
        # 渲染后的 work.atp 复制到引擎目录（覆盖模板占位符版）
        if rendered_atp.is_file():
            write_if_changed(
                target_engine_dir / resolved_job.entry_file,
                _normalize_atp_text_bytes(rendered_atp.read_bytes()),
            )
        # startup 是 tpbig 运行必需（缺少时报 "Attempt to connect disk file startup has failed"）
        startup_src = atp_root / "startup"
        startup_dst = target_engine_dir / "startup"
        if is_usable_engine_file(startup_src) and not is_usable_engine_file(startup_dst):
            atomic_copy_file(startup_src, startup_dst)

    # LP-261：任务级私有引擎目录在任务期间资产不变。首次物化成功后落 marker，
    # 后续二分迭代/绕击阶段直接复用本地文件（连 list 都不发），避免批量补跑时
    # 反复读 S3 触发 MinIO SlowDownRead 以及每次 10s+ 的枚举/fsync 开销。
    if private_engine_dir is not None and (private_engine_dir / ".assets_materialized").is_file():
        _copy_rendered_entry_and_startup(private_engine_dir)
        return

    storage_root = resolved_job.storage_root_path or ""
    if not storage_root:
        return
    mount = _resolve_mount(db, resolved_job.storage_mount_code or "main")
    driver = _build_driver_or_400(mount)
    try:
        tree = _walk_storage_tree(driver, storage_root)
    except Exception:
        logger.warning("[ATP] 资产文件物化失败：无法枚举 %s", storage_root, exc_info=True)
        return

    # D 盘引擎目录：/app/data/wine/ATP + storage_root 相对段（默认共享）或私有目录（方案 A）
    if private_engine_dir is not None:
        engine_dir = private_engine_dir
    else:
        rel_segments = [seg for seg in storage_root.strip("/").split("/") if seg]
        # storage_root 形如 /atp-assets/500/ganzi/fanji/M1 → 取 atp-assets 之后的段
        if rel_segments and rel_segments[0] == "atp-assets":
            rel_segments = rel_segments[1:]
        engine_dir = atp_root.joinpath(*rel_segments) if rel_segments else atp_root
    engine_dir.mkdir(parents=True, exist_ok=True)
    marker = engine_dir / ".assets_materialized"

    # 2026-11-08：判定本次任务的几何引用形态。旧版（$INCLUDE .lib）的 .pch 是派生件，
    # 物化进来只会变成「上一轮的旧件」，LCC 一旦失败就会被 ATP 当成新结果（旧几何）。
    # 新版（$INSERT）模型的几何只存在于 pch 里，必须照常物化。
    entry_is_insert = False
    _rendered_entry = rendered_atp
    if _rendered_entry.is_file():
        try:
            entry_is_insert = "$INSERT" in _rendered_entry.read_bytes().decode("gbk", errors="replace").upper()
        except OSError:
            entry_is_insert = False

    for item in tree.files:
        rel = item.path
        rel_path = rel[len(storage_root):].lstrip("/")
        if not rel_path or "\\" in rel_path:
            continue
        if rel_path.lower().endswith(".pch") and not entry_is_insert:
            logger.info("[ATP] 旧版形态跳过物化派生件 %s（由 .dat 经 LCC 重算）", rel_path)
            continue
        target = engine_dir / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            content = _read_asset_file_with_retry(driver, item.path, rel_path)
            atomic_write_bytes(target, _normalize_atp_text_bytes(content))
        except Exception as exc:
            raise RuntimeError(f"[ATP] 物化资产文件失败 {rel_path}：{exc}") from exc

    _copy_rendered_entry_and_startup(engine_dir)
    if private_engine_dir is not None:
        atomic_write_bytes(marker, b"1")
    logger.info("[ATP] 资产文件已物化到引擎目录 %s，work.atp 渲染版已覆盖", engine_dir)


def _build_command(*, adapter: str, input_path: Path, extra_args: list[str]) -> list[str]:
    if adapter in ("wine", "atp"):
        wine_binary, engine_path, error = _resolve_wine_engine_executable()
        if error or not wine_binary or not engine_path:
            raise RuntimeError(error or "Wine ATP engine unavailable")
        # C# 桌面版调用参数：tpbig both <path> s -r —— both 模式先生成稳态再时域，
        # 同时输出 work.lis（闪络判据 Type-99 动作需要）与 work.pl4。
        # extra_args 若已含 both 则不重复追加。
        if "both" not in (str(a).strip() for a in extra_args):
            return [wine_binary, engine_path, "both", str(input_path), "s", "-r", *extra_args]
        return [wine_binary, engine_path, str(input_path), *extra_args]

    engine_path, error = _resolve_native_engine_executable()
    if error or not engine_path:
        raise RuntimeError(error or "Native ATP engine unavailable")
    return [engine_path, str(input_path), *extra_args]


def _render_placeholder(
    expression: str,
    *,
    context: dict[str, Any],
    parameter_bindings: dict[str, Any],
) -> str:
    if expression in parameter_bindings:
        return _render_bound_placeholder(parameter_bindings[expression], context=context, name=expression)

    path, spec, width, default, required = _parse_inline_expression(expression)
    value = _read_path(context, path)
    return _stringify_value(
        value,
        format_spec=spec,
        width=width,
        default=default,
        required=required,
        name=expression,
    )


def _render_bound_placeholder(binding: Any, *, context: dict[str, Any], name: str) -> str:
    if isinstance(binding, str):
        path, spec, width, default, required = _parse_inline_expression(binding)
        value = _read_path(context, path)
        return _stringify_value(
            value,
            format_spec=spec,
            width=width,
            default=default,
            required=required,
            name=name,
        )

    mapping = _read_object(binding)
    path = str(mapping.get("path") or mapping.get("source") or "").strip()
    if not path:
        raise RuntimeError(f"ATP 模板绑定缺少 path/source: {name}")
    value = _read_path(context, path)
    return _stringify_value(
        value,
        format_spec=str(mapping.get("format") or "").strip() or None,
        width=_coerce_positive_int(mapping.get("width")),
        default=mapping.get("default"),
        required=bool(mapping.get("required", "default" not in mapping)),
        name=name,
    )


def _parse_inline_expression(expression: str) -> tuple[str, str | None, int | None, Any, bool]:
    parts = [part.strip() for part in expression.split("|")]
    path = parts[0]
    spec = parts[1] if len(parts) > 1 and parts[1] else None
    width = _coerce_positive_int(parts[2]) if len(parts) > 2 and parts[2] else None
    if len(parts) > 3:
        return path, spec, width, parts[3], False
    return path, spec, width, None, True


def _stringify_value(
    value: Any,
    *,
    format_spec: str | None,
    width: int | None,
    default: Any,
    required: bool,
    name: str,
) -> str:
    if value is None:
        if required:
            raise RuntimeError(f"ATP 模板占位符缺少取值: {name}")
        text = "" if default is None else str(default)
        return text.rjust(width) if width else text

    text: str
    if format_spec:
        text = _format_value(value, format_spec)
    elif isinstance(value, bool):
        text = "1" if value else "0"
    else:
        text = str(value)
    return text.rjust(width) if width else text


def _format_value(value: Any, format_spec: str) -> str:
    numeric_value = float(value)
    normalized_spec = format_spec.strip()
    if normalized_spec.startswith("F"):
        precision = abs(int(normalized_spec[1:] or "0"))
        text = f"{numeric_value:.{precision}f}"
        if precision > 0:
            text = text.rstrip("0").rstrip(".")
        elif "." not in text:
            text = f"{text}."
        return text
    if normalized_spec.startswith("E"):
        precision = abs(int(normalized_spec[1:] or "0"))
        return f"{numeric_value:.{precision}E}"
    return format(value, normalized_spec)


def _read_lis_flashover(run_dir: Path) -> int | None:
    """从 work.lis 解析闪络相数（对齐 C# Check_Lightning_work_lis）。"""
    detail = _read_lis_flashover_detail(run_dir)
    return None if detail is None else detail[0]


# C# .atp 中绝缘子闪络开关 SWU1~SWU6 ↔ 相名 的映射（双回 6 相）。
# ★2026-09-15 改为 C# 权威源码表：ComputeLightningProtection.cs::MyXiangXu_from_TeZheng()
#   case "SWU1": "A1"; "SWU2": "B1"; "SWU3": "C1"; "SWU4": "A2"; "SWU5": "B2"; "SWU6": "C2";
# 旧表（SWU1→A1, SWU2→A2, SWU3→B2, SWU4→C1, SWU5→C2, SWU6→B1）是当年从 work.lis 闭合顺序
# **反推**出来的，与 C# 源码不符：用真实 .lis 闭合顺序离线映射，旧表只能命中 C# 期望的
# 2/2/0 个档位（塔42/61/98），权威表命中 6/5/4 个档位。
_SWU_PHASE_MAP: dict[str, str] = {
    "SWU1": "A1", "SWU2": "B1", "SWU3": "C1",
    "SWU4": "A2", "SWU5": "B2", "SWU6": "C2",
}


def _read_lis_flashover_detail(run_dir: Path) -> tuple[int, list[str]] | None:
    """从 work.lis（tpbig both 模式日志）解析闪络相数。

    判据对齐 C# Check_Lightning_work_lis（ComputeLightningProtection.cs:11880）：
    绝缘子闪络时模型闭合开关，tpbig 在 lis 中逐相输出行为：
        *** Close switch  "SWU2  "  to  "XX0078"  after  1.71000000E-06  sec.
    每出现一行 `Close switch "X" to "Y"` 计 1 相闪络（valueRet++）。
    C# 用该 counts 作为折半法二分判据：numLightning >= level_lightning 视为闪络。

    ⚠️ 历史误判：曾用 "Type-99 v-i ... begins operation"（非线性电阻进入
    非线性段）作为判据——实测该标记在任何电流下都恒定出现（=2），不随雷电流
    变化，二分法会判定"恒有闪络"而无法收敛。正确判据是 "Close switch"，实测
    （500kV-guxing-fanji-M1 模板）随电流单调：50~300kA=0、500kA=2、800kA=4。

    返回闪络相数（0=无闪络）；文件缺失返回 None。
    """
    lis_path = run_dir / "work.lis"
    if not lis_path.is_file():
        return None
    try:
        raw = lis_path.read_bytes()
        text = raw.decode("gbk", errors="replace")
    except Exception:
        return None
    if not text.strip():
        return None
    # ===== 严格移植 C# Check_Lightning_work_lis（ComputeLightningProtection.cs:11880）=====
    # C# 语义：
    #   ① 行含 "Close" 且 IndexOf("Close") > 0；
    #   ② 去掉 \r\n空格\t 后，取第 1、2 个引号之间的开关名；
    #   ③ 若本行凑不出 2 个引号，则把后续行拼接进来直到凑出（或到文件尾补 ""）；
    #   ④ 开关名非空才计数（valueRet++），并记录相名 strXiang[valueRet]；
    #   ⑤ 引号缺失时 C# 会抛异常 → valueRet=-1（解析失败）。
    count = 0
    phases: list[str] = []
    lines = text.splitlines()
    idx = 0
    total = len(lines)
    while idx < total:
        line = lines[idx].strip()
        idx += 1
        if not line:
            continue
        # ① 与 C# 完全一致：text.IndexOf("Close") > 0
        if "Close" not in line or line.index("Close") <= 0:
            continue
        detail = line.replace("\r", "").replace("\n", "").replace(" ", "").replace("\t", "")
        first_quote = detail.find('"')
        has2 = first_quote > 0 and detail.rfind('"') > first_quote
        # ③ 跨行续接
        while not has2 and idx < total:
            nxt = lines[idx].strip()
            idx += 1
            if not nxt:
                continue
            detail += nxt.replace("\r", "").replace("\n", "").replace(" ", "").replace("\t", "")
            first_quote = detail.find('"')
            has2 = first_quote > 0 and detail.rfind('"') > first_quote
        if not has2 and idx >= total:
            detail += '""'
        first_quote = detail.find('"')
        if first_quote < 0:
            logger.warning("[ATP] work.lis 出现无引号的 Close 行（对齐 C# = 解析失败）")
            return -1, []
        rest = detail[first_quote + 1:]
        second_quote = rest.find('"')
        if second_quote < 0:
            logger.warning("[ATP] work.lis Close 行引号不成对（对齐 C# = 解析失败）")
            return -1, []
        switch_name = rest[:second_quote].strip()
        # ④ 仅当开关名非空才计数
        if switch_name:
            count += 1
            phases.append(_SWU_PHASE_MAP.get(switch_name.strip().upper(), switch_name.strip()))
    return count, phases


def _read_pl4_flashover_count(
    run_dir: Path,
    storage_root: str | None = None,
    private_engine_dir: Path | None = None,
) -> int | None:
    """从 work.pl4（ATP 二进制波形）解析闪络相数，复刻 C# pl4Class。

    头部布局（getNs）：偏移 19 起 7 个 uint32 LE：
      N_node, N_vol*2, N_all*2, N_tacs, N_zero, N_begin, N_end
    N_N = (N_end - N_begin) / ((N_all+1)*4)
    闪络检测（flashNumber）：从最后 3 个通道（N_all-1 .. N_all-3）反向找，
    每个通道遍历所有采样点，采样值（float32 LE）> 阈值 10.0 即该相闪络。
    返回闪络相数（0-3）；文件缺失/格式异常返回 None。
    """
    # tpbig 把 pl4 写到 INCLUDE 所在目录（引擎目录/私有目录）而非运行目录：
    #  共享： /app/data/wine/ATP/<电压>/<塔型>/<场景>/<组合>/work.pl4
    #  私有(方案A)：/app/data/wine/ATP/.runs/{job}/{snap}/<电压>/<塔型>/<场景>/<组合>/work.pl4
    candidates = [run_dir / "work.pl4"]
    if private_engine_dir is not None:
        candidates.append(private_engine_dir / "work.pl4")
    if storage_root:
        rel_segments = [seg for seg in storage_root.strip("/").split("/") if seg]
        if rel_segments and rel_segments[0] == "atp-assets":
            rel_segments = rel_segments[1:]
        if rel_segments:
            candidates.append(Path("/app/data/wine/ATP").joinpath(*rel_segments) / "work.pl4")
    pl4_path = None
    for cand in candidates:
        if cand.is_file() and cand.stat().st_size > 60:
            pl4_path = cand
            break
    if pl4_path is None:
        return None
    data = pl4_path.read_bytes()
    if len(data) < 19 + 28:
        return None
    def u32(offset: int) -> int:
        return int.from_bytes(data[offset:offset + 4], "little", signed=False)

    N_node = u32(19)
    N_vol = u32(19 + 4) // 2
    N_all = u32(19 + 8) // 2
    N_begin = u32(19 + 20)
    N_end = u32(19 + 24)
    if N_node > 300 or N_all < 1:
        return None
    step_bytes = (N_all + 1) * 4
    if step_bytes <= 0:
        return None
    N_N = (N_end - N_begin) // step_bytes
    if N_N <= 0:
        return None

    threshold = 10.0
    flash_count = 0
    # 最后 3 个通道（跳过时间列 + 最后 3 个通道）
    for channel in range(N_all - 1, max(N_all - 4, -1), -1):
        flashed = False
        for i in range(N_N):
            offset = N_begin - 1 + step_bytes * i + (channel + 1) * 4
            if offset + 4 > len(data):
                break
            sample = struct.unpack("<f", data[offset:offset + 4])[0]
            if sample > threshold:
                flashed = True
                break
        if flashed:
            flash_count += 1
    return flash_count


def _read_external_result_payload(
    *,
    contract: dict[str, Any],
    stdout_text: str,
    run_dir: Path,
    result_file: str | None = None,
) -> dict[str, Any]:
    resolved_result_file = result_file or str(contract.get("result_file") or "").strip() or None
    source_text: str
    if resolved_result_file:
        result_path = (run_dir / resolved_result_file).resolve(strict=False)
        if not result_path.is_relative_to(run_dir.resolve(strict=False)):
            raise RuntimeError(f"外部结果文件越界: {resolved_result_file}")
        if result_path.exists():
            source_text = result_path.read_text(encoding="utf-8", errors="replace")
        else:
            # 结果文件未生成，回退到 stdout（某些 ATP 模板输出到 stdout 而非文件）
            source_text = stdout_text or ""
            if not source_text:
                raise RuntimeError(f"外部 ATP/Wine 未生成结果文件且无 stdout: {resolved_result_file}")
    else:
        source_text = stdout_text

    payload = _parse_external_payload(source_text, contract)
    pointer = str(contract.get("result_json_pointer") or "").strip()
    if pointer:
        pointed = _read_path({"payload": payload}, f"payload.{pointer}")
        if not isinstance(pointed, dict):
            raise RuntimeError(f"外部结果指针无效: {pointer}")
        payload = pointed
    if not isinstance(payload, dict):
        raise RuntimeError("外部 ATP/Wine 结果不是 JSON 对象")
    return _normalize_external_result_payload(payload, _read_object(contract.get("result_key_map")))


def _parse_external_payload(source_text: str, contract: dict[str, Any]) -> dict[str, Any]:
    labels = [str(item).strip() for item in list(contract.get("result_labels") or []) if str(item).strip()]
    if labels:
        values = [item.strip() for item in re.split(r"[|\r\n]+", source_text) if item.strip()]
        return {
            label: _coerce_scalar(values[index]) if index < len(values) else None
            for index, label in enumerate(labels)
        }

    result_format = str(contract.get("result_format") or "").strip().lower()
    if result_format in {"key_value", "kv", "text"}:
        return _parse_key_value_text(source_text)

    markers = contract.get("stdout_json_markers")
    if isinstance(markers, list) and len(markers) == 2:
        candidate = _extract_marked_json(source_text, str(markers[0]), str(markers[1]))
        if candidate is not None:
            return json.loads(candidate)

    candidate = source_text.strip()
    if candidate.startswith("{") and candidate.endswith("}"):
        return json.loads(candidate)

    marked_json = _extract_marked_json(source_text, *DEFAULT_JSON_MARKERS)
    if marked_json is not None:
        return json.loads(marked_json)

    raise RuntimeError("外部 ATP/Wine 结果无法解析为 JSON")


def _parse_key_value_text(source_text: str) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for line in source_text.splitlines():
        text = line.strip()
        if not text:
            continue
        if "=" in text:
            key, value = text.split("=", 1)
        elif ":" in text:
            key, value = text.split(":", 1)
        else:
            continue
        result[key.strip()] = _coerce_scalar(value.strip())
    return result


def _extract_marked_json(source_text: str, start_marker: str, end_marker: str) -> str | None:
    start_index = source_text.find(start_marker)
    if start_index < 0:
        return None
    start_index += len(start_marker)
    end_index = source_text.find(end_marker, start_index)
    if end_index < 0:
        return None
    return source_text[start_index:end_index].strip()


def _normalize_external_result_payload(
    payload: dict[str, Any],
    result_key_map: dict[str, Any],
) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    for raw_key, raw_value in payload.items():
        key = str(result_key_map.get(raw_key) or raw_key).strip()
        key = LEGACY_RESULT_KEY_MAP.get(key, key)
        value = raw_value
        if key in NUMERIC_RESULT_KEYS:
            value = _coerce_scalar(raw_value)
        normalized[key] = value

    risk_level = normalized.get("risk_level")
    if isinstance(risk_level, (int, float)) and "risk_grade" not in normalized:
        normalized["risk_grade"] = int(risk_level)
        normalized["risk_level"] = _risk_level_from_grade(int(risk_level))
    if "risk_level" not in normalized and "risk_grade" in normalized:
        grade = _coerce_positive_int(normalized.get("risk_grade")) or 1
        normalized["risk_grade"] = grade
        normalized["risk_level"] = _risk_level_from_grade(grade)
    return normalized


def _merge_external_result(
    *,
    baseline_result: dict[str, Any],
    external_payload: dict[str, Any],
    resolved_job: ResolvedExternalWaveformJob,
    engine_command: str,
    working_dir: str,
) -> dict[str, Any]:
    merged: dict[str, Any] = dict(baseline_result)
    workflow = {
        **_read_object(baseline_result.get("workflow")),
        **_read_object(external_payload.get("workflow")),
    }
    if workflow:
        merged["workflow"] = workflow
    for key, value in external_payload.items():
        if key == "workflow" and isinstance(value, dict):
            continue
        merged[key] = value

    if merged.get("selected_case") is None and baseline_result.get("selected_case") is not None:
        merged["selected_case"] = baseline_result.get("selected_case")
    if merged.get("summary_text") is None and baseline_result.get("summary_text") is not None:
        merged["summary_text"] = baseline_result.get("summary_text")
    if merged.get("cause_analysis") is None and baseline_result.get("cause_analysis") is not None:
        merged["cause_analysis"] = baseline_result.get("cause_analysis")
    if merged.get("mitigation_recommendation") is None and baseline_result.get("mitigation_recommendation") is not None:
        merged["mitigation_recommendation"] = baseline_result.get("mitigation_recommendation")

    external_execution = {
        "adapter_status": "executed",
        "adapter": resolved_job.adapter,
        "asset_id": resolved_job.asset.id,
        "asset_code": resolved_job.asset.code,
        "asset_name": resolved_job.asset.name,
        # 实际使用的避雷器配置（逐塔推导 / 显式指定），便于排查与测试核对
        "arrester_config": resolved_job.arrester_config,
        "arrester_source": resolved_job.arrester_source,
        "asset_arrester_config": getattr(resolved_job.asset, "arrester_config", None),
        "entry_file": resolved_job.entry_file,
        "result_file": resolved_job.result_file,
        "storage_mount_code": resolved_job.storage_mount_code,
        "storage_root_path": resolved_job.storage_root_path,
        "engine_command": engine_command,
        "working_dir": working_dir,
        "executed_at": utcnow().isoformat(),
    }
    merged["external_execution"] = external_execution
    merged["external_result_json"] = external_payload
    return merged


def _read_path(context: dict[str, Any], path: str) -> Any:
    current: Any = context
    for segment in [item for item in path.split(".") if item]:
        if isinstance(current, dict):
            current = current.get(segment)
            continue
        if isinstance(current, list) and segment.isdigit():
            index = int(segment)
            if 0 <= index < len(current):
                current = current[index]
                continue
        return None
    return current


def _read_object(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return {str(key): item for key, item in value.items()}
    return {}


def _coerce_positive_int(value: Any) -> int | None:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _coerce_scalar(value: Any) -> Any:
    if isinstance(value, (int, float, bool)) or value is None:
        return value

    text = str(value).strip()
    if not text:
        return text
    lowered = text.lower()
    if lowered in {"true", "false"}:
        return lowered == "true"
    try:
        if any(char in text for char in {".", "e", "E"}):
            return float(text)
        return int(text)
    except ValueError:
        return text


def _build_method_parameter_bindings(execution_options: dict[str, Any]) -> dict[str, Any]:
    bindings: dict[str, Any] = {}
    fanji_method = str(execution_options.get("fanji_naleishuiping_method") or "").strip().lower()
    raoji_method = str(execution_options.get("raoji_naleishuiping_method") or "").strip().lower()
    if fanji_method == "atp":
        bindings["REHGF"] = {"path": "execution_options.fanji_naleishuiping_method", "default": "ATP"}
    if raoji_method == "atp":
        bindings["REHRF"] = {"path": "execution_options.raoji_naleishuiping_method", "default": "ATP"}

    fanji_tzl = str(execution_options.get("fanji_tzl_method") or "").strip().lower()
    raoji_tzl = str(execution_options.get("raoji_tzl_method") or "").strip().lower()
    if fanji_tzl == "egm":
        bindings["CAL_MODE"] = {"path": "execution_options.fanji_tzl_method", "default": "EGM"}
    if raoji_tzl == "egm":
        bindings["CAL_MODE"] = {"path": "execution_options.raoji_tzl_method", "default": "EGM"}

    include_tower_ids = execution_options.get("selected_tower_ids") or execution_options.get("include_tower_ids")
    if isinstance(include_tower_ids, list) and include_tower_ids:
        bindings["INCLUDE_TOWER_IDS"] = ",".join(str(item).strip() for item in include_tower_ids if str(item).strip())
    return bindings


def _risk_level_from_grade(grade: int) -> str:
    if grade >= 3:
        return "high"
    if grade == 2:
        return "medium"
    return "low"

