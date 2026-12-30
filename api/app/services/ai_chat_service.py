"""智能问答核心服务（迁移自 kb-compilation 的 chat.py + chat_sessions.py）。

包含：
- ChatConfig / ChatMessage / ChatClient：OpenAI 兼容流式对话（思考过程、工具调用、重试）
- build_messages / answer_question：系统提示词、附件/图片注入、工具循环
- 会话/消息/附件 CRUD、标题生成、推荐问题、追问建议、反馈、搜索、分叉、回退
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import os
import random
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator

import httpx
from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from ..models.ai_chat import (
    MAX_ATTACHMENT_BYTES,
    AiChatAttachment,
    AiChatMessage,
    AiChatSession,
    new_attachment_id,
    new_message_id,
    new_session_id,
)
from .ai_chat_trace import trace_ui_payloads
from .ai_model_service import resolve_model_config
from .document_graph_service import build_knowledge_context
from .tool_cards import build_card

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = 120.0
MAX_EMPTY_RETRIES = 2
MAX_REPEATED_TOOL_ROUNDS = 2
MAX_TOOL_OUTPUT_CHARS = 12000
MAX_CONTEXT_TOKENS = 60000
_EMPTY_NUDGE = "请直接给出你的完整回答（纯文本），不要调用工具。"
_FINAL_ANSWER_NUDGE = (
    "检索轮次已达上限。请立即基于以上已获取的全部工具结果作答："
    "整合已有信息给出完整回答；未能核验的部分明确说明，不要再请求任何工具。"
)

IMAGE_CONTENT_PREFIX = "\n\n[用户上传图片内容]\n"


class AiChatNotConfiguredError(ValueError):
    """AI 助手缺少模型配置。"""


# ---------------------------------------------------------------------------
# ChatConfig / ChatMessage
# ---------------------------------------------------------------------------


@dataclass
class ChatConfig:
    base_url: str
    api_key: str
    model: str
    timeout: float = DEFAULT_TIMEOUT
    custom_headers: dict | None = None
    interface_type: str = "openai"
    supports_vision: bool | None = None
    max_tokens: int | None = None
    thinking_control: str = ""
    proxy: str = ""


@dataclass
class ChatMessage:
    role: str  # system / user / assistant / tool
    content: str
    images: list[str] | None = None
    tool_calls: list[dict] | None = None
    tool_call_id: str | None = None


def load_chat_config(
    db: Session | None = None,
    *,
    user_id: str = "",
    is_sys_admin: bool = False,
    model_id: str | None = None,
) -> ChatConfig:
    """解析问答模型配置：模型注册表（personal > system）优先，环境变量兜底。"""
    resolved = None
    if db is not None:
        try:
            resolved = resolve_model_config(
                db,
                "chat",
                caller_user_id=user_id,
                is_sys_admin=is_sys_admin,
                model_id=model_id,
            )
        except Exception:  # noqa: BLE001
            logger.warning("failed to resolve chat model; using env fallback", exc_info=True)
    if resolved and resolved.get("base_url"):
        return ChatConfig(
            base_url=resolved["base_url"],
            api_key=resolved.get("api_key") or "",
            model=resolved.get("model") or "",
            custom_headers=resolved.get("custom_headers") or None,
            interface_type=(resolved.get("interface_type") or "openai"),
            supports_vision=resolved.get("supports_vision"),
            max_tokens=resolved.get("max_tokens"),
            thinking_control=(resolved.get("thinking_control") or ""),
        )
    if model_id:
        raise AiChatNotConfiguredError("指定的模型不存在或不可用，请重新选择模型")

    base_url = (os.getenv("OPENAI_BASE_URL") or os.getenv("AI_CHAT_API_ENDPOINT") or "").strip()
    api_key = (os.getenv("OPENAI_API_KEY") or os.getenv("AI_CHAT_API_KEY") or "").strip()
    model = (os.getenv("OPENAI_MODEL") or os.getenv("AI_CHAT_MODEL") or "").strip()
    if not base_url or not model:
        raise AiChatNotConfiguredError(
            "未配置问答模型：请在「模型配置」中添加对话模型并设为默认模型"
        )
    return ChatConfig(base_url=base_url, api_key=api_key, model=model, supports_vision=False)


# ---------------------------------------------------------------------------
# Prompt helpers
# ---------------------------------------------------------------------------

_THINK_PAIR_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_THINK_CLOSE_RE = re.compile(r"</think>", re.IGNORECASE)


def strip_think_blocks(text: str) -> str:
    if not text or ("<think>" not in text and "</think>" not in text):
        return text
    cleaned = _THINK_PAIR_RE.sub("", text)
    if _THINK_CLOSE_RE.search(cleaned):
        cleaned = _THINK_CLOSE_RE.split(cleaned)[-1]
    return cleaned.strip()


LANGUAGE_INSTRUCTIONS = (
    "语言规范（必须遵守）：你的思考过程（推理内容）与最终回答都必须使用简体中文。"
    "无论用户用什么语言提问、工具结果用什么语言呈现，都先用简体中文组织推理，再用简体中文作答，不要用英文思考。"
    "代码、命令、专有名词、技术标识符与原文引文可保留原语言。"
)


def language_instructions(language: str = "zh-CN") -> str:
    return LANGUAGE_INSTRUCTIONS if (language or "").strip().lower().startswith("zh") else ""


PROMPT_PLACEHOLDERS = ("query", "contexts", "current_time", "current_week", "language")


def render_prompt_placeholders(
    template: str,
    *,
    query: str = "",
    contexts: str = "",
    language: str = "zh-CN",
    now: float | None = None,
) -> str:
    if "{{" not in template:
        return template
    dt_obj = dt.datetime.fromtimestamp(now) if now is not None else dt.datetime.now()
    week_cn = ("星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日")
    values = {
        "query": query,
        "contexts": contexts,
        "current_time": dt_obj.strftime("%Y-%m-%d %H:%M:%S"),
        "current_week": week_cn[dt_obj.weekday()],
        "language": language,
    }
    out = template
    for key, val in values.items():
        out = out.replace("{{" + key + "}}", val)
    return out


SYSTEM_PROMPT = (
    "你是「线路防雷智能助手」，服务于电力线路防雷业务系统。\n"
    "你可以调用工具查询系统内的杆塔型号、线路、用户、系统参数、ATP 模型等业务数据，"
    "也可以调用 search_knowledge_docs 检索系统知识文档（专有名词解释、计算口径、整体功能逻辑、页面使用方法等）。\n"
    "回答要求：\n"
    "1. 涉及系统内数据时，优先调用工具获取真实数据，不要编造；\n"
    "2. 涉及系统功能、术语、计算口径、页面使用方法时，优先参考系统知识文档；\n"
    "3. 当提供当前页面上下文时，结合页面信息理解用户所指的词语或数据；\n"
    "4. 工具返回为空或信息不足时，明确说明，不要臆测；\n"
    "5. 回答使用简体中文，条理清晰、简洁准确；\n"
    "6. 不要向用户暴露工具的内部名称或原始 JSON，除非用户明确要求。"
)

VISUALIZATION_PROMPT = """<visualization>
前端图表渲染约定：回答中出现适合图表化的数据（分类计数、趋势对比、占比等）时，在文字结论之后追加一个 ```echarts 代码块，内容为一个 ECharts option 的纯 JSON（仅支持 JSON——不含函数/注释/尾逗号），图表类型限 bar / line / pie。要求：
- 数据必须来自本轮工具结果或用户消息中给出的数据，禁止编造数值；数据点过多时先聚合再作图；
- 坐标类对比优先 bar/line，占比构成用 pie；option 必须精简（只保留必要字段，≤60 行），避免因输出长度上限被截断；
- 回答较长时优先保证 echarts JSON 完整；
- 图表适配白色页面：不要设置 backgroundColor 为深色、不要设置 darkMode:true；标题/图例/坐标轴文字用深色（如 #333333）；
- 代码块前后各留一个空行；文字结论不能省略；
- 代码块语言标记必须写 `echarts`（不是 json/javascript）。
</visualization>"""


def build_messages(
    question: str,
    history: list[ChatMessage] | None = None,
    extra_context: str = "",
    image_urls: list[str] | None = None,
    image_description: str = "",
    language: str = "zh-CN",
    knowledge_context: str = "",
    page_context: str = "",
) -> list[ChatMessage]:
    system = SYSTEM_PROMPT
    if extra_context:
        system += "\n\n以下为本次会话上传的附件文档内容：\n" + extra_context
    system = render_prompt_placeholders(system, query=question, language=language)
    # LP-290：命中已发布知识文档及其双链关联关系时，注入 system 上下文供模型引用。
    if knowledge_context:
        system += "\n\n" + knowledge_context
    if page_context:
        system += (
            "\n\n以下为当前页面上下文（用户正在浏览的页面信息，回答时结合它理解用户所指的词语或数据）：\n"
            + page_context
        )
    lang_instr = language_instructions(language)
    if lang_instr and lang_instr not in system:
        system = system + "\n\n" + lang_instr
    if VISUALIZATION_PROMPT not in system:
        system = system + "\n\n" + VISUALIZATION_PROMPT
    messages = [ChatMessage(role="system", content=system)]
    messages.extend(history or [])
    user_content = question
    if image_description:
        user_content = user_content + IMAGE_CONTENT_PREFIX + image_description
    messages.append(ChatMessage(role="user", content=user_content, images=image_urls or None))
    return messages


# ---------------------------------------------------------------------------
# ChatClient
# ---------------------------------------------------------------------------


class ChatClient:
    """OpenAI-compatible streaming chat client."""

    def __init__(self, cfg: ChatConfig):
        self.cfg = cfg
        self.last_finish_reason: str | None = None

    def stream(
        self,
        messages: list[ChatMessage],
        temperature: float = 0.7,
        max_tokens: int | None = None,
        top_p: float | None = None,
        thinking: bool | None = None,
    ) -> Iterator[str]:
        for delta in self.stream_events(messages, temperature, max_tokens, top_p, thinking):
            if delta.get("type") == "delta":
                yield delta.get("text") or ""

    def stream_events(
        self,
        messages: list[ChatMessage],
        temperature: float = 0.7,
        max_tokens: int | None = None,
        top_p: float | None = None,
        thinking: bool | None = None,
        tools: list[dict] | None = None,
    ) -> Iterator[dict]:
        self.last_finish_reason = None
        if (self.cfg.interface_type or "openai").lower() == "oip":
            raise RuntimeError("当前版本仅支持 OpenAI 兼容接口（interface_type=openai）")
        if max_tokens is None:
            max_tokens = self.cfg.max_tokens or 4096
        eff_thinking = thinking
        if eff_thinking is None:
            tc = (self.cfg.thinking_control or "").strip().lower()
            if tc == "on":
                eff_thinking = True
            elif tc == "off":
                eff_thinking = False
        yield from self._stream_openai_stream(
            messages, temperature, max_tokens, top_p, eff_thinking, tools
        )

    def _stream_openai_stream(
        self,
        messages: list[ChatMessage],
        temperature: float,
        max_tokens: int,
        top_p: float | None,
        thinking: bool | None,
        tools: list[dict] | None,
    ) -> Iterator[dict]:
        endpoint = (self.cfg.base_url or "").rstrip("/")
        if not endpoint:
            raise RuntimeError("模型未配置端点地址")
        if not endpoint.endswith("/chat/completions"):
            endpoint += "/chat/completions"

        def _serialize(m: ChatMessage) -> dict:
            if m.images:
                parts: list[dict] = [{"type": "text", "text": m.content}]
                for url in m.images:
                    parts.append({"type": "image_url", "image_url": {"url": url}})
                content: Any = parts
            else:
                content = m.content
            out: dict = {"role": m.role, "content": content}
            if m.tool_calls:
                out["tool_calls"] = m.tool_calls
            if m.tool_call_id:
                out["tool_call_id"] = m.tool_call_id
            return out

        payload: dict[str, Any] = {
            "model": self.cfg.model,
            "messages": [_serialize(m) for m in messages],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": True,
        }
        if tools:
            payload["tools"] = tools
        if top_p is not None:
            payload["top_p"] = top_p
        if thinking is not None:
            payload["thinking"] = {"type": "enabled" if thinking else "disabled"}
            payload["enable_thinking"] = thinking
            if not thinking:
                payload["reasoning_effort"] = "none"
        headers = {"Content-Type": "application/json"}
        if self.cfg.api_key:
            headers["Authorization"] = f"Bearer {self.cfg.api_key}"
        if self.cfg.custom_headers:
            headers.update(self.cfg.custom_headers)

        tool_acc: dict[int, dict] = {}

        def _flush_tool_calls() -> Iterator[dict]:
            for idx in sorted(tool_acc):
                slot = tool_acc[idx]
                yield {
                    "type": "tool_call",
                    "id": slot.get("id") or "",
                    "name": slot.get("name") or "",
                    "arguments": slot.get("arguments") or "",
                }
            tool_acc.clear()

        with httpx.Client(timeout=self.cfg.timeout, proxy=self.cfg.proxy or None) as client:
            resp = None
            last_exc: Exception | None = None
            max_attempts = 5
            for attempt in range(max_attempts):
                try:
                    req = client.build_request("POST", endpoint, json=payload, headers=headers)
                    resp = client.send(req, stream=True)
                    resp.raise_for_status()
                    break
                except (httpx.HTTPStatusError, httpx.TransportError, httpx.HTTPError) as exc:
                    last_exc = exc
                    err_body = ""
                    if resp is not None:
                        try:
                            err_body = (resp.text or "")[:800]
                        except Exception:  # noqa: BLE001
                            err_body = ""
                        try:
                            resp.close()
                        except Exception:  # noqa: BLE001
                            pass
                        resp = None
                    status = getattr(getattr(exc, "response", None), "status_code", None)
                    if not err_body:
                        exc_resp = getattr(exc, "response", None)
                        if exc_resp is not None:
                            try:
                                err_body = (getattr(exc_resp, "text", "") or "")[:800]
                            except Exception:  # noqa: BLE001
                                err_body = ""
                    if (
                        status in (400, 422)
                        and "reasoning_effort" in payload
                        and "reasoning_effort" in (err_body or "")
                    ):
                        payload.pop("reasoning_effort", None)
                        continue
                    if status and 400 <= status < 500 and status not in (403, 408, 429):
                        if status == 404:
                            raise RuntimeError(
                                f"模型不可用：网关返回 404（模型不存在或地址错误）。"
                                f"当前模型名「{self.cfg.model}」，接口地址「{endpoint}」。"
                                f"请在「模型配置」中核对该模型名是否为网关实际支持的取值。"
                            ) from exc
                        raise
                    if attempt < max_attempts - 1:
                        if status in (403, 408, 429):
                            time.sleep(min(5 * (attempt + 1), 20) + random.random() * 2)
                        else:
                            time.sleep(1.5 * (attempt + 1) + random.random() * 0.5)
            if resp is None:
                status = getattr(getattr(last_exc, "response", None), "status_code", None)
                if status in (403, 408, 429, 503):
                    raise RuntimeError(
                        f"模型服务当前繁忙（HTTP {status} 限流/不可用），已自动重试 "
                        f"{max_attempts} 次仍未成功。请稍等 1-2 分钟后重新提问；"
                        f"若持续出现，请检查模型「{self.cfg.model}」的并发配额。"
                    ) from last_exc
                raise last_exc or RuntimeError("chat stream failed")
            try:
                for line in resp.iter_lines():
                    if not line:
                        continue
                    if line.startswith("data:"):
                        data = line[len("data:"):].strip()
                    else:
                        data = line.strip()
                    if data == "[DONE]":
                        break
                    try:
                        obj = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    choices = obj.get("choices") or []
                    if not choices:
                        continue
                    choice = choices[0]
                    finish_reason = choice.get("finish_reason")
                    if finish_reason:
                        self.last_finish_reason = str(finish_reason)
                    delta = choice.get("delta") or {}
                    text = delta.get("content") or ""
                    reasoning = delta.get("reasoning_content") or ""
                    if reasoning:
                        yield {"type": "thinking", "text": reasoning}
                    if text:
                        yield {"type": "delta", "text": text}
                    for tc in delta.get("tool_calls") or []:
                        idx = int(tc.get("index", 0))
                        slot = tool_acc.setdefault(idx, {})
                        if tc.get("id"):
                            slot["id"] = tc["id"]
                        fn = tc.get("function") or {}
                        if fn.get("name"):
                            slot["name"] = fn["name"]
                        if fn.get("arguments"):
                            slot["arguments"] = (slot.get("arguments") or "") + fn["arguments"]
                    if choice.get("finish_reason") == "tool_calls":
                        yield from _flush_tool_calls()
            finally:
                resp.close()
        yield from _flush_tool_calls()
        yield {"type": "done"}

    def chat(
        self,
        messages: list[ChatMessage],
        temperature: float = 0.7,
        max_tokens: int | None = None,
        top_p: float | None = None,
        thinking: bool | None = None,
    ) -> str:
        return strip_think_blocks(
            "".join(self.stream(messages, temperature, max_tokens, top_p, thinking))
        )

    def chat_with_finish_reason(
        self,
        messages: list[ChatMessage],
        temperature: float = 0.7,
        max_tokens: int | None = None,
        top_p: float | None = None,
        thinking: bool | None = None,
    ) -> tuple[str, str | None]:
        text = self.chat(messages, temperature, max_tokens, top_p, thinking)
        return text, self.last_finish_reason


# ---------------------------------------------------------------------------
# QA entry
# ---------------------------------------------------------------------------


def _stream_once(
    client: ChatClient,
    messages: list[ChatMessage],
    thinking: bool | None = None,
) -> Iterator[dict]:
    for ev in client.stream_events(messages, thinking=thinking):
        if ev.get("type") in ("delta", "thinking"):
            yield ev


def answer_question(
    db: Session,
    question: str,
    *,
    history: list[ChatMessage] | list[dict] | None = None,
    chat_cfg: ChatConfig | None = None,
    extra_context: str = "",
    page_context: str = "",
    image_urls: list[str] | None = None,
    image_description: str = "",
    user_id: str = "",
    is_sys_admin: bool = False,
    tools: list[dict] | None = None,
    tool_executor: Callable[[dict], str] | None = None,
    thinking: bool | None = None,
    max_tool_iterations: int = 3,
) -> Iterator[dict]:
    """问答流：构建消息 → LLM 流式（可选工具循环）。"""
    if chat_cfg is None:
        chat_cfg = load_chat_config(db, user_id=user_id, is_sys_admin=is_sys_admin)

    if history:
        normalized: list[ChatMessage] = [
            m if isinstance(m, ChatMessage) else ChatMessage(role=m["role"], content=m["content"])
            for m in history
        ]
    else:
        normalized = []

    knowledge_context = ""
    try:
        knowledge_query = f"{question}\n{page_context}" if page_context else question
        knowledge = build_knowledge_context(db, knowledge_query)
        if not knowledge.is_empty:
            knowledge_context = knowledge.text
    except Exception:  # noqa: BLE001
        # 知识库不可用/未建表时降级为原有问答，不阻断主链路
        logger.debug("knowledge context lookup skipped", exc_info=True)

    messages = build_messages(
        question,
        normalized,
        extra_context=extra_context,
        image_urls=image_urls,
        image_description=image_description,
        knowledge_context=knowledge_context,
        page_context=page_context,
    )
    client = ChatClient(chat_cfg)

    if not tools:
        yield {"type": "stage", "stage": "generation", "status": "running", "title": "正在生成回答…"}
        yield from _stream_once(client, messages, thinking=thinking)
        yield {"type": "stage", "stage": "generation", "status": "done", "title": "回答完成"}
        return

    max_rounds = max(1, int(max_tool_iterations or 1))
    empty_retries = 0
    last_tool_sig = ""
    same_tool_rounds = 0
    for round_idx in range(max_rounds):
        tool_calls: list[dict] = []
        buffered: list[dict] = []
        yield {
            "type": "stage",
            "stage": "generation",
            "status": "running",
            "title": f"正在生成回答…（第 {round_idx + 1} 轮）" if round_idx > 0 else "正在生成回答…",
        }
        for ev in client.stream_events(messages, tools=tools, thinking=thinking):
            etype = ev.get("type")
            if etype == "tool_call":
                tool_calls.append(ev)
            elif etype == "thinking":
                yield ev
            elif etype == "delta":
                buffered.append(ev)
        if not tool_calls:
            has_answer_text = any(
                ev.get("type") == "delta" and (ev.get("text") or "").strip() for ev in buffered
            )
            if not has_answer_text and empty_retries < MAX_EMPTY_RETRIES:
                empty_retries += 1
                logger.warning(
                    "agent round %d: empty answer, nudging LLM (retry %d/%d)",
                    round_idx + 1, empty_retries, MAX_EMPTY_RETRIES,
                )
                messages.append(ChatMessage(role="user", content=_EMPTY_NUDGE))
                continue
            for ev in buffered:
                yield ev
            break
        tool_sig = json.dumps(
            [
                {"name": tc.get("name") or "", "arguments": (tc.get("arguments") or "")[:200]}
                for tc in tool_calls
            ],
            ensure_ascii=False,
        )
        if tool_sig and tool_sig == last_tool_sig:
            same_tool_rounds += 1
        else:
            same_tool_rounds = 0
        last_tool_sig = tool_sig
        if same_tool_rounds >= MAX_REPEATED_TOOL_ROUNDS:
            logger.warning(
                "agent round %d: stuck loop (same tool calls %d consecutive rounds), stopping",
                round_idx + 1, same_tool_rounds,
            )
            for ev in buffered:
                yield ev
            break
        yield {
            "type": "tool_call",
            "tool_calls": [
                {
                    "id": tc.get("id") or f"call_{i}",
                    "name": tc.get("name") or "",
                    "arguments": tc.get("arguments") or "",
                }
                for i, tc in enumerate(tool_calls)
            ],
        }
        messages.append(
            ChatMessage(
                role="assistant",
                content="".join(ev.get("text") or "" for ev in buffered),
                tool_calls=[
                    {
                        "id": tc.get("id") or f"call_{i}",
                        "type": "function",
                        "function": {
                            "name": tc.get("name") or "",
                            "arguments": tc.get("arguments") or "",
                        },
                    }
                    for i, tc in enumerate(tool_calls)
                ],
            )
        )
        results: list[dict] = []
        durations: list[float] = []
        for i, tc in enumerate(tool_calls):
            t0 = time.time()
            error_msg = None
            try:
                result = (
                    tool_executor(tc)
                    if tool_executor
                    else f"工具不可用: 未配置执行器（{tc.get('name') or '?'}）"
                )
            except Exception as exc:  # noqa: BLE001
                logger.exception("tool call failed: %s", tc.get("name"))
                result = f"工具执行失败: {exc}"
                error_msg = str(exc)
            if result and len(result) > MAX_TOOL_OUTPUT_CHARS:
                result = (
                    result[:MAX_TOOL_OUTPUT_CHARS]
                    + f"\n…[工具输出已截断：原 {len(result)} 字符，仅保留前 {MAX_TOOL_OUTPUT_CHARS} 字符]"
                )
            durations.append(round(time.time() - t0, 2))
            results.append(
                {
                    "id": tc.get("id") or f"call_{i}",
                    "name": tc.get("name") or "",
                    "result": result,
                    "success": error_msg is None,
                    "error": error_msg or "",
                }
            )
            messages.append(
                ChatMessage(
                    role="tool",
                    content=result,
                    tool_call_id=tc.get("id") or f"call_{i}",
                )
            )
        yield {
            "type": "tool",
            "tool_calls": tool_calls,
            "results": results,
            "durations": durations,
            "cards": [
                build_card(
                    (tc.get("name") or ""),
                    tc.get("arguments") or "",
                    (results[i] or {}).get("result") if i < len(results) else "",
                )
                for i, tc in enumerate(tool_calls)
            ],
        }
        # 上下文窗口管理：粗估 token，超限时压缩最早的 tool 消息
        try:
            est_tokens = sum(_approx_token_count(m.content or "") for m in messages)
            if est_tokens > MAX_CONTEXT_TOKENS:
                for m in messages:
                    if m.role != "tool":
                        continue
                    if _approx_token_count(m.content or "") <= 400:
                        continue
                    m.content = (m.content or "")[:2000] + "\n…[工具结果已压缩以控制上下文]…" + (m.content or "")[-200:]
                    est_tokens = sum(_approx_token_count(x.content or "") for x in messages)
                    if est_tokens <= MAX_CONTEXT_TOKENS:
                        break
        except Exception:  # noqa: BLE001
            logger.debug("agent context compression skipped", exc_info=True)
    else:
        messages.append(ChatMessage(role="user", content=_FINAL_ANSWER_NUDGE))
        yield {
            "type": "stage",
            "stage": "generation",
            "status": "running",
            "title": "检索轮次已达上限，正在汇总作答…",
        }
        yield from _stream_once(client, messages, thinking=thinking)
    yield {"type": "stage", "stage": "generation", "status": "done", "title": "回答完成"}


def _approx_token_count(text: str) -> int:
    """粗略 token 估算：中文按 1 字 ≈ 1 token，英文按 4 字符 ≈ 1 token。"""
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return cjk + max(1, other // 4)


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


def _session_dict(s: AiChatSession) -> dict:
    state: dict | None = None
    if s.last_request_state:
        try:
            state = json.loads(s.last_request_state)
        except (TypeError, json.JSONDecodeError):
            state = None
    return {
        "id": s.id,
        "title": s.title,
        "pinned": bool(s.pinned),
        "parent_session_id": s.parent_session_id,
        "last_request_state": state,
        "created_at": s.created_at,
        "updated_at": s.updated_at,
    }


def create_session(
    db: Session,
    user_id: str,
    title: str | None = None,
    last_request_state: dict | None = None,
) -> dict:
    session = AiChatSession(
        id=new_session_id(),
        user_id=user_id,
        title=(title or "").strip() or "新会话",
        last_request_state=json.dumps(last_request_state, ensure_ascii=False) if last_request_state else None,
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return _session_dict(session)


def list_sessions(db: Session, user_id: str, page: int = 1, page_size: int = 50) -> dict:
    stmt = (
        select(AiChatSession)
        .where(AiChatSession.user_id == user_id)
        .order_by(AiChatSession.pinned.desc(), AiChatSession.updated_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = db.execute(stmt).scalars().all()
    total = db.execute(
        select(func.count()).select_from(AiChatSession).where(AiChatSession.user_id == user_id)
    ).scalar() or 0
    return {"items": [_session_dict(s) for s in rows], "total": total}


def get_session(db: Session, user_id: str, session_id: str) -> AiChatSession:
    s = db.execute(
        select(AiChatSession).where(
            AiChatSession.id == session_id, AiChatSession.user_id == user_id
        )
    ).scalars().first()
    if not s:
        raise HTTPException(status_code=404, detail=f"会话不存在: {session_id}")
    return s


def update_session(
    db: Session,
    user_id: str,
    session_id: str,
    title: str | None = None,
    pinned: bool | None = None,
    last_request_state: dict | None = None,
) -> dict:
    s = get_session(db, user_id, session_id)
    if title is not None:
        s.title = title.strip() or "新会话"
    if pinned is not None:
        s.pinned = 1 if pinned else 0
    if last_request_state is not None:
        s.last_request_state = json.dumps(last_request_state, ensure_ascii=False)
    s.updated_at = dt.datetime.now(dt.timezone.utc).isoformat()
    db.commit()
    db.refresh(s)
    return _session_dict(s)


def delete_session(db: Session, user_id: str, session_id: str) -> None:
    s = get_session(db, user_id, session_id)
    db.execute(delete(AiChatMessage).where(AiChatMessage.session_id == session_id))
    db.execute(delete(AiChatAttachment).where(AiChatAttachment.session_id == session_id))
    db.delete(s)
    db.commit()


def batch_delete_sessions(db: Session, user_id: str, session_ids: list[str]) -> int:
    if not session_ids:
        return 0
    db.execute(delete(AiChatMessage).where(AiChatMessage.session_id.in_(session_ids)))
    db.execute(delete(AiChatAttachment).where(AiChatAttachment.session_id.in_(session_ids)))
    result = db.execute(
        delete(AiChatSession).where(
            AiChatSession.id.in_(session_ids), AiChatSession.user_id == user_id
        )
    )
    db.commit()
    return result.rowcount or 0


def clear_session_messages(db: Session, user_id: str, session_id: str) -> None:
    get_session(db, user_id, session_id)
    db.execute(delete(AiChatMessage).where(AiChatMessage.session_id == session_id))
    s = db.execute(select(AiChatSession).where(AiChatSession.id == session_id)).scalars().first()
    if s:
        s.updated_at = dt.datetime.now(dt.timezone.utc).isoformat()
        db.commit()


# ---------------------------------------------------------------------------
# Messages
# ---------------------------------------------------------------------------


def _message_dict(db: Session, m: AiChatMessage) -> dict:
    refs = []
    if m.refs:
        try:
            refs = json.loads(m.refs)
        except (TypeError, json.JSONDecodeError):
            refs = []
    return {
        "id": m.id,
        "role": m.role,
        "content": m.content,
        "refs": refs,
        "thinking": m.thinking or None,
        "feedback": m.feedback or None,
        "feedback_at": m.feedback_at or None,
        "images": _message_images(db, m),
        "attachments": _message_attachments(db, m),
        "created_at": m.created_at,
    }


def _message_attachments(db: Session, m: AiChatMessage) -> list[dict]:
    if not (m.images or m.attachment_ids):
        return []
    try:
        if m.attachment_ids:
            ids = json.loads(m.attachment_ids) or []
        else:
            ids = json.loads(m.images or "[]") or []
    except (TypeError, json.JSONDecodeError):
        return []
    if not ids:
        return []
    rows = db.execute(select(AiChatAttachment).where(AiChatAttachment.id.in_(ids))).scalars().all()
    by_id = {a.id: a for a in rows}
    out = []
    for aid in ids:
        att = by_id.get(aid)
        if att:
            out.append(_attachment_dict(att))
    return out


def _message_images(db: Session, m: AiChatMessage) -> list[dict]:
    if not m.images:
        return []
    try:
        ids = json.loads(m.images) or []
    except (TypeError, json.JSONDecodeError):
        return []
    if not ids:
        return []
    import base64

    rows = db.execute(select(AiChatAttachment).where(AiChatAttachment.id.in_(ids))).scalars().all()
    by_id = {a.id: a for a in rows}
    out = []
    for aid in ids:
        att = by_id.get(aid)
        if not att or att.media_type != "image":
            continue
        item: dict = {"id": att.id, "file_name": att.file_name or "图片", "file_size": att.file_size or 0}
        if (att.file_size or 0) <= 300 * 1024:
            raw = _attachment_image_bytes(att)
            if raw:
                mime = IMAGE_MIME.get((att.file_ext or "").lower(), "image/png")
                item["url"] = f"data:{mime};base64," + base64.b64encode(raw).decode()
        out.append(item)
    return out


def load_messages(db: Session, user_id: str, session_id: str) -> list[dict]:
    get_session(db, user_id, session_id)
    rows = (
        db.execute(
            select(AiChatMessage)
            .where(AiChatMessage.session_id == session_id)
            .order_by(AiChatMessage.seq.asc())
        )
        .scalars()
        .all()
    )
    items = [_message_dict(db, m) for m in rows]
    traces = trace_ui_payloads(db, [m.id for m in rows if m.role == "assistant"])
    for item in items:
        payload = traces.get(item["id"])
        if not payload:
            continue
        if not item.get("thinking") and payload.get("thinking"):
            item["thinking"] = payload["thinking"]
        item["tool_events"] = payload["tool_events"]
        item["agent"] = payload["agent"]
        item["agent_stats"] = payload["agent_stats"]
    return items


def delete_message(db: Session, user_id: str, session_id: str, message_id: str) -> None:
    get_session(db, user_id, session_id)
    m = db.execute(
        select(AiChatMessage).where(
            AiChatMessage.id == message_id, AiChatMessage.session_id == session_id
        )
    ).scalars().first()
    if not m:
        raise HTTPException(status_code=404, detail=f"消息不存在: {message_id}")
    db.delete(m)
    db.commit()


def set_message_feedback(
    db: Session, user_id: str, session_id: str, message_id: str, feedback_type: str | None
) -> dict:
    get_session(db, user_id, session_id)
    m = db.execute(
        select(AiChatMessage).where(
            AiChatMessage.id == message_id, AiChatMessage.session_id == session_id
        )
    ).scalars().first()
    if not m:
        raise HTTPException(status_code=404, detail=f"消息不存在: {message_id}")
    if m.role != "assistant":
        raise HTTPException(status_code=400, detail="仅可对 AI 回复进行反馈")
    if feedback_type in ("like", "dislike"):
        m.feedback = feedback_type
        m.feedback_at = dt.datetime.now(dt.timezone.utc).isoformat()
    else:
        m.feedback = None
        m.feedback_at = None
    db.commit()
    db.refresh(m)
    return _message_dict(db, m)


def append_message(
    db: Session,
    user_id: str,
    session_id: str,
    role: str,
    content: str,
    refs: list[dict] | None = None,
    thinking: str | None = None,
    images: list[str] | None = None,
    attachment_ids: list[str] | None = None,
) -> dict:
    get_session(db, user_id, session_id)
    max_seq = db.execute(
        select(func.max(AiChatMessage.seq)).where(AiChatMessage.session_id == session_id)
    ).scalar() or 0
    msg = AiChatMessage(
        id=new_message_id(),
        session_id=session_id,
        seq=int(max_seq) + 1,
        role=role,
        content=content or "",
        refs=json.dumps(refs or [], ensure_ascii=False) if refs else None,
        thinking=thinking or None,
        images=json.dumps(images or [], ensure_ascii=False) if images else None,
        attachment_ids=json.dumps(attachment_ids or [], ensure_ascii=False) if attachment_ids else None,
    )
    db.add(msg)
    s = db.execute(select(AiChatSession).where(AiChatSession.id == session_id)).scalars().first()
    if s:
        s.updated_at = dt.datetime.now(dt.timezone.utc).isoformat()
        if role == "user" and (not s.title or s.title == "新会话"):
            s.title = (content or "")[:30] or "新会话"
    db.commit()
    db.refresh(msg)
    return _message_dict(db, msg)


def update_message(
    db: Session,
    user_id: str,
    session_id: str,
    message_id: str,
    content: str | None = None,
    refs: list[dict] | None = None,
    thinking: str | None = None,
) -> dict | None:
    get_session(db, user_id, session_id)
    msg = db.execute(
        select(AiChatMessage).where(
            AiChatMessage.id == message_id, AiChatMessage.session_id == session_id
        )
    ).scalars().first()
    if not msg:
        return None
    if content is not None:
        msg.content = content
    if refs is not None:
        msg.refs = json.dumps(refs, ensure_ascii=False) if refs else None
    if thinking is not None:
        msg.thinking = thinking or None
    s = db.execute(select(AiChatSession).where(AiChatSession.id == session_id)).scalars().first()
    if s:
        s.updated_at = dt.datetime.now(dt.timezone.utc).isoformat()
    db.commit()
    db.refresh(msg)
    return _message_dict(db, msg)


def get_context_messages(
    db: Session,
    session_id: str,
    limit: int = 20,
    *,
    with_image_captions: bool = False,
) -> list[dict]:
    rows = (
        db.execute(
            select(AiChatMessage)
            .where(AiChatMessage.session_id == session_id)
            .order_by(AiChatMessage.seq.desc())
            .limit(limit)
        )
        .scalars()
        .all()
    )
    out: list[dict] = []
    for m in reversed(rows):
        if with_image_captions and m.role == "user" and m.images:
            try:
                ids = json.loads(m.images) or []
            except (TypeError, json.JSONDecodeError):
                ids = []
            caps = image_caption_map(db, ids)
            desc = "\n".join(c for c in (caps.get(str(i), "") for i in ids) if c)
            if desc:
                out.append(
                    {
                        "role": m.role,
                        "content": (m.content or "") + IMAGE_CONTENT_PREFIX + desc,
                        "images": [],
                    }
                )
                continue
        out.append(_message_dict(db, m))
    return out


# ---------------------------------------------------------------------------
# LLM 增强：标题 / 推荐问题 / 追问建议
# ---------------------------------------------------------------------------


def _llm_client(db: Session, *, user_id: str = "", is_sys_admin: bool = False) -> ChatClient:
    cfg = load_chat_config(db, user_id=user_id, is_sys_admin=is_sys_admin)
    if not cfg.base_url:
        raise HTTPException(status_code=400, detail="未配置问答模型")
    return ChatClient(cfg)


def _llm_chat(
    db: Session,
    prompt: str,
    max_tokens: int,
    temperature: float = 0.7,
    retries: int = 3,
    min_len: int = 1,
    *,
    user_id: str = "",
    is_sys_admin: bool = False,
) -> str:
    client = _llm_client(db, user_id=user_id, is_sys_admin=is_sys_admin)
    last = ""
    for attempt in range(retries):
        try:
            last = client.chat(
                [
                    ChatMessage(
                        role="system",
                        content="你是智能问答助手。严格只输出最终结果本身，不要输出任何操作指令、任务描述或说明。",
                    ),
                    ChatMessage(role="user", content=prompt),
                ],
                temperature=temperature,
                max_tokens=max_tokens,
            ).strip()
        except Exception as e:  # noqa: BLE001
            logger.warning("llm_chat attempt %d failed: %s", attempt + 1, e)
            last = ""
        if len(last) >= min_len:
            return last
    return last


_TITLE_PROMPT_LEAK = (
    "被要求", "不超过", "直接输出", "不要引号", "不要标点", "每行一个", "字数", "生成简短",
)
_TITLE_THINK_PREFIX = (
    "好的", "我来", "让我", "分析一下", "首先", "接下来", "思考过程", "分析过程", "我需要", "根据要求",
)


def _validate_generated_title(raw: str) -> str:
    title = strip_think_blocks(raw or "")
    title = re.sub(r"</?think\s*>", "", title, flags=re.IGNORECASE)
    title = "".join(title.split())
    title = title.strip("'\"`“”‘’《》")[:20]
    title = title.rstrip("。！？!?,，、;；:：")
    if not title:
        return ""
    if any(n in title for n in _TITLE_PROMPT_LEAK):
        return ""
    if any(title.startswith(p) for p in _TITLE_THINK_PREFIX):
        return ""
    return title


