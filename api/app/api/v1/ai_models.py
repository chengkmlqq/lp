"""AI 模型注册表 API 路由（迁移自 kb-compilation 的 /api/v1/models）。

端点：
- GET    /ai-models                    可见模型列表（?type=&scope=）
- POST   /ai-models                    新建
- GET    /ai-models/providers          厂商预设（含默认地址）
- GET    /ai-models/export             导出（含明文 api_key，供迁移）
- POST   /ai-models/import             批量导入
- GET    /ai-models/{id}               详情
- PUT    /ai-models/{id}               更新
- DELETE /ai-models/{id}               删除（软删）
- POST   /ai-models/{id}/default       设为该作用域+类型默认
- POST   /ai-models/{id}/copy          复制
- POST   /ai-models/test               探测任意端点
- POST   /ai-models/{id}/debug         在线调试（chat/vllm/embedding/rerank）
"""
from __future__ import annotations

import base64
import json
import logging
import time
from typing import Any

import httpx
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from ...core.database import get_db
from ...core.dependencies import CurrentUser, get_current_user
from ...models.ai_model import AiModel
from ...services.ai_model_service import (
    DEFAULT_PROVIDER_URLS,
    MODEL_SCOPES,
    MODEL_TYPES,
    PROVIDER_LABELS,
    copy_model,
    create_model,
    decrypt_secret,
    delete_model,
    get_model,
    list_visible_models,
    model_to_dict,
    resolve_default_model,
    set_default,
    update_model,
)

router = APIRouter(prefix="/ai-models", tags=["ai-models"])
logger = logging.getLogger(__name__)


def _is_admin(current_user: CurrentUser) -> bool:
    return "admin" in current_user.role_codes


class ModelPayload(BaseModel):
    scope: str = "personal"
    name: str = ""
    display_name: str | None = None
    type: str = "chat"
    source: str = "remote"
    provider: str | None = None
    description: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    interface_type: str | None = "openai"
    dimension: int | None = None
    supports_vision: bool = False
    custom_headers: dict | None = None
    owner_team_name: str | None = None
    is_default: bool = False
    max_concurrency: int | None = None
    min_interval_s: float | None = None
    thinking_control: str | None = None
    max_tokens: int | None = None
    context_window_tokens: int | None = None


@router.get("/providers")
def providers() -> dict:
    items = []
    seen: set[str] = set()
    for (mtype, provider) in sorted(DEFAULT_PROVIDER_URLS):
        if provider in seen:
            continue
        seen.add(provider)
        items.append(
            {
                "value": provider,
                "label": PROVIDER_LABELS.get(provider, provider),
                "modelTypes": [t for (t, p) in DEFAULT_PROVIDER_URLS if p == provider],
                "defaultUrls": {
                    t: url for (t, p), url in DEFAULT_PROVIDER_URLS.items() if p == provider
                },
            }
        )
    return {"success": True, "data": {"items": items}}


