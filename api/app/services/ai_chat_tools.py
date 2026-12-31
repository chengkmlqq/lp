"""智能问答工具定义与执行器（基于 lp 现有业务数据）。

只读查询工具：
- query_tower_models：查询杆塔型号
- query_lines：查询线路
- query_users：查询系统用户
- query_system_params：查询系统参数
- query_atp_models：查询 ATP 模型资产
- search_knowledge_docs：检索已发布知识文档及其双链关联上下文
- get_related_docs：查询指定知识文档的 1~2 跳双链关联文档

前台操作工具（由前端执行）：
- navigate_page：跳转到系统管理后台页面

写操作工具（需用户在前端二次确认后执行）：
- update_system_param：修改系统参数配置
"""
from __future__ import annotations

import logging
from typing import Any

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

# 需要用户在前端二次确认后才真正执行的写操作工具
WRITE_TOOL_NAMES = {"update_system_param"}
# 由前端执行的动作类工具（后端只做校验与事件下发）
UI_TOOL_NAMES = {"navigate_page"}


def is_write_tool(name: str) -> bool:
    return name in WRITE_TOOL_NAMES


def is_ui_tool(name: str) -> bool:
    return name in UI_TOOL_NAMES


def _mask_value(value: str, encrypted: bool) -> str:
    if encrypted:
        return "******"
    if len(value) > 60:
        return value[:60] + "…"
    return value


def get_tool_definitions(menu_hints: list[str] | None = None) -> list[dict[str, Any]]:
    """OpenAI function-calling 工具定义。"""
    navigate_desc = "跳转到系统管理后台的指定页面。path 必须以 /admin 开头。"
    if menu_hints:
        navigate_desc += "可用页面：" + "；".join(menu_hints) + "。"
    return [
        {
            "type": "function",
            "function": {
                "name": "query_tower_models",
                "description": "查询杆塔型号列表。可以根据关键字搜索杆塔型号名称。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "搜索关键字，用于匹配杆塔型号名称"},
                        "enabled": {"type": "boolean", "description": "是否只查询启用的杆塔型号"},
                        "limit": {"type": "integer", "description": "返回结果数量限制，默认10", "default": 10},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "query_lines",
                "description": "查询线路列表。可以根据关键字搜索线路名称。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "搜索关键字，用于匹配线路名称"},
                        "limit": {"type": "integer", "description": "返回结果数量限制，默认10", "default": 10},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "query_users",
                "description": "查询系统用户列表。可以根据关键字搜索用户名称或邮箱。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "搜索关键字，用于匹配用户名称或邮箱"},
                        "limit": {"type": "integer", "description": "返回结果数量限制，默认10", "default": 10},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "query_system_params",
                "description": "查询系统参数配置。可以根据参数键或名称搜索。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "搜索关键字，用于匹配参数键或名称"},
                        "category": {"type": "string", "description": "参数分类"},
                        "limit": {"type": "integer", "description": "返回结果数量限制，默认10", "default": 10},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "query_atp_models",
                "description": "查询 ATP 模型资产列表。可以根据关键字搜索模型名称/编码，或按电压等级、塔型、场景筛选。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "搜索关键字，用于匹配模型名称或编码"},
                        "voltage_level": {"type": "string", "description": "电压等级，如 110、220、500"},
                        "tower_type": {"type": "string", "description": "塔型，如 ganzi、guxing、maotou"},
                        "scene_type": {"type": "string", "description": "场景类型，如 fanji、raoji"},
                        "limit": {"type": "integer", "description": "返回结果数量限制，默认10", "default": 10},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "search_knowledge_docs",
                "description": "检索 LP 平台已发布知识文档及其双链关联文档，用于回答平台业务知识类问题。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": {"type": "string", "description": "检索关键词或用户问题"},
                        "limit": {"type": "integer", "description": "最多返回的关联文档数，默认5", "default": 5},
                    },
                    "required": ["keyword"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_related_docs",
                "description": "按文档 ID 查询该已发布知识文档的 1~2 跳双链关联文档。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "document_id": {"type": "integer", "description": "中心知识文档 ID"},
                        "hops": {
                            "type": "integer",
                            "description": "关联跳数，1 或 2，默认1",
                            "default": 1,
                            "enum": [1, 2],
                        },
                    },
                    "required": ["document_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "navigate_page",
                "description": navigate_desc,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "目标页面路由，必须以 /admin 开头，如 /admin/system-params",
                        },
                        "title": {"type": "string", "description": "页面名称（可选），用于提示"},
                    },
                    "required": ["path"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "update_system_param",
                "description": (
                    "修改系统参数配置的值。调用后会生成变更预览，需用户在界面上点击确认后才会真正执行。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "param_key": {"type": "string", "description": "系统参数键（唯一标识）"},
                        "param_value": {"type": "string", "description": "新的参数值"},
                    },
                    "required": ["param_key", "param_value"],
                },
            },
        },
    ]