def generate_title(
    db: Session, user_id: str, session_id: str, *, model_ctx: dict | None = None
) -> str:
    get_session(db, user_id, session_id)
    msgs = load_messages(db, user_id, session_id)
    first_user = next((m for m in msgs if m["role"] == "user"), None)
    if not first_user:
        return "新会话"
    prompt = (
        "为以下对话生成一个简短的中文会话标题，不超过 15 个字，不要引号，不要标点结尾，直接输出标题。\n"
        f"用户消息：{first_user['content'][:100]}"
    )
    ctx = model_ctx or {}
    try:
        title = _llm_chat(
            db,
            prompt,
            max_tokens=128,
            temperature=0.3,
            min_len=3,
            user_id=ctx.get("user_id", ""),
            is_sys_admin=ctx.get("is_admin", False),
        )
    except Exception:  # noqa: BLE001
        title = ""
    title = _validate_generated_title(title)
    if not title:
        title = (first_user["content"] or "").strip()[:20] or "新会话"
    update_session(db, user_id, session_id, title=title)
    return title


def recommended_questions(
    db: Session, count: int = 3, *, model_ctx: dict | None = None
) -> list[str]:
    """新会话推荐问题：优先 LLM 生成，失败回落内置业务问题。"""
    fallback = [
        "系统里有哪些线路？",
        "帮我查一下 500kV 的 ATP 模型",
        "系统里有哪些杆塔型号？",
    ]
    prompt = (
        "给出 3 个面向电力线路防雷业务系统的智能问答开场问题，每行一个，不要编号，直接输出问题。"
        "可涉及线路、杆塔型号、ATP 模型、防雷计算、系统参数等。"
    )
    ctx = model_ctx or {}
    try:
        text = _llm_chat(
            db,
            prompt,
            max_tokens=200,
            user_id=ctx.get("user_id", ""),
            is_sys_admin=ctx.get("is_admin", False),
        )
    except Exception:  # noqa: BLE001
        return fallback[:count]
    lines = [l.strip(" -·•") for l in text.splitlines() if l.strip()]
    noise = ("被要求", "每行一个", "不要编号", "直接输出", "确保问题", "开场问题", "输出问题")
    clean = [l for l in lines if not any(n in l for n in noise)]
    return clean[:count] or fallback[:count]


