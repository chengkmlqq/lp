"""AI 模型注册表服务（迁移自 kb-compilation 的 api/services/models.py）。

作用域：
- personal：仅创建者可见可用
- system：全平台共享（管理员维护）

运行时解析链：personal 默认 > system 默认 > 环境变量兜底。
api_key 使用系统参数加密模块（AES-256-GCM）加密落库，读取时掩码返回。
"""
from __future__ import annotations

import uuid

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from ..core.param_encryption import MASK, decrypt_value, encrypt_value, is_encrypted_value
from ..models.ai_model import AiModel

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MODEL_SCOPES = ("personal", "system")
MODEL_TYPES = ("chat", "embedding", "rerank", "vllm", "asr")

# (type, provider) -> default base URL
DEFAULT_PROVIDER_URLS: dict[tuple[str, str], str] = {
    ("chat", "openai"): "https://api.openai.com/v1",
    ("chat", "dashscope"): "https://dashscope.aliyuncs.com/compatible-mode/v1",
    ("chat", "deepseek"): "https://api.deepseek.com/v1",
    ("chat", "siliconflow"): "https://api.siliconflow.cn/v1",
    ("chat", "zhipu"): "https://open.bigmodel.cn/api/paas/v4",
    ("chat", "generic"): "",
    ("embedding", "openai"): "https://api.openai.com/v1",
    ("embedding", "dashscope"): "https://dashscope.aliyuncs.com/compatible-mode/v1",
    ("embedding", "siliconflow"): "https://api.siliconflow.cn/v1",
    ("embedding", "generic"): "",
    ("rerank", "jina"): "https://api.jina.ai/v1",
    ("rerank", "dashscope"): "https://dashscope.aliyuncs.com/compatible-mode/v1",
    ("rerank", "cohere"): "https://api.cohere.com/v1",
    ("rerank", "generic"): "",
    ("vllm", "generic"): "",
    ("asr", "openai"): "https://api.openai.com/v1",
    ("asr", "generic"): "",
}

PROVIDER_LABELS: dict[str, str] = {
    "openai": "OpenAI",
    "dashscope": "阿里云 DashScope",
    "deepseek": "DeepSeek",
    "siliconflow": "硅基流动 SiliconFlow",
    "zhipu": "智谱 AI",
    "jina": "Jina AI",
    "cohere": "Cohere",
    "generic": "通用 OpenAI 兼容",
}


# ---------------------------------------------------------------------------
# Encryption / masking
# ---------------------------------------------------------------------------


def encrypt_secret(value: str) -> str:
    if not value:
        return ""
    return encrypt_value(value)


def decrypt_secret(value: str | None) -> str:
    if not value:
        return ""
    if is_encrypted_value(value):
        plain = decrypt_value(value)
        return plain if plain is not None else ""
    # 兼容历史明文
    return value


def is_masked_value(value: str | None) -> bool:
    v = (value or "").strip()
    if not v:
        return False
    return v == MASK or "****" in v or "••••" in v


def mask_api_key(value: str | None) -> str:
    plain = decrypt_secret(value)
    if not plain:
        return ""
    if len(plain) <= 8:
        return "****"
    return f"{plain[:3]}****{plain[-4:]}"


# ---------------------------------------------------------------------------
# Serialization
# ---------------------------------------------------------------------------


def model_to_dict(m: AiModel) -> dict:
    return {
        "id": m.id,
        "scope": m.scope,
        "name": m.name,
        "display_name": m.display_name or "",
        "type": m.type,
        "source": m.source,
        "provider": m.provider or "",
        "description": m.description or "",
        "base_url": m.base_url or "",
        "interface_type": m.interface_type or "openai",
        "dimension": m.dimension,
        "supports_vision": bool(m.supports_vision),
        "custom_headers": m.custom_headers or {},
        "owner_user_id": m.owner_user_id or "",
        "owner_team_name": m.owner_team_name or "",
        "is_default": bool(m.is_default),
        "max_concurrency": m.max_concurrency,
        "min_interval_s": m.min_interval_s,
        "thinking_control": m.thinking_control,
        "max_tokens": m.max_tokens,
        "context_window_tokens": m.context_window_tokens,
        "status": m.status,
        "state": m.state,
        "api_key_masked": mask_api_key(m.api_key),
        "api_key_configured": bool(decrypt_secret(m.api_key)),
        "created_at": m.created_at.isoformat() if m.created_at else None,
        "updated_at": m.updated_at.isoformat() if m.updated_at else None,
    }


