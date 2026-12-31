"""智能问答 API 路由（迁移自 kb-compilation 的 /sessions + /qa）。

会话管理：
- POST   /ai-chat/sessions                    新建会话
- GET    /ai-chat/sessions                    会话列表（置顶优先）
- GET    /ai-chat/sessions/{id}               会话详情
- PUT    /ai-chat/sessions/{id}               重命名 / 置顶 / 输入态快照
- DELETE /ai-chat/sessions/{id}               删除会话（含消息/附件）
- POST   /ai-chat/sessions/batch-delete       批量删除
- DELETE /ai-chat/sessions/{id}/messages      清空消息
- POST   /ai-chat/sessions/{id}/generate-title  LLM 生成标题
- POST   /ai-chat/sessions/recommendations    推荐问题
- POST   /ai-chat/sessions/follow-up          追问建议
- GET    /ai-chat/sessions/{id}/messages      历史消息
- DELETE /ai-chat/sessions/{id}/messages/{mid} 删除单条消息
- POST   /ai-chat/sessions/{id}/messages/{mid}/feedback  点赞/点踩
- POST   /ai-chat/sessions/search             跨会话搜索
- GET/POST/DELETE /ai-chat/sessions/{id}/attachments  附件
- POST   /ai-chat/sessions/{id}/fork|rewind   分叉 / 回退

问答：
- GET    /ai-chat/qa/config                   问答配置
- POST   /ai-chat/qa/stream                   SSE 流式问答（后台生成 + 断点续传）
- GET    /ai-chat/qa/stream/{stream_id}       续传
- POST   /ai-chat/qa/answer                   同步非流式问答
"""
from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path
from typing import Iterator

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session

from ...core.database import SessionLocal, get_db
from ...core.dependencies import CurrentUser, get_current_user
from ...models.ai_chat import MAX_ATTACHMENT_BYTES
from ...services import qa_stream_store as store
from ...services.ai_chat_attachment import parse_document
from ...services.ai_chat_service import (
    AiChatNotConfiguredError,
    answer_question,
    append_message,
    attachment_contents,
    attachment_image_data_urls,
    attachment_image_ids,
    attachment_images,
    batch_delete_sessions,
    clear_session_messages,
    create_attachment,
    create_session,
    delete_attachment,
    delete_message,
    delete_session,
    follow_up_suggestions,
    fork_session,
    generate_title,
    get_attachment_content,
    get_context_messages,
    get_session,
    image_caption_map,
    is_image_ext,
    list_attachments,
    list_sessions,
    load_chat_config,
    load_messages,
    recommended_questions,
    rewind_session,
    search_messages,
    set_attachment_caption,
    set_message_feedback,
    update_message,
    update_session,
)
from ...services.ai_chat_tools import (
    execute_tool,
    get_tool_definitions,
    is_ui_tool,
    is_write_tool,
    preview_tool_action,
)
from ...services.ai_chat_trace import TraceCollector, save_trace
from ...services.ai_chat_image import plan_image_input
from ...services.ai_model_service import list_visible_models
from ...services.assistant_config_service import (
    ASSISTANT_CONFIG_EVENT,
    ASSISTANT_CONFIG_TOPIC,
    is_global_assistant_enabled,
    set_global_assistant_enabled,
)
from ...services.push_service import publish_topic

router = APIRouter(prefix="/ai-chat", tags=["ai-chat"])
logger = logging.getLogger(__name__)


def _is_admin(current_user: CurrentUser) -> bool:
    return "admin" in current_user.role_codes


def _model_ctx(current_user: CurrentUser) -> dict:
    return {"user_id": current_user.user.id, "is_admin": _is_admin(current_user)}


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------


class CreateSessionRequest(BaseModel):
    title: str | None = None
    last_request_state: dict | None = None


class UpdateSessionRequest(BaseModel):
    title: str | None = None
    pinned: bool | None = None
    last_request_state: dict | None = None


class BatchDeleteRequest(BaseModel):
    session_ids: list[str] = []


class RecommendRequest(BaseModel):
    count: int = 3


