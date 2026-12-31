"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LpToolIcon } from "@/lib/lp-tool-icons";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { App, Button, Input, Space, Spin, Tag, Tooltip, Typography } from "antd";
import {
  CheckOutlined,
  CloseOutlined,
  ExclamationCircleOutlined,
} from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import MarkdownViewer from "@/components/ai-chat/MarkdownViewer";
import ToolCalls from "@/components/ai-chat/ToolCalls";
import { apiExecuteAssistantAction, streamQa } from "@/lib/ai-chat-api";
import type {
  AssistantPageContext,
  AssistantUiAction,
  ChatToolEvent,
} from "@/types/ai-chat";
import type { DocumentTitleListResponse } from "@/types/document";
import type { WikiDocRef } from "@/lib/wiki-links";
import { useAssistant } from "./assistant-context";

interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  error?: boolean;
  toolEvents?: ChatToolEvent[];
  uiActions?: AssistantUiAction[];
}

interface SelectionBubble {
  text: string;
  x: number;
  y: number;
}

/** 顶栏右上角的智能助手开关按钮（与系统消息、国际化切换同级）。 */
export function AssistantHeaderButton() {
  const { enabled, open, setOpen } = useAssistant();
  if (!enabled) return null;
  return (
    <Tooltip title={open ? "收起智能助手（Alt+Q）" : "智能助手（Alt+Q）"}>
      <Button
        type={open ? "primary" : "text"}
        icon={<LpToolIcon name="ai-assistant" size={18} />}
        aria-label="智能助手"
        onClick={() => setOpen(!open)}
      />
    </Tooltip>
  );
}

