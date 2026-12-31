"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { vmOptIcon } from "@/components/view-mode-option";
import { useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  App,
  Button,
  Drawer,
  Empty,
  Form,
  Progress,
  Segmented,
  Space,
  Table,
  Tag,
  Typography,
  message,
  Input,
} from "antd";

import dayjs from "dayjs";
import type { ColumnsType } from "antd/es/table";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AnalysisCardList } from "@/components/fault-analysis/analysis-card-list";
import { AnalysisDetailView } from "@/components/fault-analysis/analysis-detail-view";
import { CreateAnalysisFormTab } from "@/components/fault-analysis/create-analysis-form-tab";
import { TaskLogViewerDrawer } from "@/components/task-log-viewer";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { readApiError } from "@/lib/api";
import type {
  FaultAnalysisListResponse,
  FaultAnalysisCreateResponse,
} from "@/types/auth";
import {
  RECLOSURE_LABELS,
  RECLOSURE_TAG_COLORS,
  type FaultAnalysis,
  type CreateFaultAnalysisFormValues,
  type DetailTabItem,
} from "@/components/fault-analysis/types";

const { Text } = Typography;

/** 结果列表固定主 Tab（不可关闭），详情 Tab 依次追加在其后 */
const LIST_TAB_KEY = "list";

const FAULT_STATUS_META: Record<FaultAnalysis["status"], { color: string; label: string }> = {
  pending: { color: "default", label: "待处理" },
  processing: { color: "processing", label: "处理中" },
  completed: { color: "success", label: "已完成" },
  failed: { color: "error", label: "失败" },
};

const FAULT_TABLE_MIN_SCROLL_Y = 180;
const FAULT_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const FAULT_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const FAULT_TABLE_BOTTOM_GAP = 8;

function formatNullable(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "-";
  }
  return String(value);
}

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

function getConfidenceColor(confidence: number): string {
  if (confidence >= 90) return "var(--green-9)";
  if (confidence >= 70) return "var(--orange-9)";
  return "var(--red-11)";
}

/** Map backend FaultAnalysisSummary to the frontend FaultAnalysis type used by card components. */
function mapSummary(item: FaultAnalysisListResponse["items"][0]): FaultAnalysis {
  return {
    id: item.id,
    title: item.title ?? "",
    description: item.description ?? "",
    status: item.status as FaultAnalysis["status"],
    line_name: item.line_name ?? "",
    fault_time: item.fault_time ?? "",
    fault_phase: item.fault_phase ?? "",
    reclosure_status: item.reclosure_status ?? "",
    progress: item.progress ?? 0,
    task_id: item.task_id ?? null,
    created_at: item.create_date,
    updated_at: item.update_date,
    created_by: item.create_user ?? undefined,
  };
}

/** Build the scalar JSON body shared by create/edit requests. */
function buildFaultAnalysisBody(values: CreateFaultAnalysisFormValues): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (values.title) body.title = values.title;
  if (values.description) body.description = values.description;
  if (values.line_id) body.line_id = values.line_id;
  if (values.station_name) body.station = values.station_name;
  if (values.fault_time) body.fault_time = values.fault_time;
  if (values.fault_line_name) body.line_name = values.fault_line_name;
  if (values.fault_phase) body.fault_phase = values.fault_phase;
  if (values.fault_duration != null) body.fault_duration_ms = values.fault_duration;
  if (values.reclosure_status) body.reclosure_status = values.reclosure_status;
  if (values.fault_voltage != null) body.fault_voltage_v = values.fault_voltage;
  if (values.fault_current != null) body.fault_current_a = values.fault_current;
  if (values.max_zero_current != null) body.max_zero_current_a = values.max_zero_current;
  if (values.zero_compensation != null) body.zero_compensation = values.zero_compensation;
  if (values.fault_resistance != null) body.fault_resistance_ohm = values.fault_resistance;
  if (values.line_length != null) body.line_length_km = values.line_length;
  if (values.line_angle != null) body.line_angle_deg = values.line_angle;
  if (values.line_impedance != null) body.line_impedance_ohm = values.line_impedance;
  if (values.lightning_current) body.lightning_current_ka = parseFloat(values.lightning_current) || undefined;
  if (values.lightning_longitude != null) body.lightning_longitude = values.lightning_longitude;
  if (values.lightning_latitude != null) body.lightning_latitude = values.lightning_latitude;
  if (values.wave_distance != null) body.wave_distance_km = values.wave_distance;
  if (values.traveling_wave_distance != null) body.traveling_wave_distance_km = values.traveling_wave_distance;
  if (values.optical_position) body.optical_position = values.optical_position;
  if (values.optical_device_location) body.optical_device_location = values.optical_device_location;
  return body;
}