def follow_up_suggestions(
    db: Session,
    user_id: str,
    session_id: str,
    last_answer: str = "",
    count: int = 3,
    *,
    model_ctx: dict | None = None,
) -> list[str]:
    get_session(db, user_id, session_id)
    if not last_answer:
        return []
    prompt = (
        "根据以下 AI 回答内容，生成 3 个用户可能会追问的问题，每行一个，不要编号，"
        "直接输出问题。严禁输出任务指令、说明或「回答内容」原文。回答内容：\n"
        + last_answer[:500]
    )
    ctx = model_ctx or {}
    try:
        text = _llm_chat(
            db,
            prompt,
            max_tokens=200,
            user_id=ctx.get("user_id", ""),
            is_sys_admin=ctx.get("is_admin", False),
        )
    except Exception:  # noqa: BLE001
        return []
    lines = [l.strip(" -·•") for l in text.splitlines() if l.strip()]
    noise = (
        "我们需要", "我们被要求", "要求：", "每行一个", "不要编号", "直接输出",
        "回答内容", "基于这个简短的回答", "输出问题", "可能会追问的问题", "可能追问的问题", "生成 3 个",
    )
    clean: list[str] = []
    for l in lines:
        if any(n in l for n in noise):
            if "用户可能追问" in l:
                tail = l.split("用户可能追问", 1)[1].lstrip("：: ")
                for part in re.split(r"[？?。；;\n]", tail):
                    part = part.strip().strip("，, ")
                    if part and len(part) > 1:
                        clean.append(part if part.endswith("？") else part + "？")
            continue
        clean.append(l)
    return clean[:count]


