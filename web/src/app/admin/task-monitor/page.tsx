"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import Link from "next/link";
import dayjs, { type Dayjs } from "dayjs";
import type { ComponentType, RefAttributes } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Button,
  Card,
  Col,
  DatePicker,
  Empty,
  Form,
  Input,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  type CardProps,
  type TableColumnsType,
} from "antd";
import { ClockCircleOutlined, CloseCircleOutlined, UnorderedListOutlined } from "@ant-design/icons";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { TaskLogViewerDrawer } from "@/components/task-log-viewer";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { readApiError } from "@/lib/api";
import { getTaskDisplayName } from "@/lib/celery-task-display";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import {
  formatTaskMonitorDuration,
  formatTaskMonitorErrorMessage,
  getQueueDisplayName,
  getTaskStateDisplay,
} from "@/lib/task-monitor-display";

const { Text } = Typography;
const { RangePicker } = DatePicker;
const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const TASK_MONITOR_TABLE_MIN_SCROLL_Y = 180;
const TASK_MONITOR_TABLE_FALLBACK_RESERVE = 220;

/** 状态过滤选项（与后端 STATE_LABELS 合法状态集一致，后端忽略未知值） */
const TASK_STATE_FILTER_OPTIONS = [
  "PENDING",
  "RECEIVED",
  "STARTED",
  "SCHEDULED",
  "RETRY",
  "SUCCESS",
  "FAILURE",
  "REVOKED",
  // 统计卡「待执行/失败」聚合了多个状态，后端 state 支持逗号分隔的 OR 过滤
  "PENDING,RECEIVED,SCHEDULED,RETRY",
  "FAILURE,REVOKED",
] as const;

const COMPOSITE_STATE_LABELS: Record<string, string> = {
  "PENDING,RECEIVED,SCHEDULED,RETRY": "待执行（全部）",
  "FAILURE,REVOKED": "失败（全部）",
};

/** Response type from /api/v1/admin/task-monitor/overview */
type OverviewStateBucketItem = {
  key: string;
  label: string;
  count: number;
};

type OverviewQueueItem = {
  name: string;
  pending_count: number;
};

type OverviewMonitorTaskItem = {
  task_id: string;
  name: string;
  state: string;
  queue_name: string | null;
  worker: string | null;
  retries: number;
  eta: string | null;
  started_at: string | null;
  done_at: string | null;
  runtime_seconds: number | null;
  error: string | null;
};

type OverviewMonitorWorkerItem = {
  worker: string;
  online: boolean;
  queue_names: string[];
  max_concurrency: number;
  prefetch_count: number;
  uptime_seconds: number;
  processed_total: number;
  active_count: number;
  reserved_count: number;
  scheduled_count: number;
};

type TaskMonitorOverviewResponse = {
  generated_at: string;
  workers: OverviewMonitorWorkerItem[];
  tasks: OverviewMonitorTaskItem[];
  total: number;
  /** 全量（按关键词过滤后）任务状态分桶聚合 */
  task_state_buckets?: OverviewStateBucketItem[];
  /** Redis 队列中待消费消息总数 */
  queue_pending_total?: number;
  queues?: OverviewQueueItem[];
};

/** 顶部统计卡片数据（由 task_state_buckets 聚合得出） */
type TaskMonitorStats = {
  ready: boolean;
  total: number;
  running: number;
  pending: number;
  success: number;
  failed: number;
  share: (count: number) => string;
  queueCount: number;
  queuePending: number;
};

type TaskTableRow = {
  key: string;
  task_id: string;
  name: string;
  state: string;
  queue_name: string | null;
  worker: string;
  started_at: string | null;
  finished_at: string | null;
  runtime_seconds: number | null;
};

function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }
  const parsed = dayjs(value);
  if (!parsed.isValid()) {
    return "-";
  }
  return parsed.format("YYYY-MM-DD HH:mm:ss");
}