/** 从临时上传文件列表中提取首个已完成的 temp_file_id。 */
function pickTempFileId(list: { temp_file_id?: string; status?: string }[] | undefined): string | undefined {
  const item = list?.find((it) => it.temp_file_id);
  return item?.temp_file_id;
}

/** 从临时上传文件列表中提取所有已完成的 temp_file_id。 */
function pickTempFileIds(list: { temp_file_id?: string; status?: string }[] | undefined): string[] | undefined {
  const ids = list?.filter((it) => it.temp_file_id).map((it) => it.temp_file_id as string);
  return ids?.length ? ids : undefined;
}

/** 检查是否仍存在未完成上传的文件（提交前阻塞）。 */
function hasPendingUploads(files: { status?: string; temp_file_id?: string }[] | undefined): boolean {
  return (files ?? []).some((it) => it.status === "uploading" || (!it.temp_file_id && it.status !== "done"));
}

/** 创建请求是否携带判别输入文件（有文件时走 multipart 上传接口）。 */
function hasUploadFiles(values: CreateFaultAnalysisFormValues): boolean {
  return [
    values.wave_data_file,
    values.lightning_data_file,
    values.ledger_data_file,
    values.traveling_wave_file,
    values.optical_data_file,
  ].some((fileList) => (fileList?.length ?? 0) > 0);
}