# ---------------------------------------------------------------------------
# 附件
# ---------------------------------------------------------------------------

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}


def is_image_ext(ext: str) -> bool:
    return (ext or "").lower() in IMAGE_EXTS


def image_mime(ext: str) -> str:
    return IMAGE_MIME.get((ext or "").lower(), "image/png")


def _attachment_image_bytes(att: AiChatAttachment) -> bytes:
    return att.file_data or b""


def attachment_image_data_urls(db: Session, session_id: str, image_ids: list[str]) -> list[str]:
    if not image_ids:
        return []
    import base64

    rows = (
        db.execute(
            select(AiChatAttachment).where(
                AiChatAttachment.id.in_(list(image_ids)),
                AiChatAttachment.session_id == session_id,
                AiChatAttachment.media_type == "image",
            )
        )
        .scalars()
        .all()
    )
    by_id = {a.id: a for a in rows}
    out: list[str] = []
    for aid in image_ids:
        att = by_id.get(aid)
        if att is None:
            continue
        raw = _attachment_image_bytes(att)
        if raw:
            out.append(f"data:{image_mime(att.file_ext)};base64," + base64.b64encode(raw).decode("ascii"))
    return out


def image_caption_map(db: Session, image_ids: list[str]) -> dict[str, str]:
    if not image_ids:
        return {}
    rows = (
        db.execute(
            select(AiChatAttachment.id, AiChatAttachment.caption).where(
                AiChatAttachment.id.in_(list(image_ids))
            )
        )
        .all()
    )
    return {str(r[0]): (r[1] or "") for r in rows if (r[1] or "").strip()}