# ---------------------------------------------------------------------------
# Visibility / permission helpers
# ---------------------------------------------------------------------------


def can_manage(m: AiModel, caller_user_id: str, is_sys_admin: bool) -> bool:
    if is_sys_admin:
        return True
    if m.scope == "personal":
        return m.owner_user_id == caller_user_id
    if m.scope == "system":
        return False
    return False


def list_visible_models(
    db: Session,
    caller_user_id: str,
    is_sys_admin: bool,
    model_type: str | None = None,
    scope: str | None = None,
) -> list[dict]:
    clauses = [AiModel.scope == "system"]
    if caller_user_id:
        clauses.append(and_(AiModel.scope == "personal", AiModel.owner_user_id == caller_user_id))
    stmt = select(AiModel).where(and_(AiModel.state == "1", or_(*clauses)))
    if model_type:
        stmt = stmt.where(AiModel.type == model_type)
    if scope:
        stmt = stmt.where(AiModel.scope == scope)
    rows = (
        db.execute(
            stmt.order_by(AiModel.scope, AiModel.type, AiModel.is_default.desc(), AiModel.name)
        )
        .scalars()
        .all()
    )
    return [model_to_dict(m) for m in rows]


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------


def get_model(db: Session, model_id: str) -> AiModel | None:
    return (
        db.execute(select(AiModel).where(and_(AiModel.id == model_id, AiModel.state == "1")))
        .scalars()
        .first()
    )


def _clear_defaults(db: Session, scope: str, model_type: str, exclude_id: str | None = None) -> None:
    stmt = select(AiModel).where(
        and_(
            AiModel.state == "1",
            AiModel.scope == scope,
            AiModel.type == model_type,
            AiModel.is_default.is_(True),
        )
    )
    if exclude_id:
        stmt = stmt.where(AiModel.id != exclude_id)
    for row in db.execute(stmt).scalars().all():
        row.is_default = False


def create_model(
    db: Session,
    *,
    caller_user_id: str,
    is_sys_admin: bool,
    payload: dict,
) -> dict:
    scope = str(payload.get("scope") or "personal").strip().lower()
    if scope not in MODEL_SCOPES:
        raise ValueError(f"无效的模型级别: {scope}")
    model_type = str(payload.get("type") or "").strip().lower()
    if model_type not in MODEL_TYPES:
        raise ValueError(f"无效的模型类型: {model_type}")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("模型名称不能为空")

    if scope == "system" and not is_sys_admin:
        raise PermissionError("只有管理员可以创建系统级模型")

    owner_user_id = caller_user_id if scope == "personal" else ""
    if scope == "personal" and not caller_user_id:
        raise PermissionError("个人模型需要登录用户")

    raw_api_key = str(payload.get("api_key") or "").strip()
    interface_type = str(payload.get("interface_type") or "openai").strip() or "openai"
    if interface_type not in ("openai", "oip"):
        raise ValueError(f"无效的接口协议: {interface_type}（支持 openai / oip）")

    m = AiModel(
        id=uuid.uuid4().hex[:36],
        scope=scope,
        name=name,
        display_name=str(payload.get("display_name") or "").strip() or None,
        type=model_type,
        source=str(payload.get("source") or "remote").strip().lower() or "remote",
        provider=str(payload.get("provider") or "").strip() or None,
        description=str(payload.get("description") or "").strip() or None,
        base_url=str(payload.get("base_url") or "").strip() or None,
        api_key=encrypt_secret(raw_api_key) if raw_api_key else None,
        interface_type=interface_type,
        dimension=int(payload["dimension"]) if payload.get("dimension") not in (None, "") else None,
        supports_vision=bool(payload.get("supports_vision", False)),
        custom_headers=payload.get("custom_headers") or None,
        owner_user_id=owner_user_id or None,
        owner_team_name=None,
        is_default=bool(payload.get("is_default", False)),
        max_concurrency=(
            int(payload["max_concurrency"])
            if payload.get("max_concurrency") not in (None, "", 0)
            else None
        ),
        min_interval_s=(
            float(payload["min_interval_s"])
            if payload.get("min_interval_s") not in (None, "", 0)
            else None
        ),
        thinking_control=(
            str(payload["thinking_control"]).strip()
            if payload.get("thinking_control") not in (None, "")
            else None
        ),
        max_tokens=(
            int(payload["max_tokens"])
            if payload.get("max_tokens") not in (None, "", 0)
            else None
        ),
        context_window_tokens=(
            int(payload["context_window_tokens"])
            if payload.get("context_window_tokens") not in (None, "", 0)
            else None
        ),
        status="active",
        state="1",
    )
    if m.is_default:
        _clear_defaults(db, scope, model_type, exclude_id=m.id)
    db.add(m)
    db.commit()
    db.refresh(m)
    return model_to_dict(m)


