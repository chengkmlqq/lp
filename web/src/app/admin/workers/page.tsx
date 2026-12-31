"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

// Worker 监控页（2026-12-18 优化）。
//
// 旧版只有卡片视图，接口返回的队列/并发/预留/定时等监控信息没展示；
// 任务明细用一个 1260px 抽屉纵向堆 4 张 15 列宽表，横向滚动体验差。
//
// 新版：
// - 卡片补全监控字段（队列、并发、运行中/预留/已调度统计条），整卡可点开明细；
// - 新增列表视图，与卡片共用筛选、分页，监控场景下便于横向对比；
// - 任务明细改为按执行节点打开动态 Tab，内部用「运行中/预留/定时/最近」四个分区，
//   不再用抽屉堆叠宽表。
import Link from "next/link";
import { vmOptIcon } from "@/components/view-mode-option";
import dayjs from "dayjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, CSSProperties, ReactNode, RefAttributes } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Card,
  Empty,
  Form,
  Input,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Typography,
  type CardProps,
  type TableColumnsType,
} from "antd";
import {
  ClusterOutlined,
} from "@ant-design/icons";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { AdminStatusIndicator } from "@/components/admin-status-indicator";
import { readApiError } from "@/lib/api";
import { toneFromTagColor } from "@/lib/admin-status-tone";
import { getTaskDisplayName } from "@/lib/celery-task-display";
import {
  formatTaskMonitorDuration,
  formatTaskMonitorErrorMessage,
  getQueueDisplayName,
  getTaskSourceDisplay,
  getTaskStateDisplay,
} from "@/lib/task-monitor-display";

const { Text } = Typography;
const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const DEFAULT_RECENT_LIMIT = 100;
const WORKERS_CARD_LIMIT = 12;
const LIST_TAB_KEY = "list";

// 列表视图表体高度：由面板 padding-box 底边推导，分页钉底（对齐线路管理页）
const WORKERS_TABLE_MIN_SCROLL_Y = 180;
const WORKERS_TABLE_ESTIMATED_HEADER_HEIGHT = 48;
const WORKERS_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const WORKERS_TABLE_BOTTOM_GAP = 8;

type WorkerMonitorWorkerItem = {
  worker: string;
  status: string;
  queue_names: string[];
  concurrency: number;
  prefetch_count: number;
  processed_count: number;
  active_count: number;
  reserved_count: number;
  scheduled_count: number;
  registered_count: number;
  last_heartbeat_at: string | null;
};

type WorkerMonitorOverviewResponse = {
  generated_at: string;
  summary: {
    total: number;
    online: number;
    offline: number;
  };
  workers: WorkerMonitorWorkerItem[];
};

type WorkerMonitorTaskItem = {
  task_id: string;
  name: string;
  state: string;
  source: string;
  queue_name: string | null;
  worker: string;
  args_text: string | null;
  kwargs_text: string | null;
  eta: string | null;
  received_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  runtime_seconds: number | null;
  result_text: string | null;
  exception_text: string | null;
};