export default function AdminFaultAnalysisPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  // 手动刷新计数：每次点击「查询」都自增并作为列表查询 key 的一部分，强制走一次接口，
  // 即使关键词未变化、或该 key 此前已被 react-query 缓存，也不会被缓存/进行中的请求短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const [detailTabs, setDetailTabs] = useState<DetailTabItem[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  // 详情 Tab 对应的业务记录（供全局智能助手读取当前查看的数据）
  const [detailRecordMap, setDetailRecordMap] = useState<
    Record<string, { id: string; title?: string; fault_type?: string }>
  >({});
  const [tableScrollY, setTableScrollY] = useState(FAULT_TABLE_MIN_SCROLL_Y);
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  // LP-546：新建/编辑改为固定高度分步弹窗（参照防雷计算任务新建表单），不再走 Tab。
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [formModalSubmitting, setFormModalSubmitting] = useState(false);
  // ---- 分析执行日志弹窗（参照雷电流幅值统计页的日志查看） ----
  const [logModalOpen, setLogModalOpen] = useState(false);
  const [logModalTaskId, setLogModalTaskId] = useState<string | null>(null);
  const [logModalTitle, setLogModalTitle] = useState(t("任务执行日志"));
  const [messageApi, contextHolder] = message.useMessage();
  const { modal: modalApi } = App.useApp();
  const [wsProgressMap, setWsProgressMap] = useState<Record<string, { progress: number; status: string; error?: string; step?: string }>>({});

  const wsProgressCacheRef = useRef(wsProgressMap);
  wsProgressCacheRef.current = wsProgressMap;

  const canRead = hasPermission("line.read") || hasPermission("line.manage");
  const canManage = hasPermission("line.manage");
  const canFaultCreate = hasPermission("fault.create") || canManage;
  const canFaultDelete = hasPermission("fault.delete") || canManage;

  // 打开分析执行日志抽屉（不设权限门控；task_id 缺失时给出提示）
  const openLogViewer = useCallback(
    (taskId: string | null | undefined, label: string, title: string) => {
      if (!taskId) {
        messageApi.warning(t("该记录暂无分析日志"));
        return;
      }
      setLogModalTaskId(taskId);
      setLogModalTitle(`${label} - ${title}`);
      setLogModalOpen(true);
    },
    [messageApi],
  );

  // 查询按钮/回车触发：提交关键词并回到第 1 页，同时自增 searchNonce。
  // searchNonce 作为列表查询 key 的一部分，每次点击都会产生新 key 强制走一次接口，
  // 即使关键词/分页均未变化，也不会被 react-query 缓存短路（旧实现依赖 refetchQueries，
  // 目标 key 若已被缓存/正在请求会去重不发请求）。
  const handleQuery = useCallback(() => {
    setSearchKeyword(keywordInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  }, [keywordInput]);

  const analysesQuery = useQuery({
    queryKey: ["/api/v1/fault-analysis", searchKeyword, searchNonce],
    enabled: !!user && canRead,
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", "100");
      if (searchKeyword.trim()) {
        params.set("keyword", searchKeyword.trim());
      }
      const response = await fetchWithAuth(`/api/v1/fault-analysis?${params.toString()}`);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as FaultAnalysisListResponse;
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免切换关键词/手动刷新时列表闪空
    placeholderData: (previousData) => previousData,
  });

  useTopicSubscription(
    "admin.fault-analysis",
    useCallback((event) => {
      const payload = (event?.payload ?? {}) as Record<string, unknown>;
      const analysisId = typeof payload.analysis_id === "string" ? payload.analysis_id : undefined;
      // 处理进度/开始/完成/失败事件时，直接用 WS 推送覆盖该条记录的实时进度，避免整表重渲染。
      if (
        event.name === "analysis.diagnosis_progress" ||
        event.name === "analysis.diagnosis_started" ||
        event.name === "analysis.diagnosis_completed" ||
        event.name === "analysis.diagnosis_failed"
      ) {
        if (analysisId) {
          // 阶段事件（step_callback，后端不携带 progress 字段）只更新阶段描述，
          // 不覆盖真实进度；仅当 payload 带数值 progress 时才视为真实进度更新，
          // 避免进度条被阶段事件（旧逻辑 progress=0）反复重置为 0。
          const rawProgress = payload.progress;
          const isRealProgress = typeof rawProgress === "number" && !Number.isNaN(rawProgress);
          const progress =
            event.name === "analysis.diagnosis_failed"
              ? 0
              : event.name === "analysis.diagnosis_completed"
                ? 100
                : isRealProgress
                  ? rawProgress
                  : Number.NaN;
          const status =
            event.name === "analysis.diagnosis_completed"
              ? "completed"
              : event.name === "analysis.diagnosis_failed"
                ? "failed"
                : typeof payload.status === "string" && payload.status
                  ? payload.status
                  : event.name === "analysis.diagnosis_started"
                    ? "processing"
                    : "processing";
          setWsProgressMap((previous) => {
            const previousProgress = previous[analysisId]?.progress ?? 0;
            const finalProgress = Number.isNaN(progress) ? previousProgress : progress;
            return {
              ...previous,
              [analysisId]: {
                progress: Math.max(0, Math.min(100, finalProgress)),
                status,
                error: typeof payload.error === "string" ? payload.error : undefined,
                step: typeof payload.step === "string" ? payload.step : undefined,
              },
            };
          });
        }
        // 进度事件密集，只增量更新，不整表刷新。
        // 列表查询 key 现含自增的 searchNonce（[path, keyword, nonce]，长度 3），无法用固定
        // 精确 key 写入；改用前缀匹配命中所有列表缓存（含当前生效 key），详情缓存（长度 2）不受影响。
        void queryClient.setQueriesData<FaultAnalysisListResponse>(
          {
            predicate: (query) =>
              Array.isArray(query.queryKey)
              && query.queryKey.length === 3
              && query.queryKey[0] === "/api/v1/fault-analysis",
          },
          (old) => {
            if (!old?.items) return old;
            return {
              ...old,
              items: old.items.map((item) => {
                if (item.id !== analysisId || !analysisId) return item;
                const meta = wsProgressCacheRef.current[analysisId];
                const progress = meta ? meta.progress : item.progress ?? 0;
                const status = meta ? meta.status : item.status;
                return { ...item, progress, status: status as typeof item.status };
              }),
            };
          },
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: ["/api/v1/fault-analysis"] });
      }
    }, [queryClient]),
  );

  const analyses = useMemo(
    () => (analysesQuery.data?.items ?? []).map(mapSummary).map((item) => {
      const meta = wsProgressMap[item.id];
      if (meta) {
        return {
          ...item,
          progress: meta.progress,
          status: meta.status as FaultAnalysis["status"],
        };
      }
      return item;
    }),
    [analysesQuery.data?.items, wsProgressMap],
  );
  const filteredAnalyses = useMemo(() => {
    if (!searchKeyword.trim()) {
      return analyses;
    }
    // Backend already filters by keyword; this is just in case we need client-side filtering
    return analyses;
  }, [analyses, searchKeyword]);

  const paginatedAnalyses = useMemo(() => {
    const start = (pagination.current - 1) * pagination.pageSize;
    const end = start + pagination.pageSize;
    return filteredAnalyses.slice(start, end);
  }, [filteredAnalyses, pagination]);

  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    // 以可滚动容器（列表面板）的 padding-box 底边为准（LP-322 与线路管理页对齐）：
    // 用 window.innerHeight 会漏掉面板底部 padding 与页面底边距 → 表体过高，
    // 把列表分页的 margin-bottom 8px 挤溢出（实测溢出 7px）。2026-09-12 修复 + 2026-09-25 对齐
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-fault-analysis-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const tableHeader = anchor.querySelector<HTMLElement>(".ant-table-header");
    const tablePagination = anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = tableHeader?.getBoundingClientRect().height ?? FAULT_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = tablePagination?.getBoundingClientRect().height ?? FAULT_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - FAULT_TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight - 16 - 4);
    const clampedHeight = Math.max(FAULT_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollHeight);
  }, [analysesQuery.error, analysesQuery.isFetching, filteredAnalyses.length, updateTableScrollHeight, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollHeight);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollHeight, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }

    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollHeight);
    });
    resizeObserver.observe(anchor);

    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollHeight, viewMode]);

  // ---- LP-546: 新建表单改用固定高度分步表单（见下方 Drawer），不再走 Tab ----

  // 新建提交请求（两段式：先传临时目录拿到 temp_file_id，提交时携带 ID 列表）。
  const submitCreate = useCallback(async (values: CreateFaultAnalysisFormValues) => {
    const body = buildFaultAnalysisBody(values);

    if (hasUploadFiles(values)) {
      if (hasPendingUploads(values.wave_data_file)
        || hasPendingUploads(values.lightning_data_file) || hasPendingUploads(values.ledger_data_file)
        || hasPendingUploads(values.traveling_wave_file) || hasPendingUploads(values.optical_data_file)) {
        throw new Error(t("仍有文件在上传中，请等待上传完成后提交"));
      }

      const formData = new FormData();
      for (const [key, value] of Object.entries(body)) {
        if (value !== undefined) {
          formData.set(key, String(value));
        }
      }

      const fileFields: Array<[string, { temp_file_id?: string }[] | undefined]> = [
        ["wave_data_temp_file_id", values.wave_data_file],
        ["lightning_data_temp_file_id", values.lightning_data_file],
        ["ledger_data_temp_file_id", values.ledger_data_file],
        ["traveling_wave_temp_file_id", values.traveling_wave_file],
        ["optical_data_temp_file_id", values.optical_data_file],
      ];
      for (const [field, list] of fileFields) {
        if (field === "traveling_wave_temp_file_id") {
          const tempFileIds = pickTempFileIds(list);
          if (tempFileIds) {
            for (const tempFileId of tempFileIds) {
              formData.append(field, tempFileId);
            }
          }
          continue;
        }
        const tempFileId = pickTempFileId(list);
        if (tempFileId) {
          formData.set(field, tempFileId);
        }
      }

      const response = await fetchWithAuth("/api/v1/fault-analysis/upload", {
        method: "POST",
        body: formData,
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as FaultAnalysisCreateResponse;
    }

    const response = await fetchWithAuth("/api/v1/fault-analysis", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(await readApiError(response));
    }
    return (await response.json()) as FaultAnalysisCreateResponse;
  }, [fetchWithAuth]);

  // 新建成功：刷新列表并关闭新建弹窗（LP-546：新建改为分步弹窗）。
  const handleCreateSuccess = useCallback(async () => {
    // 只重查列表本身（queryKey 长度 3），避免波及其它已打开的详情 Tab
    // （key 为 ["/api/v1/fault-analysis", id]，长度 2）；invalidateQueries 对 active
    // 查询即会触发一次重查，无需再额外 refetchQueries（旧实现会连续请求两次）。
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && query.queryKey.length === 3
        && query.queryKey[0] === "/api/v1/fault-analysis",
      refetchType: "active",
    });
    // 回到第一页让新记录可见。
    setPagination((prev) => ({ ...prev, current: 1 }));
    setCreateModalOpen(false);
    messageApi.success(t("故障分析创建成功"));
  }, [queryClient, messageApi]);

  // 点击「新建分析」→ 打开新建分步弹窗（LP-546：参照防雷计算任务新建表单）。
  const openCreateModal = useCallback(() => {
    setCreateModalOpen(true);
  }, []);

  const handleDelete = useCallback((id: string) => {
    modalApi.confirm({
      title: t("确认删除"),
      content: t("确定要删除该故障分析记录吗？此操作不可撤销。"),
      okText: t("确认删除"),
      okType: "danger",
      cancelText: t("取消"),
      onOk: async () => {
        try {
          const response = await fetchWithAuth(`/api/v1/fault-analysis/${id}`, {
            method: "DELETE",
          });
          if (!response.ok) {
            throw new Error(await readApiError(response));
          }
          await queryClient.invalidateQueries({ queryKey: ["/api/v1/fault-analysis"] });
          messageApi.success(t("故障分析已删除"));
        } catch (error) {
          messageApi.error(error instanceof Error ? error.message : t("删除失败"));
        }
      },
    });
  }, [fetchWithAuth, messageApi, modalApi, queryClient]);

  // ---- LP-275: 动态详情选项卡 ----
  // 点击卡片「查看」时新增/激活对应详情 Tab；以分析 id 去重，
  // 同一分析反复点击不会叠加重复 Tab，便于多开对比。
  const openDetail = useCallback((record: { id: string; title?: string; fault_type?: string }, defaultView?: "report" | "process" | "artifacts") => {
    const tabKey = defaultView ? `${record.id}-${defaultView}` : record.id;
    const tabLabel = defaultView
      ? `${record.title || `${t("故障分析")} ${record.id.slice(0, 8)}`} - ${
          defaultView === "process" ? t("计算过程") : defaultView === "artifacts" ? t("产物") : t("报告")
        }`
      : record.title || `${t("故障分析")} ${record.id.slice(0, 8)}`;
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === tabKey)) {
        return previous;
      }
      return [
        ...previous,
        {
          key: tabKey,
          label: <span>{tabLabel}</span>,
          closable: true,
          children: (
            <AnalysisDetailView
              analysisId={record.id}
              tabKey={tabKey}
              defaultView={defaultView || "report"}
              onOpenLog={openLogViewer}
            />
          ),
        } satisfies DetailTabItem,
      ];
    });
    setDetailRecordMap((prev) => ({ ...prev, [tabKey]: record }));
    setActiveTabKey(tabKey);
  }, []);

  // 2026-10-02：系统消息点击直达——/admin/fault-analysis?analysis_id=xxx 自动打开对应详情 Tab
  const searchParams = useSearchParams();
  const analysisIdFromUrl = searchParams.get("analysis_id");
  useEffect(() => {
    if (!analysisIdFromUrl) {
      return;
    }
    if (detailTabs.some((tab) => tab.key.startsWith(analysisIdFromUrl))) {
      setActiveTabKey(detailTabs.find((tab) => tab.key.startsWith(analysisIdFromUrl))?.key ?? analysisIdFromUrl);
      return;
    }
    openDetail({ id: analysisIdFromUrl });
  }, [analysisIdFromUrl, openDetail, detailTabs]);

  // 关闭 Tab：移除对应 tab，关闭的是当前激活 Tab 时按相邻回退规则切换 activeKey
  //（优先左邻，其次最左，兜底回列表主 Tab），与地闪密度统计/防雷分析页一致。
  const handleTabsEdit = useCallback((
    targetKey: ReactMouseEvent | ReactKeyboardEvent | string,
    action: "add" | "remove",
  ) => {
    if (action !== "remove") {
      return;
    }
    const key = String(targetKey);
    const removedIndex = detailTabs.findIndex((tab) => tab.key === key);
    const next = detailTabs.filter((tab) => tab.key !== key);
    setDetailTabs(next);
    setDetailRecordMap((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    if (activeTabKey === key) {
      const fallback = next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY;
      setActiveTabKey(fallback);
    }
  }, [detailTabs, activeTabKey]);

  // 全局智能助手页面上下文：当前查看的故障分析记录
  const activeRecord = detailRecordMap[activeTabKey] ?? null;
  useAssistantPageContext({
    page_title: "故障分析",
    summary: activeRecord
      ? `正在查看故障分析「${activeRecord.title || activeRecord.id}」${activeRecord.fault_type ? `（故障类型：${activeRecord.fault_type}）` : ""}`
      : "故障分析页面，可创建、查看故障分析记录及其报告、计算过程与产物",
    data: activeRecord
      ? {
          analysis_id: activeRecord.id,
          title: activeRecord.title,
          fault_type: activeRecord.fault_type,
        }
      : null,
  });

  const columns = useMemo<ColumnsType<FaultAnalysis>>(
    () => [
      {
        title: t("任务名称"),
        dataIndex: "title",
        width: 303,
        ellipsis: true,
        render: (value: string) => formatNullable(value),
      },
      {
        title: t("线路名称"),
        dataIndex: "line_name",
        width: 243,
        ellipsis: true,
        render: (value: string) => formatNullable(value),
      },
      {
        title: t("故障时刻"),
        dataIndex: "fault_time",
        width: 258,
        render: (value: string) => formatDateTime(value),
      },
      {
        title: t("故障项"),
        dataIndex: "fault_phase",
        width: 182,
        render: (value: string) => {
          const label = formatNullable(value);
          return label === "-" ? "-" : <Tag color="blue">{label}</Tag>;
        },
      },
      {
        title: t("重合闸情况"),
        dataIndex: "reclosure_status",
        width: 182,
        render: (value: string) => {
          if (!value) return "-";
          return (
            <Tag color={RECLOSURE_TAG_COLORS[value] ?? "default"}>
              {RECLOSURE_LABELS[value] ?? formatNullable(value)}
            </Tag>
          );
        },
      },
      {
        title: t("操作"),
        key: "actions",
        width: 160,
        fixed: "right",
      render: (_: unknown, row) => {
          // 详情/日志平铺为按钮直接展示；删除收进 ⋯ 三点下拉（日志不设权限/task_id 门控，始终可点）
          return (
            <ModoActionGroup
              actions={[
                { key: "detail", label: t("详情"), onClick: () => openDetail(row) },
                {
                  key: "log",
                  label: t("日志"),
                  onClick: () =>
                    openLogViewer(row.task_id, t("日志"), row.title ?? `FA-${row.id.slice(0, 8)}`),
                },
                {
                  key: "delete",
                  label: t("删除"),
                  danger: true,
                  visible: canManage,
                  onClick: () => handleDelete(row.id),
                },
              ]}
            />
          );
        },
      },
    ],
    [canManage, handleDelete, openDetail, openLogViewer],
  );

  if (!initializing && !user) {
    return (
      <Alert
        type="warning"
        showIcon
        message={t("请先登录后查看故障分析。")}
      />
    );
  }

  if (!initializing && !canRead) {
    return (
      <Alert
        type="error"
        showIcon
        message={t("当前账号缺少线路读取权限，无法查看故障分析。")}
      />
    );
  }

  return (
    <>
      {contextHolder}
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
              <Button
                type="primary"
                icon={<LpToolIcon name="plus" size={14} />}
                onClick={openCreateModal}
              >
                {t("新建分析")}
              </Button>
            ) : null
          }
          items={[
            {
              key: LIST_TAB_KEY,
              label: <>{t("故障分析")}</>,
              closable: false,
              children: (
                <div className="modo-page-card admin-fault-analysis-list-pane">
                  <div className="admin-filter-bar">
                    <Form layout="inline">
                      <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                        <Input
                          placeholder={t("搜索分析名称、线路名称或描述")}
                          value={keywordInput}
                          onChange={(e) => setKeywordInput(e.target.value)}
                          allowClear
                          onPressEnter={handleQuery}
                        />
                      </Form.Item>
                      <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                        <Button
                          htmlType="button"
                          icon={<LpToolIcon name="search" size={14} />}
                          onClick={handleQuery}
                          className="admin-search-btn" loading={analysesQuery.isFetching}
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

                  {analysesQuery.error && (
                    <Alert
                      type="error"
                      showIcon
                      message={
                        analysesQuery.error instanceof Error
                          ? analysesQuery.error.message
                          : t("加载失败")
                      }
                    />
                  )}

                  {viewMode === "list" ? (
                    <div
                      ref={tableScrollAnchorRef}
                      className="admin-fault-analysis-table-anchor"
                      style={{ "--admin-fault-analysis-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                    >
                      <Table<FaultAnalysis>
                        rowKey={(row) => row.id}
                        columns={columns}
                        dataSource={filteredAnalyses}
                        loading={analysesQuery.isFetching}
                        tableLayout="fixed"
                        pagination={modoTablePagination({
                          current: pagination.current,
                          pageSize: pagination.pageSize,
                          total: Math.max(filteredAnalyses.length, 1),
                          showTotal: (total) => `${t("共")} ${total} ${t("条")}`,
                          onChange: (page, pageSize) => {
                            setPagination({ current: page, pageSize });
                          },
                        })}
                        scroll={{ x: 900, y: tableScrollY }}
                        locale={{
                          emptyText: (
                            <Empty
                              image={Empty.PRESENTED_IMAGE_SIMPLE}
                              description={t("暂无故障分析记录")}
                            />
                          ),
                        }}
                      />
                    </div>
                  ) : (
                    <div className="admin-fault-analysis-card-view">
                      {/* 滚动区底部留白，避免末行卡片被分页条裁切（globals.css 归 LP-200，此处仅页面特有渲染） */}
                      <div className="admin-fault-analysis-card-scroll" style={{ paddingBottom: 16 }}>
                        <AnalysisCardList
                          analyses={paginatedAnalyses}
                          selectedId={null}
                          loading={analysesQuery.isFetching}
                          onView={(id) => {
                            const record = analyses.find((item) => item.id === id);
                            openDetail(record ?? { id });
                          }}
                          onDelete={canFaultDelete ? handleDelete : undefined}
                          onLog={(id) => {
                            const record = analyses.find((item) => item.id === id);
                            openLogViewer(record?.task_id, t("分析日志"), record?.title ?? "");
                          }}
                        />
                      </div>

                      <div className="admin-fault-analysis-pagination">
                        <ModoPagination
                          current={pagination.current}
                          pageSize={pagination.pageSize}
                          total={Math.max(filteredAnalyses.length, 1)}
                          showTotal={(total) => `${t("共")} ${total} ${t("条")}`}
                          onChange={(page, pageSize) => {
                            setPagination({ current: page, pageSize });
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              ),
            },
            ...detailTabs,
          ]}
        />
      </div>
      <Drawer
        title={t("新建故障分析")}
        className="admin-fault-analysis-drawer"
        open={createModalOpen}
        width={880}
        footer={null}
        styles={{
          body: { display: "flex", flexDirection: "column", padding: 0, overflow: "hidden" },
        }}
        onClose={() => {
          if (formModalSubmitting) {
            return;
          }
          setCreateModalOpen(false);
        }}
        destroyOnHidden={false}
        maskClosable={false}
        keyboard={false}
      >
        <CreateAnalysisFormTab
          mode="create"
          submitRequest={submitCreate}
          onSuccess={handleCreateSuccess}
          onError={(error) => messageApi.error(error instanceof Error ? error.message : t("创建失败"))}
          onSubmittingChange={setFormModalSubmitting}
          open={createModalOpen}
        />
      </Drawer>

      <TaskLogViewerDrawer
        taskId={logModalTaskId}
        title={logModalTitle}
        open={logModalOpen}
        onClose={() => setLogModalOpen(false)}
      />
    </>
  );
}