@router.get("/export")
def export_models(
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    is_admin = _is_admin(current_user)
    clauses = [AiModel.state == "1"]
    if not is_admin:
        clauses.append(
            or_(
                AiModel.scope == "system",
                and_(AiModel.scope == "personal", AiModel.owner_user_id == current_user.user.id),
            )
        )
    rows = db.execute(select(AiModel).where(and_(*clauses))).scalars().all()
    items = []
    for m in rows:
        items.append(
            {
                "scope": m.scope,
                "name": m.name,
                "display_name": m.display_name or "",
                "type": m.type,
                "source": m.source or "remote",
                "provider": m.provider or "",
                "description": m.description or "",
                "base_url": m.base_url or "",
                "api_key": decrypt_secret(m.api_key) if m.api_key else "",
                "interface_type": m.interface_type or "openai",
                "dimension": m.dimension,
                "supports_vision": bool(m.supports_vision),
                "custom_headers": m.custom_headers or {},
                "is_default": bool(m.is_default),
                "max_concurrency": m.max_concurrency,
                "min_interval_s": m.min_interval_s,
                "thinking_control": m.thinking_control or "",
                "max_tokens": m.max_tokens,
                "context_window_tokens": m.context_window_tokens,
            }
        )
    return {"success": True, "data": {"models": items, "count": len(items)}}


class ModelImportPayload(BaseModel):
    models: list[ModelPayload] = []
    mode: str = "upsert"


@router.post("/import")
def import_models(
    req: ModelImportPayload,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    if req.mode not in ("upsert", "create"):
        raise HTTPException(status_code=400, detail=f"导入 mode 取值非法: {req.mode}（可选 upsert/create）")
    is_admin = _is_admin(current_user)
    created = 0
    updated = 0
    errors: list[dict] = []
    for i, p in enumerate(req.models):
        try:
            if not (p.name or "").strip() or not (p.type or "").strip():
                raise ValueError("name/type 不能为空")
            existing = (
                db.execute(
                    select(AiModel).where(
                        AiModel.name == p.name.strip(),
                        AiModel.type == p.type.strip(),
                        AiModel.state == "1",
                    )
                )
                .scalars()
                .first()
            )
            if existing:
                if req.mode == "create":
                    raise ValueError(f"已存在: {p.name}({p.type})")
                update_model(
                    db,
                    existing.id,
                    caller_user_id=current_user.user.id,
                    is_sys_admin=is_admin,
                    payload=p.model_dump(),
                )
                updated += 1
            else:
                create_model(
                    db,
                    caller_user_id=current_user.user.id,
                    is_sys_admin=is_admin,
                    payload=p.model_dump(),
                )
                created += 1
        except Exception as exc:  # noqa: BLE001
            errors.append({"index": i, "name": p.name, "error": str(exc)[:120]})
    return {"success": True, "data": {"created": created, "updated": updated, "errors": errors}}


@router.get("")
def list_models(
    type: str | None = None,
    scope: str | None = None,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    if type and type not in MODEL_TYPES:
        raise HTTPException(status_code=400, detail=f"无效的模型类型: {type}")
    if scope and scope not in MODEL_SCOPES:
        raise HTTPException(status_code=400, detail=f"无效的模型级别: {scope}")
    is_admin = _is_admin(current_user)
    items = list_visible_models(
        db,
        current_user.user.id,
        is_admin,
        model_type=type,
        scope=scope,
    )
    resolved = resolve_default_model(
        db,
        type or "chat",
        caller_user_id=current_user.user.id,
        is_sys_admin=is_admin,
    )
    return {
        "success": True,
        "data": {
            "items": items,
            "is_admin": is_admin,
            "resolved_default_id": resolved.id if resolved else None,
        },
    }


@router.post("")
def create_model_route(
    req: ModelPayload,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        item = create_model(
            db,
            caller_user_id=current_user.user.id,
            is_sys_admin=_is_admin(current_user),
            payload=req.model_dump(),
        )
        return {"success": True, "data": {"item": item}}
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{model_id}")
def model_detail(
    model_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    m = get_model(db, model_id)
    if not m:
        raise HTTPException(status_code=404, detail="模型不存在")
    visible = m.scope == "system" or m.owner_user_id == current_user.user.id
    if not visible:
        raise HTTPException(status_code=404, detail="模型不存在")
    return {"success": True, "data": {"item": model_to_dict(m)}}


@router.put("/{model_id}")
def update_model_route(
    model_id: str,
    req: ModelPayload,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        item = update_model(
            db,
            model_id,
            caller_user_id=current_user.user.id,
            is_sys_admin=_is_admin(current_user),
            payload=req.model_dump(exclude_unset=True),
        )
        return {"success": True, "data": {"item": item}}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/{model_id}")
def delete_model_route(
    model_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        delete_model(
            db,
            model_id,
            caller_user_id=current_user.user.id,
            is_sys_admin=_is_admin(current_user),
        )
        return {"success": True, "data": {"deleted": True}}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e


@router.post("/{model_id}/default")
def set_default_route(
    model_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        item = set_default(
            db,
            model_id,
            caller_user_id=current_user.user.id,
            is_sys_admin=_is_admin(current_user),
        )
        return {"success": True, "data": {"item": item}}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e


@router.post("/{model_id}/copy")
def copy_model_route(
    model_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        item = copy_model(
            db,
            model_id,
            caller_user_id=current_user.user.id,
            is_sys_admin=_is_admin(current_user),
        )
        return {"success": True, "data": {"item": item}}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


# ---------------------------------------------------------------------------
# Test / debug
# ---------------------------------------------------------------------------


class TestEndpointPayload(BaseModel):
    base_url: str = ""
    api_key: str = ""
    model: str = ""


def _probe_endpoint(base_url: str, api_key: str, model: str) -> dict:
    base = (base_url or "").strip().rstrip("/")
    if not base:
        return {"ok": False, "error": "缺少 base_url"}
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    # 1) 尝试 GET /models 列出模型
    try:
        with httpx.Client(timeout=15) as client:
            resp = client.get(f"{base}/models", headers=headers)
        if resp.status_code < 300:
            data = resp.json()
            models = [str(x.get("id") or "") for x in (data.get("data") or []) if isinstance(x, dict)]
            return {
                "ok": True,
                "kind": "models",
                "models": models[:50],
                "model_matches": (model in models) if model else None,
            }
    except Exception:  # noqa: BLE001
        pass
    # 2) 回退：发一条最小 chat completion
    try:
        with httpx.Client(timeout=30) as client:
            resp = client.post(
                f"{base}/chat/completions",
                headers=headers,
                json={
                    "model": model,
                    "messages": [{"role": "user", "content": "ping"}],
                    "max_tokens": 8,
                    "stream": False,
                },
            )
        if resp.status_code < 300:
            return {"ok": True, "kind": "chat", "model_matches": True}
        return {"ok": False, "error": f"HTTP {resp.status_code}: {resp.text[:200]}"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)[:300]}


@router.post("/test")
def test_endpoint(payload: TestEndpointPayload) -> dict:
    base_url = payload.base_url.strip()
    if not base_url:
        raise HTTPException(status_code=400, detail="缺少 base_url")
    if not payload.model.strip():
        raise HTTPException(status_code=400, detail="缺少 model")
    result = _probe_endpoint(base_url, payload.api_key.strip(), payload.model.strip())
    return {"success": bool(result.get("ok")), "data": result}


DEBUG_MAX_INPUT_BYTES = 64 * 1024
DEBUG_MAX_FILE_BYTES = 20 * 1024 * 1024


def _rerank_endpoint(base_url: str) -> str:
    b = (base_url or "").rstrip("/")
    return b if b.endswith("/rerank") else f"{b}/rerank"


def _parse_debug_options(raw: str) -> dict:
    if not raw.strip():
        return {}
    try:
        opts = json.loads(raw)
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"options 不是合法 JSON: {e}") from e
    if not isinstance(opts, dict):
        raise HTTPException(status_code=400, detail="options 必须是 JSON 对象")
    if opts.get("max_tokens") is not None and not 1 <= int(opts["max_tokens"]) <= 8192:
        raise HTTPException(status_code=400, detail="max_tokens 必须在 1-8192 之间")
    if opts.get("temperature") is not None and not 0 <= float(opts["temperature"]) <= 2:
        raise HTTPException(status_code=400, detail="temperature 必须在 0-2 之间")
    if opts.get("top_p") is not None and not 0 < float(opts["top_p"]) <= 1:
        raise HTTPException(status_code=400, detail="top_p 必须在 (0,1] 之间")
    return opts


@router.post("/{model_id}/debug")
def debug_model(
    model_id: str,
    input: str = Form(""),
    options: str = Form(""),
    documents: str = Form(""),
    file: UploadFile | None = File(None),
    model_type: str = Form(""),
    base_url: str = Form(""),
    api_key: str = Form(""),
    model: str = Form(""),
    interface_type: str = Form(""),
    custom_headers: str = Form(""),
    dimension: int | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    started = time.monotonic()
    m = get_model(db, model_id)
    if not m:
        raise HTTPException(status_code=404, detail="模型不存在")
    visible = m.scope == "system" or m.owner_user_id == current_user.user.id
    if not visible:
        raise HTTPException(status_code=404, detail="模型不存在")
    if len(input.encode("utf-8")) > DEBUG_MAX_INPUT_BYTES:
        raise HTTPException(status_code=400, detail="input 过长")

    opts = _parse_debug_options(options)
    docs: list[str] = []
    if documents.strip():
        try:
            docs = json.loads(documents)
        except json.JSONDecodeError as e:
            raise HTTPException(status_code=400, detail="documents 必须是 JSON 字符串数组") from e
        if not isinstance(docs, list) or not all(isinstance(d, str) for d in docs):
            raise HTTPException(status_code=400, detail="documents 必须是 JSON 字符串数组")

    file_bytes = b""
    file_name = ""
    if file is not None:
        file_bytes = file.file.read(DEBUG_MAX_FILE_BYTES + 1)
        if len(file_bytes) > DEBUG_MAX_FILE_BYTES:
            raise HTTPException(status_code=400, detail="文件不能超过 20 MB")
        file_name = file.filename or ""

    mtype = model_type.strip() or (m.type or "chat")
    base = (base_url.strip() or m.base_url or "").rstrip("/")
    if not base:
        raise HTTPException(status_code=400, detail="模型未配置端点地址")
    key = api_key.strip() or decrypt_secret(m.api_key)
    use_model = model.strip() or m.name
    itype = interface_type.strip() or m.interface_type or "openai"
    chdrs: dict | None = None
    if custom_headers.strip():
        try:
            parsed = json.loads(custom_headers)
        except json.JSONDecodeError as e:
            raise HTTPException(status_code=400, detail=f"custom_headers 不是合法 JSON: {e}") from e
        if not isinstance(parsed, dict):
            raise HTTPException(status_code=400, detail="custom_headers 必须是 JSON 对象")
        chdrs = parsed
    else:
        chdrs = m.custom_headers or None
    dim_value = dimension if dimension else m.dimension

    request_preview: dict[str, Any] = {
        "model_id": m.id,
        "model_name": use_model,
        "model_type": mtype,
        "provider": m.provider or "",
        "input": input,
        "options": opts,
    }
    if docs:
        request_preview["documents"] = docs
    if file_name:
        request_preview["file"] = {"name": file_name, "size": len(file_bytes)}
    if chdrs:
        request_preview["custom_header_names"] = sorted(chdrs.keys())
    observations: dict[str, Any] = {}

    def finish(ok: bool, raw: Any, err: str | None = None) -> dict:
        data: dict[str, Any] = {
            "ok": ok,
            "elapsed_ms": int((time.monotonic() - started) * 1000),
            "request": request_preview,
            "raw_response": raw,
            "observations": observations,
        }
        if err:
            data["error"] = err
        return {"success": True, "data": data}

    if mtype == "embedding":
        if not input.strip():
            raise HTTPException(status_code=400, detail="请输入要向量化的文本")
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        if chdrs:
            headers.update(chdrs)
        try:
            with httpx.Client(timeout=30) as client:
                resp = client.post(
                    f"{base}/embeddings",
                    headers=headers,
                    json={"model": use_model, "input": input.strip()},
                )
            if resp.status_code >= 300:
                return finish(False, None, f"embedding 端点返回 {resp.status_code}: {resp.text[:300]}")
            data = resp.json()
            vec = ((data.get("data") or [{}])[0]).get("embedding") or []
            observations["dimension"] = len(vec)
            return finish(True, vec)
        except Exception as e:  # noqa: BLE001
            return finish(False, None, str(e))

    if mtype == "rerank":
        if not input.strip() or not docs:
            raise HTTPException(status_code=400, detail="查询文本与候选文档不能为空")
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        if chdrs:
            headers.update(chdrs)
        body = {"model": use_model, "query": input.strip(), "documents": docs}
        try:
            with httpx.Client(timeout=30) as client:
                resp = client.post(_rerank_endpoint(base), json=body, headers=headers)
            if resp.status_code >= 300:
                return finish(False, None, f"rerank 端点返回 {resp.status_code}: {resp.text[:300]}")
            data = resp.json()
            results = data.get("results") or []
            observations["result_count"] = len(results)
            return finish(True, results)
        except Exception as e:  # noqa: BLE001
            return finish(False, None, str(e))

    if mtype == "asr":
        return finish(False, None, "当前版本暂不支持语音模型调试")

    # chat / vllm
    from ...services.ai_chat_service import ChatClient, ChatConfig, ChatMessage

    messages: list[ChatMessage] = []
    system_prompt = (opts.get("system_prompt") or "").strip()
    if system_prompt:
        messages.append(ChatMessage(role="system", content=system_prompt))
    if mtype == "vllm":
        if not file_bytes:
            raise HTTPException(status_code=400, detail="请上传图片文件")
        data_url = "data:image/jpeg;base64," + base64.b64encode(file_bytes).decode("ascii")
        messages.append(
            ChatMessage(role="user", content=input.strip() or "描述这张图片", images=[data_url])
        )
    else:
        if not input.strip():
            raise HTTPException(status_code=400, detail="请输入问题")
        messages.append(ChatMessage(role="user", content=input.strip()))

    client = ChatClient(
        ChatConfig(
            base_url=base,
            api_key=key or "",
            model=use_model,
            custom_headers=chdrs,
            interface_type=itype,
        )
    )
    thinking_val = opts.get("thinking")
    thinking: bool | None = thinking_val if isinstance(thinking_val, bool) else None
    observations["stream"] = True
    if thinking is not None:
        observations["requested_thinking"] = thinking
    observations["thinking_control"] = m.thinking_control or "none"
    try:
        answer_parts: list[str] = []
        reasoning_parts: list[str] = []
        for ev in client.stream_events(
            messages,
            temperature=float(opts.get("temperature") or 0.7),
            max_tokens=int(opts.get("max_tokens") or 1024),
            top_p=float(opts["top_p"]) if opts.get("top_p") is not None else None,
            thinking=thinking,
        ):
            if ev.get("type") == "thinking":
                reasoning_parts.append(ev.get("text") or "")
            elif ev.get("type") == "delta":
                answer_parts.append(ev.get("text") or "")
    except Exception as e:  # noqa: BLE001
        return finish(False, None, str(e))
    answer = "".join(answer_parts)
    reasoning = "".join(reasoning_parts)
    observations["reasoning_returned"] = bool(reasoning.strip())
    observations["reasoning_characters"] = len(reasoning)
    observations["answer_characters"] = len(answer)
    return finish(True, {"content": answer, "reasoning_content": reasoning})


__all__ = ["router"]