class FollowUpRequest(BaseModel):
    session_id: str
    last_answer: str = ""
    count: int = 3


class MessageFeedbackRequest(BaseModel):
    feedback_type: str | None = None


class SearchMessagesRequest(BaseModel):
    keyword: str = ""
    limit: int = 20


class ForkSessionRequest(BaseModel):
    message_id: str | None = None
    title: str | None = None


class RewindSessionRequest(BaseModel):
    message_id: str


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


@router.post("/sessions")
def api_create_session(
    req: CreateSessionRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {
        "success": True,
        "data": create_session(
            db,
            current_user.user.id,
            req.title,
            last_request_state=req.last_request_state,
        ),
    }


@router.get("/sessions")
def api_list_sessions(
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {"success": True, "data": list_sessions(db, current_user.user.id, page, page_size)}


@router.post("/sessions/batch-delete")
def api_batch_delete(
    req: BatchDeleteRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    n = batch_delete_sessions(db, current_user.user.id, req.session_ids)
    return {"success": True, "data": {"deleted": n}}


@router.post("/sessions/recommendations")
def api_recommendations(
    req: RecommendRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    questions = recommended_questions(db, req.count, model_ctx=_model_ctx(current_user))
    return {"success": True, "data": {"questions": questions}}


@router.post("/sessions/follow-up")
def api_follow_up(
    req: FollowUpRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    questions = follow_up_suggestions(
        db,
        current_user.user.id,
        req.session_id,
        req.last_answer,
        req.count,
        model_ctx=_model_ctx(current_user),
    )
    return {"success": True, "data": {"questions": questions}}


@router.post("/sessions/search")
def api_search_messages(
    req: SearchMessagesRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    hits = search_messages(db, current_user.user.id, req.keyword, req.limit)
    return {"success": True, "data": {"items": hits}}


@router.get("/sessions/{session_id}")
def api_get_session(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    s = get_session(db, current_user.user.id, session_id)
    state = None
    if s.last_request_state:
        try:
            state = json.loads(s.last_request_state)
        except (TypeError, json.JSONDecodeError):
            state = None
    return {
        "success": True,
        "data": {
            "id": s.id,
            "title": s.title,
            "pinned": bool(s.pinned),
            "parent_session_id": s.parent_session_id,
            "last_request_state": state,
            "created_at": s.created_at,
            "updated_at": s.updated_at,
        },
    }


@router.put("/sessions/{session_id}")
def api_update_session(
    session_id: str,
    req: UpdateSessionRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {
        "success": True,
        "data": update_session(
            db,
            current_user.user.id,
            session_id,
            title=req.title,
            pinned=req.pinned,
            last_request_state=req.last_request_state,
        ),
    }


@router.delete("/sessions/{session_id}")
def api_delete_session(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    delete_session(db, current_user.user.id, session_id)
    return {"success": True, "data": {"deleted": session_id}}


@router.delete("/sessions/{session_id}/messages")
def api_clear_messages(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    clear_session_messages(db, current_user.user.id, session_id)
    return {"success": True, "data": {"cleared": session_id}}


@router.post("/sessions/{session_id}/generate-title")
def api_generate_title(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    title = generate_title(
        db, current_user.user.id, session_id, model_ctx=_model_ctx(current_user)
    )
    return {"success": True, "data": {"title": title}}


@router.get("/sessions/{session_id}/messages")
def api_load_messages(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {
        "success": True,
        "data": {"items": load_messages(db, current_user.user.id, session_id)},
    }


@router.delete("/sessions/{session_id}/messages/{message_id}")
def api_delete_message(
    session_id: str,
    message_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    delete_message(db, current_user.user.id, session_id, message_id)
    return {"success": True, "data": {"deleted": message_id}}


@router.post("/sessions/{session_id}/messages/{message_id}/feedback")
def api_set_message_feedback(
    session_id: str,
    message_id: str,
    req: MessageFeedbackRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    msg = set_message_feedback(
        db, current_user.user.id, session_id, message_id, req.feedback_type
    )
    return {"success": True, "data": msg}


@router.post("/sessions/{session_id}/fork")
def api_fork_session(
    session_id: str,
    req: ForkSessionRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    data = fork_session(db, current_user.user.id, session_id, req.message_id, req.title)
    return {"success": True, "data": data}


@router.post("/sessions/{session_id}/rewind")
def api_rewind_session(
    session_id: str,
    req: RewindSessionRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    data = rewind_session(db, current_user.user.id, session_id, req.message_id)
    return {"success": True, "data": data}


# ---------------------------------------------------------------------------
# Attachments
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/attachments")
def api_list_attachments(
    session_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {
        "success": True,
        "data": {"items": list_attachments(db, current_user.user.id, session_id)},
    }


@router.post("/sessions/{session_id}/attachments")
async def api_upload_attachment(
    session_id: str,
    file: UploadFile = File(...),
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="文件为空")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise HTTPException(
            status_code=413, detail=f"附件超过 {MAX_ATTACHMENT_BYTES // (1024 * 1024)}MB"
        )
    file_name = (file.filename or "untitled").strip()
    ext = Path(file_name).suffix.lower()

    if is_image_ext(ext):
        att = create_attachment(
            db,
            current_user.user.id,
            session_id,
            file_name,
            ext,
            len(data),
            "",
            media_type="image",
            file_data=data,
        )
        return {"success": True, "data": att}

    try:
        markdown = parse_document(file_name, ext, data)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"文档解析失败: {e}") from e
    att = create_attachment(
        db, current_user.user.id, session_id, file_name, ext, len(data), markdown or ""
    )
    return {"success": True, "data": att}


@router.delete("/sessions/{session_id}/attachments/{attachment_id}")
def api_delete_attachment(
    session_id: str,
    attachment_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    delete_attachment(db, current_user.user.id, session_id, attachment_id)
    return {"success": True, "data": {"deleted": attachment_id}}


@router.get("/sessions/{session_id}/attachments/{attachment_id}/content")
def api_get_attachment_content(
    session_id: str,
    attachment_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    data = get_attachment_content(db, current_user.user.id, session_id, attachment_id)
    return {"success": True, "data": data}


# ---------------------------------------------------------------------------
# QA stream
# ---------------------------------------------------------------------------


class PageContext(BaseModel):
    route: str = ""
    page_title: str = ""
    selected_text: str = ""
    summary: str = ""
    data: dict | None = None


class QARequest(BaseModel):
    question: str = ""
    session_id: str | None = None
    history: list[dict] | None = None
    model_id: str | None = None
    thinking: bool | None = None
    image_attachment_ids: list[str] | None = None
    attachment_ids: list[str] | None = None
    page_context: PageContext | None = None
    source: str | None = None

    @field_validator("question")
    @classmethod
    def _question_not_blank(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("问题不能为空")
        return v


class AssistantConfigRequest(BaseModel):
    enabled: bool


class ActionExecuteRequest(BaseModel):
    tool: str
    arguments: dict = Field(default_factory=dict)


def _build_menu_hints(db: Session, role_codes: set[str] | None) -> list[str]:
    """构建当前用户可访问的菜单路由提示，供 navigate_page 工具描述使用。"""
    try:
        from ...services.admin_service import build_menu_tree

        tree = build_menu_tree(db, role_codes=role_codes)
    except Exception:  # noqa: BLE001
        logger.debug("build menu hints skipped", exc_info=True)
        return []
    hints: list[str] = []

    def walk(nodes: list) -> None:
        for node in nodes:
            path = getattr(node, "path", None)
            name = getattr(node, "name", None)
            if path and name:
                hints.append(f"{name}({path})")
            children = getattr(node, "children", None) or []
            if children:
                walk(children)

    walk(tree)
    return hints[:80]


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


def _fail(stream_id: str, message: str) -> None:
    store.append_event(stream_id, {"type": "error", "message": message})
    store.append_event(stream_id, {"type": "done"})
    store.mark_done(stream_id)


@router.get("/assistant/config")
def get_assistant_config(
    _: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    return {
        "success": True,
        "data": {"enabled": is_global_assistant_enabled(db)},
    }


@router.put("/assistant/config")
async def update_assistant_config(
    req: AssistantConfigRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    if not _is_admin(current_user):
        raise HTTPException(status_code=403, detail="仅管理员可修改全局智能助手开关")
    enabled = set_global_assistant_enabled(
        db, req.enabled, actor_user_id=current_user.user.id
    )
    try:
        await publish_topic(
            ASSISTANT_CONFIG_TOPIC,
            name=ASSISTANT_CONFIG_EVENT,
            payload={"enabled": enabled},
            requires_refetch=["/api/v1/ai-chat/assistant/config"],
            dedupe_key=f"assistant-config:{'true' if enabled else 'false'}",
        )
    except Exception:  # noqa: BLE001
        logger.debug("publish assistant config event skipped", exc_info=True)
    return {"success": True, "data": {"enabled": enabled}}


@router.post("/actions/execute")
def execute_action(
    req: ActionExecuteRequest,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    """执行智能助手在前端确认后的动作（写操作需管理员权限）。"""
    if is_write_tool(req.tool) and not _is_admin(current_user):
        raise HTTPException(status_code=403, detail="仅管理员可执行该操作")
    result = execute_tool(
        db, req.tool, req.arguments or {}, actor_user_id=current_user.user.id
    )
    return {"success": True, "data": {"result": result}}


def _build_page_context_text(page_context: PageContext | None) -> str:
    if page_context is None:
        return ""
    parts: list[str] = []
    if page_context.page_title.strip():
        parts.append(f"页面：{page_context.page_title.strip()[:200]}")
    if page_context.route.strip():
        parts.append(f"路由：{page_context.route.strip()[:300]}")
    if page_context.summary.strip():
        parts.append(f"页面摘要：{page_context.summary.strip()[:2000]}")
    if page_context.selected_text.strip():
        parts.append(f"用户选中内容：{page_context.selected_text.strip()[:500]}")
    if page_context.data:
        try:
            data_text = json.dumps(page_context.data, ensure_ascii=False)
        except (TypeError, ValueError):
            data_text = str(page_context.data)
        parts.append(f"页面数据：{data_text[:2000]}")
    return "\n".join(parts)


@router.get("/qa/config")
def read_chat_config() -> dict:
    return {
        "success": True,
        "data": {
            "web_search_enabled": False,
            "agent_selector_enabled": False,
            "workspace_files_enabled": False,
        },
    }


def _run_generation(
    req: QARequest,
    user_id: str,
    is_admin: bool,
    stream_id: str,
    role_codes: set[str] | None = None,
) -> None:
    """后台线程：执行问答生成并追加事件到缓冲区。"""
    db = SessionLocal()
    try:
        is_assistant_request = req.page_context is not None or req.source == "global_assistant"
        if is_assistant_request and not is_global_assistant_enabled(db):
            _fail(stream_id, "全局智能助手已关闭")
            return

        session = None
        user_message_id = ""
        attachment_ctx = ""
        page_context_text = _build_page_context_text(req.page_context)
        image_urls: list[str] = []
        turn_image_ids: list[str] = []
        images_scoped = req.image_attachment_ids is not None
        history: list[dict] = []

        if req.session_id:
            try:
                session = get_session(db, user_id, req.session_id)
            except Exception as e:  # noqa: BLE001
                _fail(stream_id, str(e))
                return
            history = [
                {"role": m["role"], "content": m["content"]}
                for m in get_context_messages(
                    db, req.session_id, limit=20, with_image_captions=True
                )
            ]
            try:
                attachment_ctx = attachment_contents(db, req.session_id)
            except Exception:  # noqa: BLE001
                attachment_ctx = ""
            try:
                if images_scoped:
                    turn_image_ids = [str(i) for i in (req.image_attachment_ids or [])]
                    image_urls = attachment_image_data_urls(db, req.session_id, turn_image_ids)
                else:
                    image_urls = attachment_images(db, req.session_id)
            except Exception:  # noqa: BLE001
                image_urls = []
        else:
            history = [
                {"role": str(m.get("role", "user")), "content": str(m.get("content", ""))}
                for m in (req.history or [])
                if m.get("content")
            ]

        if session and req.session_id:
            try:
                image_ids = (
                    turn_image_ids if images_scoped else attachment_image_ids(db, req.session_id)
                )
                persisted = append_message(
                    db,
                    user_id,
                    req.session_id,
                    "user",
                    req.question,
                    images=image_ids or None,
                    attachment_ids=(
                        [str(i) for i in (req.attachment_ids or [])]
                        if req.attachment_ids is not None
                        else None
                    ),
                )
                user_message_id = persisted.get("id") or ""
            except Exception as e:  # noqa: BLE001
                logger.warning("persist user msg failed: %s", e)

        answer_parts: list[str] = []
        thinking_parts: list[str] = []
        refs: list[dict] = []
        stream_error = ""
        image_description = ""
        plan_images: list[str] = image_urls
        assistant_message_id = ""
        _last_persist_ts = 0.0

        def _persist_partial(force: bool = False) -> None:
            nonlocal assistant_message_id, _last_persist_ts
            if not (session and req.session_id):
                return
            content = "".join(answer_parts)
            if not content and not thinking_parts and not refs:
                return
            now = time.time()
            if not force and now - _last_persist_ts < 1.0:
                return
            try:
                if not content and refs:
                    content = "本轮未生成回答正文（仅完成检索）。请重试。"
                if assistant_message_id:
                    update_message(
                        db,
                        user_id,
                        req.session_id,
                        assistant_message_id,
                        content=content,
                        refs=refs,
                        thinking="".join(thinking_parts) if thinking_parts else None,
                    )
                else:
                    saved = append_message(
                        db,
                        user_id,
                        req.session_id,
                        "assistant",
                        content,
                        refs=refs,
                        thinking="".join(thinking_parts) if thinking_parts else None,
                    )
                    assistant_message_id = saved.get("id") or ""
                    if assistant_message_id:
                        store.append_event(
                            stream_id,
                            {"type": "assistant_message", "message_id": assistant_message_id},
                        )
                _last_persist_ts = now
            except Exception as e:  # noqa: BLE001
                logger.warning("incremental persist assistant failed: %s", e)

        trace_col = TraceCollector(
            session_id=req.session_id or "",
            user_id=user_id,
            kind="quick",
            question=req.question,
        )

        try:
            # 解析模型：显式 model_id 优先；否则取可见默认 chat 模型
            requested_cfg = None
            try:
                if req.model_id:
                    requested_cfg = load_chat_config(
                        db, user_id=user_id, is_sys_admin=is_admin, model_id=req.model_id
                    )
                else:
                    visible = list_visible_models(
                        db, user_id, is_admin, model_type="chat"
                    )
                    pick = next((m for m in visible if m.get("is_default")), None)
                    if pick is None and visible:
                        pick = visible[0]
                    if pick:
                        requested_cfg = load_chat_config(
                            db, user_id=user_id, is_sys_admin=is_admin, model_id=pick["id"]
                        )
                    else:
                        requested_cfg = load_chat_config(
                            db, user_id=user_id, is_sys_admin=is_admin
                        )
            except AiChatNotConfiguredError as e:
                _fail(stream_id, str(e))
                return
            except Exception:  # noqa: BLE001
                logger.exception("resolve chat model failed")
                requested_cfg = None

            if image_urls:
                try:
                    chat_cfg = requested_cfg or load_chat_config(
                        db, user_id=user_id, is_sys_admin=is_admin
                    )
                    plan = plan_image_input(
                        db,
                        image_urls=image_urls,
                        question=req.question,
                        chat_cfg=chat_cfg,
                        user_id=user_id,
                        is_sys_admin=is_admin,
                    )
                    if plan.mode == "reject":
                        _fail(stream_id, plan.error)
                        return
                    if plan.mode == "vision":
                        plan_images = plan.images
                    elif plan.mode == "describe":
                        plan_images = []
                        image_description = plan.description
                        caption_ids = turn_image_ids
                        if not caption_ids and req.session_id:
                            try:
                                caption_ids = attachment_image_ids(db, req.session_id)
                            except Exception:  # noqa: BLE001
                                caption_ids = []
                        for aid, cap in zip(caption_ids, plan.captions):
                            try:
                                set_attachment_caption(db, aid, cap)
                            except Exception:  # noqa: BLE001
                                logger.warning("persist image caption failed: %s", aid)
                except Exception:  # noqa: BLE001
                    logger.exception("image input planning failed; passing images through")
                    plan_images = image_urls

            trace_col.model = (requested_cfg.model or "") if requested_cfg else ""

            def _tool_executor(tc: dict) -> str:
                name = tc.get("name") or ""
                try:
                    args = json.loads(tc.get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}
                if is_ui_tool(name) or is_write_tool(name):
                    result, action = preview_tool_action(db, name, args, is_admin=is_admin)
                    if action:
                        store.append_event(stream_id, {"type": "ui_action", **action})
                    return result
                return execute_tool(db, name, args, actor_user_id=user_id)

            menu_hints = _build_menu_hints(db, role_codes)
            qa_events = answer_question(
                db,
                req.question,
                history=history,
                chat_cfg=requested_cfg,
                extra_context=attachment_ctx,
                page_context=page_context_text,
                image_urls=plan_images,
                image_description=image_description,
                user_id=user_id,
                is_sys_admin=is_admin,
                tools=get_tool_definitions(menu_hints=menu_hints),
                tool_executor=_tool_executor,
                thinking=req.thinking,
                max_tool_iterations=3,
            )
            store.append_event(stream_id, {"type": "engine", "engine": "chat"})
            for event in qa_events:
                if event.get("type") == "thinking":
                    thinking_parts.append(event.get("text", ""))
                    store.append_event(stream_id, {"type": "thinking", "text": event.get("text", "")})
                elif event.get("type") == "delta":
                    answer_parts.append(event.get("text", ""))
                    store.append_event(stream_id, {"type": "delta", "text": event.get("text", "")})
                    _persist_partial()
                elif event.get("type") == "error":
                    stream_error = str(event.get("message") or "").strip()
                    store.append_event(stream_id, event)
                else:
                    store.append_event(stream_id, event)
                trace_col.on_event(event)
        except Exception as e:  # noqa: BLE001
            logger.exception("qa generation failed")
            store.append_event(stream_id, {"type": "error", "message": str(e)})
        else:
            if not answer_parts:
                if stream_error:
                    logger.warning(
                        "qa ended without answer (session=%s stream_error=%s)",
                        req.session_id, stream_error[:200],
                    )
                else:
                    logger.warning("qa produced empty answer (session=%s)", req.session_id)
                    store.append_event(
                        stream_id,
                        {
                            "type": "error",
                            "message": (
                                "本轮未生成回答：模型返回内容为空。"
                                "请重试；若连续多次出现，请到「模型配置」检查该模型的服务配置，"
                                "或切换其他模型后再试。"
                            ),
                        },
                    )
        finally:
            if session and req.session_id:
                try:
                    _persist_partial(force=True)
                    if not assistant_message_id and (answer_parts or refs):
                        saved = append_message(
                            db,
                            user_id,
                            req.session_id,
                            "assistant",
                            "".join(answer_parts),
                            refs=refs,
                            thinking="".join(thinking_parts) if thinking_parts else None,
                        )
                        assistant_message_id = saved.get("id") or ""
                except Exception as e:  # noqa: BLE001
                    logger.warning("persist assistant failed: %s", e)
                try:
                    save_trace(db, trace_col, message_id=assistant_message_id)
                except Exception as e:  # noqa: BLE001
                    logger.warning("persist chat trace failed: %s", e)
            store.append_event(
                stream_id,
                {
                    "type": "done",
                    "message_id": assistant_message_id,
                    "user_message_id": user_message_id,
                },
            )
            store.mark_done(stream_id)
    except Exception as e:  # noqa: BLE001
        logger.exception("qa generation crashed")
        try:
            _fail(stream_id, str(e))
        except Exception:  # noqa: BLE001
            pass
    finally:
        db.close()


@router.post("/qa/stream")
def qa_stream(
    req: QARequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> StreamingResponse:
    stream_id = store.new_stream_id()
    store.start_stream(stream_id, {"user_id": current_user.user.id})
    store.append_event(stream_id, {"type": "stream_meta", "stream_id": stream_id})

    t = threading.Thread(
        target=_run_generation,
        args=(
            req,
            current_user.user.id,
            _is_admin(current_user),
            stream_id,
            current_user.role_codes,
        ),
        daemon=True,
    )
    t.start()

    def generator() -> Iterator[str]:
        offset = 0
        while True:
            events = store.read_events(stream_id, after=offset)
            for ev in events:
                yield _sse(ev)
            offset += len(events)
            if store.is_done(stream_id):
                tail = store.read_events(stream_id, after=offset)
                for ev in tail:
                    yield _sse(ev)
                return
            time.sleep(0.05)

    return StreamingResponse(
        generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "X-Stream-Id": stream_id,
        },
    )


@router.get("/qa/stream/{stream_id}")
def resume_stream(stream_id: str, after: int = 0) -> StreamingResponse:
    if not store.get_meta(stream_id) and store.stream_length(stream_id) == 0:
        raise HTTPException(status_code=404, detail="流不存在或已过期")

    def generator() -> Iterator[str]:
        offset = int(after)
        idle_polls = 0
        while True:
            events = store.read_events(stream_id, after=offset)
            for ev in events:
                yield _sse(ev)
            offset += len(events)
            if events:
                idle_polls = 0
            else:
                idle_polls += 1
            if store.is_done(stream_id):
                tail = store.read_events(stream_id, after=offset)
                for ev in tail:
                    yield _sse(ev)
                return
            if store.stream_idle_seconds(stream_id) > store.STREAM_DEAD_IDLE_SECONDS:
                yield _sse({"type": "error", "message": "流已失活"})
                return
            if idle_polls > 2000:
                yield _sse({"type": "error", "message": "流已失活"})
                return
            time.sleep(0.05)

    return StreamingResponse(
        generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/qa/answer")
def qa_answer(
    req: QARequest,
    timeout_seconds: int = Query(300, ge=1, le=900),
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    stream_id = store.new_stream_id()
    store.start_stream(stream_id, {"user_id": current_user.user.id})
    thread = threading.Thread(
        target=_run_generation,
        args=(
            req,
            current_user.user.id,
            _is_admin(current_user),
            stream_id,
            current_user.role_codes,
        ),
        daemon=True,
    )
    thread.start()
    thread.join(timeout=timeout_seconds)
    if thread.is_alive():
        store.append_event(stream_id, {"type": "error", "message": "问答生成超时"})
        store.append_event(stream_id, {"type": "done"})
        store.mark_done(stream_id)

    events: list[dict] = []
    offset = 0
    deadline = time.time() + 5
    while time.time() < deadline:
        batch = store.read_events(stream_id, after=offset)
        events.extend(batch)
        offset += len(batch)
        if store.is_done(stream_id) and not batch:
            break
        time.sleep(0.02)

    answer_parts: list[str] = []
    sources: list[dict] = []
    errors: list[str] = []
    for ev in events:
        kind = ev.get("type")
        if kind == "delta":
            answer_parts.append(ev.get("text", ""))
        elif kind == "context":
            sources = ev.get("hits") or []
        elif kind == "error":
            errors.append(ev.get("message", ""))
    answer = "".join(answer_parts)
    if errors and not answer:
        raise HTTPException(status_code=500, detail="问答生成失败：" + "；".join(errors))
    return {
        "success": True,
        "data": {"answer": answer, "sources": sources, "stream_id": stream_id},
    }


__all__ = ["router"]
