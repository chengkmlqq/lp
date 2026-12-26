"""AI 模型注册表 ORM 模型（迁移自 kb-compilation 的 kb_model）。

模型配置按作用域管理：
- personal：仅创建者可见可用
- system：全平台共享（管理员维护）

api_key 使用系统参数加密模块（AES-256-GCM）加密落库，读取时掩码返回。
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base
from .base import utcnow


class AiModel(Base):
    __tablename__ = "ai_models"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    # personal | system
    scope: Mapped[str] = mapped_column(String(16), nullable=False, index=True)
    # 模型名（调用时使用的 model id，如 deepseek-v4-pro）
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(255))
    # chat | embedding | rerank | vllm | asr
    type: Mapped[str] = mapped_column(String(16), nullable=False, index=True)
    # remote | local
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="remote")
    # 厂商标识：openai / dashscope / deepseek / siliconflow / zhipu / generic ...
    provider: Mapped[str | None] = mapped_column(String(64))
    description: Mapped[str | None] = mapped_column(Text)
    # OpenAI 兼容 /v1 地址
    base_url: Mapped[str | None] = mapped_column(Text)
    # AES 加密落库，读取时解密并在响应中掩码
    api_key: Mapped[str | None] = mapped_column(Text)
    # 接口类型（openai / oip），默认 openai
    interface_type: Mapped[str | None] = mapped_column(String(32))
    # embedding 向量维度
    dimension: Mapped[int | None] = mapped_column(Integer)
    supports_vision: Mapped[bool] = mapped_column(Boolean, default=False)
    # 附加请求头 {name: value}
    custom_headers: Mapped[dict | None] = mapped_column(JSON)

    # --- scope ownership ---
    owner_user_id: Mapped[str | None] = mapped_column(String(64), index=True)
    owner_team_name: Mapped[str | None] = mapped_column(String(64), index=True)

    # 每 (scope, type) 至多一个默认模型
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    # chat/embedding/vllm 并发上限（0/空 = 沿用全局默认）
    max_concurrency: Mapped[int | None] = mapped_column(Integer)
    # 同一模型两次请求的最小间隔（秒，RPM 平滑）
    min_interval_s: Mapped[float | None] = mapped_column(Float)
    # chat 深度思考控制（off / auto / on）
    thinking_control: Mapped[str | None] = mapped_column(String(16))
    # chat 单次回答最大输出 token
    max_tokens: Mapped[int | None] = mapped_column(Integer)
    # chat 模型上下文窗口 token 总量
    context_window_tokens: Mapped[int | None] = mapped_column(Integer)
    # active | downloading | download_failed
    status: Mapped[str] = mapped_column(String(32), default="active")
    # 1=active 0=deleted
    state: Mapped[str] = mapped_column(String(8), default="1")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow
    )


__all__ = ["AiModel"]
