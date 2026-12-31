"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { vmOptIcon } from "@/components/view-mode-option";
import {
  App,
  Button,
  Card,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  type MenuProps,
  type TabsProps,
  type TableColumnsType,
} from "antd";

import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { TaskLogViewerDrawer } from "@/components/task-log-viewer";
import { WindFarmCalcDetailView } from "@/components/wind-farm-calc-detail-view";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { downloadFileWithAuth, getJson, readApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type {
  WindFarmCalcJobListResponse,
  WindFarmCalcJobSummary,
  WindFarmCalcPrepBatchOptions,
} from "@/types/wind-farm-calc";
import { RISK_COLORS, RISK_LABELS } from "@/types/wind-farm-calc";

const { Text } = Typography;
const API_BASE = "/api/v1/wind-farm-calc";
const LIST_TAB_KEY = "list";

const STATUS_META: Record<string, { color: string; label: string }> = {
  pending: { color: "default", label: "待处理" },
  processing: { color: "processing", label: "计算中" },
  completed: { color: "success", label: "已完成" },
  failed: { color: "error", label: "失败" },
  cancelled: { color: "warning", label: "已取消" },
};

// 风险 chip 覆盖 antd 浅色底上的默认文字色：用 MODO 色板 8 级加深文字，
// 并把计数加粗，避免「II 21」里罗马数字与计数同权重、难以扫读。
const RISK_TAG_TEXT_COLORS: Record<number, string> = {
  1: "#0C6845",
  2: "#115E8D",
  3: "#A15E0B",
  4: "#881014",
};

const RISK_COUNT_KEYS: Record<number, keyof WindFarmCalcJobSummary> = {
  1: "risk_I_count",
  2: "risk_II_count",
  3: "risk_III_count",
  4: "risk_IV_count",
};

type DetailTabData = {
  key: string;
  title: string;
};

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (input: number) => String(input).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const WIND_TABLE_MIN_SCROLL_Y = 180;
const WIND_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const WIND_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const WIND_TABLE_BOTTOM_GAP = 8;

export default function WindFarmCalcListPage() {
  const { t } = useI18n();
  const { message, modal } = App.useApp();
  const { user, fetchWithAuth, hasPermission } = useAuth();
  const canRead = hasPermission("wind_farm_calc.read") || hasPermission("wind_farm_calc.manage");
  const canManage = hasPermission("wind_farm_calc.manage");
  const canReadLogs = hasPermission("celery.read") || hasPermission("celery.manage");

  const [logTaskId, setLogTaskId] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const openLogViewer = useCallback(
    (taskId: string | null | undefined) => {
      if (!taskId || !canReadLogs) return;
      setLogTaskId(taskId);
      setLogOpen(true);
    },
    [canReadLogs],
  );

  const queryClient = useQueryClient();
  const [keywordInput, setKeywordInput] = useState("");
  const [keyword, setKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<string | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [viewMode, setViewMode] = useState<"card" | "list">("card");

  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  const [detailTabsData, setDetailTabsData] = useState<DetailTabData[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [form] = Form.useForm<{ prep_batch_id: string; name: string }>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => setPage(1), [keyword, statusFilter]);

  const listQuery = useQuery({
    queryKey: ["wind-farm-calc", keyword, statusFilter, page, pageSize],
    enabled: Boolean(user) && canRead,
    // 查询/翻页时保留上一份数据作占位，卡片/列表不清空，仅叠加 loading 遮罩，避免闪空。
    placeholderData: (previousData) => previousData,
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", String(pageSize));
      params.set("offset", String((page - 1) * pageSize));
      if (keyword.trim()) params.set("keyword", keyword.trim());
      if (statusFilter) params.set("status", statusFilter);
      return getJson<WindFarmCalcJobListResponse>(`${API_BASE}?${params.toString()}`);
    },
    refetchInterval: (queryResult) => {
      const items = queryResult.state.data?.items ?? [];
      return items.some((item) => item.status === "pending" || item.status === "processing") ? 4000 : false;
    },
  });

  const records = listQuery.data?.items ?? [];

  // 列表视图分页钉底（参考线路管理 pages/power-lines）：动态算表体高度，
  // 让分页条始终固定在页面右下角，表格体在剩余空间内滚动（不产生整页滚动条）。
  const [tableScrollY, setTableScrollY] = useState(WIND_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return WIND_TABLE_MIN_SCROLL_Y;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return WIND_TABLE_MIN_SCROLL_Y;
    }
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-lightning-distribution-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    // 分页器是卡片/列表共用的外置 ModoPagination，不在锚点内部；按面板取其实测高度，
    // 避免 anchor.querySelector(".ant-table-pagination") 落空后用 64px 回退而少算表体高度。
    const pagination = pane?.querySelector<HTMLElement>(".admin-list-view-pagination")
      ?? anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? WIND_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = pagination?.getBoundingClientRect().height ?? WIND_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - WIND_TABLE_BOTTOM_GAP;
    // 与故障分析页一致：分页钉在面板底部，预留 16px 上方间距 + 4px 余量（共 20px）。
    // available 已扣除面板底部 8px 余量，这里加回后再扣分页高度与 20px 间距，避免表格下方留白。
    const nextHeight = Math.floor(available - headerHeight - paginationHeight + WIND_TABLE_BOTTOM_GAP - 20);
    return Math.max(WIND_TABLE_MIN_SCROLL_Y, nextHeight);
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onViewportChange = () => window.requestAnimationFrame(updateTableScrollHeight);
    window.addEventListener("resize", onViewportChange);
    return () => window.removeEventListener("resize", onViewportChange);
  }, [updateTableScrollHeight]);
  useEffect(() => {
    if (viewMode !== "list") {
      return;
    }
    setTableScrollY(updateTableScrollHeight());
    const raf = window.requestAnimationFrame(() => setTableScrollY(updateTableScrollHeight()));
    return () => window.cancelAnimationFrame(raf);
  }, [viewMode, records.length, updateTableScrollHeight]);


  const batchesQuery = useQuery({
    queryKey: ["wind-farm-calc", "prep-batches"],
    // 列表/卡片需要用批次 ID 回查批次名称，故页面可见时即加载，而非仅在新建弹窗打开时加载。
    enabled: Boolean(user) && canRead,
    queryFn: () => getJson<WindFarmCalcPrepBatchOptions>(`${API_BASE}/prep-batches`),
  });

  // prep_batch_id → 批次名称，口径与新建表单 Select 的 label 一致；批次已删除时回退为原 ID。
  const batchNameById = useMemo(() => {
    const nameById = new Map<string, string>();
    for (const item of batchesQuery.data?.items ?? []) {
      nameById.set(item.id, item.name || item.id);
    }
    return nameById;
  }, [batchesQuery.data]);

  const refreshList = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["wind-farm-calc"] });
  }, [queryClient]);

  const openDetail = useCallback((jobId: string, title: string) => {
    setDetailTabsData((previous) =>
      previous.some((tab) => tab.key === jobId) ? previous : [...previous, { key: jobId, title }],
    );
    setActiveTabKey(jobId);
  }, []);

  const closeDetailTab = useCallback(
    (key: string) => {
      const removedIndex = detailTabsData.findIndex((tab) => tab.key === key);
      const next = detailTabsData.filter((tab) => tab.key !== key);
      setDetailTabsData(next);
      if (activeTabKey === key) {
        const fallback = next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY;
        setActiveTabKey(fallback);
      }
    },
    [activeTabKey, detailTabsData],
  );

  const handleTabsEdit = useCallback(
    (targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
      if (action !== "remove") {
        return;
      }
      closeDetailTab(String(targetKey));
    },
    [closeDetailTab],
  );

  // 全局智能助手页面上下文：当前查看的风电场计算任务
  const activeTab = detailTabsData.find((tab) => tab.key === activeTabKey) ?? null;
  const activeRecord = activeTab ? records.find((item) => item.id === activeTab.key) ?? null : null;
  useAssistantPageContext({
    page_title: "风电场雷击风险评估",
    summary: activeTab
      ? `正在查看风电场计算任务「${activeRecord?.name || activeTab.title}」（状态：${activeRecord?.status ?? "-"}，风机数：${activeRecord?.turbine_count ?? "-"}，停机数：${activeRecord?.shutdown_count ?? "-"}）`
      : "风电场雷击风险评估页面，可创建、查看风电场计算任务及其风险分级结果",
    data: activeTab
      ? {
          job_id: activeTab.key,
          name: activeRecord?.name ?? activeTab.title,
          status: activeRecord?.status,
          progress: activeRecord?.progress,
          turbine_count: activeRecord?.turbine_count,
          risk_I_count: activeRecord?.risk_I_count,
          risk_II_count: activeRecord?.risk_II_count,
          risk_III_count: activeRecord?.risk_III_count,
          risk_IV_count: activeRecord?.risk_IV_count,
          shutdown_count: activeRecord?.shutdown_count,
          error_message: activeRecord?.error_message,
        }
      : null,
  });

  const detailTabs = useMemo<NonNullable<TabsProps["items"]>>(
    () =>
      detailTabsData.map((tab) => ({
        key: tab.key,
        label: (
          <Tooltip title={tab.title}>
            <span>{tab.title.length > 14 ? `${tab.title.slice(0, 14)}...` : tab.title}</span>
          </Tooltip>
        ),
        closable: true,
        children: <WindFarmCalcDetailView jobId={tab.key} />,
      })),
    [detailTabsData],
  );

  const openCreate = useCallback(() => {
    form.resetFields();
    setCreateOpen(true);
  }, [form]);

  const handleSubmit = useCallback(async () => {
    const values = await form.validateFields();
    if (!values.prep_batch_id) {
      message.warning(t("请选择数据导入批次"));
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetchWithAuth(API_BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prep_batch_id: values.prep_batch_id, name: values.name || "" }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      await response.json();
      message.success(t("已提交风电场计算任务"));
      setCreateOpen(false);
      refreshList();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  }, [fetchWithAuth, form, message, refreshList, t]);

  const handleCancel = useCallback(
    (record: WindFarmCalcJobSummary) => {
      modal.confirm({
        title: t("取消该计算任务？"),
        content: t("取消会终止正在运行的 Wine 进程组，已产生的结果不会保留。"),
        okText: t("取消任务"),
        okButtonProps: { danger: true },
        cancelText: t("返回"),
        onOk: async () => {
          try {
            const response = await fetchWithAuth(`${API_BASE}/${record.id}/cancel`, { method: "POST" });
            if (!response.ok) {
              message.error(await readApiError(response));
              return;
            }
            // 后端在 worker 已不在时会直接把任务写成 cancelled；否则软撤销只发请求，
            // 需要轮询确认状态是否真的变了，不能只弹「已发送取消请求」就结束。
            let latestStatus = record.status;
            try {
              const payload = (await response.json()) as { status?: string };
              if (payload.status) latestStatus = payload.status;
            } catch {
              // 兼容不返回 JSON 的旧后端，继续按详情轮询
            }
            const deadline = Date.now() + 8000;
            while (latestStatus === "pending" || latestStatus === "processing") {
              if (Date.now() >= deadline) break;
              await new Promise((resolve) => setTimeout(resolve, 1500));
              try {
                const detail = await getJson<{ status: string }>(`${API_BASE}/${record.id}`);
                latestStatus = detail.status;
              } catch {
                // 单次查询失败不阻断轮询
              }
            }
            refreshList();
            if (latestStatus === "cancelled") {
              message.success(t("任务已取消"));
            } else {
              message.warning(
                t("已发送取消请求，任务状态暂未更新（可能已停止）。若仍未更新请稍后刷新或联系管理员"),
              );
            }
          } catch (error) {
            message.error((error as Error).message);
          }
        },
      });
    },
    [fetchWithAuth, message, modal, refreshList, t],
  );

  const handleDelete = useCallback(
    (record: WindFarmCalcJobSummary) => {
      modal.confirm({
        title: t("删除该计算任务？"),
        content: t("仅删除任务记录与本地临时工作目录；对象存储中的原始输入输出仍可追溯。"),
        okText: t("删除"),
        okButtonProps: { danger: true },
        cancelText: t("取消"),
        onOk: async () => {
          const response = await fetchWithAuth(`${API_BASE}/${record.id}`, { method: "DELETE" });
          if (!response.ok) {
            message.error(await readApiError(response));
            return;
          }
          message.success(t("已删除"));
          refreshList();
        },
      });
    },
    [fetchWithAuth, message, modal, refreshList, t],
  );

  const columns = useMemo<TableColumnsType<WindFarmCalcJobSummary>>(
    () => [
      {
        title: t("任务名称"),
        dataIndex: "name",
        key: "name",
        width: 200,
        render: (_value, record) => (
          <Space direction="vertical" size={0}>
            <Button
              type="link"
              style={{ padding: 0, height: "auto" }}
              onClick={() => openDetail(record.id, record.name || record.id)}
            >
              {record.name || record.id}
            </Button>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {t("数据导入批次")}: {batchNameById.get(record.prep_batch_id) ?? record.prep_batch_id}
            </Text>
          </Space>
        ),
      },
      { title: t("风机数"), dataIndex: "turbine_count", key: "turbine_count", width: 80 },
      {
        title: t("风险分布 I/II/III/IV"),
        key: "risk",
        width: 170,
        render: (_value, record) => (
          <Space size={2}>
            {[1, 2, 3, 4].map((level) => (
              <Tag
                key={level}
                color={RISK_COLORS[level]}
                style={{ marginInlineEnd: 0, color: RISK_TAG_TEXT_COLORS[level] }}
              >
                {RISK_LABELS[level]} <span className="font-semibold">{record[RISK_COUNT_KEYS[level]] as number}</span>
              </Tag>
            ))}
          </Space>
        ),
      },
      {
        title: t("状态"),
        dataIndex: "status",
        key: "status",
        width: 170,
        render: (value: string, record) => {
          const meta = STATUS_META[value] ?? STATUS_META.pending;
          return (
            <Space direction="vertical" size={2} style={{ width: "100%" }}>
              <Tag color={meta.color}>{t(meta.label)}</Tag>
              {value === "processing" || value === "pending" ? (
                <Progress percent={record.progress} size="small" showInfo={false} />
              ) : null}
              {value === "failed" && record.error_message ? (
                <Text type="danger" style={{ fontSize: 12 }} ellipsis={{ tooltip: record.error_message }}>
                  {record.error_message}
                </Text>
              ) : null}
            </Space>
          );
        },
      },
      {
        title: t("创建时间"),
        dataIndex: "create_date",
        key: "create_date",
        width: 150,
        render: (value: string | null) => formatDateTime(value),
      },
      {
        title: t("操作"),
        key: "actions",
        width: 160,
        fixed: "right",
        render: (_value, record) => {
          const detailAction = {
            key: "detail",
            label: t("详情"),
            icon: <LpToolIcon name="eye" size={14} />,
            onClick: () => openDetail(record.id, record.name || record.id),
          };
          const logAction = {
            key: "log",
            label: t("运行日志"),
            icon: <LpToolIcon name="documents" size={14} />,
            visible: canReadLogs && !!record.task_id,
            onClick: () => openLogViewer(record.task_id),
          };
          const exportAction = {
            key: "export",
            label: t("导出"),
            icon: <LpToolIcon name="data-import" size={14} />,
            visible: record.status === "completed",
            onClick: () =>
              void downloadFileWithAuth(
                `${API_BASE}/${record.id}/export`,
                `${record.name || "wind-farm-calc"}-results.xlsx`,
              ),
          };
          const cancelAction = {
            key: "cancel",
            label: t("取消"),
            icon: <LpToolIcon name="stop" size={14} />,
            danger: true,
            visible: (record.status === "processing" || record.status === "pending") && canManage,
            onClick: () => handleCancel(record),
          };
          const deleteAction = {
            key: "delete",
            label: t("删除"),
            icon: <LpToolIcon name="delete" size={14} />,
            danger: true,
            visible: canManage,
            onClick: () => handleDelete(record),
          };
          // 与卡片视图保持一致：详情固定第一；已完成任务导出平铺为第二个按钮、
          // 运行日志紧随其后落入「⋯」；其余状态沿用原有优先级。
          const preferredKey =
            record.status === "completed"
              ? "export"
              : record.status === "failed"
                ? "log"
                : record.status === "processing" || record.status === "pending"
                  ? "cancel"
                  : undefined;
          const rank = (key: string) => (key === "detail" ? 0 : key === preferredKey ? 1 : 2);
          const actions = [detailAction, logAction, exportAction, cancelAction, deleteAction].sort(
            (a, b) => rank(a.key) - rank(b.key),
          );
          return <ModoActionGroup actions={actions} />;
        },
      },
    ],
    [batchNameById, canManage, canReadLogs, handleCancel, handleDelete, openDetail, openLogViewer, t],
  );

  const paginationNode = (
    <ModoPagination
      current={page}
      pageSize={pageSize}
      total={listQuery.data?.total ?? 0}
      showSizeChanger
      pageSizeOptions={[10, 20, 50, 100]}
      onChange={(nextPage, nextSize) => {
        setPage(nextPage);
        if (nextSize && nextSize !== pageSize) {
          setPageSize(nextSize);
          setPage(1);
        }
      }}
      containerClassName="admin-list-view-pagination"
    />
  );

  const renderRecordCard = (record: WindFarmCalcJobSummary) => {
    const meta = STATUS_META[record.status] ?? STATUS_META.pending;
    const taskId = record.task_id;
    // 卡片操作最多展示两个图标按钮：详情固定第一，第二位按状态取最相关操作，
    // 其余收进「更多」下拉；按钮不足两个时按实际数量展示，不留空占位。
    type CardAction = {
      key: string;
      label: string;
      icon: ReactNode;
      danger?: boolean;
      onClick: () => void;
    };
    const hasLog = canReadLogs && !!taskId;
    const candidateActions: CardAction[] = [
      {
        key: "detail",
        label: t("详情"),
        icon: <LpToolIcon name="eye" size={14} />,
        onClick: () => openDetail(record.id, record.name || record.id),
      },
      ...(hasLog
        ? [
            {
              key: "log",
              label: t("运行日志"),
              icon: <LpToolIcon name="documents" size={14} />,
              onClick: () => openLogViewer(taskId),
            },
          ]
        : []),
      ...(record.status === "completed"
        ? [
            {
              key: "export",
              label: t("导出"),
              icon: <LpToolIcon name="data-import" size={14} />,
              onClick: () =>
                void downloadFileWithAuth(
                  `${API_BASE}/${record.id}/export`,
                  `${record.name || "wind-farm-calc"}-results.xlsx`,
                ),
            },
          ]
        : []),
      ...((record.status === "processing" || record.status === "pending") && canManage
        ? [
            {
              key: "cancel",
              label: t("取消"),
              icon: <LpToolIcon name="stop" size={14} />,
              danger: true,
              onClick: () => handleCancel(record),
            },
          ]
        : []),
      ...(canManage
        ? [
            {
              key: "delete",
              label: t("删除"),
              icon: <LpToolIcon name="delete" size={14} />,
              danger: true,
              onClick: () => handleDelete(record),
            },
          ]
        : []),
    ];
    // 已完成任务导出平铺为第二个按钮、运行日志紧随其后落入「更多」。
    const preferredKey =
      record.status === "completed"
        ? "export"
        : record.status === "failed"
          ? "log"
          : record.status === "processing" || record.status === "pending"
            ? "cancel"
            : undefined;
    const rank = (key: string) => (key === "detail" ? 0 : key === preferredKey ? 1 : 2);
    const actions = [...candidateActions].sort((a, b) => rank(a.key) - rank(b.key));
    const primaryActions = actions.slice(0, 2);
    const overflowActions = actions.slice(2);
    const overflowMenuItems: MenuProps["items"] = overflowActions.map((action) => ({
      key: action.key,
      label: action.label,
      icon: action.icon,
      danger: action.danger,
      onClick: (info) => {
        info.domEvent?.stopPropagation();
        action.onClick();
      },
    }));
    return (
      <Card
        key={record.id}
        className="admin-lightning-distribution-event-card"
        size="small"
        hoverable
        onClick={() => openDetail(record.id, record.name || record.id)}
      >
        <div className="flex flex-col">
          <div className="admin-lightning-distribution-event-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
            <LpToolIcon name="wind-farm-calc" size={16} className="text-gray-500" />
            <div className="flex flex-1 min-w-0 items-center justify-between gap-2">
              <Tooltip title={record.name || record.id}>
                <Text strong className="truncate min-w-0">
                  {record.name || record.id}
                </Text>
              </Tooltip>
              <Tag color={meta.color} style={{ marginInlineEnd: 0, flexShrink: 0 }}>
                {t(meta.label)}
              </Tag>
            </div>
          </div>

          <div className="flex flex-col gap-1 px-4 py-3">
            <Text type="secondary" className="text-xs truncate">
              {t("数据导入批次")}：{batchNameById.get(record.prep_batch_id) ?? record.prep_batch_id}
            </Text>
            <Text type="secondary" className="text-xs">
              {t("风机数")}：{record.turbine_count}
            </Text>
            <div className="flex items-center gap-1 flex-wrap">
              <Text type="secondary" className="text-xs shrink-0">
                {t("风险等级")}：
              </Text>
              <Space size={2} wrap>
                {[1, 2, 3, 4].map((level) => (
                  <Tag
                    key={level}
                    color={RISK_COLORS[level]}
                    style={{ marginInlineEnd: 0, color: RISK_TAG_TEXT_COLORS[level] }}
                  >
                    {RISK_LABELS[level]} <span className="font-semibold">{record[RISK_COUNT_KEYS[level]] as number}</span>
                  </Tag>
                ))}
              </Space>
            </div>
            <Text type="secondary" className="text-xs">
              {t("创建时间")}：{formatDateTime(record.create_date)}
            </Text>
            {record.status === "failed" && record.error_message ? (
              <Text type="danger" className="text-xs" ellipsis={{ tooltip: record.error_message }}>
                {record.error_message}
              </Text>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 px-4 pb-2">
            {record.status === "processing" || record.status === "pending" ? (
              <Progress percent={record.progress} size="small" className="flex-1 max-w-40" />
            ) : (
              <span />
            )}
            <Space size="small" className="flex-wrap justify-end">
              {primaryActions.map((action) => (
                <Tooltip key={action.key} title={action.label}>
                  <Button
                    type="text"
                    size="small"
                    aria-label={action.label}
                    danger={action.danger}
                    icon={action.icon}
                    onClick={(event) => {
                      event.stopPropagation();
                      action.onClick();
                    }}
                  />
                </Tooltip>
              ))}
              {overflowActions.length > 0 ? (
                <Dropdown menu={{ items: overflowMenuItems }} trigger={["click"]}>
                  <Button
                    type="text"
                    size="small"
                    aria-label={t("更多操作")}
                    icon={<LpToolIcon name="more" size={14} />}
                    onClick={(event) => event.stopPropagation()}
                  />
                </Dropdown>
              ) : null}
            </Space>
          </div>
        </div>
      </Card>
    );
  };

  const createContent = (
    <Form<{ prep_batch_id: string; name: string }> form={form} layout="vertical">
      <Form.Item
        label={t("数据导入批次")}
        name="prep_batch_id"
        rules={[{ required: true, message: t("请选择数据导入批次") }]}
      >
        <Select
          loading={batchesQuery.isLoading}
          placeholder={t("请选择已完成的批次")}
          options={(batchesQuery.data?.items ?? []).map((item) => ({
            value: item.id,
            label: `${item.name || item.id}（${item.turbine_count} ${t("台")} · ${item.grid_nx}×${item.grid_ny}）`,
          }))}
        />
      </Form.Item>
      <Form.Item label={t("任务名称")} name="name">
        <Input maxLength={128} placeholder={t("留空时使用批次名称")} />
      </Form.Item>
    </Form>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleTabsEdit}
        className="modo-page-tabs"
        tabBarExtraContent={
          canManage ? (
            <Button icon={<LpToolIcon name="plus" size={14} />} type="primary" onClick={openCreate}>{t("新建计算")}</Button>
          ) : null
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: <>{t("风电场计算")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-lightning-distribution-list-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("关键字")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        allowClear
                        placeholder={t("任务名称 / ID")}
                        value={keywordInput}
                        onChange={(event) => setKeywordInput(event.target.value)}
                        onPressEnter={() => setKeyword(keywordInput)}
                      />
                    </Form.Item>
                    <Form.Item label={t("状态")} style={{ marginBottom: 0 }}>
                      <Select
                        allowClear
                        style={{ width: 140 }}
                        value={statusFilter}
                        onChange={(value) => setStatusFilter(value)}
                        options={(Object.keys(STATUS_META)).map((value) => ({ label: t(STATUS_META[value].label), value }))}
                      />
                    </Form.Item>
                    <Form.Item style={{ marginBottom: 0 }}>
                      <Space>
                        <Button icon={<LpToolIcon name="search" size={14} />} onClick={() => setKeyword(keywordInput)}>{t("查询")}</Button>
                      </Space>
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

                <div className="relative flex min-h-0 flex-1 flex-col">
                {viewMode === "card" ? (
                    <div className="admin-lightning-distribution-card-scroll">
                      {listQuery.isLoading && records.length === 0 ? (
                        <div className="admin-lightning-distribution-card-view-state">
                          <Spin />
                        </div>
                      ) : records.length === 0 ? (
                        <div className="admin-lightning-distribution-card-view-state">
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={t("暂无计算任务，点击「新建计算」选择数据导入批次")}
                          />
                        </div>
                      ) : (
                        /* 查询/轮询刷新时不清空已有卡片，仅叠加 loading 遮罩 */
                        <Spin spinning={listQuery.isLoading || listQuery.isPlaceholderData} className="admin-card-view-spin">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                            {records.map(renderRecordCard)}
                          </div>
                        </Spin>
                      )}
                    </div>
                ) : (
                  <div ref={tableScrollAnchorRef} className="admin-wind-table-view" style={{ "--admin-wind-table-body-min-height": `${tableScrollY}px` } as CSSProperties}>
                  <Table<WindFarmCalcJobSummary>
                    rowKey="id"
                    size="middle"
                    loading={listQuery.isLoading || listQuery.isPlaceholderData}
                    columns={columns}
                    dataSource={records}
                    pagination={false}
                    scroll={{ x: 1020, y: tableScrollY }}
                    locale={{
                      emptyText: (
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={t("暂无计算任务，点击「新建计算」选择数据导入批次")}
                        />
                      ),
                    }}
                  />
                  </div>
                )}
                  {paginationNode}
                </div>
              </div>
            ),
          },
          ...detailTabs,
        ]}
      />

      <Modal
        title={t("新建风电场计算")}
        width={520}
        open={createOpen}
        destroyOnHidden
        styles={{ body: { maxHeight: "70vh", overflowY: "auto" } }}
        onCancel={() => setCreateOpen(false)}
        footer={
          <Space style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
            <Button onClick={() => setCreateOpen(false)}>{t("取消")}</Button>
            <Button type="primary" loading={submitting} onClick={() => void handleSubmit()}>{t("提交计算")}</Button>
          </Space>
        }
      >
        {createContent}
      </Modal>

      <TaskLogViewerDrawer
        taskId={logTaskId}
        title={t("运行日志")}
        open={logOpen}
        onClose={() => setLogOpen(false)}
      />
    </div>
  );
}
