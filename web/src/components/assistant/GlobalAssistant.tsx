"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Button, Drawer, Empty, Input, Space, Tag, Tooltip, Typography } from "antd";
import {
  FileTextOutlined,
  RobotOutlined,
  SendOutlined,
  StopOutlined,
} from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import MarkdownViewer from "@/components/ai-chat/MarkdownViewer";
import { streamQa } from "@/lib/ai-chat-api";
import type { AssistantPageContext } from "@/types/ai-chat";
import type { DocumentTitleListResponse } from "@/types/document";
import type { WikiDocRef } from "@/lib/wiki-links";
import { useAssistant } from "./assistant-context";

interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  error?: boolean;
}

interface SelectionBubble {
  text: string;
  x: number;
  y: number;
}

export default function GlobalAssistant() {
  const pathname = usePathname();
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
  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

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
    [effectiveContext, input, messages, sending],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setSending(false);
  }, []);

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
      if (target?.closest(".global-assistant-root, .global-assistant-drawer, .ant-drawer")) return;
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
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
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
    <div className="global-assistant-root">
      {!open && (
        <Tooltip title="智能助手（Alt+Q）" placement="left">
          <Button
            type="primary"
            shape="circle"
            size="large"
            icon={<RobotOutlined />}
            className="global-assistant-fab"
            onClick={() => setOpen(true)}
          />
        </Tooltip>
      )}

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

      <Drawer
        title={
          <Space size={8}>
            <RobotOutlined />
            <span>智能助手</span>
          </Space>
        }
        placement="right"
        width={420}
        open={open}
        onClose={() => setOpen(false)}
        className="global-assistant-drawer"
        extra={
          <Link href="/admin/ai-chat" className="global-assistant-open-full">
            在智能问答中打开
          </Link>
        }
      >
        <div className="global-assistant-body">
          <div className="global-assistant-context">
            <div className="global-assistant-context-row">
              <FileTextOutlined />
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

          <div className="global-assistant-messages">
            {messages.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="选中页面文字或直接提问，我会结合当前页面与系统知识文档解答。"
              />
            ) : (
              messages.map((item, index) => (
                <div
                  key={`${item.role}-${index}`}
                  className={`global-assistant-message global-assistant-message--${item.role}${item.error ? " is-error" : ""}`}
                >
                  {item.role === "assistant" ? (
                    <MarkdownViewer
                      text={item.content}
                      streaming={item.streaming}
                      docRefs={docRefs}
                    />
                  ) : (
                    <div className="global-assistant-user-text">{item.content}</div>
                  )}
                </div>
              ))
            )}
            <div ref={messagesEndRef} />
          </div>

          <div className="global-assistant-input">
            <Input.TextArea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder="输入问题，Enter 发送，Shift+Enter 换行"
              autoSize={{ minRows: 2, maxRows: 5 }}
              onPressEnter={(event) => {
                if (!event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <div className="global-assistant-input-actions">
              {sending ? (
                <Button icon={<StopOutlined />} onClick={stop}>
                  停止
                </Button>
              ) : (
                <Button
                  type="primary"
                  icon={<SendOutlined />}
                  onClick={() => void send()}
                  disabled={!input.trim()}
                >
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