def set_attachment_caption(db: Session, attachment_id: str, caption: str) -> None:
    cap = (caption or "").strip()
    if not cap:
        return
    att = (
        db.execute(select(AiChatAttachment).where(AiChatAttachment.id == attachment_id))
        .scalars()
        .first()
    )
    if att is None:
        return
    att.caption = cap
    db.commit()


def _attachment_dict(a: AiChatAttachment) -> dict:
    return {
        "id": a.id,
        "session_id": a.session_id,
        "file_name": a.file_name,
        "file_ext": a.file_ext,
        "file_size": a.file_size,
        "media_type": a.media_type or "text",
        "created_at": a.created_at,
    }


def create_attachment(
    db: Session,
    user_id: str,
    session_id: str,
    file_name: str,
    file_ext: str,
    file_size: int,
    content: str,
    media_type: str = "text",
    file_data: bytes | None = None,
    caption: str | None = None,
    attach_id: str | None = None,
) -> dict:
    get_session(db, user_id, session_id)
    att = AiChatAttachment(
        id=attach_id or new_attachment_id(),
        session_id=session_id,
        user_id=user_id,
        file_name=file_name,
        file_ext=file_ext,
        file_size=file_size,
        media_type=media_type,
        content=content,
        file_data=file_data,
        caption=caption,
    )
    db.add(att)
    db.commit()
    db.refresh(att)
    return _attachment_dict(att)