def update_model(
    db: Session,
    model_id: str,
    *,
    caller_user_id: str,
    is_sys_admin: bool,
    payload: dict,
) -> dict:
    m = get_model(db, model_id)
    if not m:
        raise KeyError("模型不存在")
    if not can_manage(m, caller_user_id, is_sys_admin):
        raise PermissionError("无权修改该模型")

    if "scope" in payload:
        new_scope = str(payload.get("scope") or "").strip().lower()
        if new_scope not in MODEL_SCOPES:
            raise ValueError(f"无效的模型级别: {new_scope}")
        if new_scope != m.scope:
            if new_scope == "system" and not is_sys_admin:
                raise PermissionError("只有管理员可以将模型设为系统级")
            if new_scope == "personal":
                if not caller_user_id:
                    raise PermissionError("个人模型需要登录用户")
                m.owner_user_id = caller_user_id
            else:
                m.owner_user_id = None
            if m.is_default:
                _clear_defaults(db, new_scope, m.type, exclude_id=m.id)
            m.scope = new_scope

    if "name" in payload:
        v = str(payload.get("name") or "").strip()
        if not v:
            raise ValueError("模型名称不能为空")
        m.name = v
    if "type" in payload:
        new_type = str(payload.get("type") or "").strip()
        if not new_type:
            raise ValueError("模型类型不能为空")
        if new_type not in MODEL_TYPES:
            raise ValueError(f"无效的模型类型: {new_type}")
        if new_type != m.type:
            if new_type == "embedding" and not m.dimension:
                raise ValueError("切换为向量模型需要填写向量维度")
            _clear_defaults(db, m.scope, m.type, exclude_id=m.id)
            m.is_default = False
            m.type = new_type
    if "display_name" in payload:
        m.display_name = str(payload.get("display_name") or "").strip() or None
    if "description" in payload:
        m.description = str(payload.get("description") or "").strip() or None
    if "base_url" in payload:
        m.base_url = str(payload.get("base_url") or "").strip() or None
    if "provider" in payload:
        m.provider = str(payload.get("provider") or "").strip() or None
    if "interface_type" in payload:
        itype = str(payload.get("interface_type") or "openai").strip() or "openai"
        if itype not in ("openai", "oip"):
            raise ValueError(f"无效的接口协议: {itype}（支持 openai / oip）")
        m.interface_type = itype
    if "source" in payload:
        m.source = str(payload.get("source") or "remote").strip().lower() or "remote"
    if "dimension" in payload:
        m.dimension = (
            int(payload["dimension"]) if payload.get("dimension") not in (None, "") else None
        )
    if "supports_vision" in payload:
        m.supports_vision = bool(payload.get("supports_vision", False))
    if "custom_headers" in payload:
        m.custom_headers = payload.get("custom_headers") or None
    if "api_key" in payload:
        v = str(payload.get("api_key") or "").strip()
        if is_masked_value(v):
            pass  # 保持原密钥
        elif v:
            m.api_key = encrypt_secret(v)
        else:
            m.api_key = None
    if "is_default" in payload:
        want = bool(payload.get("is_default", False))
        if want and not m.is_default:
            _clear_defaults(db, m.scope, m.type, exclude_id=m.id)
            m.is_default = True
        elif not want:
            m.is_default = False
    if "max_concurrency" in payload:
        m.max_concurrency = (
            int(payload["max_concurrency"])
            if payload.get("max_concurrency") not in (None, "", 0)
            else None
        )
    if "min_interval_s" in payload:
        m.min_interval_s = (
            float(payload["min_interval_s"])
            if payload.get("min_interval_s") not in (None, "", 0)
            else None
        )
    if "thinking_control" in payload:
        m.thinking_control = (
            str(payload["thinking_control"]).strip()
            if payload.get("thinking_control") not in (None, "")
            else None
        )
    if "max_tokens" in payload:
        m.max_tokens = (
            int(payload["max_tokens"])
            if payload.get("max_tokens") not in (None, "", 0)
            else None
        )
    if "context_window_tokens" in payload:
        m.context_window_tokens = (
            int(payload["context_window_tokens"])
            if payload.get("context_window_tokens") not in (None, "", 0)
            else None
        )
    db.commit()
    db.refresh(m)
    return model_to_dict(m)


