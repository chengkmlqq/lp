"""图片问答链路（迁移自 kb-compilation 的 image_qa）。

处理顺序：
1. 对话模型支持视觉 → 图片作为 OpenAI content-array 的 image_url part 直接进模型；
2. 模型不支持视觉 → 用平台视觉模型分析图片产出 image_description，再以
   「[用户上传图片内容]」拼进 user 内容；
3. 都没有 → 明确拒绝。
"""
from __future__ import annotations

import base64
import io
import logging
from dataclasses import dataclass, field

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

NO_VISION_MESSAGE = "当前对话模型不支持图片输入，请在模型配置中选用支持视觉的对话模型"
MAX_DESCRIBE_IMAGES = 5


def document_image_data_url(raw: bytes, mime: str, max_edge: int = 0) -> str:
    if max_edge > 0:
        try:
            from PIL import Image, ImageOps

            with Image.open(io.BytesIO(raw)) as source:
                if max(source.size) > max_edge:
                    image = ImageOps.exif_transpose(source).convert("RGB")
                    image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
                    output = io.BytesIO()
                    image.save(output, format="JPEG", quality=90)
                    raw, mime = output.getvalue(), "image/jpeg"
        except (OSError, Image.DecompressionBombError):
            pass
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


@dataclass
class ImagePlan:
    mode: str = "none"  # none | vision | describe | reject
    images: list[str] = field(default_factory=list)
    captions: list[str] = field(default_factory=list)
    description: str = ""
    error: str = ""


def multimodal_supported(cfg) -> bool:
    return (getattr(cfg, "interface_type", "openai") or "openai").lower() != "oip"


def build_image_analysis_prompt(question: str) -> str:
    q = (question or "").strip()
    if not q:
        return (
            "请分析这张图片的内容。如果包含文字，请提取关键文字信息；"
            "如果是自然图片，请描述其主要内容。用简洁的中文回答。"
        )
    return (
        f"用户的问题是：{q}\n\n请分析图片中与用户问题相关的内容。"
        "如果图片包含文字/文档/表格，请提取与问题相关的关键信息。"
        "如果是自然图片/截图/图表，请描述与问题相关的视觉内容。"
        "用简洁的中文回答，只输出分析结果。"
    )


def describe_images(cfg, images: list[str], question: str, *, max_tokens: int = 500) -> list[str]:
    from .ai_chat_service import ChatClient, ChatMessage

    client = ChatClient(cfg)
    prompt = build_image_analysis_prompt(question)
    captions: list[str] = []
    for idx, url in enumerate(images[:MAX_DESCRIBE_IMAGES]):
        text = ""
        try:
            text = client.chat(
                [ChatMessage(role="user", content=prompt, images=[url])],
                temperature=0.3,
                max_tokens=max_tokens,
            ).strip()
        except Exception:  # noqa: BLE001
            logger.warning("image describe failed (index=%d)", idx, exc_info=True)
        captions.append(text)
    return captions


def resolve_vision_config(
    db: Session,
    *,
    user_id: str = "",
    is_sys_admin: bool = False,
):
    from .ai_chat_service import ChatConfig
    from .ai_model_service import resolve_vision_model_config

    try:
        resolved = resolve_vision_model_config(
            db,
            caller_user_id=user_id,
            is_sys_admin=is_sys_admin,
        )
    except Exception:  # noqa: BLE001
        logger.warning("vision model resolution failed", exc_info=True)
        return None
    if not resolved or not resolved.get("base_url"):
        return None
    return ChatConfig(
        base_url=resolved.get("base_url") or "",
        api_key=resolved.get("api_key") or "",
        model=resolved.get("model") or "",
        custom_headers=resolved.get("custom_headers") or None,
        interface_type=(resolved.get("interface_type") or "openai"),
        supports_vision=True,
        max_tokens=resolved.get("max_tokens"),
    )


def plan_image_input(
    db: Session,
    *,
    image_urls: list[str],
    question: str,
    chat_cfg,
    user_id: str = "",
    is_sys_admin: bool = False,
) -> ImagePlan:
    if not image_urls:
        return ImagePlan(mode="none")

    vision = getattr(chat_cfg, "supports_vision", None)
    if vision is not False and multimodal_supported(chat_cfg):
        return ImagePlan(mode="vision", images=list(image_urls))

    vision_cfg = resolve_vision_config(db, user_id=user_id, is_sys_admin=is_sys_admin)
    if vision_cfg is not None:
        captions = describe_images(vision_cfg, image_urls, question)
        description = "\n".join(c for c in captions if c)
        if description:
            return ImagePlan(
                mode="describe",
                images=list(image_urls),
                captions=captions,
                description=description,
            )

    return ImagePlan(mode="reject", images=list(image_urls), error=NO_VISION_MESSAGE)


__all__ = [
    "ImagePlan",
    "NO_VISION_MESSAGE",
    "build_image_analysis_prompt",
    "describe_images",
    "document_image_data_url",
    "multimodal_supported",
    "plan_image_input",
    "resolve_vision_config",
]
