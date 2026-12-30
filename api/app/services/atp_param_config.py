"""ATP 参数模板：运行时加载（DB）与模式开关。

ATP_MAPPING_MODE:
  - code      : 只用代码路径（compute_csharp_atp_params 原实现）
  - config    : 只用 JSON 配置（api/app/services/atp_param_mappings/*.json）
  - config_db : 优先 DB 表（atp_param_template/atp_param_global），DB 不可用则回落 JSON（默认）

进程内缓存 TTL 默认 30s；页面保存后调用 invalidate() 立即失效（同进程），
其他进程（worker）靠 TTL 收敛。
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from typing import Any, Mapping

from app.services.atp_degradation import record_degradation
from app.services.atp_param_resolver import (
    MAPPINGS_DIR,
    MappingRules,
    ResolvedParams,
    build_context,
    globals_from_rows,
    load_mappings,
    load_mappings_from_rows,
    resolve_params,
)

logger = logging.getLogger(__name__)

_CACHE: dict[str, Any] = {"ts": 0.0, "rules": None, "source": None}
_LOCK = threading.Lock()


def mode() -> str:
    return os.environ.get("ATP_MAPPING_MODE", "config_db").strip().lower() or "config_db"


def cache_ttl() -> float:
    try:
        return float(os.environ.get("ATP_MAPPING_CACHE_TTL", "30"))
    except ValueError:
        return 30.0


def invalidate() -> None:
    with _LOCK:
        _CACHE["ts"] = 0.0
        _CACHE["rules"] = None
        _CACHE["source"] = None


def _load_common(glob_rows: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """合并 JSON 基线 globals 与 DB 行：DB 行为准，DB 缺失的槽位继承 JSON。

    这样新增的基线槽位（如电流/波形类全局槽位）在
    config_db 模式下无需重跑 seed 脚本即可生效；DB 中显式停用的槽位仍保持
    「不存在」语义（不会被 JSON 基线复活）。

    注意：ZV 改造四变量（ZRE01_/ZRE02_/ZRE03_/VRE___）已从 globals 迁到
    参数模板规则（zv_tower_params.json → atp_param_template），不再走这里。
    """
    common = json.loads((MAPPINGS_DIR / "_common.json").read_text(encoding="utf-8"))
    if glob_rows:
        enabled_rows = [row for row in glob_rows if row.get("enabled") is not False]
        disabled_slots = {str(row.get("slot")) for row in glob_rows if row.get("enabled") is False}
        merged = {
            str(slot): spec
            for slot, spec in (common.get("globals") or {}).items()
            if str(slot) not in disabled_slots
        }
        merged.update(globals_from_rows(enabled_rows))
        common["globals"] = merged
    return common


def _load_from_db() -> MappingRules | None:
    try:
        from sqlalchemy import text

        from app.core.database import SessionLocal

        db = SessionLocal()
        try:
            tpl_rows = [
                dict(row._mapping)
                for row in db.execute(text("SELECT * FROM atp_param_template WHERE enabled")).fetchall()
            ]
            glob_rows = [
                dict(row._mapping)
                for row in db.execute(text("SELECT * FROM atp_param_global")).fetchall()
            ]
            definitions = _load_definitions_safely(db)
        finally:
            db.close()
        if not tpl_rows:
            return None
        rules = load_mappings_from_rows(tpl_rows, common=_load_common(glob_rows))
        rules.definitions = definitions
        return rules
    except Exception as exc:
        logger.warning("[ATP] 从 DB 加载参数规则失败，回落 JSON 配置：%s", exc, exc_info=True)
        return None


def _load_definitions_safely(db) -> list:
    """加载参数注册表；表不存在（首次部署未跑迁移）时回落到代码内种子定义。"""
    try:
        from app.services.atp_param_registry import load_definitions

        definitions = load_definitions(db)
        if definitions:
            return definitions
    except Exception as exc:
        logger.warning("[ATP] 加载参数注册表失败，回落代码内种子定义：%s", exc, exc_info=True)
    return _seed_definitions()


def _seed_definitions() -> list:
    """代码内种子（与 atp_param_definition_seed 同源），供 DB 表缺失场景。"""
    from app.services.atp_param_definition_seed import build_seed_definition_objects  # noqa: PLC0415

    return build_seed_definition_objects()


def get_rules(*, force: bool = False) -> MappingRules | None:
    """取当前生效规则；mode=code 时返回 None（调用方回落代码路径）。"""
    current_mode = mode()
    if current_mode == "code":
        return None
    now = time.time()
    with _LOCK:
        cached = _CACHE["rules"]
        if cached is not None and not force and now - float(_CACHE["ts"]) < cache_ttl():
            return cached
    rules: MappingRules | None = None
    source = "json"
    if current_mode == "config_db":
        rules = _load_from_db()
        if rules is not None:
            source = "db"
    if rules is None:
        try:
            rules = load_mappings()
        except Exception as exc:
            logger.warning("[ATP] 加载 JSON 参数规则失败：%s", exc, exc_info=True)
            rules = None
    with _LOCK:
        _CACHE.update({"ts": time.time(), "rules": rules, "source": source})
    return rules


def cache_info() -> dict[str, Any]:
    return {"mode": mode(), "ttl": cache_ttl(), "source": _CACHE.get("source"), "loaded": _CACHE.get("rules") is not None}


def compute_params_from_runtime(
    *,
    base_tower: Mapping[str, Any] | None,
    profile: Mapping[str, Any] | None,
    execution_options: Mapping[str, Any] | None = None,
) -> dict[str, str] | None:
    """运行时入口：返回配置驱动的参数；不可用时返回 None（调用方回落代码路径）。"""
    rules = get_rules()
    if rules is None:
        return None
    context = build_context(base_tower=base_tower, profile=profile, execution_options=execution_options)
    resolved = resolve_params(
        context,
        rules,
        base_tower=base_tower,
        profile=profile,
        execution_options=execution_options,
    )
    # LP-294 第 4 条：配置路径缺上下文时槽位退化成 "1." 占位。这里显式登记降级，
    # 并把缺哪些源变量带进原因；值保留 PlaceholderValue 标记，供渲染链路跳过写入。
    for slot, missing in sorted(resolved.unresolved.items()):
        record_degradation(
            f"param_unresolved_placeholder:{slot}（缺 {'/'.join(missing) or '上下文'}，未写入 1. 占位）"
        )
    return resolved.as_dict() or None


def compute_params_detailed_from_runtime(
    *,
    base_tower: Mapping[str, Any] | None,
    profile: Mapping[str, Any] | None,
    execution_options: Mapping[str, Any] | None = None,
    allow_defaults: bool = False,
) -> ResolvedParams | None:
    """同 compute_params_from_runtime，但返回带诊断的结果（defaults_used / unresolved / chain）。

    供「无杆塔测试」判断参数来源：哪些槽位用了模板默认值、哪些因缺上下文退化成 "1." 占位。
    allow_defaults=True 时用规则链上的 defaults 补全缺失上下文（生产路径不传）。
    """
    rules = get_rules()
    if rules is None:
        return None
    context = build_context(base_tower=base_tower, profile=profile, execution_options=execution_options)
    return resolve_params(
        context,
        rules,
        allow_defaults=allow_defaults,
        base_tower=base_tower,
        profile=profile,
        execution_options=execution_options,
    )
