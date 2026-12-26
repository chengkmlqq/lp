"""智能问答过程追踪（迁移自 kb-compilation 的 chat_trace）。

记录一次问答回合的思考过程 / 工具调用链 / 耗时，落库 ai_chat_traces；
历史会话加载时据此还原思考与工具时间线。
"""
from __future__ import annotations

import json
import time

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models.ai_chat import AiChatTrace, new_trace_id
from .tool_cards import build_card

MAX_ARG_CHARS = 2000
MAX_RESULT_CHARS = 3000
MAX_HIT_CONTENT_CHARS = 2000
MAX_THINK_CHARS = 60000


def _truncate(s: str, n: int) -> str:
    s = str(s or "")
    return s if len(s) <= n else s[:n] + f"…[截断 {len(s)} 字符]"


class TraceCollector:
    """收集一次问答回合（一个 assistant 消息）的过程事件。"""

    def __init__(
        self,
        *,
        session_id: str,
        user_id: str,
        trace_id: str = "",
        kind: str = "quick",
        question: str = "",
        model: str = "",
    ) -> None:
        self.session_id = session_id
        self.user_id = user_id
        self.trace_id = trace_id or new_trace_id()
        self.kind = kind
        self.question = question
        self.model = model
        self._t0 = time.monotonic()
        self.events: list[dict] = []
        self._thinking_parts: list[str] = []
        self.hits: list[dict] = []
        self._pending_tool_calls: dict[str, dict] = {}
        self._round = 0
        self._tool_calls_n = 0
        self._delta_chars = 0
        self.error: str | None = None
        self.done = False

    @property
    def thinking(self) -> str:
        return "".join(self._thinking_parts)[:MAX_THINK_CHARS]

    def _ms(self) -> int:
        return int((time.monotonic() - self._t0) * 1000)

    def on_event(self, ev: dict) -> None:
        t = ev.get("type")
        try:
            if t == "stage":
                self.events.append(
                    {"t": "stage", "stage": ev.get("stage"), "status": ev.get("status"), "ms": self._ms()}
                )
            elif t == "context":
                hits = ev.get("hits") or []
                for h in hits:
                    self.hits.append(
                        {
                            "chunk_id": h.get("chunk_id", ""),
                            "document_id": h.get("document_id", ""),
                            "score": round(float(h.get("score") or 0), 4),
                            "content": _truncate(h.get("content", ""), MAX_HIT_CONTENT_CHARS),
                        }
                    )
                self.events.append({"t": "context", "n": len(hits), "ms": self._ms()})
            elif t == "thinking":
                text = str(ev.get("text") or "")
                if text:
                    self._thinking_parts.append(text)
                self.events.append({"t": "thinking", "n": len(text), "ms": self._ms()})
            elif t == "tool_call":
                calls = ev.get("tool_calls") or []
                self._round += 1
                self._tool_calls_n += len(calls)
                for tc in calls:
                    cid = str(tc.get("id") or f"call_{self._tool_calls_n}")
                    entry = {
                        "t": "tool_call",
                        "round": self._round,
                        "ms": self._ms(),
                        "id": cid,
                        "name": tc.get("name", ""),
                        "arguments": _truncate(tc.get("arguments", ""), MAX_ARG_CHARS),
                    }
                    self.events.append(entry)
                    self._pending_tool_calls[cid] = entry
            elif t == "tool":
                results = ev.get("results") or []
                durations = ev.get("durations") or []
                for i, res in enumerate(results):
                    cid = str(res.get("id") or "")
                    call = self._pending_tool_calls.pop(cid, None) if cid else None
                    if call is None:
                        rname = str(res.get("name") or "")
                        for key, entry in list(self._pending_tool_calls.items()):
                            if not rname or entry.get("name") == rname:
                                cid, call = key, self._pending_tool_calls.pop(key)
                                break
                    call = call or {}
                    dur = float(durations[i]) if i < len(durations) else 0.0
                    self.events.append(
                        {
                            "t": "tool_result",
                            "round": call.get("round", self._round),
                            "ms": self._ms(),
                            "id": cid,
                            "name": res.get("name") or call.get("name", ""),
                            "success": bool(res.get("success", True)),
                            "error": str(res.get("error") or "")[:500] or None,
                            "elapsed_ms": int(dur * 1000),
                            "result": _truncate(res.get("result", ""), MAX_RESULT_CHARS),
                        }
                    )
            elif t == "delta":
                self._delta_chars += len(str(ev.get("text") or ""))
            elif t == "error":
                self.error = str(ev.get("message") or ev.get("error") or "")[:500] or self.error
                self.events.append({"t": "error", "ms": self._ms(), "message": self.error})
            elif t == "done":
                self.done = True
                self.events.append({"t": "done", "ms": self._ms()})
        except Exception:  # noqa: BLE001
            pass

    def summary(self) -> dict:
        rounds = max(self._round, 1 if self.done else 0)
        return {
            "rounds": rounds,
            "tool_calls": self._tool_calls_n,
            "retrieval_hits": len(self.hits),
            "thinking_chars": len(self.thinking),
            "answer_chars": self._delta_chars,
            "dur_ms": self._ms(),
            "error": self.error,
        }