type WorkerMonitorTaskOverviewResponse = {
  generated_at: string;
  worker: string;
  summary: {
    active: number;
    reserved: number;
    scheduled: number;
    recent: number;
  };
  active_tasks: WorkerMonitorTaskItem[];
  reserved_tasks: WorkerMonitorTaskItem[];
  scheduled_tasks: WorkerMonitorTaskItem[];
  recent_tasks: WorkerMonitorTaskItem[];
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

function isOnlineStatus(status: string | null | undefined): boolean {
  return (status || "").toUpperCase() === "ONLINE";
}

// 首载/筛选查询期间的骨架，保持列表形状，避免只转圈导致页面闪跳（对齐线路管理页）
function WorkersListSkeleton({ viewMode }: { viewMode: "card" | "list" }) {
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

function renderTaskStateTag(state: string, t: (s: string) => string) {
  const display = getTaskStateDisplay(state, t);
  const isRunning = ["STARTED", "RUNNING"].includes(state?.toUpperCase());
  return (
    <AdminStatusIndicator tone={toneFromTagColor(display.color)} pulsing={isRunning}>
      {display.label}
    </AdminStatusIndicator>
  );
}

function renderTaskSourceTag(source: string, t: (s: string) => string) {
  const display = getTaskSourceDisplay(source, t);
  return <Tag color={display.color}>{display.label}</Tag>;
}

function containsText(source: string | null | undefined, keyword: string): boolean {
  if (!keyword) {
    return true;
  }
  return (source || "").toLowerCase().includes(keyword.toLowerCase());
}

function parseStatusFilter(value: string | undefined): "online" | "offline" | undefined {
  if (value === "online" || value === "offline") {
    return value;
  }
  return undefined;
}

/** 任务明细表列（运行中/预留/定时/最近四个分区共用）。 */
function buildTaskColumns(t: (s: string) => string): TableColumnsType<WorkerMonitorTaskItem> {
  const renderEllipsisText = (value: string | null | undefined, className?: string) =>
    value ? (
      <Text ellipsis={{ tooltip: value }} style={{ display: "block", maxWidth: "100%" }} className={className}>
        {value}
      </Text>
    ) : (
      "-"
    );

  // 任务明细列较多、内容区仅 1078px：日期拆成两行（日期 + 时间）展示，完整时间放 tooltip，压缩列宽
  const renderCompactDateTime = (value: string | null) => {
    const full = formatDateTime(value);
    if (full === "-") {
      return <Text className="text-xs">-</Text>;
    }
    const [datePart, timePart] = full.split(" ");
    return (
      <Space direction="vertical" size={0}>
        <Text className="text-xs" ellipsis={{ tooltip: full }} style={{ display: "block", maxWidth: "100%" }}>
          {datePart}
        </Text>
        {timePart ? (
          <Text type="secondary" className="text-xs">
            {timePart}
          </Text>
        ) : null}
      </Space>
    );
  };

  return [
    {
      title: t("任务 ID"),
      dataIndex: "task_id",
      key: "task_id",
      width: 150,
      render: (value: string) => (
        <Text copyable ellipsis={{ tooltip: value }} className="font-mono text-xs" style={{ display: "block", maxWidth: "100%" }}>
          {value}
        </Text>
      ),
    },
    {
      title: t("任务名称"),
      dataIndex: "name",
      key: "name",
      width: 110,
      render: (value: string) => renderEllipsisText(getTaskDisplayName(value, t)),
    },
    {
      title: t("状态"),
      dataIndex: "state",
      key: "state",
      width: 76,
      render: (value: string) => renderTaskStateTag(value, t),
    },
    {
      title: t("监控分组"),
      dataIndex: "source",
      key: "source",
      width: 80,
      render: (value: string) => renderTaskSourceTag(value, t),
    },
    {
      title: t("队列"),
      dataIndex: "queue_name",
      key: "queue_name",
      width: 76,
      render: (value: string | null) => renderEllipsisText(getQueueDisplayName(value, t)),
    },
    {
      title: t("执行节点"),
      dataIndex: "worker",
      key: "worker",
      width: 120,
      render: (value: string) => renderEllipsisText(value),
    },
    {
      title: "ETA",
      dataIndex: "eta",
      key: "eta",
      width: 90,
      render: (value: string | null) => renderCompactDateTime(value),
    },
    {
      title: t("接收时间"),
      dataIndex: "received_at",
      key: "received_at",
      width: 90,
      render: (value: string | null) => renderCompactDateTime(value),
    },
    {
      title: t("开始时间"),
      dataIndex: "started_at",
      key: "started_at",
      width: 90,
      render: (value: string | null) => renderCompactDateTime(value),
    },
    {
      title: t("完成时间"),
      dataIndex: "finished_at",
      key: "finished_at",
      width: 90,
      render: (value: string | null) => renderCompactDateTime(value),
    },
    {
      title: t("运行时长"),
      dataIndex: "runtime_seconds",
      key: "runtime_seconds",
      width: 74,
      render: (value: number | null) => formatTaskMonitorDuration(value, t),
    },
    {
      title: t("位置参数"),
      dataIndex: "args_text",
      key: "args_text",
      width: 100,
      render: (value: string | null) => renderEllipsisText(value),
    },
    {
      title: t("关键字参数"),
      dataIndex: "kwargs_text",
      key: "kwargs_text",
      width: 100,
      render: (value: string | null) => renderEllipsisText(value),
    },
    {
      title: t("执行结果"),
      dataIndex: "result_text",
      key: "result_text",
      width: 120,
      render: (value: string | null) => renderEllipsisText(value),
    },
    {
      title: t("异常信息"),
      dataIndex: "exception_text",
      key: "exception_text",
      width: 140,
      render: (value: string | null) =>
        value ? (
          <Text
            type="danger"
            ellipsis={{ tooltip: value }}
            style={{ display: "block", maxWidth: "100%" }}
          >
            {value}
          </Text>
        ) : (
          "-"
        ),
    },
  ];
}

/** 执行节点任务明细（动态 Tab 内容）：概览 + 运行中/预留/定时/最近 四个分区。 */
function WorkerTaskPanel({ worker }: { worker: string }) {
  const { t } = useI18n();
  const { user, fetchWithAuth } = useAuth();
  const columns = useMemo(() => buildTaskColumns(t), [t]);

  const taskPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("worker", worker);
    params.set("recentLimit", String(DEFAULT_RECENT_LIMIT));
    params.set("forceRefresh", "true");
    return `/api/v1/admin/flower/worker-tasks?${params.toString()}`;
  }, [worker]);

  const query = useQuery({
    queryKey: ["worker-monitor-tasks", taskPath],
    enabled: Boolean(user),
    queryFn: async () => {
      const response = await fetchWithAuth(taskPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as WorkerMonitorTaskOverviewResponse;
    },
    refetchInterval: false,
    staleTime: 15_000,
  });

  const overview = query.data;
  const errorMessage = query.error instanceof Error
    ? formatTaskMonitorErrorMessage(query.error.message, t("Worker任务数据加载失败，请稍后重试。"), t)
    : "";

  const renderTaskTable = (rows: WorkerMonitorTaskItem[], emptyText: string) => (
    <Table<WorkerMonitorTaskItem>
      size="small"
      rowKey={(record) => `${record.state}-${record.task_id}`}
      columns={columns}
      dataSource={rows}
      loading={query.isFetching}
      pagination={false}
      locale={{
        emptyText: (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText}>
            <Button
              size="small"
              icon={<LpToolIcon name="refresh" size={14} />}
              onClick={() => void query.refetch()}
              loading={query.isFetching}
            >
              {t("刷新任务")}
            </Button>
          </Empty>
        ),
      }}
      tableLayout="fixed"
      scroll={{ x: 1506 }}
    />
  );

  return (
    <div className="modo-page-card admin-workers-detail-pane">
      <div className="admin-workers-detail-head">
        <Space size={8} wrap>
          <Tag color="processing">{t("运行中")}: {overview?.summary.active ?? 0}</Tag>
          <Tag color="gold">{t("预留中")}: {overview?.summary.reserved ?? 0}</Tag>
          <Tag color="purple">{t("已调度")}: {overview?.summary.scheduled ?? 0}</Tag>
          <Tag color="default">{t("最近记录")}: {overview?.summary.recent ?? 0}</Tag>
          <Text type="secondary" className="admin-workers-detail-captured">
            {overview ? `${t("采集时间：")}${formatDateTime(overview.generated_at)}` : "-"}
          </Text>
          <Text type="secondary" className="admin-workers-detail-scroll-hint">
            {t("表格列较多，可横向滚动查看全部字段")}
          </Text>
        </Space>
        <Button
          icon={<LpToolIcon name="refresh" size={14} />}
          size="small"
          onClick={() => void query.refetch()}
          loading={query.isFetching}
        >
          {t("刷新任务")}
        </Button>
      </div>

      {errorMessage ? (
        <Alert
          type="error"
          showIcon
          message={t("Worker任务数据加载失败")}
          description={errorMessage}
          style={{ marginBottom: 12 }}
        />
      ) : null}

      {query.isLoading && !overview ? (
        <div className="admin-workers-card-view-state">
          <Spin />
        </div>
      ) : !overview ? (
        <div className="admin-workers-card-view-state">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无任务数据")} />
        </div>
      ) : (
        <Tabs
          className="admin-workers-detail-tabs"
          items={[
            {
              key: "active",
              label: `${t("运行中")} (${overview.active_tasks.length})`,
              children: renderTaskTable(overview.active_tasks, t("暂无运行中任务")),
            },
            {
              key: "reserved",
              label: `${t("预留")} (${overview.reserved_tasks.length})`,
              children: renderTaskTable(overview.reserved_tasks, t("暂无预留任务")),
            },
            {
              key: "scheduled",
              label: `${t("定时")} (${overview.scheduled_tasks.length})`,
              children: renderTaskTable(overview.scheduled_tasks, t("暂无定时任务")),
            },
            {
              key: "recent",
              label: `${t("最近完成")} (${overview.recent_tasks.length})`,
              children: renderTaskTable(overview.recent_tasks, t("暂无最近完成任务")),
            },
          ]}
        />
      )}
    </div>
  );
}