def copy_model(
    db: Session,
    model_id: str,
    *,
    caller_user_id: str,
    is_sys_admin: bool,
) -> dict:
    src = get_model(db, model_id)
    if not src:
        raise KeyError("模型不存在")
    visible = src.scope == "system" or src.owner_user_id == caller_user_id
    if not visible:
        raise PermissionError("无权复制该模型")

    taken_displays = {
        (m.display_name or m.name or "") for m in db.execute(select(AiModel)).scalars().all()
    }
    base_display = f"{src.display_name or src.name}-copy"
    display_name = base_display
    counter = 2
    while display_name in taken_displays:
        display_name = f"{base_display} {counter}"
        counter += 1

    clone = AiModel(
        id=uuid.uuid4().hex[:36],
        scope="personal" if not is_sys_admin else src.scope,
        name=src.name,
        display_name=display_name,
        type=src.type,
        source=src.source,
        provider=src.provider,
        description=src.description,
        base_url=src.base_url,
        api_key=src.api_key,
        interface_type=src.interface_type,
        dimension=src.dimension,
        supports_vision=src.supports_vision,
        custom_headers=src.custom_headers,
        owner_user_id=caller_user_id if (not is_sys_admin or src.scope == "personal") else None,
        owner_team_name=None,
        is_default=False,
        max_concurrency=src.max_concurrency,
        min_interval_s=src.min_interval_s,
        thinking_control=src.thinking_control,
        max_tokens=src.max_tokens,
        context_window_tokens=src.context_window_tokens,
        status="active",
        state="1",
    )
    db.add(clone)
    db.commit()
    db.refresh(clone)
    return model_to_dict(clone)


def delete_model(
    db: Session,
    model_id: str,
    *,
    caller_user_id: str,
    is_sys_admin: bool,
) -> None:
    m = get_model(db, model_id)
    if not m:
        raise KeyError("模型不存在")
    if not can_manage(m, caller_user_id, is_sys_admin):
        raise PermissionError("无权删除该模型")
    m.state = "0"
    db.commit()


def set_default(
    db: Session,
    model_id: str,
    *,
    caller_user_id: str,
    is_sys_admin: bool,
) -> dict:
    m = get_model(db, model_id)
    if not m:
        raise KeyError("模型不存在")
    if not can_manage(m, caller_user_id, is_sys_admin):
        raise PermissionError("无权设置默认模型")
    _clear_defaults(db, m.scope, m.type, exclude_id=m.id)
    m.is_default = True
    db.commit()
    db.refresh(m)
    return model_to_dict(m)


# ---------------------------------------------------------------------------
# Runtime resolution (personal > system > env)
# ---------------------------------------------------------------------------