function renderTaskStateTag(state: string, t: (s: string) => string) {
  const display = getTaskStateDisplay(state, t);
  const isRunning = ["STARTED", "RUNNING"].includes(state?.toUpperCase());
  return (
    <Tag color={display.color} className={isRunning ? "admin-task-tag-running" : undefined}>
      {/* Spin 在 antd 中渲染为块级 div，必须用 inline-flex 容器包住，否则状态文字会被挤到下一行 */}
      <span className="admin-task-state-tag-inner">
        {isRunning ? <Spin size="small" /> : null}
        <span>{display.label}</span>
      </span>
    </Tag>
  );
}

export default function AdminTaskMonitorPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const isMobile = useMobileDetection();
  const canRead = hasPermission("celery.read") || hasPermission("celery.manage");
  const canManage = hasPermission("celery.manage");

  const [pendingKeyword, setPendingKeyword] = useState("");
  const [taskKeyword, setTaskKeyword] = useState("");
  const [pendingState, setPendingState] = useState<string | undefined>(undefined);
  const [taskState, setTaskState] = useState<string | undefined>(undefined);
  const [searchVersion, setSearchVersion] = useState(0);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const [tableScrollY, setTableScrollY] = useState(TASK_MONITOR_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const viewMode: "table" | "card" = isMobile ? "card" : "table";
  const pageCardRef = useRef<HTMLDivElement | null>(null);
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const [deletingTaskId, setDeletingTaskId] = useState<string | null>(null);
  const [logTaskId, setLogTaskId] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState(0);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  // 时间范围筛选默认近 24 小时；后端 overview 不支持服务端时间过滤，故在当前页已加载记录上过滤。
  const [timeRange, setTimeRange] = useState<[Dayjs | null, Dayjs | null] | null>(() => [
    dayjs().subtract(24, "hour"),
    dayjs(),
  ]);
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [batchDeleting, setBatchDeleting] = useState(false);

  const handleViewLog = useCallback((taskId: string) => {
    setLogTaskId(taskId);
    setLogOpen(true);
  }, []);

  const handleCloseLogModal = useCallback(() => {
    setLogOpen(false);
    setLogTaskId(null);
  }, []);

  const resetTaskListPagination = useCallback(() => {
    setPagination((prev) => ({ ...prev, current: 1 }));
  }, []);

  const overviewQuery = useQuery({
    queryKey: ["task-monitor-overview", paginationCurrent, paginationPageSize, taskKeyword, taskState, searchVersion],
    enabled: Boolean(user) && canRead,
    queryFn: async () => {
      const params = new URLSearchParams({
        offset: String((paginationCurrent - 1) * paginationPageSize),
        limit: String(paginationPageSize),
      });
      if (taskKeyword.trim()) {
        params.set("keyword", taskKeyword.trim());
      }
      if (taskState) {
        params.set("state", taskState);
      }
      const response = await fetchWithAuth(`/api/v1/admin/task-monitor/overview?${params.toString()}`);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as TaskMonitorOverviewResponse;
    },
    placeholderData: (previousData) => previousData,
    staleTime: 5_000,
  });

  const overviewData = overviewQuery.data;

  // 全局智能助手页面上下文：任务监控
  useAssistantPageContext({
    page_title: "任务监控",
    summary: `任务监控页面，当前共 ${overviewData?.total ?? 0} 条任务，可查看 Celery 任务状态、队列与执行日志`,
    data: {
      total: overviewData?.total ?? 0,
      queue_pending_total: overviewData?.queue_pending_total ?? 0,
      keyword: taskKeyword || null,
      state: taskState || null,
      selected_task_ids: selectedTaskIds,
    },
  });

  // 自动刷新：纯前端定时触发 refetch，不改变请求口径；0 表示关闭。
  const { refetch: refetchOverview } = overviewQuery;
  useEffect(() => {
    if (autoRefreshSeconds <= 0) return;
    const timer = window.setInterval(() => {
      void refetchOverview();
    }, autoRefreshSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefreshSeconds, refetchOverview]);

  // 最近一次成功拉取的时间戳，用于监控页抬头显示「最后更新」。
  useEffect(() => {
    if (overviewQuery.dataUpdatedAt > 0) {
      setLastUpdatedAt(overviewQuery.dataUpdatedAt);
    }
  }, [overviewQuery.dataUpdatedAt]);

  // 顶部统计卡：表格/卡片视图共用（同一关键词下聚合口径一致，均来自后端全量分桶）
  const activeOverview = overviewData;

  const taskStats = useMemo<TaskMonitorStats>(() => {
    const buckets = activeOverview?.task_state_buckets ?? [];
    const countOf = (states: string[]) =>
      buckets
        .filter((bucket) => states.includes((bucket.key || "").toUpperCase()))
        .reduce((sum, bucket) => sum + (Number(bucket.count) || 0), 0);
    const total = activeOverview?.total ?? 0;
    return {
      ready: Boolean(activeOverview),
      total,
      running: countOf(["STARTED", "RUNNING"]),
      pending: countOf(["PENDING", "RECEIVED", "SCHEDULED", "RETRY"]),
      success: countOf(["SUCCESS"]),
      failed: countOf(["FAILURE", "REVOKED"]),
      share: (count: number) => (total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "-"),
      queueCount: activeOverview?.queues?.length ?? 0,
      queuePending: activeOverview?.queue_pending_total ?? 0,
    };
  }, [activeOverview]);

  const handleDeleteTask = useCallback(async (taskId: string) => {
    setDeletingTaskId(taskId);
    try {
      const response = await fetchWithAuth(`/api/v1/admin/task-monitor/tasks/${encodeURIComponent(taskId)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      overviewQuery.refetch();
    } catch (error) {
      const message = error instanceof Error ? error.message : t("删除任务失败");
      Modal.error({ title: t("删除任务失败"), content: message });
    } finally {
      setDeletingTaskId(null);
    }
  }, [fetchWithAuth, overviewQuery]);

  const confirmDeleteTask = useCallback((taskId: string) => {
    Modal.confirm({
      title: `${t("确认删除任务")} ${taskId}${t("？")}`,
      okText: t("删除"),
      cancelText: t("取消"),
      okButtonProps: { danger: true },
      onOk: () => handleDeleteTask(taskId),
    });
  }, [handleDeleteTask]);

  // 批量删除：复用单条删除接口，逐条提交；任一条失败会汇总提示，不回滚已删除项。
  const handleBatchDelete = useCallback(() => {
    if (!canManage || selectedTaskIds.length === 0) {
      return;
    }
    Modal.confirm({
      title: t("批量删除任务"),
      content: `${t("确认删除选中的")} ${selectedTaskIds.length} ${t("条任务？")}`,
      okText: t("删除"),
      cancelText: t("取消"),
      okButtonProps: { danger: true },
      onOk: async () => {
        setBatchDeleting(true);
        const failedIds: string[] = [];
        try {
          for (const taskId of selectedTaskIds) {
            try {
              const response = await fetchWithAuth(
                `/api/v1/admin/task-monitor/tasks/${encodeURIComponent(taskId)}`,
                { method: "DELETE" },
              );
              if (!response.ok) {
                failedIds.push(taskId);
              }
            } catch {
              failedIds.push(taskId);
            }
          }
          setSelectedTaskIds([]);
          await overviewQuery.refetch();
          if (failedIds.length > 0) {
            Modal.error({
              title: t("部分任务删除失败"),
              content: `${failedIds.length} ${t("条任务未删除，请重试")}`,
            });
          }
        } finally {
          setBatchDeleting(false);
        }
      },
    });
  }, [canManage, selectedTaskIds, fetchWithAuth, overviewQuery, t]);

  const taskColumns = useMemo<TableColumnsType<TaskTableRow>>(
    () => [
      {
        title: t("任务 ID"),
        dataIndex: "task_id",
        key: "task_id",
        width: 150,
        ellipsis: { showTitle: false },
        render: (value: string) => (
          <Tooltip title={value}>
            <Text
              copyable={{ text: value }}
              className="font-mono"
              style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block', verticalAlign: 'bottom' }}
            >
              {value}
            </Text>
          </Tooltip>
        ),
      },
      {
        title: t("任务名称"),
        dataIndex: "name",
        key: "name",
        width: 160,
        render: (value: string) => (
          <Tooltip title={getTaskDisplayName(value, t)}>
            <span className="block truncate">{getTaskDisplayName(value, t)}</span>
          </Tooltip>
        ),
      },
      {
        title: t("状态"),
        dataIndex: "state",
        key: "state",
        width: 121,
        render: (value: string) => renderTaskStateTag(value, t),
      },
      {
        title: t("开始时间"),
        dataIndex: "started_at",
        key: "started_at",
        width: 198,
        render: (value: string | null) => (
          <span style={{ whiteSpace: 'nowrap' }}>{formatDateTime(value)}</span>
        ),
      },
      {
        title: t("完成时间"),
        dataIndex: "finished_at",
        key: "finished_at",
        width: 198,
        render: (value: string | null) => (
          <span style={{ whiteSpace: 'nowrap' }}>{formatDateTime(value)}</span>
        ),
      },
      {
        title: t("运行时长"),
        dataIndex: "runtime_seconds",
        key: "runtime_seconds",
        width: 121,
        render: (value: number | null) => formatTaskMonitorDuration(value, t),
      },
      {
        title: t("操作"),
        key: "actions",
        width: 160,
        fixed: "right",
        render: (_: unknown, record: TaskTableRow) => (
          <ModoActionGroup
            actions={[
              { key: "log", label: t("日志"), onClick: () => handleViewLog(record.task_id) },
              {
                key: "delete",
                label: t("删除"),
                danger: true,
                loading: deletingTaskId === record.task_id,
                disabled: !canManage,
                onClick: () => confirmDeleteTask(record.task_id),
              },
            ]}
          />
        ),
      },
    ],
    [handleViewLog, canManage, deletingTaskId, confirmDeleteTask],
  );

  const allTaskRows = useMemo<TaskTableRow[]>(() => {
    const tasks = overviewData?.tasks || [];
    return tasks.map((task) => ({
      task_id: task.task_id,
      name: task.name,
      state: task.state,
      worker: task.worker || "-",
      queue_name: task.queue_name,
      started_at: task.started_at,
      finished_at: task.done_at,
      runtime_seconds: task.runtime_seconds,
      key: `overview:${task.task_id}`,
    }));
  }, [overviewData]);

  // 关键词已由后端过滤并分页，当前页数据即 overviewData.tasks；
  // 分页总数使用后端真实 total（服务端过滤后计数）。
  const taskTotal = overviewData?.total ?? 0;

  // 时间范围筛选：后端 overview 不提供时间参数，因此按开始/完成时间在当前页已加载记录上过滤。
  const visibleRows = useMemo<TaskTableRow[]>(() => {
    if (!timeRange || (!timeRange[0] && !timeRange[1])) {
      return allTaskRows;
    }
    const [start, end] = timeRange;
    return allTaskRows.filter((row) => {
      const times = [row.started_at, row.finished_at]
        .filter((value): value is string => Boolean(value))
        .map((value) => dayjs(value))
        .filter((value) => value.isValid());
      if (times.length === 0) {
        return false;
      }
      return times.some(
        (value) => (!start || !value.isBefore(start)) && (!end || !value.isAfter(end)),
      );
    });
  }, [allTaskRows, timeRange]);

  // 删除/筛选后 total 缩小，若 current 超出最大页则回退到最后一页，避免空白页
  useEffect(() => {
    if (taskTotal <= 0) {
      return;
    }
    const maxPage = Math.max(1, Math.ceil(taskTotal / paginationPageSize));
    if (paginationCurrent > maxPage) {
      setPagination((prev) => ({ ...prev, current: maxPage }));
    }
  }, [taskTotal, paginationPageSize, paginationCurrent]);

  const handleSearch = useCallback(() => {
    setSearchVersion((prev) => prev + 1);
    setTaskKeyword(pendingKeyword);
    setTaskState(pendingState);
    resetTaskListPagination();
  }, [pendingKeyword, pendingState, resetTaskListPagination]);

  // 状态过滤即时生效：Select 变更（含清除）即应用并重置分页
  const handleStateChange = useCallback(
    (value: string | undefined) => {
      setPendingState(value);
      setTaskState(value);
      resetTaskListPagination();
    },
    [resetTaskListPagination],
  );

  // 统计卡联动筛选：点击后把该卡代表的状态写入筛选器并回到第 1 页。
  const handleStatCardClick = useCallback(
    (state: string | undefined) => {
      setPendingState(state);
      setTaskState(state);
      resetTaskListPagination();
    },
    [resetTaskListPagination],
  );

  const overviewErrorMessage =
    overviewQuery.error instanceof Error
      ? formatTaskMonitorErrorMessage(
          overviewQuery.error?.message ?? "",
          t("任务监控概览数据加载失败，请稍后重试。"),
          t,
        )
      : "";

  useToastFeedback({
    errorMessage: overviewErrorMessage,
  });

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - TASK_MONITOR_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(TASK_MONITOR_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "table") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [
    overviewQuery.isFetching,
    visibleRows.length,
    updateTableScrollY,
    viewMode,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "table") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollY);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollY, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }
    if (viewMode !== "table") {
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
  }, [updateTableScrollY, viewMode]);

  const statCards = useMemo(
    () => [
      {
        key: "total",
        label: t("任务总数"),
        value: taskStats.ready ? String(taskStats.total) : "—",
        hint: taskStats.ready
          ? `${t("队列")} ${taskStats.queueCount} · ${t("排队消息")} ${taskStats.queuePending}`
          : "",
        icon: <UnorderedListOutlined />,
        tone: "#4d5e7d",
        toneBg: "#eff4f9",
        stateFilter: undefined,
      },
      {
        key: "running",
        label: t("执行中"),
        value: taskStats.ready ? String(taskStats.running) : "—",
        hint: taskStats.ready ? `${t("占比")} ${taskStats.share(taskStats.running)}` : "",
        icon: <LpToolIcon name="refresh" size={14} />,
        tone: "#3261ce",
        toneBg: "rgba(50, 97, 206, 0.08)",
        stateFilter: "STARTED",
      },
      {
        key: "pending",
        label: t("待执行"),
        value: taskStats.ready ? String(taskStats.pending) : "—",
        hint: taskStats.ready ? `${t("占比")} ${taskStats.share(taskStats.pending)}` : "",
        icon: <ClockCircleOutlined />,
        tone: "#cb7f16",
        toneBg: "rgba(245, 166, 35, 0.12)",
        stateFilter: "PENDING,RECEIVED,SCHEDULED,RETRY",
      },
      {
        key: "success",
        label: t("成功"),
        value: taskStats.ready ? String(taskStats.success) : "—",
        hint: taskStats.ready ? `${t("占比")} ${taskStats.share(taskStats.success)}` : "",
        icon: <LpToolIcon name="status-success" size={14} />,
        tone: "#36a071",
        toneBg: "rgba(85, 188, 138, 0.14)",
        stateFilter: "SUCCESS",
      },
      {
        key: "failed",
        label: t("失败"),
        value: taskStats.ready ? String(taskStats.failed) : "—",
        hint: taskStats.ready ? `${t("占比")} ${taskStats.share(taskStats.failed)}` : "",
        icon: <CloseCircleOutlined />,
        tone: "#c3342f",
        toneBg: "rgba(195, 52, 47, 0.1)",
        stateFilter: "FAILURE,REVOKED",
      },
    ],
    [t, taskStats],
  );

  const renderTaskCard = (task: TaskTableRow) => (
    <AntCard
      key={task.key}
      className="admin-task-monitor-task-card"
      size="small"
      hoverable
      onClick={() => handleViewLog(task.task_id)}
    >
      <div className="admin-task-monitor-task-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
        <Typography.Text strong ellipsis={{ tooltip: getTaskDisplayName(task.name, t) }} className="truncate flex-1">
          {getTaskDisplayName(task.name, t)}
        </Typography.Text>
        <div className="flex flex-shrink-0 items-center gap-2">
          {renderTaskStateTag(task.state, t)}
        </div>
      </div>
      <Space direction="vertical" size={10} style={{ width: "100%" }} className="px-4 py-3">
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("任务 ID")}</Typography.Text>
          <Typography.Text
            copyable
            ellipsis={{ tooltip: task.task_id }}
            onClick={(event) => event.stopPropagation()}
          >
            {task.task_id}
          </Typography.Text>
        </div>
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("队列")}</Typography.Text>
          <Typography.Text>{getQueueDisplayName(task.queue_name, t)}</Typography.Text>
        </div>
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("节点")}</Typography.Text>
          <Typography.Text ellipsis={{ tooltip: task.worker || "-" }}>
            {task.worker || "-"}
          </Typography.Text>
        </div>
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("开始")}</Typography.Text>
          <Typography.Text>{formatDateTime(task.started_at)}</Typography.Text>
        </div>
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("完成")}</Typography.Text>
          <Typography.Text>{formatDateTime(task.finished_at)}</Typography.Text>
        </div>
        <div className="admin-task-monitor-task-card-field">
          <Typography.Text type="secondary">{t("时长")}</Typography.Text>
          <Typography.Text>{formatTaskMonitorDuration(task.runtime_seconds, t)}</Typography.Text>
        </div>
      </Space>
      <div className="admin-task-monitor-task-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
        <div />
        <Space size="small" className="shrink-0">
          <Tooltip title={t("日志")}>
            <Button
              type="text"
              size="small"
              aria-label={t("日志")}
              icon={<LpToolIcon name="documents" size={14} />}
              onClick={(event) => {
                event.stopPropagation();
                handleViewLog(task.task_id);
              }}
            />
          </Tooltip>
        </Space>
      </div>
    </AntCard>
  );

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
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问任务监控页面。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  if (!canRead) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问任务监控页面的权限，请联系管理员开通相关权限。")}</p>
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
        activeKey="list"
        className="modo-page-tabs"
        items={[
          {
            key: "list",
            label: <>{t("任务监控")}</>,
            closable: false,
            children: (
              <div ref={pageCardRef} className="modo-page-card admin_task_monitor_list_pane">
        <div className="admin-task-monitor-stats">
          {statCards.map((card) => {
            const active = taskState === card.stateFilter;
            return (
              <div
                key={card.key}
                className="admin-task-monitor-stat-card"
                role="button"
                tabIndex={0}
                aria-pressed={active}
                aria-label={`${t("筛选")}${card.label}`}
                title={t("点击筛选该状态的任务")}
                onClick={() => handleStatCardClick(card.stateFilter)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    handleStatCardClick(card.stateFilter);
                  }
                }}
                style={{
                  cursor: "pointer",
                  ...(active ? { outline: `2px solid ${card.tone}`, outlineOffset: -2 } : {}),
                }}
              >
                <div
                  className="admin-task-monitor-stat-icon"
                  style={{ color: card.tone, background: card.toneBg }}
                >
                  {card.icon}
                </div>
                <div className="admin-task-monitor-stat-meta">
                  <div className="admin-task-monitor-stat-label">{card.label}</div>
                  <div className="admin-task-monitor-stat-value">{card.value}</div>
                  <div className="admin-task-monitor-stat-hint">{card.hint}</div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 text-xs" style={{ color: "var(--ant-color-text-secondary)" }}>
          <div className="flex items-center gap-2">
            {viewMode === "table" && canManage && (
              <Button
                danger
                size="small"
                icon={<LpToolIcon name="delete" size={14} />}
                disabled={selectedTaskIds.length === 0}
                loading={batchDeleting}
                onClick={handleBatchDelete}
              >
                {t("批量删除")}{selectedTaskIds.length > 0 ? ` (${selectedTaskIds.length})` : ""}
              </Button>
            )}
          </div>
          <Space size={8} wrap>
            <span>
              {t("最后更新")}：{lastUpdatedAt ? new Date(lastUpdatedAt).toLocaleTimeString() : "-"}
            </span>
            <Select
              value={autoRefreshSeconds}
              onChange={setAutoRefreshSeconds}
              aria-label={t("自动刷新间隔")}
              style={{ width: 120 }}
              options={[
                { value: 0, label: t("关闭自动刷新") },
                { value: 10, label: t("每 10 秒") },
                { value: 30, label: t("每 30 秒") },
                { value: 60, label: t("每 60 秒") },
              ]}
            />
            <Tooltip title={t("立即刷新")}>
              <Button
                icon={<LpToolIcon name="refresh" size={14} />}
                aria-label={t("立即刷新")}
                loading={overviewQuery.isFetching}
                onClick={() => void refetchOverview()}
              />
            </Tooltip>
          </Space>
        </div>
        {viewMode === "card" ? (
          <div className="admin-filter-bar">
            <Form layout="inline">
              <Form.Item label={t("任务")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                <Input
                  allowClear
                  maxLength={200}
                  placeholder={t("按任务 ID / 任务名称筛选")}
                  value={pendingKeyword}
                  onChange={(event) => {
                    setPendingKeyword(event.target.value);
                  }}
                  onPressEnter={handleSearch}
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                />
              </Form.Item>

              <Form.Item label={t("状态")} style={{ marginBottom: 0 }}>
                <Select
                  allowClear
                  style={{ minWidth: 132 }}
                  placeholder={t("全部状态")}
                  value={taskState}
                  onChange={handleStateChange}
                  options={TASK_STATE_FILTER_OPTIONS.map((state) => ({
                    value: state,
                    label: COMPOSITE_STATE_LABELS[state]
                      ? t(COMPOSITE_STATE_LABELS[state])
                      : getTaskStateDisplay(state, t).label,
                  }))}
                />
              </Form.Item>

              <Form.Item label={t("时间范围")} style={{ marginBottom: 0 }}>
                <Tooltip title={t("按开始/完成时间筛选当前页已加载的任务记录")}>
                  <RangePicker
                    showTime
                    allowEmpty={[true, true]}
                    value={timeRange}
                    onChange={(value) => setTimeRange(value ? [value[0], value[1]] : null)}
                    format="YYYY-MM-DD HH:mm"
                    style={{ width: 320 }}
                    placeholder={[t("开始时间"), t("结束时间")]}
                  />
                </Tooltip>
              </Form.Item>

              <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                <Button
                  htmlType="button"
                  icon={<LpToolIcon name="search" size={14} />}
                  onClick={handleSearch}
                  className="admin-search-btn" loading={overviewQuery.isFetching}
                >
                  {t("查询")}
                </Button>
              </Form.Item>
            </Form>
          </div>
        ) : (
          <div className="admin-filter-bar">
            <Form layout="inline">
              <Form.Item label={t("任务")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                <Input
                  allowClear
                  maxLength={200}
                  placeholder={t("按任务 ID / 任务名称筛选")}
                  value={pendingKeyword}
                  onChange={(event) => {
                    setPendingKeyword(event.target.value);
                  }}
                  onPressEnter={handleSearch}
                />
              </Form.Item>

              <Form.Item label={t("状态")} style={{ marginBottom: 0 }}>
                <Select
                  allowClear
                  style={{ minWidth: 132 }}
                  placeholder={t("全部状态")}
                  value={taskState}
                  onChange={handleStateChange}
                  options={TASK_STATE_FILTER_OPTIONS.map((state) => ({
                    value: state,
                    label: COMPOSITE_STATE_LABELS[state]
                      ? t(COMPOSITE_STATE_LABELS[state])
                      : getTaskStateDisplay(state, t).label,
                  }))}
                />
              </Form.Item>

              <Form.Item label={t("时间范围")} style={{ marginBottom: 0 }}>
                <Tooltip title={t("按开始/完成时间筛选当前页已加载的任务记录")}>
                  <RangePicker
                    showTime
                    allowEmpty={[true, true]}
                    value={timeRange}
                    onChange={(value) => setTimeRange(value ? [value[0], value[1]] : null)}
                    format="YYYY-MM-DD HH:mm"
                    style={{ width: 320 }}
                    placeholder={[t("开始时间"), t("结束时间")]}
                  />
                </Tooltip>
              </Form.Item>

              <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                <Button
                  htmlType="button"
                  icon={<LpToolIcon name="search" size={14} />}
                  onClick={handleSearch}
                  className="admin-search-btn" loading={overviewQuery.isFetching}
                >
                  {t("查询")}
                </Button>
              </Form.Item>
            </Form>
          </div>
        )}


        {!overviewData && !overviewQuery.isFetching && (
          <div className="mt-4">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={t("暂无任务监控数据")}
            />
          </div>
        )}

        {viewMode === "table" ? (
          <div
            ref={tableScrollAnchorRef}
            className="admin-task-monitor-table-anchor"
            style={{ "--admin-task-monitor-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
          >
            <Table<TaskTableRow>
              rowKey={(record) => record.task_id}
              columns={taskColumns}
              dataSource={visibleRows}
              rowSelection={
                canManage
                  ? {
                      selectedRowKeys: selectedTaskIds,
                      onChange: (keys) => setSelectedTaskIds(keys.map(String)),
                      getCheckboxProps: () => ({ disabled: batchDeleting }),
                    }
                  : undefined
              }
              loading={overviewQuery.isFetching}
              tableLayout="fixed"
              pagination={modoTablePagination({
                current: paginationCurrent,
                pageSize: paginationPageSize,
                // 总数按真实结果计数：不再下限钳到 1，空结果时与空态一致显示 0 条
                total: taskTotal,
                onChange: (page, pageSize) => {
                  setPagination({ current: page, pageSize });
                },
              })}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={t("未找到符合筛选条件的任务。")}
                  />
                ),
              }}
              scroll={{ x: 1180, y: tableScrollY }}
            />
          </div>
        ) : (
          <div className="admin-task-monitor-card-view">
            {overviewQuery.isFetching && visibleRows.length === 0 ? (
              <div className="admin-task-monitor-card-view-state">
                <Spin />
              </div>
            ) : visibleRows.length === 0 ? (
              <div className="admin-task-monitor-card-view-state">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={t("未找到符合筛选条件的任务。")}
                />
              </div>
            ) : (
              <div className="admin-task-monitor-card-view-content">
                <Row gutter={[12, 12]}>
                  {visibleRows.map((task) => (
                    <Col key={task.key} xs={24} sm={24} md={12} lg={8} xl={6}>
                      {renderTaskCard(task)}
                    </Col>
                  ))}
                </Row>
              </div>
            )}
            <ModoPagination
              current={paginationCurrent}
              pageSize={paginationPageSize}
              total={taskTotal}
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

      <TaskLogViewerDrawer
        taskId={logTaskId}
        title={`${t("任务执行日志")} - ${logTaskId ?? ""}`}
        open={logOpen}
        onClose={handleCloseLogModal}
      />
    </div>
  );
}
