"""全局智能助手开关配置。

使用系统参数 ``ai_chat.global_assistant_enabled`` 作为全局总开关：
- 参数缺失时默认开启；
- 参数存在但状态非 enabled 时视为关闭；
- 修改后由 API 层通过 WebSocket ``system`` 主题广播，前端即时隐藏/显示入口。
"""
from __future__ import annotations

import logging

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models.param_category import SystemParamCategory
from ..models.system_param import SystemParam

logger = logging.getLogger(__name__)

ASSISTANT_ENABLED_KEY = "ai_chat.global_assistant_enabled"
ASSISTANT_CONFIG_TOPIC = "system"
ASSISTANT_CONFIG_EVENT = "ai_chat.assistant_config"


def _parse_bool(value: str | None, default: bool = True) -> bool:
    if value is None:
        return default
    normalized = str(value).strip().lower()
    if normalized in {"1", "true", "yes", "on", "enabled"}:
        return True
    if normalized in {"0", "false", "no", "off", "disabled"}:
        return False
    return default


def is_global_assistant_enabled(db: Session) -> bool:
    param = db.scalar(
        select(SystemParam).where(SystemParam.param_key == ASSISTANT_ENABLED_KEY)
    )
    if param is None:
        return True
    if param.status != "enabled":
        return False
    return _parse_bool(param.param_value, True)


def set_global_assistant_enabled(
    db: Session, enabled: bool, *, actor_user_id: str | None = None
) -> bool:
    param = db.scalar(
        select(SystemParam).where(SystemParam.param_key == ASSISTANT_ENABLED_KEY)
    )
    value = "true" if enabled else "false"
    if param is None:
        category = db.scalar(
            select(SystemParamCategory).where(SystemParamCategory.name == "AI 智能问答")
        )
        param = SystemParam(
            param_key=ASSISTANT_ENABLED_KEY,
            param_name="全局智能助手开关",
            param_value=value,
            is_encrypted=False,
            description="开启后任意页面可唤起全局智能助手；关闭后隐藏入口并拒绝助手请求",
            status="enabled",
            category_id=category.id if category else None,
            created_by_user_id=actor_user_id,
            updated_by_user_id=actor_user_id,
        )
        db.add(param)
    else:
        param.param_value = value
        param.status = "enabled"
        param.updated_by_user_id = actor_user_id
    db.commit()
    return enabled


__all__ = [
    "ASSISTANT_CONFIG_EVENT",
    "ASSISTANT_CONFIG_TOPIC",
    "ASSISTANT_ENABLED_KEY",
    "is_global_assistant_enabled",
    "set_global_assistant_enabled",
]