def list_attachments(db: Session, user_id: str, session_id: str) -> list[dict]:
    get_session(db, user_id, session_id)
    rows = (
        db.execute(
            select(AiChatAttachment)
            .where(AiChatAttachment.session_id == session_id)
            .order_by(AiChatAttachment.created_at.asc())
        )
        .scalars()
        .all()
    )
    return [_attachment_dict(a) for a in rows]


def delete_attachment(db: Session, user_id: str, session_id: str, attachment_id: str) -> None:
    get_session(db, user_id, session_id)
    a = db.execute(
        select(AiChatAttachment).where(
            AiChatAttachment.id == attachment_id, AiChatAttachment.session_id == session_id
        )
    ).scalars().first()
    if not a:
        raise HTTPException(status_code=404, detail=f"附件不存在: {attachment_id}")
    db.delete(a)
    db.commit()


def get_attachment_content(db: Session, user_id: str, session_id: str, attachment_id: str) -> dict:
    get_session(db, user_id, session_id)
    a = db.execute(
        select(AiChatAttachment).where(
            AiChatAttachment.id == attachment_id, AiChatAttachment.session_id == session_id
        )
    ).scalars().first()
    if not a:
        raise HTTPException(status_code=404, detail=f"附件不存在: {attachment_id}")
    return {
        **(_attachment_dict(a)),
        "content": (a.content or "") if a.media_type != "image" else "",
    }