def preview_tool_action(
    db: Session,
    function_name: str,
    arguments: dict[str, Any],
    *,
    is_admin: bool,
) -> tuple[str, dict[str, Any] | None]:
    """对 UI 操作 / 写操作生成预览结果与前端动作事件（不直接执行写操作）。

    返回 (给 LLM 的结果文本, 前端 ui_action 事件体或 None)。
    """
    if function_name == "navigate_page":
        path = str(arguments.get("path") or "").strip()
        title = str(arguments.get("title") or "").strip()
        if not path.startswith("/admin") or ".." in path or "//" in path:
            return "跳转失败：只能跳转到 /admin 下的合法页面路径。", None
        return (
            f"已跳转到页面：{title or path}",
            {"action": "navigate", "payload": {"path": path, "title": title or None}},
        )

    if function_name == "update_system_param":
        if not is_admin:
            return "无权限：仅管理员可以修改系统参数。", None
        param_key = str(arguments.get("param_key") or "").strip()
        if not param_key:
            return "修改失败：缺少参数键 param_key。", None
        if "param_value" not in arguments or arguments.get("param_value") is None:
            return "修改失败：缺少新的参数值 param_value。", None
        from .system_param_service import get_system_param_by_key

        item = get_system_param_by_key(db, param_key)
        if not item:
            return f"修改失败：未找到参数键为 {param_key} 的系统参数。", None
        new_value = str(arguments.get("param_value"))
        old_display = _mask_value(item.param_value or "", bool(item.is_encrypted))
        new_display = _mask_value(new_value, bool(item.is_encrypted))
        summary = (
            f"将系统参数「{item.param_name}」（{param_key}）的值从「{old_display}」"
            f"修改为「{new_display}」"
        )
        return (
            f"已生成变更预览，等待用户在界面上确认后才会执行：{summary}。"
            "请提示用户点击确认卡片执行，不要重复调用该工具。",
            {
                "action": "confirm",
                "payload": {
                    "tool": "update_system_param",
                    "arguments": {"param_key": param_key, "param_value": new_value},
                    "title": "修改系统参数",
                    "summary": summary,
                    "risk": "write",
                },
            },
        )

    return execute_tool(db, function_name, arguments), None