export default function AdminWorkersPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const canRead = hasPermission("celery.read") || hasPermission("celery.manage");

  const [workerKeyword, setWorkerKeyword] = useState("");
  const [pendingWorkerKeyword, setPendingWorkerKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<"online" | "offline" | undefined>(undefined);
  // 卡片视图分页（每页 WORKERS_CARD_LIMIT 条）
  const [workerPage, setWorkerPage] = useState(1);
  // 卡片 / 列表视图
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  // 动态 Tab：每个执行节点一个「任务明细」标签页
  const [detailTabs, setDetailTabs] = useState<{ key: string; label: ReactNode }[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  // 列表视图表体高度（对齐线路管理页：分页钉底、表体内部滚动）
  const [tableScrollY, setTableScrollY] = useState(WORKERS_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);

  // 筛选条件变化时回到第 1 页，避免停留在越界页
  useEffect(() => {
    setWorkerPage(1);
  }, [statusFilter, workerKeyword]);

  const overviewQuery = useQuery({
    queryKey: ["worker-monitor-overview"],
    enabled: Boolean(user) && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/admin/flower/workers?forceRefresh=true");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as WorkerMonitorOverviewResponse;
    },
    refetchInterval: false,
    staleTime: 15_000,
  });

  const openWorker = useCallback((worker: string) => {
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === worker)) {
        return previous;
      }
      return [...previous, { key: worker, label: `${worker} - ${t("任务明细")}` }];
    });
    setActiveTabKey(worker);
  }, [t]);

  const handleTabsEdit = useCallback(
    (targetKey: unknown, action: "add" | "remove") => {
      if (action !== "remove") {
        return;
      }
      const key = String(targetKey);
      const removedIndex = detailTabs.findIndex((tab) => tab.key === key);
      const next = detailTabs.filter((tab) => tab.key !== key);
      setDetailTabs(next);
      if (activeTabKey === key) {
        const fallback = next[Math.max(0, removedIndex - 1)]?.key ?? LIST_TAB_KEY;
        setActiveTabKey(fallback);
      }
    },
    [detailTabs, activeTabKey],
  );

  // 全局智能助手页面上下文：Worker 监控
  const activeWorkerTab = detailTabs.find((tab) => tab.key === activeTabKey) ?? null;
  useAssistantPageContext({
    page_title: "Worker 监控",
    summary: activeWorkerTab
      ? `正在查看 Worker「${activeWorkerTab.key}」的任务明细`
      : `Worker 监控页面，共 ${overviewQuery.data?.workers?.length ?? 0} 个 Worker，可查看在线状态、队列与任务明细`,
    data: activeWorkerTab
      ? { worker: activeWorkerTab.key }
      : { worker_count: overviewQuery.data?.workers?.length ?? 0 },
  });

  const handleWorkerSearch = useCallback(() => {
    setWorkerKeyword(pendingWorkerKeyword);
    void overviewQuery.refetch();
  }, [pendingWorkerKeyword, overviewQuery]);

  const allFilteredWorkers = useMemo(() => {
    const rows = overviewQuery.data?.workers || [];
    return rows.filter((item) => {
      const online = isOnlineStatus(item.status);
      if (statusFilter === "online" && !online) {
        return false;
      }
      if (statusFilter === "offline" && online) {
        return false;
      }
      if (!containsText(item.worker, workerKeyword.trim())) {
        return false;
      }
      return true;
    });
  }, [overviewQuery.data?.workers, statusFilter, workerKeyword]);

  const filteredWorkers = useMemo(
    () =>
      allFilteredWorkers.slice(
        (workerPage - 1) * WORKERS_CARD_LIMIT,
        workerPage * WORKERS_CARD_LIMIT,
      ),
    [allFilteredWorkers, workerPage],
  );

  // 与线路管理页一致：用列表面板 padding-box 底边推导表体高度，
  // 分页器钉在面板底部，表体内部滚动，避免整页出现多余纵向滚动条
  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return WORKERS_TABLE_MIN_SCROLL_Y;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return WORKERS_TABLE_MIN_SCROLL_Y;
    }
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-workers-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    const pagination = pane?.querySelector<HTMLElement>(".admin-list-view-pagination")
      ?? anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? WORKERS_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = pagination?.getBoundingClientRect().height ?? WORKERS_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - WORKERS_TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight + WORKERS_TABLE_BOTTOM_GAP - 20);
    return Math.max(WORKERS_TABLE_MIN_SCROLL_Y, nextHeight);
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
  }, [updateTableScrollHeight, viewMode, filteredWorkers.length]);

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
  }, [updateTableScrollHeight, viewMode, filteredWorkers.length]);

  const handleResetFilters = useCallback(() => {
    setPendingWorkerKeyword("");
    setWorkerKeyword("");
    setStatusFilter(undefined);
    setWorkerPage(1);
  }, []);

  const overviewErrorMessage = overviewQuery.error instanceof Error
    ? formatTaskMonitorErrorMessage(overviewQuery.error.message, t("Worker监控数据加载失败，请稍后重试。"), t)
    : "";

  const workerColumns = useMemo<TableColumnsType<WorkerMonitorWorkerItem>>(
    () => [
      {
        title: t("执行节点"),
        dataIndex: "worker",
        key: "worker",
        width: 165,
        render: (value: string) => (
          <Text strong ellipsis={{ tooltip: value }} style={{ display: "block", maxWidth: "100%" }}>
            {value}
          </Text>
        ),
      },
      {
        title: t("状态"),
        dataIndex: "status",
        key: "status",
        width: 70,
        render: (value: string) => {
          const online = isOnlineStatus(value);
          return (
            <AdminStatusIndicator tone={online ? "success" : "neutral"}>
              {online ? t("在线") : t("离线")}
            </AdminStatusIndicator>
          );
        },
      },
      {
        title: t("队列"),
        dataIndex: "queue_names",
        key: "queue_names",
        width: 120,
        render: (value: string[]) => {
          const text = value && value.length > 0 ? value.join(" / ") : "-";
          return <Text ellipsis={{ tooltip: text }} style={{ display: "block", maxWidth: "100%" }}>{text}</Text>;
        },
      },
      {
        title: t("并发"),
        dataIndex: "concurrency",
        key: "concurrency",
        width: 64,
        align: "right",
      },
      {
        title: t("运行中"),
        dataIndex: "active_count",
        key: "active_count",
        width: 70,
        align: "right",
      },
      {
        title: t("预留"),
        dataIndex: "reserved_count",
        key: "reserved_count",
        width: 64,
        align: "right",
      },
      {
        title: t("已调度"),
        dataIndex: "scheduled_count",
        key: "scheduled_count",
        width: 70,
        align: "right",
      },
      {
        title: t("已处理"),
        dataIndex: "processed_count",
        key: "processed_count",
        width: 80,
        align: "right",
      },
      {
        title: t("注册任务"),
        dataIndex: "registered_count",
        key: "registered_count",
        width: 80,
        align: "right",
      },
      {
        title: t("心跳时间"),
        dataIndex: "last_heartbeat_at",
        key: "last_heartbeat_at",
        width: 165,
        render: (value: string | null) => {
          const text = formatDateTime(value);
          return (
            <Text
              className="text-xs"
              ellipsis={{ tooltip: text }}
              style={{ display: "block", maxWidth: "100%" }}
            >
              {text}
            </Text>
          );
        },
      },
      {
        title: t("操作"),
        key: "actions",
        width: 100,
        render: (_: unknown, record) => (
          <Button type="link" size="small" onClick={() => openWorker(record.worker)}>
            {t("任务明细")}
          </Button>
        ),
      },
    ],
    [t, openWorker],
  );

  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问Worker监控页面。")}</p>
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
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `celery.read` 或 `celery.manage`）。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  const renderWorkerCard = (workerItem: WorkerMonitorWorkerItem) => {
    const online = isOnlineStatus(workerItem.status);
    const queues = workerItem.queue_names ?? [];
    return (
      <AntCard
        key={workerItem.worker}
        className={`admin-workers-worker-card${online ? "" : " admin-workers-worker-card--offline"}`}
        size="small"
        hoverable
        role="button"
        tabIndex={0}
        aria-label={`${t("查看任务明细")}：${workerItem.worker}`}
        onClick={() => openWorker(workerItem.worker)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openWorker(workerItem.worker);
          }
        }}
        title={
          <div className="admin-workers-worker-card-title" title={workerItem.worker}>
            <span className={`admin-workers-worker-card-icon${online ? "" : " is-offline"}`}>
              <ClusterOutlined />
            </span>
            <Typography.Text
              strong
              className="admin-workers-worker-card-name"
              ellipsis
              title={workerItem.worker}
            >
              {workerItem.worker}
            </Typography.Text>
            <AdminStatusIndicator tone={online ? "success" : "neutral"}>
              {online ? t("在线") : t("离线")}
            </AdminStatusIndicator>
          </div>
        }
      >
        <div className="admin-workers-worker-card-queue">
          <Typography.Text type="secondary">{t("队列")}</Typography.Text>
          <span className="admin-workers-worker-card-queue-value" title={queues.join(" / ")}>
            {queues.length > 0 ? queues.join(" / ") : "-"}
          </span>
        </div>

        <div className="admin-workers-card-stat">
          <div className="admin-workers-card-stat-item">
            <span className="admin-workers-card-stat-label">{t("运行中")}</span>
            <span className="admin-workers-card-stat-value">{workerItem.active_count}</span>
          </div>
          <div className="admin-workers-card-stat-item">
            <span className="admin-workers-card-stat-label">{t("预留")}</span>
            <span className="admin-workers-card-stat-value">{workerItem.reserved_count}</span>
          </div>
          <div className="admin-workers-card-stat-item">
            <span className="admin-workers-card-stat-label">{t("已调度")}</span>
            <span className="admin-workers-card-stat-value">{workerItem.scheduled_count}</span>
          </div>
        </div>

        <div className="admin-workers-worker-card-row">
          <Typography.Text type="secondary">{t("并发 / 预取")}</Typography.Text>
          <Typography.Text>{workerItem.concurrency} / {workerItem.prefetch_count}</Typography.Text>
        </div>
        <div className="admin-workers-worker-card-row">
          <Typography.Text type="secondary">{t("已处理任务")}</Typography.Text>
          <Typography.Text strong>{workerItem.processed_count}</Typography.Text>
        </div>
        <div className="admin-workers-worker-card-row">
          <Typography.Text type="secondary">{t("注册任务")}</Typography.Text>
          <Typography.Text>{workerItem.registered_count}</Typography.Text>
        </div>
        <div className="admin-workers-worker-card-row admin-workers-worker-card-row--divider">
          <Typography.Text type="secondary">{t("心跳时间")}</Typography.Text>
          <Typography.Text className="admin-workers-worker-card-heartbeat">
            {formatDateTime(workerItem.last_heartbeat_at)}
          </Typography.Text>
        </div>
        <Button
          block
          size="small"
          icon={<LpToolIcon name="eye" size={14} />}
          className="admin-workers-worker-card-action"
          onClick={(event) => {
            event.stopPropagation();
            openWorker(workerItem.worker);
          }}
        >
          {t("查看任务明细")}
        </Button>
      </AntCard>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleTabsEdit}
        className="modo-page-tabs"
        items={[
          {
            key: LIST_TAB_KEY,
            label: <>{t("Worker监控")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-workers-list-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("执行节点")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        allowClear
                        placeholder={t("按节点名称筛选")}
                        value={pendingWorkerKeyword}
                        onChange={(event) => setPendingWorkerKeyword(event.target.value)}
                        onPressEnter={handleWorkerSearch}
                      />
                    </Form.Item>

                    <Form.Item label={t("状态")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Select
                        allowClear
                        value={statusFilter}
                        onChange={(value) => setStatusFilter(parseStatusFilter(value))}
                        options={[
                          { label: t("在线"), value: "online" },
                          { label: t("离线"), value: "offline" },
                        ]}
                      />
                    </Form.Item>

                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        type="primary"
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleWorkerSearch}
                        loading={overviewQuery.isFetching}
                      >
                        {t("查询")}
                      </Button>
                    </Form.Item>
                  </Form>
                  <Segmented
                    value={viewMode}
                    onChange={(value) => setViewMode(value as "card" | "list")}
                    options={[
                      { label: vmOptIcon("card-view", t("卡片视图")), value: "card" },
                      { label: vmOptIcon("list-view", t("列表视图")), value: "list" },
                    ]}
                  />
                </div>

                {overviewErrorMessage ? (
                  <Alert
                    type="error"
                    showIcon
                    message={t("Worker监控数据加载失败")}
                    description={overviewErrorMessage}
                    style={{ marginBottom: 12 }}
                  />
                ) : null}

                {allFilteredWorkers.length === 0 ? (
                  overviewQuery.isFetching ? (
                    // 首载/空结果且请求进行中：展示骨架保持页面形状（对齐线路管理页）
                    <WorkersListSkeleton viewMode={viewMode} />
                  ) : (
                    <div className="flex w-full flex-1 flex-col items-center justify-center gap-3 py-10">
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={t("未找到符合筛选条件的执行节点。")}
                      />
                      <Button type="link" onClick={handleResetFilters}>
                        {t("清除筛选")}
                      </Button>
                    </div>
                  )
                ) : (
                  // 卡片 / 列表两视图共用同一个外置分页器（对齐线路管理页布局）
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {viewMode === "card" ? (
                      <>
                        <div className="admin-workers-card-scroll">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                            {filteredWorkers.map((workerItem) => (
                              <div key={workerItem.worker} className="min-w-0">
                                {renderWorkerCard(workerItem)}
                              </div>
                            ))}
                          </div>
                        </div>
                        {overviewQuery.isFetching ? (
                          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--ant-color-bg-layout)_60%,transparent)]">
                            <Spin />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-workers-table-view"
                        style={{ "--admin-workers-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                      >
                        <Table<WorkerMonitorWorkerItem>
                          rowKey="worker"
                          size="small"
                          columns={workerColumns}
                          dataSource={filteredWorkers}
                          loading={overviewQuery.isFetching}
                          pagination={false}
                          tableLayout="fixed"
                          scroll={{ x: 1048, y: tableScrollY }}
                          locale={{ emptyText: t("未找到符合筛选条件的执行节点。") }}
                        />
                      </div>
                    )}
                    <ModoPagination
                      current={workerPage}
                      pageSize={WORKERS_CARD_LIMIT}
                      total={allFilteredWorkers.length}
                      showSizeChanger={false}
                      showQuickJumper={false}
                      onChange={(page) => setWorkerPage(page)}
                      containerClassName="admin-list-view-pagination"
                    />
                  </div>
                )}
              </div>
            ),
          },
          ...detailTabs.map((tab) => ({
            key: tab.key,
            label: tab.label,
            closable: true,
            children: <WorkerTaskPanel worker={tab.key} />,
          })),
        ]}
      />
    </div>
  );
}