def attachment_contents(db: Session, session_id: str, max_chars: int = 6000) -> str:
    rows = (
        db.execute(
            select(AiChatAttachment)
            .where(AiChatAttachment.session_id == session_id)
            .order_by(AiChatAttachment.created_at.asc())
        )
        .scalars()
        .all()
    )
    parts = []
    budget = max_chars
    for a in rows:
        if a.media_type == "image":
            continue
        content = (a.content or "").strip()
        if not content:
            continue
        snippet = content[:budget]
        parts.append(f"【附件:{a.file_name}】\n{snippet}")
        budget -= len(snippet)
        if budget <= 0:
            break
    return "\n\n".join(parts)


def attachment_image_ids(db: Session, session_id: str) -> list[str]:
    rows = (
        db.execute(
            select(AiChatAttachment.id)
            .where(
                AiChatAttachment.session_id == session_id,
                AiChatAttachment.media_type == "image",
            )
            .order_by(AiChatAttachment.created_at.asc())
        )
        .scalars()
        .all()
    )
    return [str(r) for r in rows]


def attachment_images(db: Session, session_id: str) -> list[str]:
    rows = (
        db.execute(
            select(AiChatAttachment)
            .where(
                AiChatAttachment.session_id == session_id,
                AiChatAttachment.media_type == "image",
            )
            .order_by(AiChatAttachment.created_at.asc())
        )
        .scalars()
        .all()
    )
    import base64

    out = []
    for a in rows:
        raw = _attachment_image_bytes(a)
        if not raw:
            continue
        out.append(f"data:{image_mime(a.file_ext)};base64,{base64.b64encode(raw).decode('ascii')}")
    return out


