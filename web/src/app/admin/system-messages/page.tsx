"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { vmOptIcon } from "@/components/view-mode-option";
import {
  Alert,
  Badge,
  Button,
  Card,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  type CardProps,
  type MenuProps,
  type TableColumnsType,
} from "antd";

import Link from "next/link";
import type { ComponentType, CSSProperties, ReactNode, RefAttributes } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { AdminStatusIndicator } from "@/components/admin-status-indicator";
import { readApiError } from "@/lib/api";
import type { SystemMessageListResponse, SystemMessageSummary, SystemMessageType } from "@/types/auth";

type CreateMessageValues = {
  title: string;
  content: string;
  message_type: SystemMessageType;
  target_user_id?: string;
};

const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const MESSAGE_TYPE_OPTIONS: Array<{ label: string; value: SystemMessageType }> = [
  { label: "通知", value: "info" },
  { label: "成功", value: "success" },
  { label: "警告", value: "warning" },
  { label: "错误", value: "error" },
];

const MESSAGE_TYPE_LABELS: Record<SystemMessageType, string> = {
  info: "通知",
  success: "成功",
  warning: "警告",
  error: "错误",
  task_done: "任务完成",
};

const MESSAGE_TYPE_COLORS: Record<SystemMessageType, string> = {
  info: "blue",
  success: "green",
  warning: "orange",
  error: "red",
  task_done: "green",
};

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function isSafeMarkdownLink(href: string): boolean {
  try {
    const parsed = new URL(href, "http://local.invalid");
    return SAFE_LINK_PROTOCOLS.has(parsed.protocol) || href.startsWith("/");
  } catch {
    return false;
  }
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const inlinePattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = inlinePattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;
    if (token.startsWith("`")) {
      nodes.push(<Typography.Text code key={key}>{token.slice(1, -1)}</Typography.Text>);
    } else if (token.startsWith("**")) {
      nodes.push(<Typography.Text strong key={key}>{token.slice(2, -2)}</Typography.Text>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch && isSafeMarkdownLink(linkMatch[2].trim())) {
        nodes.push(
          <Typography.Link
            href={linkMatch[2].trim()}
            key={key}
            rel="noreferrer"
            target={linkMatch[2].trim().startsWith("/") ? undefined : "_blank"}
          >
            {linkMatch[1]}
          </Typography.Link>,
        );
      } else if (linkMatch) {
        nodes.push(linkMatch[1]);
      } else {
        nodes.push(token);
      }
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : [text];
}

function isUnorderedListLine(line: string): boolean {
  return /^\s*[-*+]\s+/.test(line);
}

function isOrderedListLine(line: string): boolean {
  return /^\s*\d+\.\s+/.test(line);
}

function isMarkdownBlockStart(line: string): boolean {
  return (
    line.startsWith("```")
    || /^#{1,6}\s+/.test(line)
    || /^\s*>\s?/.test(line)
    || isUnorderedListLine(line)
    || isOrderedListLine(line)
  );
}

function renderMarkdownBlocks(content: string, compact: boolean): ReactNode[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    if (line.startsWith("```")) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith("```")) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push(
        <pre
          className="my-2 overflow-auto rounded-md border border-[var(--ant-color-border)] bg-[var(--ant-color-fill-quaternary)] p-3 text-xs leading-5"
          key={`code-${index}`}
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = Math.min(5, headingMatch[1].length + 3) as 1 | 2 | 3 | 4 | 5;
      blocks.push(
        <Typography.Title className="!mb-2 !mt-3" key={`heading-${index}`} level={level}>
          {renderInlineMarkdown(headingMatch[2], `heading-${index}`)}
        </Typography.Title>,
      );
      index += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push(
        <blockquote
          className="my-2 border-l-4 border-[var(--ant-color-border)] pl-3 text-[var(--ant-color-text-secondary)]"
          key={`quote-${index}`}
        >
          {quoteLines.map((quoteLine, quoteIndex) => (
            <Typography.Paragraph className="!mb-1" key={`quote-${index}-${quoteIndex}`}>
              {renderInlineMarkdown(quoteLine, `quote-${index}-${quoteIndex}`)}
            </Typography.Paragraph>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (isUnorderedListLine(line) || isOrderedListLine(line)) {
      const ordered = isOrderedListLine(line);
      const listItems: string[] = [];
      while (
        index < lines.length
        && (ordered ? isOrderedListLine(lines[index]) : isUnorderedListLine(lines[index]))
      ) {
        listItems.push(lines[index].replace(ordered ? /^\s*\d+\.\s+/ : /^\s*[-*+]\s+/, ""));
        index += 1;
      }
      const ListTag = ordered ? "ol" : "ul";
      blocks.push(
        <ListTag
          className={ordered ? "my-2 list-decimal pl-5" : "my-2 list-disc pl-5"}
          key={`list-${index}`}
        >
          {listItems.map((item, itemIndex) => (
            <li className="mb-1" key={`list-${index}-${itemIndex}`}>
              {renderInlineMarkdown(item, `list-${index}-${itemIndex}`)}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      index < lines.length
      && lines[index].trim()
      && !isMarkdownBlockStart(lines[index])
    ) {
      paragraphLines.push(lines[index].trim());
      index += 1;
    }
    blocks.push(
      <Typography.Paragraph className={compact ? "!mb-1" : "!mb-2"} key={`paragraph-${index}`}>
        {renderInlineMarkdown(paragraphLines.join(" "), `paragraph-${index}`)}
      </Typography.Paragraph>,
    );
  }

  return blocks;
}

function MarkdownPreview({
  content,
  compact = false,
  placeholder = "暂无内容",
}: {
  content: string;
  compact?: boolean;
  placeholder?: string;
}) {
  const { t: previewT } = useI18n();
  const trimmedContent = content.trim();
  if (!trimmedContent) {
    return (
      <Typography.Text type="secondary">
        {placeholder ? previewT(placeholder) : previewT("暂无内容")}
      </Typography.Text>
    );
  }

  return (
    <div
      className={
        compact
          ? "max-h-12 min-w-[260px] overflow-hidden text-sm leading-6"
          : "min-h-[180px] overflow-auto rounded-md border border-[var(--ant-color-border)] bg-[var(--ant-color-fill-quaternary)] p-3 text-sm leading-6"
      }
    >
      {renderMarkdownBlocks(trimmedContent, compact)}
    </div>
  );
}

/** 卡片内容：默认两行摘要，点击「展开」后再渲染完整 Markdown，避免长文本撑高卡片。 */
function MessageCardContent({ content }: { content: string }) {
  const { t: cardT } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const trimmed = content.trim();
  if (!trimmed) {
    return <Typography.Text type="secondary">{cardT("暂无内容")}</Typography.Text>;
  }
  return (
    <div className="admin-system-messages-card-content">
      {expanded ? (
        <MarkdownPreview content={trimmed} />
      ) : (
        <div className="admin-system-messages-card-content-summary">{trimmed}</div>
      )}
      <Button
        type="link"
        size="small"
        className="admin-system-messages-card-content-toggle"
        onClick={(event) => {
          event.stopPropagation();
          setExpanded((prev) => !prev);
        }}
      >
        {expanded ? cardT("收起") : cardT("展开")}
      </Button>
    </div>
  );
}

function formatDateTime(value: string | null): string {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  // 2026-10-02：统一 YYYY-MM-DD HH:mm:ss（横杠分隔，不用斜杠）
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const MESSAGES_TABLE_MIN_SCROLL_Y = 180;
// 列表视图表体高度：由面板 padding-box 底边推导，分页钉底（对齐线路管理页）
const MESSAGES_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const MESSAGES_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const MESSAGES_TABLE_BOTTOM_GAP = 8;

// 首载/筛选查询期间的骨架，保持列表形状，避免只转圈导致页面闪跳（对齐线路管理页）
function SystemMessagesListSkeleton({ viewMode }: { viewMode: "table" | "card" }) {
  if (viewMode === "card") {
    return (
      <div className="grid w-full gap-3 md:grid-cols-2 xl:grid-cols-4" aria-busy="true">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((index) => (
          <div
            key={index}
            className="rounded-md border border-solid border-[var(--ant-color-border-secondary)] p-4"
          >
            <Skeleton active title paragraph={{ rows: 3 }} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="w-full px-2 py-1" aria-busy="true">
      <Skeleton active title={false} paragraph={{ rows: 8 }} />
    </div>
  );
}

export default function AdminSystemMessagesPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const [formApi] = Form.useForm<CreateMessageValues>();
  const contentPreview = Form.useWatch("content", formApi) ?? "";
  const [messageTypeFilter, setMessageTypeFilter] = useState<SystemMessageType | undefined>(undefined);
  const [readStatus, setReadStatus] = useState<"read" | "unread" | undefined>(undefined);
  // 手动刷新计数：每次点击「查询」都自增并作为 queryKey 的一部分，强制走一次接口，
  // 即使类型/状态筛选均未变化、或目标结果此前已被 react-query 缓存，也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  const [createMessageModalOpen, setCreateMessageModalOpen] = useState(false);
  const [detailMessage, setDetailMessage] = useState<SystemMessageSummary | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [tableScrollY, setTableScrollY] = useState(MESSAGES_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  // 默认卡片视图（桌面/移动一致），可通过筛选栏的视图切换按钮切回表格。
  const [viewMode, setViewMode] = useState<"table" | "card">("card");
  // 服务端分页：列表/卡片两视图共用同一份分页 state，翻页与 pageSize 切换通过
  // listPath 的 limit/offset 重新请求后端；切换视图不重置，分页状态保持一致。
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  // 筛选条件变化时回到第一页，避免新结果集下停留在越界页码
  const resetPagination = () => {
    setPagination((prev) => ({ ...prev, current: 1 }));
  };

  const canManage = hasPermission("admin.system_message");

  const listPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (readStatus) {
      params.set("read_status", readStatus);
    }
    if (messageTypeFilter) {
      params.set("message_type", messageTypeFilter);
    }
    const qs = params.toString();
    return `/api/v1/system-messages/me?${qs}`;
  }, [readStatus, messageTypeFilter, paginationCurrent, paginationPageSize]);

  const listQuery = useQuery({
    queryKey: ["admin.system-messages", listPath, searchNonce],
    enabled: !!user,
    queryFn: async () => {
      const response = await fetchWithAuth(listPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as SystemMessageListResponse;
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免每次点击查询时列表闪空
    placeholderData: (previousData) => previousData,
  });

  const refreshMessages = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["admin.system-messages"] });
  }, [queryClient]);

  const handleSearch = () => {
    // 每次点击「查询」都强制触发一次接口请求：searchNonce 作为 queryKey 的一部分自增，
    // 即便类型/状态等筛选条件均未变化（旧实现直接 invalidateQueries，目标 key 已被
    // react-query 缓存时可能短路不发请求）也会产生新 key 重新拉取当前筛选条件的列表。
    resetPagination();
    setSearchNonce((n) => n + 1);
  };

  const createMutation = useMutation({
    mutationFn: async (values: CreateMessageValues) => {
      if (!canManage) {
        throw new Error(t("缺少 admin.system_message 权限"));
      }

      const response = await fetchWithAuth("/api/v1/system-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: values.title.trim(),
          content: values.content.trim(),
          message_type: values.message_type,
          target_user_id: values.target_user_id?.trim() || null,
        }),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as SystemMessageSummary;
    },
    onSuccess: async () => {
      setError("");
      setSuccess(t("系统消息已发送"));
      formApi.resetFields();
      setCreateMessageModalOpen(false);
      await refreshMessages();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("发送失败"));
    },
  });

  const markReadMutation = useMutation({
    mutationFn: async (messageIds: string[]) => {
      const response = await fetchWithAuth("/api/v1/system-messages/me/mark-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_ids: messageIds }),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return response.json() as Promise<{ affected: number }>;
    },
    onSuccess: async () => {
      setError("");
      setSuccess(t("消息已标记为已读"));
      await refreshMessages();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("标记已读失败"));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (messageId: string) => {
      if (!canManage) {
        throw new Error(t("缺少 admin.system_message 权限"));
      }

      const response = await fetchWithAuth(`/api/v1/system-messages/${messageId}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return response.json() as Promise<{ message: string }>;
    },
    onMutate: (messageId) => {
      setDeletingMessageId(messageId);
      setSuccess("");
      setError("");
    },
    onSuccess: async () => {
      setError("");
      setSuccess(t("系统消息已删除"));
      await refreshMessages();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("删除失败"));
    },
    onSettled: () => {
      setDeletingMessageId(null);
    },
  });

  useToastFeedback({
    errorMessage: error,
    successMessage: success,
    clearError: () => setError(""),
    clearSuccess: () => setSuccess(""),
  });

  const messages = useMemo(() => listQuery.data?.items ?? [], [listQuery.data?.items]);

  // 全局智能助手页面上下文：系统消息
  useAssistantPageContext({
    page_title: "系统消息",
    summary: detailMessage
      ? `正在查看系统消息「${detailMessage.title}」（类型：${MESSAGE_TYPE_LABELS[detailMessage.message_type]}，${detailMessage.is_read ? "已读" : "未读"}）`
      : `系统消息页面，共 ${listQuery.data?.total ?? messages.length} 条消息，未读 ${listQuery.data?.unread_count ?? 0} 条`,
    data: detailMessage
      ? {
          message_id: detailMessage.id,
          title: detailMessage.title,
          message_type: detailMessage.message_type,
          is_read: detailMessage.is_read,
          target_user_id: detailMessage.target_user_id,
          created_at: detailMessage.created_at,
          link_url: detailMessage.link_url,
        }
      : {
          total: listQuery.data?.total ?? messages.length,
          unread_count: listQuery.data?.unread_count ?? 0,
        },
  });

  // 与线路管理页一致：用列表面板 padding-box 底边推导表体高度，
  // 分页器钉在面板底部，表体内部滚动，避免整页出现多余纵向滚动条
  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return MESSAGES_TABLE_MIN_SCROLL_Y;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return MESSAGES_TABLE_MIN_SCROLL_Y;
    }
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-system-messages-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    const pagination = pane?.querySelector<HTMLElement>(".admin-list-view-pagination")
      ?? anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? MESSAGES_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = pagination?.getBoundingClientRect().height ?? MESSAGES_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - MESSAGES_TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight + MESSAGES_TABLE_BOTTOM_GAP - 20);
    return Math.max(MESSAGES_TABLE_MIN_SCROLL_Y, nextHeight);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      setTableScrollY(updateTableScrollHeight());
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [updateTableScrollHeight, viewMode, messages.length]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onViewportChange = () => {
      window.requestAnimationFrame(() => {
        setTableScrollY(updateTableScrollHeight());
      });
    };
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollHeight]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }
    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(() => {
        setTableScrollY(updateTableScrollHeight());
      });
    });
    resizeObserver.observe(anchor);
    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollHeight, viewMode, messages.length]);

  // 空态「清除筛选」：清空类型/状态并回到第一页重新拉取
  const handleResetFilters = () => {
    setMessageTypeFilter(undefined);
    setReadStatus(undefined);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const openCreateMessageModal = () => {
    setError("");
    setSuccess("");
    formApi.resetFields();
    setCreateMessageModalOpen(true);
  };

  const closeCreateMessageModal = () => {
    if (createMutation.isPending) return;
    setCreateMessageModalOpen(false);
    formApi.resetFields();
  };

  const handleSubmitCreateMessage = (values: CreateMessageValues) => {
    setError("");
    setSuccess("");
    createMutation.mutate(values);
  };

  const renderMessageCard = (item: SystemMessageSummary) => {
    const isDeleting = deletingMessageId === item.id;
    const isMarkingRead = markReadMutation.isPending && markReadMutation.variables?.includes(item.id);

    const moreMenuItems: MenuProps["items"] = [
      {
        key: "mark-read",
        label: t("标记已读"),
        disabled: item.is_read || isDeleting || isMarkingRead,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          markReadMutation.mutate([item.id]);
        },
      },
      ...(canManage
        ? [
            {
              key: "delete",
              label: t("删除"),
              danger: true,
              disabled: isDeleting,
              onClick: (info) => {
                info.domEvent?.stopPropagation();
                Modal.confirm({
                  title: t("删除系统消息"),
                  content: `${t("确认删除系统消息")}「${item.title}」${t("吗？")}`,
                  okText: t("删除"),
                  cancelText: t("取消"),
                  okButtonProps: { danger: true },
                  onOk: () => deleteMutation.mutate(item.id),
                });
              },
            },
          ]
        : []),
    ];

    return (
      <AntCard
        key={item.id}
        className="admin-system-messages-message-card"
        size="small"
        hoverable
        onClick={() => setDetailMessage(item)}
      >
        <div className="admin-system-messages-message-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
          <div className="flex flex-1 min-w-0 flex-col">
            <Typography.Text strong={!item.is_read} ellipsis={{ tooltip: item.title }}>
              {item.title}
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {item.target_user_id ? `${t("用户")}：${item.target_user_id}` : t("全员广播")}
            </Typography.Text>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            <Badge status={item.is_read ? "default" : "processing"} />
            <Typography.Text type="secondary" className="text-xs">
              {item.is_read ? t("已读") : t("未读")}
            </Typography.Text>
          </div>
        </div>
        <Space direction="vertical" size={10} style={{ width: "100%" }} className="px-4 py-3">
          <div className="admin-system-messages-message-card-field">
            <Typography.Text type="secondary">{t("类型")}</Typography.Text>
            <Tag color={MESSAGE_TYPE_COLORS[item.message_type]}>
              {t(MESSAGE_TYPE_LABELS[item.message_type])}
            </Tag>
          </div>
          <div className="admin-system-messages-message-card-field">
            <Typography.Text type="secondary">{t("内容")}</Typography.Text>
            <MessageCardContent content={item.content} />
          </div>
          <div className="admin-system-messages-message-card-field">
            <Typography.Text type="secondary">{t("创建时间")}</Typography.Text>
            <Typography.Text>{formatDateTime(item.created_at)}</Typography.Text>
          </div>
        </Space>
        <div className="admin-system-messages-message-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          <div />
          <Space size="small" className="shrink-0">
            <Tooltip title={t("查看")}>
              <Button
                type="text"
                size="small"
                icon={<LpToolIcon name="eye" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  setDetailMessage(item);
                }}
              />
            </Tooltip>
            <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]}>
              <Tooltip title={t("更多")}>
                <Button
                  type="text"
                  size="small"
                  disabled={isDeleting}
                  icon={<LpToolIcon name="more" size={14} />}
                  onClick={(event) => event.stopPropagation()}
                />
              </Tooltip>
            </Dropdown>
          </Space>
        </div>
      </AntCard>
    );
  };

  const columns: TableColumnsType<SystemMessageSummary> = [
    {
      title: t("标题"),
      dataIndex: "title",
      key: "title",
      width: 200,
      render: (_, item) => {
        const targetText = item.target_user_id ? `${t("用户")}：${item.target_user_id}` : t("全员广播");
        return (
          <Space direction="vertical" size={2} style={{ width: "100%", minWidth: 0 }}>
            <Typography.Text
              strong={!item.is_read}
              ellipsis={{ tooltip: item.title }}
              style={{ display: "block", maxWidth: "100%" }}
            >
              {item.title}
            </Typography.Text>
            <Typography.Text
              type="secondary"
              style={{ display: "block", maxWidth: "100%", fontSize: 12 }}
              ellipsis={{ tooltip: targetText }}
            >
              {targetText}
            </Typography.Text>
          </Space>
        );
      },
    },
    {
      title: t("类型"),
      dataIndex: "message_type",
      key: "message_type",
      width: 80,
      render: (value: SystemMessageType) => (
        <Tag color={MESSAGE_TYPE_COLORS[value]}>{t(MESSAGE_TYPE_LABELS[value])}</Tag>
      ),
    },
    {
      title: t("内容"),
      dataIndex: "content",
      key: "content",
      width: 310,
      render: (value: string, record: SystemMessageSummary) => (
        <Tooltip title={t("点击查看完整内容")}>
          <div
            className="cursor-pointer"
            onClick={() => setDetailMessage(record)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") setDetailMessage(record);
            }}
            role="button"
            tabIndex={0}
          >
            <MarkdownPreview compact content={value} />
          </div>
        </Tooltip>
      ),
    },
    {
      title: t("状态"),
      dataIndex: "is_read",
      key: "is_read",
      width: 70,
      render: (value: boolean) => (
        <AdminStatusIndicator tone={value ? "neutral" : "running"}>
          {value ? t("已读") : t("未读")}
        </AdminStatusIndicator>
      ),
    },
    {
      title: t("创建时间"),
      dataIndex: "created_at",
      key: "created_at",
      width: 150,
      render: (value: string) => {
        const text = formatDateTime(value);
        return (
          <Typography.Text
            className="text-xs"
            ellipsis={{ tooltip: text }}
            style={{ display: "block", maxWidth: "100%" }}
          >
            {text}
          </Typography.Text>
        );
      },
    },
    {
      title: t("操作"),
      key: "actions",
      width: 150,
      render: (_, item) => {
        const isDeleting = deletingMessageId === item.id;

        return (
          <ModoActionGroup
            actions={[
              { key: "view", label: t("查看"), onClick: () => setDetailMessage(item) },
              {
                key: "mark-read",
                label: t("已读"),
                disabled: item.is_read || isDeleting,
                loading: markReadMutation.isPending && markReadMutation.variables?.includes(item.id),
                onClick: () => markReadMutation.mutate([item.id]),
              },
              {
                key: "delete",
                label: t("删除"),
                danger: true,
                visible: canManage,
                disabled: isDeleting,
                onClick: () => {
                  Modal.confirm({
                    title: t("删除系统消息"),
                    content: `${t("确认删除系统消息")}「${item.title}」${t("吗？")}`,
                    okText: t("删除"),
                    cancelText: t("取消"),
                    okButtonProps: { danger: true, loading: isDeleting },
                    onOk: () => deleteMutation.mutate(item.id),
                  });
                },
              },
            ]}
          />
        );
      },
    },
  ];

  if (initializing) {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Spin />
      </div>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问系统消息页面。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        className="modo-page-tabs"
        tabBarExtraContent={
          canManage ? (
            <Button type="primary" onClick={openCreateMessageModal}>
              {t("发送消息")}
            </Button>
          ) : null
        }
        items={[
          {
            key: "list",
            label: <>{t("消息列表")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-system-messages-list-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("类型")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Select<SystemMessageType | undefined>
                        value={messageTypeFilter}
                        allowClear
                        placeholder={t("全部类型")}
                        options={MESSAGE_TYPE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))}
                        onChange={(value) => {
                          setMessageTypeFilter(value);
                          resetPagination();
                        }}
                      />
                    </Form.Item>

                    <Form.Item label={t("状态")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Select<"read" | "unread" | undefined>
                        value={readStatus}
                        allowClear
                        placeholder={t("全部状态")}
                        options={[
                          { label: t("已读"), value: "read" },
                          { label: t("未读"), value: "unread" },
                        ]}
                        onChange={(value) => {
                          setReadStatus(value);
                          resetPagination();
                        }}
                      />
                    </Form.Item>

                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        type="primary"
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleSearch}
                        loading={listQuery.isFetching}
                      >
                        {t("查询")}
                      </Button>
                    </Form.Item>
                  </Form>
                  <Segmented<"table" | "card">
                    className="admin-system-messages-view-toggle"
                    value={viewMode}
                    onChange={(value) => setViewMode(value)}
                    options={[
                      { label: vmOptIcon("card-view", t("卡片视图")), value: "card" },
                      { label: vmOptIcon("list-view", t("列表视图")), value: "table" },
                    ]}
                  />
                </div>

                {listQuery.isError && (
                  <Alert
                    showIcon
                    className="mb-4"
                    type="error"
                    message={t("系统消息加载失败")}
                    description={listQuery.error instanceof Error ? listQuery.error.message : t("请检查后端服务。")}
                  />
                )}

                {!canManage && (
                  <Alert
                    showIcon
                    className="mb-4"
                    type="info"
                    message={t("当前账号仅可查看和标记自己的系统消息。")}
                  />
                )}

                {messages.length === 0 ? (
                  listQuery.isFetching ? (
                    // 首载/空结果且请求进行中：展示骨架保持页面形状（对齐线路管理页）
                    <SystemMessagesListSkeleton viewMode={viewMode} />
                  ) : (
                    <div className="flex w-full flex-1 flex-col items-center justify-center gap-3 py-10">
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={t("暂无系统消息")}
                      />
                      <Button type="link" onClick={handleResetFilters}>
                        {t("清除筛选")}
                      </Button>
                    </div>
                  )
                ) : (
                  // 卡片 / 列表两视图共用同一个外置分页器（对齐线路管理页布局）
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {viewMode === "table" ? (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-system-messages-table-view"
                        style={{ "--admin-system-messages-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                      >
                        <Table<SystemMessageSummary>
                          rowKey="id"
                          columns={columns}
                          dataSource={messages}
                          loading={listQuery.isFetching}
                          locale={{ emptyText: t("暂无系统消息") }}
                          pagination={false}
                          tableLayout="fixed"
                          scroll={{ x: 960, y: tableScrollY }}
                        />
                      </div>
                    ) : (
                      <>
                        <div className="admin-system-messages-card-scroll">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                            {messages.map((item) => (
                              <div key={item.id} className="min-w-0">
                                {renderMessageCard(item)}
                              </div>
                            ))}
                          </div>
                        </div>
                        {listQuery.isFetching ? (
                          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--ant-color-bg-layout)_60%,transparent)]">
                            <Spin />
                          </div>
                        ) : null}
                      </>
                    )}
                    <ModoPagination
                      containerClassName="admin-list-view-pagination"
                      current={pagination.current}
                      pageSize={pagination.pageSize}
                      total={listQuery.data?.total ?? 0}
                      onChange={(page, pageSize) => {
                        setPagination({ current: page, pageSize });
                      }}
                    />
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />

      <Modal
        title={t("发送消息")}
        open={createMessageModalOpen}
        forceRender
        destroyOnHidden
        width={960}
        onCancel={closeCreateMessageModal}
        onOk={() => formApi.submit()}
        okText={t("发送消息")}
        cancelText={t("取消")}
        confirmLoading={createMutation.isPending}
      >
        <Form<CreateMessageValues>
          form={formApi}
          layout="vertical"
          initialValues={{ message_type: "info", target_user_id: "" }}
          onFinish={handleSubmitCreateMessage}
          autoComplete="off"
        >
          <div className="grid gap-3 md:grid-cols-2">
            <Form.Item
              label={t("标题")}
              name="title"
              rules={[
                { required: true, message: t("请输入标题") },
                { max: 255, message: t("标题不能超过 255 字符") },
              ]}
            >
              <Input maxLength={255} placeholder={t("请输入消息标题")} />
            </Form.Item>

            <Form.Item
              label={t("类型")}
              name="message_type"
              rules={[{ required: true, message: t("请选择类型") }]}
            >
              <Select options={MESSAGE_TYPE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))} />
            </Form.Item>

            <Form.Item label={t("目标用户 ID")} name="target_user_id" className="md:col-span-2">
              <Input allowClear placeholder={t("留空表示全员广播")} />
            </Form.Item>
            <Form.Item shouldUpdate noStyle>
              {() => {
                const targetUserId = String(formApi.getFieldValue("target_user_id") ?? "").trim();
                return (
                  <Alert
                    className="md:col-span-2"
                    type="info"
                    showIcon
                    message={
                      targetUserId
                        ? `${t("发送前确认")}：${t("仅通知指定用户")} ${targetUserId}`
                        : `${t("发送前确认")}：${t("该消息将广播给全部用户")}`
                    }
                  />
                );
              }}
            </Form.Item>
          </div>

          <Form.Item label={t("内容（Markdown）")} required style={{ marginBottom: 0 }}>
            <div className="grid gap-3 md:grid-cols-2">
              <Form.Item
                name="content"
                rules={[{ required: true, message: t("请输入内容") }]}
                style={{ marginBottom: 0 }}
              >
                <Input.TextArea
                  autoSize={{ minRows: 10, maxRows: 18 }}
                  placeholder={t("支持 Markdown，例如：\n# 标题\n- 列表项\n**重点内容**\n[链接](https://example.com)")}
                />
              </Form.Item>

              <div className="flex flex-col gap-2">
                <Typography.Text strong>{t("预览")}</Typography.Text>
                <MarkdownPreview content={contentPreview} placeholder={t("输入 Markdown 后在这里预览")} />
              </div>
            </div>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={detailMessage ? detailMessage.title : t("消息详情")}
        open={!!detailMessage}
        width={760}
        footer={null}
        onCancel={() => setDetailMessage(null)}
      >
        {detailMessage && (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
              <Tag color={MESSAGE_TYPE_COLORS[detailMessage.message_type]}>
                {t(MESSAGE_TYPE_LABELS[detailMessage.message_type])}
              </Tag>
              <AdminStatusIndicator tone={detailMessage.is_read ? "neutral" : "running"}>
                {detailMessage.is_read ? t("已读") : t("未读")}
              </AdminStatusIndicator>
              <Typography.Text type="secondary">
                {detailMessage.target_user_id ? `${t("用户")}：${detailMessage.target_user_id}` : t("全员广播")}
              </Typography.Text>
              <Typography.Text type="secondary">
                {formatDateTime(detailMessage.created_at)}
              </Typography.Text>
            </Space>
            <MarkdownPreview content={detailMessage.content} />
          </Space>
        )}
      </Modal>
    </div>
  );
}
