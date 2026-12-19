"use client";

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
import dayjs from "dayjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ComponentType, ReactNode, RefAttributes } from "react";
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
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  type CardProps,
  type TableColumnsType,
} from "antd";
import {
  ClusterOutlined,
  EyeOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { useAuth } from "@/components/auth-provider";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { readApiError } from "@/lib/api";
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

function renderTaskStateTag(state: string, t: (s: string) => string) {
  const display = getTaskStateDisplay(state, t);
  return <Tag color={display.color}>{display.label}</Tag>;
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
  return [
    {
      title: t("任务 ID"),
      dataIndex: "task_id",
      key: "task_id",
      width: 260,
      render: (value: string) => <Text copyable>{value}</Text>,
    },
    {
      title: t("任务名称"),
      dataIndex: "name",
      key: "name",
      width: 220,
      render: (value: string) => getTaskDisplayName(value, t),
    },
    {
      title: t("状态"),
      dataIndex: "state",
      key: "state",
      width: 110,
      render: (value: string) => renderTaskStateTag(value, t),
    },
    {
      title: t("监控分组"),
      dataIndex: "source",
      key: "source",
      width: 120,
      render: (value: string) => renderTaskSourceTag(value, t),
    },
    {
      title: t("队列"),
      dataIndex: "queue_name",
      key: "queue_name",
      width: 120,
      render: (value: string | null) => getQueueDisplayName(value, t),
    },
    {
      title: t("执行节点"),
      dataIndex: "worker",
      key: "worker",
      width: 220,
      render: (value: string) => value || "-",
    },
    {
      title: "ETA",
      dataIndex: "eta",
      key: "eta",
      width: 170,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t("接收时间"),
      dataIndex: "received_at",
      key: "received_at",
      width: 170,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t("开始时间"),
      dataIndex: "started_at",
      key: "started_at",
      width: 170,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t("完成时间"),
      dataIndex: "finished_at",
      key: "finished_at",
      width: 170,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t("运行时长"),
      dataIndex: "runtime_seconds",
      key: "runtime_seconds",
      width: 110,
      render: (value: number | null) => formatTaskMonitorDuration(value, t),
    },
    {
      title: t("位置参数"),
      dataIndex: "args_text",
      key: "args_text",
      width: 220,
      render: (value: string | null) => (value ? <Text ellipsis={{ tooltip: value }}>{value}</Text> : "-"),
    },
    {
      title: t("关键字参数"),
      dataIndex: "kwargs_text",
      key: "kwargs_text",
      width: 220,
      render: (value: string | null) => (value ? <Text ellipsis={{ tooltip: value }}>{value}</Text> : "-"),
    },
    {
      title: t("执行结果"),
      dataIndex: "result_text",
      key: "result_text",
      width: 220,
      render: (value: string | null) => (value ? <Text ellipsis={{ tooltip: value }}>{value}</Text> : "-"),
    },
    {
      title: t("异常信息"),
      dataIndex: "exception_text",
      key: "exception_text",
      width: 220,
      render: (value: string | null) =>
        value ? (
          <Text type="danger" ellipsis={{ tooltip: value }}>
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
      locale={{ emptyText }}
      scroll={{ x: 2200 }}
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
        </Space>
        <Button
          icon={<ReloadOutlined />}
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
              children: renderTaskTable(overview.reserved_tasks, t("暂无保留任务")),
            },
            {
              key: "scheduled",
              label: `${t("定时")} (${overview.scheduled_tasks.length})`,
              children: renderTaskTable(overview.scheduled_tasks, t("暂无定时任务")),
            },
            {
              key: "recent",
              label: `${t("最近完成")} (${overview.recent_tasks.length})`,
              children: renderTaskTable(overview.recent_tasks, t("暂无最近任务")),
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

  const overviewErrorMessage = overviewQuery.error instanceof Error
    ? formatTaskMonitorErrorMessage(overviewQuery.error.message, t("Worker监控数据加载失败，请稍后重试。"), t)
    : "";

  const workerColumns = useMemo<TableColumnsType<WorkerMonitorWorkerItem>>(
    () => [
      {
        title: t("执行节点"),
        dataIndex: "worker",
        key: "worker",
        width: 260,
        render: (value: string) => <Text strong>{value}</Text>,
      },
      {
        title: t("状态"),
        dataIndex: "status",
        key: "status",
        width: 90,
        render: (value: string) => {
          const online = isOnlineStatus(value);
          return <Tag color={online ? "green" : "default"}>{online ? t("在线") : t("离线")}</Tag>;
        },
      },
      {
        title: t("队列"),
        dataIndex: "queue_names",
        key: "queue_names",
        width: 180,
        render: (value: string[]) => (value && value.length > 0 ? value.join(" / ") : "-"),
      },
      {
        title: t("并发"),
        dataIndex: "concurrency",
        key: "concurrency",
        width: 80,
        align: "right",
      },
      {
        title: t("运行中"),
        dataIndex: "active_count",
        key: "active_count",
        width: 90,
        align: "right",
      },
      {
        title: t("预留"),
        dataIndex: "reserved_count",
        key: "reserved_count",
        width: 80,
        align: "right",
      },
      {
        title: t("已调度"),
        dataIndex: "scheduled_count",
        key: "scheduled_count",
        width: 90,
        align: "right",
      },
      {
        title: t("已处理"),
        dataIndex: "processed_count",
        key: "processed_count",
        width: 100,
        align: "right",
      },
      {
        title: t("注册任务"),
        dataIndex: "registered_count",
        key: "registered_count",
        width: 100,
        align: "right",
      },
      {
        title: t("心跳时间"),
        dataIndex: "last_heartbeat_at",
        key: "last_heartbeat_at",
        width: 180,
        render: (value: string | null) => formatDateTime(value),
      },
      {
        title: t("操作"),
        key: "actions",
        width: 110,
        fixed: "right",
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

  const overview = overviewQuery.data;

  const renderWorkerCard = (workerItem: WorkerMonitorWorkerItem) => {
    const online = isOnlineStatus(workerItem.status);
    const queues = workerItem.queue_names ?? [];
    return (
      <AntCard
        key={workerItem.worker}
        className={`admin-workers-worker-card${online ? "" : " admin-workers-worker-card--offline"}`}
        size="small"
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
          <Space className="admin-workers-worker-card-title" size={8}>
            <span className={`admin-workers-worker-card-icon${online ? "" : " is-offline"}`}>
              <ClusterOutlined />
            </span>
            <Typography.Text strong ellipsis={{ tooltip: workerItem.worker }}>
              {workerItem.worker}
            </Typography.Text>
            <span className={`admin-workers-worker-card-status${online ? " is-online" : ""}`}>
              {online ? t("在线") : t("离线")}
            </span>
          </Space>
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
          icon={<EyeOutlined />}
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
              <div className="modo-page-card admin_workers_list_pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("执行节点")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        allowClear
                        placeholder={t("按节点名称筛选")}
                        value={pendingWorkerKeyword}
                        onChange={(event) => setPendingWorkerKeyword(event.target.value)}
                        onPressEnter={handleWorkerSearch}
                      />
                    </Form.Item>

                    <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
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
                        htmlType="button"
                        icon={<SearchOutlined />}
                        onClick={handleWorkerSearch}
                        className="admin-search-btn"
                        loading={overviewQuery.isFetching}
                      >
                        {t("查询")}
                      </Button>
                    </Form.Item>

                    <Form.Item style={{ marginBottom: 0 }}>
                      <Tooltip title={t("重新采集 Worker 状态")}>
                        <Button
                          htmlType="button"
                          icon={<ReloadOutlined />}
                          onClick={() => void overviewQuery.refetch()}
                          loading={overviewQuery.isFetching}
                        />
                      </Tooltip>
                    </Form.Item>
                  </Form>
                  <Segmented
                    value={viewMode}
                    onChange={(value) => setViewMode(value as "card" | "list")}
                    options={[
                      { label: t("卡片视图"), value: "card" },
                      { label: t("列表视图"), value: "list" },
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

                {viewMode === "card" ? (
                  <div className="admin-workers-card-view">
                    {overviewQuery.isLoading && allFilteredWorkers.length === 0 ? (
                      <div className="admin-workers-card-view-state">
                        <Spin />
                      </div>
                    ) : allFilteredWorkers.length === 0 ? (
                      <div className="admin-workers-card-view-state">
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={t("未找到符合筛选条件的执行节点。")}
                        />
                      </div>
                    ) : (
                      <div className="admin-workers-card-view-content">
                        <div className="admin-workers-card-grid">
                          {filteredWorkers.map((workerItem) => (
                            <div key={workerItem.worker} className="admin-workers-card-grid-item">
                              {renderWorkerCard(workerItem)}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="admin-workers-table-view">
                    <Table<WorkerMonitorWorkerItem>
                      rowKey="worker"
                      size="small"
                      columns={workerColumns}
                      dataSource={filteredWorkers}
                      loading={overviewQuery.isFetching}
                      pagination={false}
                      tableLayout="fixed"
                      scroll={{ x: 1360 }}
                      locale={{
                        emptyText: (
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={t("未找到符合筛选条件的执行节点。")}
                          />
                        ),
                      }}
                    />
                  </div>
                )}

                <div className="admin-workers-card-summary flex items-center justify-between">
                  <Text type="secondary">
                    {t("共")} {allFilteredWorkers.length} {t("个 Worker（筛选后）")} · {overview?.summary.total ?? 0} {t("总")} · {overview?.summary.online ?? 0} {t("在线")}
                  </Text>
                  {allFilteredWorkers.length > WORKERS_CARD_LIMIT ? (
                    <ModoPagination
                      current={workerPage}
                      pageSize={WORKERS_CARD_LIMIT}
                      total={allFilteredWorkers.length}
                      showSizeChanger={false}
                      showQuickJumper={false}
                      onChange={setWorkerPage}
                    />
                  ) : null}
                </div>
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
