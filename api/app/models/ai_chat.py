"""智能问答会话/消息/附件/过程追踪 ORM 模型（迁移自 kb-compilation chat_session）。

表名使用 ai_chat_* 前缀，与旧版 ai_chat_conversations / ai_chat_messages 隔离，
避免存量库表结构冲突（旧表不再使用）。
"""
from __future__ import annotations

import datetime as dt
import uuid
from datetime import datetime

from sqlalchemy import DateTime, Integer, LargeBinary, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base
from .base import utcnow


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def new_session_id() -> str:
    return _new_id("sess")


def new_message_id() -> str:
    return _new_id("msg")


def new_attachment_id() -> str:
    return _new_id("att")


def new_trace_id() -> str:
    return _new_id("trace")


MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024  # 20MB


class AiChatSession(Base):
    __tablename__ = "ai_chat_sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(36), index=True)
    title: Mapped[str] = mapped_column(String(256), default="新会话")
    pinned: Mapped[int] = mapped_column(Integer, default=0)  # 1 = 置顶
    parent_session_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    # 会话级输入态快照（JSON 字符串）：模型选择等，前端打开会话时恢复
    last_request_state: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), default=_now_iso)
    updated_at: Mapped[str] = mapped_column(String(32), default=_now_iso)


class AiChatAttachment(Base):
    __tablename__ = "ai_chat_attachments"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(String(36), index=True)
    file_name: Mapped[str] = mapped_column(String(256), default="")
    file_ext: Mapped[str] = mapped_column(String(16), default="")
    file_size: Mapped[int] = mapped_column(Integer, default=0)
    # text = 解析出的 markdown（注入 system 上下文）
    # image = 图片附件（原始字节存 file_data，QA 时挂 user 消息 images）
    media_type: Mapped[str] = mapped_column(String(16), default="text")
    content: Mapped[str | None] = mapped_column(Text, nullable=True)
    file_data: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    object_key: Mapped[str | None] = mapped_column(String(512), nullable=True)
    caption: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), default=_now_iso)


class AiChatMessage(Base):
    __tablename__ = "ai_chat_session_messages"
    __table_args__ = (
        UniqueConstraint("session_id", "seq", name="uq_ai_chat_message_session_seq"),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    seq: Mapped[int] = mapped_column(Integer, default=0)
    role: Mapped[str] = mapped_column(String(16))  # user / assistant
    content: Mapped[str] = mapped_column(Text, default="")
    # JSON 字符串：引用 refs [{chunk_id, score, content?}]
    refs: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 思考过程全文（assistant 消息，LLM reasoning_content）
    thinking: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 问答反馈：like / dislike / NULL=未反馈
    feedback: Mapped[str | None] = mapped_column(String(16), nullable=True)
    feedback_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # JSON 字符串：该条 user 消息携带的图片附件 id 数组
    images: Mapped[str | None] = mapped_column(Text, nullable=True)
    # JSON 字符串：该条 user 消息携带的全部附件 id 数组（图片 + 文档）
    attachment_ids: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), default=_now_iso)


class AiChatTrace(Base):
    """智能问答过程追踪：按 assistant 消息一条，记录思考/工具调用/耗时。"""

    __tablename__ = "ai_chat_traces"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    trace_id: Mapped[str] = mapped_column(String(64), index=True, default="")
    session_id: Mapped[str] = mapped_column(String(64), index=True, default="")
    message_id: Mapped[str] = mapped_column(String(64), index=True, default="")
    user_id: Mapped[str] = mapped_column(String(36), index=True, default="")
    kind: Mapped[str] = mapped_column(String(16), default="quick")
    question: Mapped[str] = mapped_column(Text, default="")
    model: Mapped[str] = mapped_column(String(128), default="")
    thinking: Mapped[str | None] = mapped_column(Text, nullable=True)
    events: Mapped[str | None] = mapped_column(Text, nullable=True)
    hits: Mapped[str | None] = mapped_column(Text, nullable=True)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


__all__ = [
    "AiChatAttachment",
    "AiChatMessage",
    "AiChatSession",
    "AiChatTrace",
    "MAX_ATTACHMENT_BYTES",
    "new_attachment_id",
    "new_message_id",
    "new_session_id",
    "new_trace_id",
]