def save_trace(db: Session, col: TraceCollector, message_id: str = "") -> str:
    try:
        if not col.session_id or not col.user_id:
            return ""
        summary = col.summary()
        trace = AiChatTrace(
            id=col.trace_id or new_trace_id(),
            trace_id=col.trace_id or "",
            session_id=col.session_id,
            message_id=message_id or "",
            user_id=col.user_id,
            kind=col.kind,
            question=str(col.question or "")[:2000],
            model=col.model or "",
            thinking=col.thinking or None,
            events=json.dumps(col.events, ensure_ascii=False) if col.events else None,
            hits=json.dumps(col.hits, ensure_ascii=False) if col.hits else None,
            summary=json.dumps(summary, ensure_ascii=False),
        )
        db.add(trace)
        db.commit()
        return trace.id
    except Exception:  # noqa: BLE001
        db.rollback()
        return ""


def trace_ui_payloads(db: Session, message_ids: list[str]) -> dict[str, dict]:
    """把 chat_trace 的时序事件还原成前端历史回看需要的过程字段。"""
    if not message_ids:
        return {}
    rows = (
        db.execute(select(AiChatTrace).where(AiChatTrace.message_id.in_(message_ids)))
        .scalars()
        .all()
    )
    out: dict[str, dict] = {}
    for tr in rows:
        mid = tr.message_id
        if not mid or mid in out:
            continue
        try:
            events = json.loads(tr.events or "[]")
        except (TypeError, json.JSONDecodeError):
            events = []
        try:
            summary = json.loads(tr.summary or "{}")
        except (TypeError, json.JSONDecodeError):
            summary = {}
        if not isinstance(events, list):
            events = []
        if not isinstance(summary, dict):
            summary = {}

        full_thinking = tr.thinking or ""
        tool_events: list[dict] = []
        by_call_id: dict[str, dict] = {}
        thinking_cursor = 0
        thinking_card: dict | None = None

        for ev in events:
            if not isinstance(ev, dict):
                continue
            t = ev.get("t")
            if t != "thinking" and thinking_card is not None:
                thinking_card["status"] = "done"
                thinking_card = None
            if t == "thinking":
                if thinking_card is None:
                    thinking_card = {
                        "id": f"hist_thinking_{tr.id}_{len(tool_events)}",
                        "name": "thinking",
                        "status": "running",
                        "result": "",
                        "startMs": ev.get("ms") or 0,
                    }
                    tool_events.append(thinking_card)
                try:
                    n = max(0, int(ev.get("n") or 0))
                except (TypeError, ValueError):
                    n = 0
                if n and full_thinking:
                    thinking_card["result"] += full_thinking[thinking_cursor : thinking_cursor + n]
                    thinking_cursor += n
            elif t == "tool_call":
                cid = str(ev.get("id") or f"hist_call_{len(tool_events)}")
                item = {
                    "id": cid,
                    "name": ev.get("name") or "unknown",
                    "arguments": ev.get("arguments"),
                    "status": "running",
                }
                tool_events.append(item)
                by_call_id[cid] = item
            elif t == "tool_result":
                item = by_call_id.get(str(ev.get("id") or ""))
                if item is None:
                    rname = str(ev.get("name") or "")
                    item = next(
                        (
                            e
                            for e in tool_events
                            if e.get("status") == "running"
                            and e.get("name") != "thinking"
                            and (not rname or e.get("name") == rname)
                        ),
                        None,
                    )
                if item is None:
                    continue
                item["status"] = "done"
                item["result"] = ev.get("result")
                item["success"] = ev.get("success") is not False
                card = build_card(item.get("name") or "", item.get("arguments"), ev.get("result"))
                if card:
                    item["card"] = card
                if ev.get("error"):
                    item["error"] = str(ev["error"])
                raw_ms = ev.get("elapsed_ms")
                if raw_ms is not None:
                    try:
                        item["duration"] = round(float(raw_ms) / 1000, 2)
                    except (TypeError, ValueError):
                        pass
        if thinking_card is not None:
            thinking_card["status"] = "done"
        if full_thinking and thinking_cursor < len(full_thinking):
            last_think = next((e for e in reversed(tool_events) if e.get("name") == "thinking"), None)
            if last_think is not None:
                last_think["result"] = (last_think.get("result") or "") + full_thinking[thinking_cursor:]
            else:
                tool_events.insert(
                    0,
                    {
                        "id": f"hist_thinking_{tr.id}_all",
                        "name": "thinking",
                        "status": "done",
                        "result": full_thinking,
                    },
                )

        out[mid] = {
            "thinking": full_thinking or None,
            "tool_events": tool_events,
            "agent": False,
            "agent_stats": {
                "total_duration_ms": summary.get("dur_ms") or 0,
                "thinking_rounds": summary.get("rounds") or 0,
                "tool_calls": summary.get("tool_calls") or 0,
            },
        }
    return out


__all__ = ["TraceCollector", "save_trace", "trace_ui_payloads"]
