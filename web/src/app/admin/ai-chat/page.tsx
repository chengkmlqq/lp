"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  App,
  Button,
  Dropdown,
  Empty,
  Image,
  Input,
  Modal,
  Select,
  Spin,
  Tag,
  Tooltip,
  Upload,
} from "antd";
import type { UploadProps } from "antd";
import {
  ArrowUpOutlined,
  BulbOutlined,
  CheckOutlined,
  DislikeOutlined,
  DownOutlined,
  LikeOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PaperClipOutlined,
  PictureOutlined,
  SettingOutlined,
} from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useI18n } from "@/lib/i18n";
import {
  apiCreateSession,
  apiDeleteAttachment,
  apiDeleteSession,
  apiDeleteSessionMessage,
  apiGenerateTitle,
  apiGetAttachmentContent,
  apiListAttachments,
  apiListModels,
  apiListSessions,
  apiLoadSessionMessages,
  apiRecommendQuestions,
  apiSearchMessages,
  apiSubmitMessageFeedback,
  apiUpdateSession,
  apiUploadAttachment,
  resumeQaStream,
  streamQa,
} from "@/lib/ai-chat-api";
import type {
  ChatAttachmentItem,
  ChatImageItem,
  ChatMessageItem,
  ChatSessionItem,
  ChatToolEvent,
  ModelItem,
  QaStreamEvent,
} from "@/types/ai-chat";
import MarkdownViewer from "@/components/ai-chat/MarkdownViewer";
import ToolCalls from "@/components/ai-chat/ToolCalls";
import { fetchWithAuth } from "@/lib/api";
import type { WikiDocRef } from "@/lib/wiki-links";
import type { DocumentTitleListResponse } from "@/types/document";
import RagPipelineProgress, { type RagStep } from "@/components/ai-chat/RagPipelineProgress";

interface UiMessage extends ChatMessageItem {
  streaming?: boolean;
  error?: boolean;
  errorText?: string;
  steps?: RagStep[];
  toolEvents?: ChatToolEvent[];
  agentStats?: { totalDurationMs?: number; thinkingRounds?: number; toolCalls?: number };
}

const QA_RESUME_KEY = (sid: string) => `qa-resume:${sid}`;
const LOCAL_MSG_ID_RE = /^(local|resume)-/;
const RESUME_ANCHOR_MAX_AGE_MS = 5 * 60 * 1000;

interface StreamAcc {
  full: string;
  fullThinking: string;
  refs: ChatMessageItem["refs"];
  streamId: string;
  eventCount: number;
  anchorAssistantId: string;
  streamDone: boolean;
}