def execute_tool(
    db: Session,
    function_name: str,
    arguments: dict[str, Any],
    *,
    actor_user_id: str = "",
) -> str:
    """执行工具调用并返回文本结果。"""
    try:
        if function_name == "navigate_page":
            path = str(arguments.get("path") or "").strip()
            return f"已跳转到页面：{path}"

        if function_name == "update_system_param":
            from ..schemas.system_param import SystemParamUpdateRequest
            from .system_param_service import get_system_param_by_key, update_system_param

            param_key = str(arguments.get("param_key") or "").strip()
            if not param_key:
                return "修改失败：缺少参数键 param_key。"
            if "param_value" not in arguments or arguments.get("param_value") is None:
                return "修改失败：缺少新的参数值 param_value。"
            item = get_system_param_by_key(db, param_key)
            if not item:
                return f"修改失败：未找到参数键为 {param_key} 的系统参数。"
            new_value = str(arguments.get("param_value"))
            payload = SystemParamUpdateRequest(param_value=new_value)
            updated = update_system_param(
                db, item.id, payload, actor_user_id=actor_user_id
            )
            if not updated:
                return f"修改失败：系统参数 {param_key} 更新未生效。"
            return (
                f"已将系统参数「{updated.param_name}」（{param_key}）的值更新为「{new_value}」。"
            )

        if function_name == "query_tower_models":
            from .tower_model_service import list_tower_models

            keyword = arguments.get("keyword")
            enabled = arguments.get("enabled")
            limit = int(arguments.get("limit") or 10)
            result = list_tower_models(db, limit=limit, offset=0, keyword=keyword, enabled=enabled)
            if not result.items:
                return "未找到匹配的杆塔型号。"
            lines = [
                f"- 型号: {item.name}, 高度: {item.height}m, 状态: {'启用' if item.enabled else '禁用'}"
                for item in result.items
            ]
            return f"找到 {result.total} 个杆塔型号（显示前{len(result.items)}个）:\n" + "\n".join(lines)

        if function_name == "query_lines":
            from .line_service import list_lines

            keyword = arguments.get("keyword")
            limit = int(arguments.get("limit") or 10)
            result = list_lines(db, limit=limit, offset=0, keyword=keyword)
            if not result.items:
                return "未找到匹配的线路。"
            lines = [
                f"- 线路: {item.name}, 电压等级: {item.voltage_level or '未设置'}, 长度: {item.length or '未设置'}km"
                for item in result.items
            ]
            return f"找到 {result.total} 条线路（显示前{len(result.items)}个）:\n" + "\n".join(lines)

        if function_name == "query_users":
            from .user_service import list_users

            keyword = arguments.get("keyword")
            limit = int(arguments.get("limit") or 10)
            result = list_users(db, limit=limit, offset=0, keyword=keyword)
            if not result.items:
                return "未找到匹配的用户。"
            lines = [
                f"- 用户ID: {item.id}, 用户名: {item.username}, 邮箱: {item.email or '未设置'}"
                for item in result.items
            ]
            return f"找到 {result.total} 个用户（显示前{len(result.items)}个）:\n" + "\n".join(lines)

        if function_name == "query_system_params":
            from sqlalchemy import select

            from ..models.param_category import SystemParamCategory
            from .system_param_service import list_system_params

            keyword = arguments.get("keyword")
            category = arguments.get("category")
            limit = int(arguments.get("limit") or 10)
            category_id = None
            if category:
                cat = db.execute(
                    select(SystemParamCategory).where(SystemParamCategory.name == str(category))
                ).scalars().first()
                category_id = cat.id if cat else None
            result = list_system_params(
                db,
                limit=limit,
                offset=0,
                keyword=keyword,
                status_filter=None,
                category_id=category_id,
            )
            if not result.items:
                return "未找到匹配的系统参数。"
            lines = [
                f"- 参数键: {item.param_key}, 名称: {item.param_name}, 值: {item.param_value or '未设置'}, 状态: {item.status}"
                for item in result.items
            ]
            return f"找到 {result.total} 个系统参数（显示前{len(result.items)}个）:\n" + "\n".join(lines)

        if function_name == "query_atp_models":
            from .atp_asset_service import list_assets

            keyword = arguments.get("keyword")
            voltage_level = arguments.get("voltage_level")
            tower_type = arguments.get("tower_type")
            scene_type = arguments.get("scene_type")
            limit = int(arguments.get("limit") or 10)
            result = list_assets(
                db,
                keyword=keyword,
                status_filter=None,
                voltage_level=voltage_level,
                tower_type=tower_type,
                scene_type=scene_type,
                limit=limit,
                offset=0,
            )
            if not result.items:
                return "未找到匹配的 ATP 模型。"
            lines = []
            for item in result.items:
                lines.append(
                    f"- 编码: {item.code}, 名称: {item.name}, 电压: {item.voltage_level or '未设置'}, "
                    f"塔型: {item.tower_type or '未设置'}, 场景: {item.scene_type or '未设置'}, "
                    f"状态: {item.status}, 发布: {item.publish_state or ('已发布' if item.is_published else '未发布')}"
                )
            return f"找到 {result.total} 个 ATP 模型（显示前{len(result.items)}个）:\n" + "\n".join(lines)

        if function_name == "search_knowledge_docs":
            from .document_graph_service import (
                KnowledgeBudget,
                build_knowledge_context,
                format_knowledge_tool_result,
            )

            keyword = str(arguments.get("keyword") or "").strip()
            try:
                limit = max(1, min(20, int(arguments.get("limit") or 5)))
            except (TypeError, ValueError):
                limit = 5
            context = build_knowledge_context(db, keyword)
            if context.is_empty and keyword:
                context = build_knowledge_context(
                    db, keyword, budget=KnowledgeBudget(max_docs=limit, seed_limit=limit)
                )
            return format_knowledge_tool_result(context)

        if function_name == "get_related_docs":
            from .document_graph_service import format_related_docs_tool_result

            try:
                document_id = int(arguments.get("document_id"))
            except (TypeError, ValueError):
                return "缺少有效的知识文档 ID。"
            try:
                hops = max(1, min(2, int(arguments.get("hops") or 1)))
            except (TypeError, ValueError):
                hops = 1
            return format_related_docs_tool_result(db, document_id, hops=hops)

        return f"未知的函数: {function_name}"
    except Exception as exc:  # noqa: BLE001
        logger.exception("tool call failed: %s", function_name)
        return f"执行函数 {function_name} 时出错: {exc}"


__all__ = [
    "execute_tool",
    "get_tool_definitions",
    "is_ui_tool",
    "is_write_tool",
    "preview_tool_action",
]