# ---------------------------------------------------------------------------
# 消息搜索 / 分叉 / 回退
# ---------------------------------------------------------------------------


def search_messages(db: Session, user_id: str, keyword: str, limit: int = 20) -> list[dict]:
    if not keyword or not keyword.strip():
        return []
    kw = keyword.strip()
    rows = (
        db.execute(
            select(AiChatMessage)
            .join(AiChatSession, AiChatSession.id == AiChatMessage.session_id)
            .where(
                AiChatSession.user_id == user_id,
                or_(
                    AiChatMessage.content.ilike(f"%{kw}%"),
                    AiChatSession.title.ilike(f"%{kw}%"),
                ),
            )
            .order_by(AiChatMessage.created_at.desc(), AiChatMessage.id.desc())
            .limit(limit)
        )
        .scalars()
        .all()
    )
    out = []
    for m in rows:
        item = _message_dict(db, m)
        item["session_id"] = m.session_id
        item["session_title"] = ""
        s = db.execute(select(AiChatSession).where(AiChatSession.id == m.session_id)).scalars().first()
        if s:
            item["session_title"] = s.title
        out.append(item)
    return out


def fork_session(
    db: Session,
    user_id: str,
    session_id: str,
    message_id: str | None = None,
    title: str | None = None,
) -> dict:
    src = get_session(db, user_id, session_id)
    msgs = (
        db.execute(
            select(AiChatMessage)
            .where(AiChatMessage.session_id == session_id)
            .order_by(AiChatMessage.seq)
        )
        .scalars()
        .all()
    )
    cut_seq = None
    if message_id:
        hit = next((m for m in msgs if m.id == message_id), None)
        if not hit:
            raise HTTPException(status_code=404, detail=f"消息不存在: {message_id}")
        cut_seq = hit.seq
    new_id = new_session_id()
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    db.add(
        AiChatSession(
            id=new_id,
            user_id=user_id,
            title=(title or src.title) if msgs else (title or "新会话"),
            pinned=0,
            parent_session_id=session_id,
            created_at=now,
            updated_at=now,
        )
    )
    copied = 0
    for m in msgs:
        if cut_seq is not None and m.seq > cut_seq:
            break
        db.add(
            AiChatMessage(
                id=new_message_id(),
                session_id=new_id,
                seq=m.seq,
                role=m.role,
                content=m.content,
                refs=m.refs,
                thinking=m.thinking,
                created_at=m.created_at,
            )
        )
        copied += 1
    db.commit()
    return {
        "id": new_id,
        "title": (title or src.title) if msgs else (title or "新会话"),
        "parent_session_id": session_id,
        "message_count": copied,
        "created_at": now,
        "updated_at": now,
    }


def rewind_session(db: Session, user_id: str, session_id: str, message_id: str) -> dict:
    s = get_session(db, user_id, session_id)
    msgs = (
        db.execute(
            select(AiChatMessage)
            .where(AiChatMessage.session_id == session_id)
            .order_by(AiChatMessage.seq)
        )
        .scalars()
        .all()
    )
    hit = next((m for m in msgs if m.id == message_id), None)
    if not hit:
        raise HTTPException(status_code=404, detail=f"消息不存在: {message_id}")
    removed = (
        db.execute(
            delete(AiChatMessage).where(
                AiChatMessage.session_id == session_id, AiChatMessage.seq > hit.seq
            )
        ).rowcount or 0
    )
    s.updated_at = dt.datetime.now(dt.timezone.utc).isoformat()
    db.commit()
    return {"session_id": session_id, "removed": removed, "remaining": hit.seq + 1}


__all__ = [
    "AiChatNotConfiguredError",
    "ChatClient",
    "ChatConfig",
    "ChatMessage",
    "MAX_ATTACHMENT_BYTES",
    "answer_question",
    "append_message",
    "attachment_contents",
    "attachment_image_data_urls",
    "attachment_image_ids",
    "attachment_images",
    "batch_delete_sessions",
    "build_messages",
    "clear_session_messages",
    "create_attachment",
    "create_session",
    "delete_attachment",
    "delete_message",
    "delete_session",
    "follow_up_suggestions",
    "fork_session",
    "generate_title",
    "get_attachment_content",
    "get_context_messages",
    "get_session",
    "image_caption_map",
    "image_mime",
    "is_image_ext",
    "list_attachments",
    "list_sessions",
    "load_chat_config",
    "load_messages",
    "recommended_questions",
    "rewind_session",
    "search_messages",
    "set_attachment_caption",
    "set_message_feedback",
    "strip_think_blocks",
    "update_message",
    "update_session",
]