def resolve_default_model(
    db: Session,
    model_type: str,
    *,
    caller_user_id: str = "",
    is_sys_admin: bool = False,
) -> AiModel | None:
    scopes: list[str] = []
    if caller_user_id:
        scopes.append("personal")
    scopes.append("system")
    for scope in scopes:
        cond = (
            (AiModel.owner_user_id == caller_user_id)
            if scope == "personal"
            else (AiModel.scope == "system")
        )
        row = (
            db.execute(
                select(AiModel).where(
                    and_(
                        AiModel.state == "1",
                        AiModel.scope == scope,
                        AiModel.type == model_type,
                        AiModel.is_default.is_(True),
                        cond,
                    )
                )
            )
            .scalars()
            .first()
        )
        if row:
            return row
    return None


def _model_to_config(m: AiModel) -> dict:
    return {
        "base_url": m.base_url or "",
        "api_key": decrypt_secret(m.api_key),
        "model": m.name,
        "dimension": m.dimension,
        "model_id": m.id,
        "scope": m.scope,
        "custom_headers": m.custom_headers or {},
        "interface_type": m.interface_type or "openai",
        "supports_vision": bool(m.supports_vision),
        "max_tokens": m.max_tokens,
        "context_window_tokens": m.context_window_tokens,
        "thinking_control": m.thinking_control or "",
    }


def resolve_model_config(
    db: Session,
    model_type: str,
    *,
    caller_user_id: str = "",
    is_sys_admin: bool = False,
    model_id: str | None = None,
) -> dict | None:
    if model_id:
        m = get_model(db, model_id)
        if not m or m.type != model_type or m.state != "1":
            return None
        # 可见性校验：系统级或本人个人级
        if m.scope == "personal" and m.owner_user_id != caller_user_id:
            return None
    else:
        m = resolve_default_model(
            db,
            model_type,
            caller_user_id=caller_user_id,
            is_sys_admin=is_sys_admin,
        )
    if not m:
        return None
    return _model_to_config(m)


def resolve_vision_model_config(
    db: Session,
    *,
    caller_user_id: str = "",
    is_sys_admin: bool = False,
    model_id: str = "",
) -> dict | None:
    if model_id:
        m = get_model(db, model_id)
        if not m or m.state != "1" or m.type not in ("chat", "vllm") or not m.supports_vision:
            return None
        if m.scope == "personal" and m.owner_user_id != caller_user_id:
            return None
        return _model_to_config(m)

    default = resolve_default_model(
        db, "chat", caller_user_id=caller_user_id, is_sys_admin=is_sys_admin
    )
    if default is not None and default.supports_vision:
        return _model_to_config(default)

    scopes: list[str] = []
    if caller_user_id:
        scopes.append("personal")
    scopes.append("system")
    for scope in scopes:
        cond = (
            (AiModel.owner_user_id == caller_user_id)
            if scope == "personal"
            else (AiModel.scope == "system")
        )
        row = (
            db.execute(
                select(AiModel)
                .where(
                    and_(
                        AiModel.state == "1",
                        AiModel.scope == scope,
                        AiModel.type.in_(("chat", "vllm")),
                        AiModel.supports_vision.is_(True),
                        cond,
                    )
                )
                .order_by(AiModel.is_default.desc())
            )
            .scalars()
            .first()
        )
        if row is not None:
            return _model_to_config(row)
    if is_sys_admin or not caller_user_id:
        row = (
            db.execute(
                select(AiModel)
                .where(
                    and_(
                        AiModel.state == "1",
                        AiModel.type.in_(("chat", "vllm")),
                        AiModel.supports_vision.is_(True),
                    )
                )
                .order_by(AiModel.is_default.desc(), AiModel.updated_at.desc())
            )
            .scalars()
            .first()
        )
        if row is not None:
            return _model_to_config(row)
    return None


__all__ = [
    "DEFAULT_PROVIDER_URLS",
    "MODEL_SCOPES",
    "MODEL_TYPES",
    "PROVIDER_LABELS",
    "can_manage",
    "copy_model",
    "create_model",
    "decrypt_secret",
    "delete_model",
    "encrypt_secret",
    "get_model",
    "is_masked_value",
    "list_visible_models",
    "mask_api_key",
    "model_to_dict",
    "resolve_default_model",
    "resolve_model_config",
    "resolve_vision_model_config",
    "set_default",
    "update_model",
]
