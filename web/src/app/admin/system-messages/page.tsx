"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Row,
  Segmented,
  Select,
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
import { AppstoreOutlined, EyeOutlined, MoreOutlined, SearchOutlined, TableOutlined } from "@ant-design/icons";
import Link from "next/link";
import type { ComponentType, CSSProperties, ReactNode, RefAttributes } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { readApiError } from "@/lib/api";
import { measureTableScrollY } from "@/lib/table-scroll-y";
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
  task_done: "purple",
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
const MESSAGES_TABLE_FALLBACK_RESERVE = 220;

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
  const pageCardRef = useRef<HTMLDivElement | null>(null);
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

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - MESSAGES_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    // 分页器在 Table 外部（服务端分页，Table 自身 pagination={false}），
    // 用专用选择器让测量工具计入外部分页高度，避免表体高度溢出到分页区域。
    const measuredHeight = measureTableScrollY(anchor, ".admin-system-messages-pagination");
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(MESSAGES_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [messages.length, listQuery.isFetching, messageTypeFilter, readStatus, updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollY);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }

    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollY);
    });
    resizeObserver.observe(anchor);

    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollY]);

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
                icon={<EyeOutlined />}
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
                  icon={<MoreOutlined />}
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
      width: 220,
      render: (_, item) => (
        <Space direction="vertical" size={2}>
          <Typography.Text strong={!item.is_read}>{item.title}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {item.target_user_id ? `${t("用户")}：${item.target_user_id}` : t("全员广播")}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: t("类型"),
      dataIndex: "message_type",
      key: "message_type",
      width: 90,
      render: (value: SystemMessageType) => (
        <Tag color={MESSAGE_TYPE_COLORS[value]}>{t(MESSAGE_TYPE_LABELS[value])}</Tag>
      ),
    },
    {
      title: t("内容"),
      dataIndex: "content",
      key: "content",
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
      width: 90,
      render: (value: boolean) => (
        <Tag color={value ? "default" : "processing"}>{value ? t("已读") : t("未读")}</Tag>
      ),
    },
    {
      title: t("创建时间"),
      dataIndex: "created_at",
      key: "created_at",
      width: 180,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: t("操作"),
      key: "actions",
      width: 160,
      fixed: "right",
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
              <div ref={pageCardRef} className="modo-page-card admin_system_messages_list_pane">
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
        
                {viewMode === "card" ? (
                  <div className="admin-filter-bar">
                    <Form layout="inline">
                      <Form.Item label={t("类型")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                        <Select<SystemMessageType | undefined>
                          value={messageTypeFilter}
                          style={{ minWidth: 150 }}
                          allowClear
                          placeholder={t("全部类型")}
                          options={MESSAGE_TYPE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))}
                          onChange={(value) => {
                            setMessageTypeFilter(value);
                            resetPagination();
                          }}
                        />
                      </Form.Item>
        
                      <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                        <Select<"read" | "unread" | undefined>
                          value={readStatus}
                          style={{ minWidth: 150 }}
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
                          htmlType="button"
                          icon={<SearchOutlined />} onClick={handleSearch} className="admin-search-btn" loading={listQuery.isFetching}>
                          {t("查询")}
                        </Button>
                      </Form.Item>

                      <Form.Item style={{ marginBottom: 0, marginLeft: "auto" }}>
                        <Segmented<"table" | "card">
                          className="admin-system-messages-view-toggle"
                          value={viewMode}
                          onChange={(value) => setViewMode(value)}
                          options={[
                            { label: <span><AppstoreOutlined /> {t("卡片")}</span>, value: "card" },
                            { label: <span><TableOutlined /> {t("表格")}</span>, value: "table" },
                          ]}
                        />
                      </Form.Item>
                    </Form>
                  </div>
                ) : (
                  <div className="admin-filter-bar">
                    <Form layout="inline">
                      <Form.Item label={t("类型")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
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

                      <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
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
                          htmlType="button"
                          icon={<SearchOutlined />} onClick={handleSearch} className="admin-search-btn" loading={listQuery.isFetching}>
                          {t("查询")}
                        </Button>
                      </Form.Item>

                      <Form.Item style={{ marginBottom: 0, marginLeft: "auto" }}>
                        <Segmented<"table" | "card">
                          className="admin-system-messages-view-toggle"
                          value={viewMode}
                          onChange={(value) => setViewMode(value)}
                          options={[
                            { label: <span><AppstoreOutlined /> {t("卡片")}</span>, value: "card" },
                            { label: <span><TableOutlined /> {t("表格")}</span>, value: "table" },
                          ]}
                        />
                      </Form.Item>
                    </Form>
                  </div>
                )}
        
                {viewMode === "table" ? (
                  <div
                    ref={tableScrollAnchorRef}
                    className="admin-system-messages-table-anchor"
                    style={{ "--admin-system-messages-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                  >
                    <Table<SystemMessageSummary>
                      rowKey="id"
                      columns={columns}
                      dataSource={messages}
                      loading={listQuery.isFetching}
                      locale={{
                        emptyText: (
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={t("暂无系统消息")}
                          />
                        ),
                      }}
                      pagination={false}
                      scroll={{ x: 1100, y: tableScrollY }}
                    />
                    <ModoPagination
                      containerClassName="admin-system-messages-pagination"
                      current={pagination.current}
                      pageSize={pagination.pageSize}
                      total={listQuery.data?.total ?? 0}
                      onChange={(page, pageSize) => {
                        setPagination({ current: page, pageSize });
                      }}
                      style={{ flexShrink: 0, marginTop: "auto" }}
                    />
                  </div>
                ) : (
                  <div className="admin-system-messages-card-view">
                    {(listQuery.isLoading || listQuery.isFetching) && messages.length === 0 ? (
                      <div className="admin-system-messages-card-view-state">
                        <Spin />
                      </div>
                    ) : messages.length === 0 ? (
                      <div className="admin-system-messages-card-view-state">
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={t("暂无系统消息")}
                        />
                      </div>
                    ) : (
                      // 查询/加载期间不清空已有卡片，仅叠加 loading 遮罩，接口返回后再更新数据
                      <Spin spinning={listQuery.isFetching} className="admin-card-view-spin">
                        <div className="admin-system-messages-card-view-content">
                          <Row gutter={[12, 12]}>
                            {messages.map((item) => (
                              <Col key={item.id} xs={24} sm={24} md={12} lg={8} xl={6}>
                                {renderMessageCard(item)}
                              </Col>
                            ))}
                          </Row>
                        </div>
                      </Spin>
                    )}
                    <ModoPagination
                      current={pagination.current}
                      pageSize={pagination.pageSize}
                      total={listQuery.data?.total ?? 0}
                      onChange={(page, pageSize) => {
                        setPagination({ current: page, pageSize });
                      }}
                      style={{ flexShrink: 0, marginTop: "auto" }}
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
              <Tag color={detailMessage.is_read ? "default" : "processing"}>
                {detailMessage.is_read ? t("已读") : t("未读")}
              </Tag>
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