export default function GlobalAssistant() {
  const pathname = usePathname();
  const router = useRouter();
  const { message: toast } = App.useApp();
  const { user, fetchWithAuth } = useAuth();
  const {
    enabled,
    open,
    setOpen,
    pageContext,
    pendingQuestion,
    consumePendingQuestion,
  } = useAssistant();

  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [selectedText, setSelectedText] = useState("");
  const [selectionBubble, setSelectionBubble] = useState<SelectionBubble | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);

  const { data: titleIndexData } = useQuery({
    queryKey: ["/api/v1/documents/titles"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/documents/titles");
      if (!response.ok) throw new Error("加载文档标题失败");
      return response.json() as Promise<DocumentTitleListResponse>;
    },
    enabled: !!user && enabled,
    staleTime: 60_000,
  });

  const docRefs = useMemo<WikiDocRef[]>(
    () =>
      (titleIndexData?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
      })),
    [titleIndexData?.items],
  );

  const effectiveContext = useMemo<AssistantPageContext>(
    () => ({
      route: pathname || "",
      page_title:
        pageContext?.page_title
        || (typeof document !== "undefined" ? document.title : ""),
      summary: pageContext?.summary || "",
      data: pageContext?.data ?? null,
      selected_text: selectedText || pageContext?.selected_text || "",
    }),
    [pathname, pageContext, selectedText],
  );

  const send = useCallback(
    async (questionOverride?: string, options?: { selectedText?: string }) => {
      const question = (questionOverride ?? input).trim();
      if (!question || sending) return;

      const history = messages
        .filter((item) => !item.error && item.content.trim())
        .map((item) => ({ role: item.role, content: item.content }));

      const context: AssistantPageContext = {
        ...effectiveContext,
        selected_text: options?.selectedText ?? effectiveContext.selected_text,
      };

      setMessages((prev) => [
        ...prev,
        { role: "user", content: question },
        { role: "assistant", content: "", streaming: true },
      ]);
      setInput("");
      setSending(true);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        await streamQa(
          {
            question,
            history,
            page_context: context,
            source: "global_assistant",
          },
          (event) => {
            if (event.type === "delta") {
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.role === "assistant") {
                  next[next.length - 1] = {
                    ...last,
                    content: last.content + (event.text || ""),
                  };
                }
                return next;
              });
            } else if (event.type === "tool_call") {
              const pending: ChatToolEvent[] = (event.tool_calls || []).map((tc, i) => ({
                id: tc.id || `tool_${Date.now()}_${i}`,
                name: tc.name || "unknown",
                arguments: tc.arguments,
                status: "running" as const,
              }));
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.role === "assistant") {
                  next[next.length - 1] = {
                    ...last,
                    toolEvents: [...(last.toolEvents || []), ...pending],
                  };
                }
                return next;
              });
            } else if (event.type === "tool") {
              const calls = event.tool_calls || [];
              const results = event.results || [];
              const durations = event.durations || [];
              const cards = event.cards || [];
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.role === "assistant") {
                  const existing = [...(last.toolEvents || [])];
                  calls.forEach((tc, i) => {
                    const id = tc.id || "";
                    const res = results[i];
                    const patch: Partial<ChatToolEvent> = {
                      status: "done",
                      result: res?.result,
                      success: res?.success,
                      error: res?.error,
                      duration: durations[i],
                      card: cards[i] ?? null,
                    };
                    const idx = existing.findIndex((x) => x.id === id);
                    if (idx >= 0) {
                      existing[idx] = { ...existing[idx], ...patch };
                    } else {
                      existing.push({
                        id: id || `tool_${Date.now()}_${i}`,
                        name: tc.name || "unknown",
                        status: "done",
                        result: res?.result,
                        success: res?.success,
                        error: res?.error,
                        duration: durations[i],
                        card: cards[i] ?? null,
                      });
                    }
                  });
                  next[next.length - 1] = { ...last, toolEvents: existing };
                }
                return next;
              });
            } else if (event.type === "ui_action") {
              const action = event.action;
              const payload = event.payload || {};
              if (action === "navigate") {
                const path = String(payload.path || "");
                if (path) {
                  router.push(path);
                  toast.success(`已跳转到 ${String(payload.title || path)}`);
                }
              } else if (action === "confirm") {
                const uiAction: AssistantUiAction = {
                  id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                  action: "confirm",
                  payload,
                  status: "pending",
                };
                setMessages((prev) => {
                  const next = [...prev];
                  const last = next[next.length - 1];
                  if (last?.role === "assistant") {
                    next[next.length - 1] = {
                      ...last,
                      uiActions: [...(last.uiActions || []), uiAction],
                    };
                  }
                  return next;
                });
              }
            } else if (event.type === "error") {
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.role === "assistant") {
                  next[next.length - 1] = {
                    ...last,
                    content: last.content || event.message || "请求失败",
                    error: true,
                    streaming: false,
                  };
                }
                return next;
              });
            } else if (event.type === "done") {
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.role === "assistant") {
                  next[next.length - 1] = { ...last, streaming: false };
                }
                return next;
              });
            }
          },
          controller.signal,
        );
      } catch (error) {
        if ((error as Error)?.name !== "AbortError") {
          setMessages((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last?.role === "assistant") {
              next[next.length - 1] = {
                ...last,
                content: last.content || (error as Error)?.message || "请求失败",
                error: true,
                streaming: false,
              };
            }
            return next;
          });
        }
      } finally {
        setSending(false);
        abortRef.current = null;
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last?.role === "assistant" && last.streaming) {
            next[next.length - 1] = { ...last, streaming: false };
          }
          return next;
        });
      }
    },
    [effectiveContext, input, messages, router, sending, toast],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setSending(false);
  }, []);

  const copyMessage = useCallback(async (content: string, index: number) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((prev) => (prev === index ? null : prev)), 1500);
    } catch {
      // 忽略剪贴板写入失败
    }
  }, []);

  const patchAction = useCallback((actionId: string, patch: Partial<AssistantUiAction>) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.uiActions?.some((a) => a.id === actionId)
          ? {
              ...m,
              uiActions: m.uiActions.map((a) => (a.id === actionId ? { ...a, ...patch } : a)),
            }
          : m,
      ),
    );
  }, []);

  const dismissAction = useCallback((actionId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.uiActions?.some((a) => a.id === actionId)
          ? { ...m, uiActions: m.uiActions.filter((a) => a.id !== actionId) }
          : m,
      ),
    );
  }, []);

  const confirmAction = useCallback(
    async (actionId: string) => {
      let target: AssistantUiAction | undefined;
      for (const m of messages) {
        const found = m.uiActions?.find((a) => a.id === actionId);
        if (found) {
          target = found;
          break;
        }
      }
      if (!target) return;
      const tool = String(target.payload.tool || "");
      const args = (target.payload.arguments as Record<string, unknown>) || {};
      patchAction(actionId, { status: "running" });
      try {
        const res = await apiExecuteAssistantAction(tool, args);
        const result = res.data?.result || "操作已完成";
        patchAction(actionId, { status: "done", result });
        toast.success(result);
      } catch (error) {
        const errText = (error as Error)?.message || "操作失败";
        patchAction(actionId, { status: "error", result: errText });
        toast.error(errText);
      }
    },
    [messages, patchAction, toast],
  );

  // 页面通过 ask() 触发的提问
  useEffect(() => {
    if (!pendingQuestion) return;
    consumePendingQuestion();
    void send(pendingQuestion);
  }, [pendingQuestion, consumePendingQuestion, send]);

  // 快捷键 Alt+Q 开关面板
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && (event.key === "q" || event.key === "Q")) {
        event.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, open, setOpen]);

  // 划词气泡
  useEffect(() => {
    if (!enabled) return;
    const onMouseUp = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".global-assistant-panel, .global-assistant-selection-bubble, .ant-drawer")) return;
      const selection = window.getSelection();
      const text = selection?.toString().trim() || "";
      if (!text || text.length > 200) {
        setSelectionBubble(null);
        return;
      }
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const rect = range?.getBoundingClientRect();
      if (!rect) {
        setSelectionBubble(null);
        return;
      }
      setSelectionBubble({
        text,
        x: rect.left + rect.width / 2,
        y: rect.top,
      });
    };
    const hideBubble = () => setSelectionBubble(null);
    document.addEventListener("mouseup", onMouseUp);
    window.addEventListener("scroll", hideBubble, true);
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("scroll", hideBubble, true);
    };
  }, [enabled]);

  useEffect(() => {
    if (!open) return;
    const container = messagesContainerRef.current;
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }, [messages, open]);

  if (!enabled) return null;

  const quickActions = [
    {
      key: "page",
      label: "解释这个页面",
      question: "请解释当前页面的功能和使用方法",
    },
    ...(effectiveContext.selected_text
      ? [
          {
            key: "selection",
            label: "解释选中内容",
            question: `请解释「${effectiveContext.selected_text}」`,
          },
        ]
      : []),
    ...(effectiveContext.data
      ? [
          {
            key: "data",
            label: "这个数据怎么算",
            question: "当前页面选中的数据是什么意思、怎么计算？",
          },
        ]
      : []),
  ];

  return (
    <>
      {selectionBubble && !open && (
        <Button
          type="primary"
          size="small"
          className="global-assistant-selection-bubble"
          style={{ left: selectionBubble.x, top: selectionBubble.y }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const text = selectionBubble.text;
            setSelectionBubble(null);
            setSelectedText(text);
            setOpen(true);
            void send(`请解释「${text}」`, { selectedText: text });
          }}
        >
          问助手
        </Button>
      )}

      {open && (
        <aside className="global-assistant-panel">
          <div className="global-assistant-panel-header">
            <Space size={8}>
              <LpToolIcon name="ai-assistant" size={16} />
              <span>智能助手</span>
            </Space>
            <Space size={8}>
              <Link href="/admin/ai-chat" className="global-assistant-open-full">
                在智能问答中打开
              </Link>
              <Button
                type="text"
                size="small"
                icon={<CloseOutlined />}
                aria-label="收起智能助手"
                onClick={() => setOpen(false)}
              />
            </Space>
          </div>

          <div className="global-assistant-body">
            <div className="global-assistant-context">
              <div className="global-assistant-context-row">
                <LpToolIcon name="documents" size={14} />
                <Typography.Text ellipsis={{ tooltip: effectiveContext.page_title }}>
                  {effectiveContext.page_title || "当前页面"}
                </Typography.Text>
              </div>
              {effectiveContext.selected_text && (
                <Tag
                  closable
                  color="blue"
                  onClose={(event) => {
                    event.preventDefault();
                    setSelectedText("");
                  }}
                >
                  选中：{effectiveContext.selected_text.slice(0, 40)}
                  {effectiveContext.selected_text.length > 40 ? "…" : ""}
                </Tag>
              )}
            </div>

            <div className="global-assistant-quick-actions">
              {quickActions.map((action) => (
                <Button
                  key={action.key}
                  size="small"
                  onClick={() => void send(action.question)}
                  disabled={sending}
                >
                  {action.label}
                </Button>
              ))}
            </div>

            <div className="global-assistant-messages" ref={messagesContainerRef}>
              {messages.length === 0 ? (
                <div className="ai-chat-welcome">
                  <div className="ai-chat-welcome-icon">
                    <LpToolIcon name="ai-assistant" size={48} />
                  </div>
                  <h2>智能助手</h2>
                  <p>选中页面文字或直接提问，我会结合当前页面与系统知识文档解答。</p>
                </div>
              ) : (
                <div className="ai-chat-message-list">
                  {messages.map((item, index) => (
                    <div
                      key={`${item.role}-${index}`}
                      className={`ai-chat-msg-row ${item.role === "user" ? "is-user" : "is-assistant"}`}
                    >
                      {item.role === "assistant" && (
                        <div className="ai-chat-avatar">
                          <LpToolIcon name="ai-assistant" size={18} />
                        </div>
                      )}
                      <div className={`ai-chat-bubble ${item.role === "user" ? "is-user" : "is-assistant"}`}>
                        {item.role === "user" ? (
                          <div className="ai-chat-user-text">{item.content}</div>
                        ) : (
                          <>
                            {item.toolEvents && item.toolEvents.length > 0 && (
                              <ToolCalls events={item.toolEvents} answerStreaming={item.streaming} />
                            )}
                            {item.error ? (
                              <div className="ai-chat-error">
                                <span>{item.content || "回答生成失败"}</span>
                              </div>
                            ) : item.content ? (
                              <>
                                <MarkdownViewer
                                  text={item.content}
                                  streaming={item.streaming}
                                  docRefs={docRefs}
                                />
                                {!item.streaming && (
                                  <div className="ai-chat-msg-actions">
                                    <Tooltip title={copiedIndex === index ? "已复制" : "复制"}>
                                      <Button
                                        type="text"
                                        size="small"
                                        icon={copiedIndex === index ? <CheckOutlined /> : <LpToolIcon name="copy" size={14} />}
                                        onClick={() => void copyMessage(item.content, index)}
                                      />
                                    </Tooltip>
                                  </div>
                                )}
                              </>
                            ) : item.streaming ? (
                              <div className="ai-chat-typing">
                                <Spin size="small" /> 正在思考…
                              </div>
                            ) : null}
                            {item.uiActions && item.uiActions.length > 0 && (
                              <div className="global-assistant-actions">
                                {item.uiActions.map((action) => (
                                  <div key={action.id} className="global-assistant-action-card">
                                    <div className="global-assistant-action-title">
                                      <ExclamationCircleOutlined />
                                      <span>{String(action.payload.title || "待确认操作")}</span>
                                    </div>
                                    <div className="global-assistant-action-summary">
                                      {String(action.payload.summary || "")}
                                    </div>
                                    {action.status === "pending" ? (
                                      <div className="global-assistant-action-buttons">
                                        <Button size="small" onClick={() => dismissAction(action.id)}>
                                          取消
                                        </Button>
                                        <Button
                                          size="small"
                                          type="primary"
                                          onClick={() => void confirmAction(action.id)}
                                        >
                                          确认执行
                                        </Button>
                                      </div>
                                    ) : action.status === "running" ? (
                                      <div className="global-assistant-action-status">
                                        <Spin size="small" /> 正在执行…
                                      </div>
                                    ) : (
                                      <div
                                        className={`global-assistant-action-status ${
                                          action.status === "error" ? "is-error" : "is-done"
                                        }`}
                                      >
                                        {action.result}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="global-assistant-input">
              <div className="ai-chat-input-box">
                <Input.TextArea
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder="输入问题，Enter 发送，Shift+Enter 换行"
                  autoSize={{ minRows: 1, maxRows: 5 }}
                  variant="borderless"
                  onPressEnter={(event) => {
                    if (!event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="ai-chat-input-actions">
                  <div className="ai-chat-input-left" />
                  {sending ? (
                    <Button danger icon={<LpToolIcon name="stop" size={14} />} onClick={stop}>
                      停止
                    </Button>
                  ) : (
                    <Button
                      type="primary"
                      icon={<LpToolIcon name="send" size={14} />}
                      onClick={() => void send()}
                      disabled={!input.trim()}
                    >
                      发送
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </aside>
      )}
    </>
  );
}