export default function AiChatPage() {
  const { message: toast } = App.useApp();
  const { t } = useI18n();
  const { user, initializing } = useAuth();

  const [sessions, setSessions] = useState<ChatSessionItem[]>([]);
  const [activeSession, setActiveSession] = useState<string>();
  const [activeSessionTitle, setActiveSessionTitle] = useState("");
  const [msgs, setMsgs] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [siderCollapsed, setSiderCollapsed] = useState(false);

  const [chatModels, setChatModels] = useState<ModelItem[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const [modelId, setModelId] = useState("");
  const [thinkingEnabled, setThinkingEnabled] = useState(true);

  const [attachments, setAttachments] = useState<ChatAttachmentItem[]>([]);
  const [pendingFiles, setPendingFiles] = useState<
    { file: File; status: "uploading" | "done" | "error"; att?: ChatAttachmentItem }[]
  >([]);
  const [imagePreviews, setImagePreviews] = useState<{ file: File; url: string }[]>([]);
  const [previewAtt, setPreviewAtt] = useState<ChatAttachmentItem | null>(null);
  // LP-290：用于把回答中的《知识文档标题》渲染为可跳转链接
  const [docRefs, setDocRefs] = useState<WikiDocRef[]>([]);

  useEffect(() => {
    let active = true;
    fetchWithAuth("/api/v1/documents/titles")
      .then((resp) => (resp.ok ? (resp.json() as Promise<DocumentTitleListResponse>) : null))
      .then((data) => {
        if (active && data?.items) {
          setDocRefs(data.items.map((item) => ({ id: item.id, title: item.title })));
        }
      })
      .catch(() => {
        // 知识库索引暂不可用时保留纯文本回答
      });
    return () => {
      active = false;
    };
  }, []);
  const [previewContent, setPreviewContent] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [renameTarget, setRenameTarget] = useState<ChatSessionItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [searchResults, setSearchResults] = useState<
    Array<ChatMessageItem & { session_id: string; session_title: string }>
  >([]);
  const [searching, setSearching] = useState(false);
  const [recommended, setRecommended] = useState<string[]>([]);
  const [copiedId, setCopiedId] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const resumeAbortRef = useRef<AbortController | null>(null);
  const resumeSeqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const msgsRef = useRef<UiMessage[]>([]);
  useEffect(() => {
    msgsRef.current = msgs;
  }, [msgs]);

  // 全局智能助手页面上下文：智能问答
  useAssistantPageContext({
    page_title: "智能问答",
    summary: activeSession
      ? `正在查看智能问答会话「${activeSessionTitle || "未命名会话"}」（共 ${msgs.length} 条消息）`
      : "智能问答页面，可基于知识库进行多轮对话问答",
    data: activeSession
      ? {
          session_id: activeSession,
          title: activeSessionTitle || null,
          message_count: msgs.length,
          model_id: modelId || null,
        }
      : { session_count: sessions.length },
  });

  const scrollBottom = useCallback((force = false) => {
    if (force) autoFollowRef.current = true;
    else if (!autoFollowRef.current) return;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  const updateScrollBtn = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 2) {
      setShowScrollBtn(false);
      autoFollowRef.current = true;
      return;
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    autoFollowRef.current = atBottom;
    setShowScrollBtn(!atBottom);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (autoFollowRef.current) el.scrollTop = el.scrollHeight;
    updateScrollBtn();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateScrollBtn);
    ro.observe(el);
    return () => ro.disconnect();
  }, [msgs, streaming, updateScrollBtn]);

  // -------------------------------------------------------------------------
  // 数据加载
  // -------------------------------------------------------------------------

  const loadSessions = useCallback(async () => {
    try {
      const res = await apiListSessions(1, 100);
      if (res.success) setSessions(res.data?.items || []);
    } catch {
      // 忽略列表加载失败
    }
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const res = await apiListModels({ type: "chat" });
      if (res.success) {
        setChatModels(res.data?.items || []);
        setDefaultModelId(res.data?.resolved_default_id || "");
      }
    } catch {
      // 忽略模型加载失败
    }
  }, []);

  const loadRecommended = useCallback(async () => {
    try {
      const res = await apiRecommendQuestions(3);
      if (res.success) setRecommended(res.data?.questions || []);
    } catch {
      // 忽略推荐问题加载失败
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    void loadSessions();
    void loadModels();
    void loadRecommended();
  }, [user, loadSessions, loadModels, loadRecommended]);

  // 切页续传：挂载时检测未完成流锚点
  useEffect(() => {
    if (!user) return;
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("qa-resume:")) keys.push(k);
    }
    if (keys.length === 0) return;
    const lastKey = keys[keys.length - 1];
    const sid = lastKey.slice("qa-resume:".length);
    if (sid) void openSession(sid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // -------------------------------------------------------------------------
  // 消息状态辅助
  // -------------------------------------------------------------------------

  const finalizeRunningSteps = useCallback((msgId: string) => {
    setMsgs((prev) =>
      prev.map((m) => {
        if (m.id !== msgId) return m;
        let updated = false;
        let steps = m.steps;
        if (steps) {
          const next = steps.map((s) =>
            s.status === "running"
              ? { ...s, status: "done" as const, title: s.title.replace(/…$/, "") }
              : s,
          );
          if (next.some((s, i) => s !== steps![i])) updated = true;
          steps = next;
        }
        let toolEvents = m.toolEvents;
        if (toolEvents && toolEvents.some((x) => x.status === "running")) {
          toolEvents = toolEvents
            .filter((x) => !(x.name === "thinking" && x.status === "running" && !x.result))
            .map((x) => {
              if (x.status !== "running") return x;
              if (x.name === "thinking") {
                return {
                  ...x,
                  status: "done" as const,
                  duration: x.duration ?? (x.startMs ? (Date.now() - x.startMs) / 1000 : undefined),
                };
              }
              return { ...x, status: "done" as const, result: x.result ?? "（未返回结果）" };
            });
          updated = true;
        }
        return updated ? { ...m, steps, toolEvents } : m;
      }),
    );
  }, []);

  const applyToolResults = useCallback(
    (
      msgId: string,
      toolCalls: Array<{ id?: string; name?: string }>,
      results: Array<{ result?: string; success?: boolean; error?: string; name?: string }>,
      durations: number[],
      cards?: Array<ChatToolEvent["card"]>,
    ) => {
      setMsgs((prev) =>
        prev.map((m) => {
          if (m.id !== msgId) return m;
          const toolEvents = [...(m.toolEvents || [])];
          (Array.isArray(toolCalls) ? toolCalls : []).forEach((tc, i) => {
            const res = (Array.isArray(results) ? results : [])[i];
            const dur = (Array.isArray(durations) ? durations : [])[i];
            const card = (Array.isArray(cards) ? cards : [])[i] ?? null;
            const tid = tc.id || "";
            let idx = tid ? toolEvents.findIndex((x) => x.id === tid && x.status === "running") : -1;
            if (idx < 0) idx = toolEvents.findIndex((x) => x.status === "running");
            if (idx >= 0) {
              toolEvents[idx] = {
                ...toolEvents[idx],
                status: "done" as const,
                result: res?.result !== undefined ? String(res.result) : "",
                success: res?.success !== undefined ? !!res.success : true,
                error: res?.error ? String(res.error) : "",
                duration: dur,
                card,
              };
            } else {
              toolEvents.push({
                id: tid || `tool_done_${Date.now()}_${i}`,
                name: tc.name || "unknown",
                status: "done" as const,
                result: res?.result !== undefined ? String(res.result) : "",
                success: res?.success !== undefined ? !!res.success : true,
                error: res?.error ? String(res.error) : "",
                duration: dur,
                card,
              });
            }
          });
          return { ...m, toolEvents };
        }),
      );
    },
    [],
  );

  const pushThinkingDelta = useCallback((msgId: string, text: string) => {
    if (!text) return;
    setMsgs((prev) =>
      prev.map((m) => {
        if (m.id !== msgId) return m;
        const toolEvents = [...(m.toolEvents || [])];
        const idx = toolEvents.findIndex((x) => x.name === "thinking" && x.status === "running");
        if (idx >= 0) {
          toolEvents[idx] = { ...toolEvents[idx], result: (toolEvents[idx].result || "") + text };
          return { ...m, toolEvents };
        }
        toolEvents.push({
          id: `thinking_${Date.now()}_${toolEvents.length}`,
          name: "thinking",
          status: "running" as const,
          result: text,
          startMs: Date.now(),
        });
        return { ...m, toolEvents };
      }),
    );
  }, []);

  const closeRunningThinking = useCallback((msgId: string) => {
    setMsgs((prev) =>
      prev.map((m) => {
        if (m.id !== msgId) return m;
        if (!(m.toolEvents || []).some((x) => x.name === "thinking" && x.status === "running")) return m;
        const cleaned = (m.toolEvents || []).filter(
          (x) => !(x.name === "thinking" && x.status === "running" && !x.result),
        );
        return {
          ...m,
          toolEvents: cleaned.map((x) =>
            x.name === "thinking" && x.status === "running"
              ? {
                  ...x,
                  status: "done" as const,
                  duration: x.duration ?? (x.startMs ? (Date.now() - x.startMs) / 1000 : undefined),
                }
              : x,
          ),
        };
      }),
    );
  }, []);

  const openThinkingPlaceholder = useCallback((msgId: string) => {
    setMsgs((prev) =>
      prev.map((m) => {
        if (m.id !== msgId) return m;
        const toolEvents = [...(m.toolEvents || [])];
        if (toolEvents.some((x) => x.name === "thinking" && x.status === "running")) return m;
        toolEvents.push({
          id: `thinking_${Date.now()}_${toolEvents.length}`,
          name: "thinking",
          status: "running" as const,
          result: "",
          startMs: Date.now(),
        });
        return { ...m, toolEvents };
      }),
    );
  }, []);

  const saveAnchor = useCallback(
    (sessionId: string | undefined, acc: StreamAcc) => {
      if (!sessionId || !acc.streamId) return;
      sessionStorage.setItem(
        QA_RESUME_KEY(sessionId),
        JSON.stringify({
          stream_id: acc.streamId,
          offset: acc.eventCount,
          ts: Date.now(),
          ...(acc.anchorAssistantId ? { assistant_message_id: acc.anchorAssistantId } : {}),
        }),
      );
    },
    [],
  );

  const handleStreamEvent = useCallback(
    (ev: QaStreamEvent, applyId: string, acc: StreamAcc, sessionId?: string, userLocalId?: string) => {
      if (ev.type === "delta") {
        closeRunningThinking(applyId);
        acc.full += ev.text || "";
        setMsgs((prev) => prev.map((m) => (m.id === applyId ? { ...m, content: acc.full } : m)));
        scrollBottom();
      } else if (ev.type === "thinking") {
        acc.fullThinking += ev.text || "";
        setMsgs((prev) =>
          prev.map((m) => (m.id === applyId ? { ...m, thinking: acc.fullThinking } : m)),
        );
        pushThinkingDelta(applyId, ev.text || "");
      } else if (ev.type === "stage") {
        setMsgs((prev) =>
          prev.map((m) => {
            if (m.id !== applyId) return m;
            const steps = [...(m.steps || [])];
            const idx = steps.findIndex((st) => st.stage === ev.stage);
            const step: RagStep = {
              stage: ev.stage || "",
              status: ev.status === "done" ? "done" : "running",
              title: ev.title || "",
              summary: ev.summary,
              hitsCount: ev.hits_count,
            };
            if (idx >= 0) steps[idx] = step;
            else steps.push(step);
            return { ...m, steps };
          }),
        );
      } else if (ev.type === "tool_call") {
        closeRunningThinking(applyId);
        const pendingEvents: ChatToolEvent[] = (
          (ev.tool_calls || []) as Array<{ id?: string; name?: string; arguments?: string }>
        ).map((tc, i) => ({
          id: tc.id || `tool_pending_${Date.now()}_${i}`,
          name: tc.name || "unknown",
          arguments: tc.arguments,
          status: "running" as const,
        }));
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === applyId ? { ...m, toolEvents: [...(m.toolEvents || []), ...pendingEvents] } : m,
          ),
        );
      } else if (ev.type === "tool") {
        applyToolResults(
          applyId,
          (ev.tool_calls || []) as Array<{ id?: string; name?: string }>,
          (ev.results || []) as Array<{ result?: string; success?: boolean; error?: string; name?: string }>,
          (ev.durations || []) as number[],
          (ev.cards || []) as Array<ChatToolEvent["card"]>,
        );
        openThinkingPlaceholder(applyId);
      } else if (ev.type === "stream_meta") {
        acc.streamId = ev.stream_id || "";
        saveAnchor(sessionId, acc);
      } else if (ev.type === "assistant_message") {
        acc.anchorAssistantId = (ev.message_id || "").trim();
        saveAnchor(sessionId, acc);
      } else if (ev.type === "error") {
        const errMsg = ev.message || "问答失败";
        toast.error(errMsg);
        finalizeRunningSteps(applyId);
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === applyId
              ? { ...m, content: "", streaming: false, error: true, errorText: errMsg }
              : m,
          ),
        );
      } else if (ev.type === "done") {
        finalizeRunningSteps(applyId);
        const serverAssistantId = (ev.message_id || "").trim();
        const serverUserId = (ev.user_message_id || "").trim();
        if (serverAssistantId && serverAssistantId !== applyId) {
          setMsgs((prev) => prev.map((m) => (m.id === applyId ? { ...m, id: serverAssistantId } : m)));
        }
        if (serverUserId && userLocalId && serverUserId !== userLocalId) {
          setMsgs((prev) => prev.map((m) => (m.id === userLocalId ? { ...m, id: serverUserId } : m)));
        }
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === applyId || m.id === serverAssistantId
              ? {
                  ...m,
                  agentStats: {
                    totalDurationMs: ev.total_duration_ms ?? m.agentStats?.totalDurationMs,
                    thinkingRounds: ev.thinking_rounds ?? m.agentStats?.thinkingRounds,
                    toolCalls: ev.tool_calls_count ?? m.agentStats?.toolCalls,
                  },
                }
              : m,
          ),
        );
        acc.streamDone = true;
      }
      acc.eventCount += 1;
      saveAnchor(sessionId, acc);
    },
    [
      applyToolResults,
      closeRunningThinking,
      finalizeRunningSteps,
      openThinkingPlaceholder,
      pushThinkingDelta,
      saveAnchor,
      scrollBottom,
      toast,
    ],
  );

  // -------------------------------------------------------------------------
  // 会话操作
  // -------------------------------------------------------------------------

  const tryResume = useCallback(
    async (sessionId: string) => {
      const raw = sessionStorage.getItem(QA_RESUME_KEY(sessionId));
      if (!raw) return;
      let anchor: { stream_id: string; offset: number; assistant_message_id?: string; ts?: number };
      try {
        anchor = JSON.parse(raw);
      } catch {
        sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
        return;
      }
      if (anchor.ts && Date.now() - anchor.ts > RESUME_ANCHOR_MAX_AGE_MS) {
        sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
        return;
      }
      resumeAbortRef.current?.abort();
      const controller = new AbortController();
      resumeAbortRef.current = controller;
      const mySeq = ++resumeSeqRef.current;
      setResuming(true);
      try {
        const lastMsg = msgsRef.current?.[msgsRef.current.length - 1];
        const hitServerMsg =
          !!anchor.assistant_message_id &&
          !!lastMsg &&
          lastMsg.role === "assistant" &&
          lastMsg.id === anchor.assistant_message_id;
        const placeholderId = `resume-ai-${Date.now()}`;
        if (!hitServerMsg) {
          setMsgs((prev) => [
            ...prev,
            {
              id: placeholderId,
              role: "assistant",
              content: "",
              refs: [],
              streaming: true,
              created_at: new Date().toISOString(),
            },
          ]);
        }
        let applyId = hitServerMsg ? (lastMsg?.id ?? placeholderId) : placeholderId;
        const acc: StreamAcc = {
          full: hitServerMsg ? (lastMsg?.content || "") : "",
          fullThinking: hitServerMsg ? (lastMsg?.thinking || "") : "",
          refs: [],
          streamId: anchor.stream_id,
          eventCount: anchor.offset,
          anchorAssistantId: anchor.assistant_message_id || "",
          streamDone: false,
        };
        await resumeQaStream(
          anchor.stream_id,
          anchor.offset,
          (ev) => {
            if (mySeq !== resumeSeqRef.current) return;
            if (ev.type === "done") {
              const serverId = (ev.message_id || "").trim();
              if (serverId && serverId !== applyId) {
                const localId = applyId;
                setMsgs((prev) => prev.map((m) => (m.id === localId ? { ...m, id: serverId } : m)));
                applyId = serverId;
              }
            }
            handleStreamEvent(ev, applyId, acc, sessionId, undefined);
          },
          controller.signal,
        );
        if (mySeq !== resumeSeqRef.current) return;
        finalizeRunningSteps(applyId);
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === applyId
              ? {
                  ...m,
                  content: acc.full,
                  refs: acc.refs,
                  thinking: acc.fullThinking || undefined,
                  streaming: false,
                }
              : m,
          ),
        );
        sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
        setStreaming(false);
      } catch (e) {
        if ((e as Error).name !== "AbortError" && mySeq === resumeSeqRef.current) {
          sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
          setStreaming(false);
        }
      } finally {
        if (mySeq === resumeSeqRef.current) setResuming(false);
      }
    },
    [finalizeRunningSteps, handleStreamEvent],
  );

  const openSession = useCallback(
    async (sessionId: string) => {
      setActiveSession(sessionId);
      setLoadingMsgs(true);
      try {
        const res = await apiLoadSessionMessages(sessionId);
        const s = sessions.find((x) => x.id === sessionId);
        if (s?.title) setActiveSessionTitle(s.title);
        const loadedMsgs = (res.data?.items || []).map((m) => ({
          ...m,
          toolEvents: m.tool_events || [],
          agentStats: m.agent_stats
            ? {
                totalDurationMs: m.agent_stats.total_duration_ms,
                thinkingRounds: m.agent_stats.thinking_rounds,
                toolCalls: m.agent_stats.tool_calls,
              }
            : undefined,
        })) as UiMessage[];
        msgsRef.current = loadedMsgs;
        setMsgs(loadedMsgs);
        const st = s?.last_request_state;
        if (st?.model_id) setModelId(st.model_id);
        if (st?.thinking != null) setThinkingEnabled(!!st.thinking);
        const att = await apiListAttachments(sessionId);
        if (att.success) setAttachments(att.data?.items || []);
      } catch (e) {
        toast.error((e as Error)?.message || "加载会话失败");
      } finally {
        setLoadingMsgs(false);
        scrollBottom(true);
        void tryResume(sessionId);
      }
    },
    [sessions, scrollBottom, toast, tryResume],
  );

  const newSession = useCallback(async () => {
    try {
      const res = await apiCreateSession();
      if (res.success && res.data) {
        setActiveSession(res.data.id);
        setActiveSessionTitle(res.data.title || "新对话");
        setMsgs([]);
        setAttachments([]);
        setPendingFiles([]);
        setImagePreviews([]);
        await loadSessions();
        scrollBottom(true);
      }
    } catch (e) {
      toast.error((e as Error)?.message || "创建会话失败");
    }
  }, [loadSessions, scrollBottom, toast]);

  const deleteSession = useCallback(
    async (id: string) => {
      try {
        await apiDeleteSession(id);
        if (activeSession === id) {
          setActiveSession(undefined);
          setMsgs([]);
          setAttachments([]);
          setActiveSessionTitle("");
        }
        await loadSessions();
      } catch (e) {
        toast.error((e as Error)?.message || "删除会话失败");
      }
    },
    [activeSession, loadSessions, toast],
  );

  const submitRename = useCallback(async () => {
    if (!renameTarget) return;
    const title = renameValue.trim();
    if (!title) return;
    try {
      await apiUpdateSession(renameTarget.id, { title });
      setRenameTarget(null);
      await loadSessions();
      if (activeSession === renameTarget.id) setActiveSessionTitle(title);
    } catch (e) {
      toast.error((e as Error)?.message || "重命名失败");
    }
  }, [activeSession, loadSessions, renameTarget, renameValue, toast]);

  const togglePin = useCallback(
    async (s: ChatSessionItem) => {
      try {
        await apiUpdateSession(s.id, { pinned: !s.pinned });
        await loadSessions();
      } catch (e) {
        toast.error((e as Error)?.message || "操作失败");
      }
    },
    [loadSessions, toast],
  );

  // -------------------------------------------------------------------------
  // 附件
  // -------------------------------------------------------------------------

  const uploadAttachment = useCallback(
    async (file: File, sid?: string): Promise<ChatAttachmentItem | null> => {
      let sessionId = sid ?? activeSession;
      if (!sessionId) {
        const created = await apiCreateSession();
        if (created.success && created.data) {
          sessionId = created.data.id;
          setActiveSession(sessionId);
          await loadSessions();
        } else {
          toast.error("创建会话失败，无法上传附件");
          return null;
        }
      }
      try {
        const res = await apiUploadAttachment(sessionId, file);
        if (res.success && res.data) return res.data;
        toast.error(res.message || "附件上传失败");
        return null;
      } catch (e) {
        toast.error((e as Error)?.message || "附件上传失败");
        return null;
      }
    },
    [activeSession, loadSessions, toast],
  );

  const handlePickFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
        if (isImage) {
          const url = URL.createObjectURL(file);
          setImagePreviews((prev) => [...prev, { file, url }]);
          continue;
        }
        setPendingFiles((prev) => [...prev, { file, status: "uploading" }]);
        const att = await uploadAttachment(file);
        setPendingFiles((prev) =>
          prev.map((p) =>
            p.file === file
              ? att
                ? { ...p, status: "done", att }
                : { ...p, status: "error" }
              : p,
          ),
        );
      }
    },
    [uploadAttachment],
  );

  const removePendingFile = useCallback((file: File) => {
    setPendingFiles((prev) => prev.filter((p) => p.file !== file));
  }, []);

  const removeImagePreview = useCallback((file: File) => {
    setImagePreviews((prev) => {
      const hit = prev.find((p) => p.file === file);
      if (hit) URL.revokeObjectURL(hit.url);
      return prev.filter((p) => p.file !== file);
    });
  }, []);

  const removeAttachment = useCallback(
    async (attId: string) => {
      if (!activeSession) return;
      try {
        await apiDeleteAttachment(activeSession, attId);
        setAttachments((prev) => prev.filter((a) => a.id !== attId));
      } catch (e) {
        toast.error((e as Error)?.message || "删除附件失败");
      }
    },
    [activeSession, toast],
  );

  const openAttachmentPreview = useCallback(
    async (att: ChatAttachmentItem) => {
      if (!activeSession) return;
      setPreviewAtt(att);
      setPreviewContent("");
      setPreviewLoading(true);
      try {
        const res = await apiGetAttachmentContent(activeSession, att.id);
        if (res.success) setPreviewContent(res.data?.content || "");
      } catch (e) {
        toast.error((e as Error)?.message || "读取附件内容失败");
      } finally {
        setPreviewLoading(false);
      }
    },
    [activeSession, toast],
  );

  // -------------------------------------------------------------------------
  // 发送 / 停止 / 重新生成
  // -------------------------------------------------------------------------

  const send = useCallback(
    async (textOverride?: string) => {
      const question = (textOverride ?? input).trim();
      if (!question || streaming) return;
      const userMsg: UiMessage = {
        id: `local-user-${Date.now()}`,
        role: "user",
        content: question,
        created_at: new Date().toISOString(),
      };
      const placeholder: UiMessage = {
        id: `local-ai-${Date.now()}`,
        role: "assistant",
        content: "",
        refs: [],
        streaming: true,
        created_at: new Date().toISOString(),
      };
      setMsgs((prev) => [...prev, userMsg, placeholder]);
      setInput("");
      setStreaming(true);
      scrollBottom(true);

      const controller = new AbortController();
      abortRef.current = controller;

      let sessionId = activeSession;
      if (!sessionId) {
        try {
          const created = await apiCreateSession(question.slice(0, 30));
          if (created.success && created.data) {
            sessionId = created.data.id;
            setActiveSession(sessionId);
            setActiveSessionTitle(created.data.title || question.slice(0, 30));
            await loadSessions();
          } else {
            toast.error(created.message || "创建会话失败");
            setMsgs((prev) => prev.filter((m) => m.id !== userMsg.id && m.id !== placeholder.id));
            setStreaming(false);
            return;
          }
        } catch (e) {
          toast.error(`创建会话失败: ${(e as Error)?.message || String(e)}`);
          setMsgs((prev) => prev.filter((m) => m.id !== userMsg.id && m.id !== placeholder.id));
          setStreaming(false);
          return;
        }
      }

      // 上传本轮图片
      const turnImageIds: string[] = [];
      const localImages: ChatImageItem[] = [];
      if (imagePreviews.length) {
        const pending = imagePreviews;
        setImagePreviews([]);
        for (const p of pending) {
          const att = await uploadAttachment(p.file, sessionId);
          if (att) {
            turnImageIds.push(att.id);
            localImages.push({ id: att.id, file_name: p.file.name, file_size: p.file.size, url: p.url });
          } else {
            URL.revokeObjectURL(p.url);
          }
        }
        if (localImages.length) {
          setMsgs((prev) => prev.map((m) => (m.id === userMsg.id ? { ...m, images: localImages } : m)));
        }
      }

      // 本轮文档附件
      const pendingDone = pendingFiles.filter((f) => f.status === "done" && f.att);
      const turnAttachmentIds: string[] = [];
      if (pendingDone.length) {
        const doneAtts = pendingDone.map((f) => f.att!);
        turnAttachmentIds.push(...doneAtts.map((a) => a.id));
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === userMsg.id ? { ...m, attachments: [...(m.attachments || []), ...doneAtts] } : m,
          ),
        );
        setPendingFiles((prev) => prev.filter((f) => f.status !== "done"));
      }

      const acc: StreamAcc = {
        full: "",
        fullThinking: "",
        refs: [],
        streamId: "",
        eventCount: 0,
        anchorAssistantId: "",
        streamDone: false,
      };
      let applyId = placeholder.id;

      try {
        await streamQa(
          {
            question,
            session_id: sessionId,
            model_id: modelId || undefined,
            thinking: thinkingEnabled ? true : undefined,
            image_attachment_ids: turnImageIds,
            attachment_ids: turnAttachmentIds,
          },
          (ev) => {
            if (ev.type === "done") {
              const serverId = (ev.message_id || "").trim();
              if (serverId && serverId !== applyId) {
                const localId = applyId;
                setMsgs((prev) => prev.map((m) => (m.id === localId ? { ...m, id: serverId } : m)));
                applyId = serverId;
              }
            }
            handleStreamEvent(ev, applyId, acc, sessionId, userMsg.id);
          },
          controller.signal,
        );
        finalizeRunningSteps(applyId);
        setMsgs((prev) =>
          prev.map((m) =>
            m.id === applyId
              ? {
                  ...m,
                  content: acc.full,
                  refs: acc.refs,
                  thinking: acc.fullThinking || undefined,
                  streaming: false,
                }
              : m,
          ),
        );
        setStreaming(false);
        if (sessionId) sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
        if (sessionId) {
          void apiUpdateSession(sessionId, {
            last_request_state: { model_id: modelId || null, thinking: thinkingEnabled },
          }).then(() => loadSessions());
          void apiGenerateTitle(sessionId).then(() => loadSessions());
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") {
          finalizeRunningSteps(applyId);
          setMsgs((prev) => prev.map((m) => (m.id === applyId ? { ...m, streaming: false } : m)));
          if (sessionId) sessionStorage.removeItem(QA_RESUME_KEY(sessionId));
        } else {
          toast.error((e as Error)?.message || "对话请求失败，请重试");
          setMsgs((prev) =>
            prev.map((m) =>
              m.id === applyId ? { ...m, content: "", streaming: false, error: true } : m,
            ),
          );
        }
        setStreaming(false);
        scrollBottom(true);
      }
    },
    [
      activeSession,
      finalizeRunningSteps,
      handleStreamEvent,
      imagePreviews,
      input,
      loadSessions,
      modelId,
      pendingFiles,
      scrollBottom,
      streaming,
      thinkingEnabled,
      toast,
      uploadAttachment,
    ],
  );

  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const regenerate = useCallback(
    (list: UiMessage[], idx: number) => {
      for (let k = idx - 1; k >= 0; k -= 1) {
        const prev = list[k];
        if (prev.role === "user" && prev.content) {
          void send(prev.content);
          return;
        }
      }
      toast.warning("未找到可重新生成的问题");
    },
    [send, toast],
  );

  const toggleFeedback = useCallback(
    async (m: UiMessage, type: "like" | "dislike") => {
      if (!activeSession) return;
      if (LOCAL_MSG_ID_RE.test(m.id)) {
        toast.warning("该回答尚未保存，请稍后重试");
        return;
      }
      const prev = m.feedback ?? null;
      const next = prev === type ? null : type;
      setMsgs((prevMsgs) => prevMsgs.map((x) => (x.id === m.id ? { ...x, feedback: next } : x)));
      try {
        const res = await apiSubmitMessageFeedback(activeSession, m.id, next);
        if (!res.success) throw new Error(res.message || "反馈失败");
      } catch (e) {
        setMsgs((prevMsgs) => prevMsgs.map((x) => (x.id === m.id ? { ...x, feedback: prev } : x)));
        toast.error((e as Error)?.message || "反馈失败，请稍后重试");
      }
    },
    [activeSession, toast],
  );

  const deleteMessage = useCallback(
    async (m: UiMessage) => {
      if (!activeSession || LOCAL_MSG_ID_RE.test(m.id)) {
        setMsgs((prev) => prev.filter((x) => x.id !== m.id));
        return;
      }
      try {
        await apiDeleteSessionMessage(activeSession, m.id);
        setMsgs((prev) => prev.filter((x) => x.id !== m.id));
      } catch (e) {
        toast.error((e as Error)?.message || "删除消息失败");
      }
    },
    [activeSession, toast],
  );

  const copyMessage = useCallback(async (m: UiMessage) => {
    try {
      await navigator.clipboard.writeText(m.content || "");
      setCopiedId(m.id);
      setTimeout(() => setCopiedId(""), 1500);
    } catch {
      // ignore
    }
  }, []);

  const doSearch = useCallback(async () => {
    const kw = searchKeyword.trim();
    if (!kw) return;
    setSearching(true);
    try {
      const res = await apiSearchMessages(kw, 20);
      if (res.success) setSearchResults(res.data?.items || []);
    } catch (e) {
      toast.error((e as Error)?.message || "搜索失败");
    } finally {
      setSearching(false);
    }
  }, [searchKeyword, toast]);

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------

  const modelOptions = useMemo(() => {
    const def = chatModels.find((m) => m.id === defaultModelId);
    const opts = [
      {
        value: "",
        label: def ? `默认模型（${def.display_name || def.name}）` : "默认模型",
      },
      ...chatModels.map((m) => ({
        value: m.id,
        label: `${m.display_name || m.name}${m.is_default ? "（默认）" : ""}`,
      })),
    ];
    return opts;
  }, [chatModels, defaultModelId]);

  const uploadProps: UploadProps = {
    showUploadList: false,
    multiple: true,
    beforeUpload: (file) => {
      void handlePickFiles([file as unknown as File]);
      return false;
    },
  };

  const imageUploadProps: UploadProps = {
    showUploadList: false,
    multiple: true,
    accept: "image/*",
    beforeUpload: (file) => {
      void handlePickFiles([file as unknown as File]);
      return false;
    },
  };

  if (initializing) {
    return (
      <div className="ai-chat-loading">
        <Spin size="large" />
      </div>
    );
  }

  return (
    <div
      className={`ai-chat-page${dragActive ? " is-drag" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length) void handlePickFiles(files);
      }}
    >
      {!siderCollapsed && (
        <aside className="ai-chat-sider">
          <div className="ai-chat-sider-head">
            <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} block onClick={() => void newSession()}>
              {t("新建对话")}
            </Button>
            <Tooltip title={t("收起侧边栏")}>
              <Button
                type="text"
                icon={<MenuFoldOutlined />}
                onClick={() => setSiderCollapsed(true)}
              />
            </Tooltip>
          </div>
          <div className="ai-chat-sider-search">
            <Input
              allowClear
              prefix={<LpToolIcon name="search" size={14} />}
              placeholder={t("搜索历史消息")}
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              onPressEnter={() => void doSearch()}
              onFocus={() => setSearchOpen(true)}
            />
          </div>
          {searchOpen && searchKeyword.trim() ? (
            <div className="ai-chat-search-results">
              <div className="ai-chat-search-head">
                <span>{t("搜索结果")}</span>
                <Button type="link" size="small" onClick={() => setSearchOpen(false)}>
                  {t("返回会话")}
                </Button>
              </div>
              {searching ? (
                <div className="ai-chat-search-loading">
                  <Spin size="small" />
                </div>
              ) : searchResults.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("无匹配消息")} />
              ) : (
                searchResults.map((item) => (
                  <div
                    key={`${item.session_id}-${item.id}`}
                    className="ai-chat-search-item"
                    onClick={() => {
                      setSearchOpen(false);
                      void openSession(item.session_id);
                    }}
                  >
                    <div className="ai-chat-search-item-title">{item.session_title || "会话"}</div>
                    <div className="ai-chat-search-item-content">{item.content}</div>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="ai-chat-session-list">
              {sessions.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无会话")} />
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    className={`ai-chat-session-item${activeSession === s.id ? " is-active" : ""}`}
                    onClick={() => void openSession(s.id)}
                  >
                    <span className="ai-chat-session-title" title={s.title}>
                      {s.pinned ? "📌 " : ""}
                      {s.title || "新会话"}
                    </span>
                    <Dropdown
                      trigger={["click"]}
                      menu={{
                        items: [
                          {
                            key: "rename",
                            icon: <LpToolIcon name="edit" size={14} />,
                            label: t("重命名"),
                            onClick: () => {
                              setRenameTarget(s);
                              setRenameValue(s.title || "");
                            },
                          },
                          {
                            key: "pin",
                            label: s.pinned ? t("取消置顶") : t("置顶"),
                            onClick: () => void togglePin(s),
                          },
                          {
                            key: "delete",
                            danger: true,
                            icon: <LpToolIcon name="delete" size={14} />,
                            label: t("删除"),
                            onClick: () => void deleteSession(s.id),
                          },
                        ],
                      }}
                    >
                      <Button
                        type="text"
                        size="small"
                        icon={<DownOutlined />}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </Dropdown>
                  </div>
                ))
              )}
            </div>
          )}
        </aside>
      )}

      <section className="ai-chat-main">
        <header className="ai-chat-header">
          <div className="ai-chat-header-left">
            {siderCollapsed && (
              <Button
                type="text"
                icon={<MenuUnfoldOutlined />}
                onClick={() => setSiderCollapsed(false)}
              />
            )}
            <span className="ai-chat-header-title">
              {activeSession ? activeSessionTitle || "智能问答" : "智能问答"}
            </span>
            {resuming && <Tag color="processing">正在续传…</Tag>}
          </div>
          <div className="ai-chat-header-right">
            <Select
              value={modelId}
              options={modelOptions}
              onChange={(v) => setModelId(v)}
              style={{ minWidth: 200 }}
              size="small"
              placeholder="默认模型"
            />
            <Tooltip title="开启后模型会输出思考过程（需模型支持）">
              <Button
                size="small"
                type={thinkingEnabled ? "primary" : "default"}
                icon={<BulbOutlined />}
                onClick={() => setThinkingEnabled((v) => !v)}
              >
                深度思考
              </Button>
            </Tooltip>
            <Link href="/admin/ai-models">
              <Button size="small" icon={<SettingOutlined />}>
                模型配置
              </Button>
            </Link>
          </div>
        </header>

        <div className="ai-chat-messages" ref={scrollRef} onScroll={updateScrollBtn}>
          {loadingMsgs ? (
            <div className="ai-chat-loading">
              <Spin />
            </div>
          ) : msgs.length === 0 ? (
            <div className="ai-chat-welcome">
              <div className="ai-chat-welcome-icon">
                <LpToolIcon name="ai-assistant" size={48} />
              </div>
              <h2>智能问答</h2>
              <p>基于系统内的线路、杆塔、ATP 模型、系统参数等业务数据，为你提供智能问答。</p>
              {recommended.length > 0 && (
                <div className="ai-chat-recommend">
                  {recommended.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className="ai-chat-recommend-item"
                      onClick={() => void send(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="ai-chat-message-list">
              {msgs.map((m, idx) => (
                <div
                  key={m.id}
                  className={`ai-chat-msg-row ${m.role === "user" ? "is-user" : "is-assistant"}`}
                >
                  {m.role === "assistant" && (
                    <div className="ai-chat-avatar">
                      <LpToolIcon name="ai-assistant" size={18} />
                    </div>
                  )}
                  <div className={`ai-chat-bubble ${m.role === "user" ? "is-user" : "is-assistant"}`}>
                    {m.role === "user" ? (
                      <>
                        {m.images && m.images.length > 0 && (
                          <div className="ai-chat-msg-images">
                            <Image.PreviewGroup>
                              {m.images.map((img) => (
                                <Image
                                  key={img.id}
                                  src={img.url}
                                  alt={img.file_name || "图片"}
                                  width={96}
                                  height={96}
                                  style={{ objectFit: "cover", borderRadius: 6 }}
                                />
                              ))}
                            </Image.PreviewGroup>
                          </div>
                        )}
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="ai-chat-msg-attachments">
                            {m.attachments.map((att) => (
                              <button
                                key={att.id}
                                type="button"
                                className="ai-chat-att-chip"
                                onClick={() => void openAttachmentPreview(att)}
                              >
                                <PaperClipOutlined /> {att.file_name}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="ai-chat-user-text">{m.content}</div>
                      </>
                    ) : (
                      <>
                        {m.thinking && (
                          <details className="ai-chat-thinking">
                            <summary>思考过程</summary>
                            <div className="ai-chat-thinking-body">{m.thinking}</div>
                          </details>
                        )}
                        {m.steps && m.steps.length > 0 && <RagPipelineProgress steps={m.steps} />}
                        {m.toolEvents && m.toolEvents.length > 0 && (
                          <ToolCalls
                            events={m.toolEvents}
                            stats={m.agentStats}
                            answerStreaming={!!m.streaming}
                          />
                        )}
                        {m.error ? (
                          <div className="ai-chat-error">
                            <span>{m.errorText || "回答生成失败"}</span>
                            <Button
                              size="small"
                              icon={<LpToolIcon name="refresh" size={14} />}
                              onClick={() => regenerate(msgs, idx)}
                            >
                              重试
                            </Button>
                          </div>
                        ) : m.content ? (
                          <MarkdownViewer text={m.content} streaming={!!m.streaming} docRefs={docRefs} />
                        ) : m.streaming ? (
                          <div className="ai-chat-typing">
                            <Spin size="small" /> 正在思考…
                          </div>
                        ) : null}
                        {!m.streaming && !m.error && m.content && (
                          <div className="ai-chat-msg-actions">
                            <Tooltip title={copiedId === m.id ? "已复制" : "复制"}>
                              <Button
                                type="text"
                                size="small"
                                icon={copiedId === m.id ? <CheckOutlined /> : <LpToolIcon name="copy" size={14} />}
                                onClick={() => void copyMessage(m)}
                              />
                            </Tooltip>
                            <Tooltip title="有帮助">
                              <Button
                                type="text"
                                size="small"
                                icon={<LikeOutlined />}
                                className={m.feedback === "like" ? "is-active" : ""}
                                onClick={() => void toggleFeedback(m, "like")}
                              />
                            </Tooltip>
                            <Tooltip title="没帮助">
                              <Button
                                type="text"
                                size="small"
                                icon={<DislikeOutlined />}
                                className={m.feedback === "dislike" ? "is-active" : ""}
                                onClick={() => void toggleFeedback(m, "dislike")}
                              />
                            </Tooltip>
                            <Tooltip title="重新生成">
                              <Button
                                type="text"
                                size="small"
                                icon={<LpToolIcon name="refresh" size={14} />}
                                onClick={() => regenerate(msgs, idx)}
                              />
                            </Tooltip>
                            <Tooltip title="删除">
                              <Button
                                type="text"
                                size="small"
                                icon={<LpToolIcon name="delete" size={14} />}
                                onClick={() => void deleteMessage(m)}
                              />
                            </Tooltip>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
          {showScrollBtn && (
            <button
              type="button"
              className="ai-chat-scroll-btn"
              onClick={() => scrollBottom(true)}
            >
              <DownOutlined /> 回到最新
            </button>
          )}
        </div>

        <div className="ai-chat-input-area">
          {(pendingFiles.length > 0 || imagePreviews.length > 0 || attachments.length > 0) && (
            <div className="ai-chat-pending">
              {imagePreviews.map((p) => (
                <div key={p.url} className="ai-chat-pending-image">
                  <img src={p.url} alt={p.file.name} />
                  <button type="button" onClick={() => removeImagePreview(p.file)}>
                    ×
                  </button>
                </div>
              ))}
              {pendingFiles.map((p) => (
                <span key={p.file.name + p.file.size} className="ai-chat-pending-file">
                  <PaperClipOutlined /> {p.file.name}
                  {p.status === "uploading" ? "（上传中…）" : p.status === "error" ? "（失败）" : ""}
                  <button type="button" onClick={() => removePendingFile(p.file)}>
                    ×
                  </button>
                </span>
              ))}
              {attachments.map((att) => (
                <span key={att.id} className="ai-chat-pending-file">
                  <PaperClipOutlined /> {att.file_name}
                  <button type="button" onClick={() => void removeAttachment(att.id)}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="ai-chat-input-box">
            <Input.TextArea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="输入你的问题，Enter 发送，Shift+Enter 换行"
              autoSize={{ minRows: 1, maxRows: 6 }}
              variant="borderless"
              onPressEnter={(e) => {
                if (!e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="ai-chat-input-actions">
              <div className="ai-chat-input-left">
                <Upload {...uploadProps}>
                  <Tooltip title="上传文档">
                    <Button type="text" icon={<PaperClipOutlined />} />
                  </Tooltip>
                </Upload>
                <Upload {...imageUploadProps}>
                  <Tooltip title="上传图片">
                    <Button type="text" icon={<PictureOutlined />} />
                  </Tooltip>
                </Upload>
              </div>
              {streaming ? (
                <Button danger icon={<LpToolIcon name="stop" size={14} />} onClick={stopGenerating}>
                  停止
                </Button>
              ) : (
                <Button
                  type="primary"
                  icon={<ArrowUpOutlined />}
                  disabled={!input.trim()}
                  onClick={() => void send()}
                >
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      <Modal
        open={!!renameTarget}
        title={t("重命名会话")}
        onOk={() => void submitRename()}
        onCancel={() => setRenameTarget(null)}
        okText={t("确定")}
        cancelText={t("取消")}
      >
        <Input
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          maxLength={100}
          onPressEnter={() => void submitRename()}
        />
      </Modal>

      <Modal
        open={!!previewAtt}
        title={previewAtt?.file_name || "附件预览"}
        footer={null}
        width={800}
        onCancel={() => setPreviewAtt(null)}
      >
        {previewLoading ? (
          <div className="ai-chat-loading">
            <Spin />
          </div>
        ) : (
          <pre className="ai-chat-attachment-preview">{previewContent || "（无文本内容）"}</pre>
        )}
      </Modal>
    </div>
  );
}
