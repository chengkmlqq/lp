"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import Link from "next/link";
import { vmOptIcon } from "@/components/view-mode-option";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Spin,
  Typography,
} from "antd";


import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { TaskLogViewerDrawer } from "@/components/task-log-viewer";
import { Card } from "@/components/ui-antd";
import { CreateJobForm } from "@/components/fl-analysis/create-job-form";
import { JobCardList } from "@/components/fl-analysis/job-card-list";
import { patchFlJobProgressInListCaches } from "@/components/fl-analysis/job-progress-patch";
import { JobDetailTabView } from "@/components/fl-analysis/job-detail-tab-view";
import { JobTable } from "@/components/fl-analysis/job-table";
import { MitigationModal } from "@/components/fl-analysis/mitigation-modal";
import { ScenarioModal } from "@/components/fl-analysis/scenario-modal";
import { ReportModal } from "@/components/fl-analysis/report-modal";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { useWS } from "@/components/ws-provider";
import {
  CREATE_JOB_DEFAULTS,
  formatJobType,
  mitigationMode,
  type CreateJobFormValues,
  type MitigationFormValues,
  type ReportFormValues,
  type ScenarioFormValues,
} from "@/components/fl-analysis/types";
import { readApiError } from "@/lib/api";
import type {
  FlAnalysisJobDetail,
  FlAnalysisJobListResponse,
  FlAnalysisJobSummary,
  FlAnalysisTowerResultSummary,
  LineListResponse,
} from "@/types/auth";

const LIST_TAB_KEY = "list";
const FL_ANALYSIS_TABLE_MIN_SCROLL_Y = 180;
const FL_ANALYSIS_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const FL_ANALYSIS_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const FL_ANALYSIS_TABLE_BOTTOM_GAP = 8;

// 塔形筛选选项：code 与杆塔快照 tower_type / ATP 模型编码一致，
// 中文口径与任务详情面板（job-detail-panel 的 ATP_TOWER_TEXT）保持一致
const FL_TOWER_TYPE_OPTIONS = [
  { value: "guxing", label: "鼓型" },
  { value: "maotou", label: "猫头型" },
  { value: "ganzi", label: "干字型" },
  { value: "jiubei", label: "酒杯型" },
  { value: "menxing", label: "门型" },
  { value: "shangzi", label: "上字型" },
  { value: "sihuita", label: "四回塔" },
  { value: "zhiliu", label: "直流塔" },
];

// 任务状态筛选选项：value 与 fl_analysis_job.status 一致，
// 中文口径与卡片状态标签（job-card-list 的 statusTextMap）保持一致
const FL_JOB_STATUS_OPTIONS = [
  { value: "queued", label: "排队中" },
  { value: "running", label: "处理中" },
  { value: "success", label: "已完成" },
  { value: "failed", label: "失败" },
  { value: "cancelled", label: "已取消" },
];

export default function AdminFlAnalysisPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  // WS 连接状态：连接正常时任务状态完全依赖主题订阅推送，不再定时轮询
  const { connected: wsConnected } = useWS();
  const { modal: modalApi, message: messageApi } = App.useApp();
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  const [createModalOpen, setCreateModalOpen] = useState(false);
  // 新建任务打开代次：每次点击「新建任务」自增并传给 CreateJobForm，触发其回到第一步。
  // （antd Modal 关闭后隐藏 DOM 不重渲染，子组件收不到 open=false，旧版 prevOpen 判断
  // 在二次打开时失效，导致向导停留在上次使用的步骤；用代次变化驱动重置。）
  const [createModalEpoch, setCreateModalEpoch] = useState(0);
  const [keywordInput, setKeywordInput] = useState("");
  const [keyword, setKeyword] = useState("");
  // 电压等级/塔形/状态筛选：下拉选择即生效（自动回第 1 页并强制请求），与关键字（需点查询）不同
  const [voltageFilter, setVoltageFilter] = useState<number | null>(null);
  const [towerTypeFilter, setTowerTypeFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  // 手动刷新计数：每次点击「查询」都自增并作为 queryKey 的一部分，强制走一次接口，
  // 即使关键词/分页未变化、或目标结果此前已被 react-query 缓存，也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  const [tableScrollY, setTableScrollY] = useState(FL_ANALYSIS_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const [createJobForm] = Form.useForm<CreateJobFormValues>();
  const selectedLineId = Form.useWatch("line_id", createJobForm);
  // job_type 的 Form.Item 仅在第 1 步（基础信息）挂载，进入第 2/3 步后字段注销，
  // 默认 useWatch 只读「已注册字段」的快照，会导致任务类型瞬时回落为默认值 normal，
  // 使「同跳计算」等非默认类型在点下一步后又被重置回第一步。preserve:true 读取全量
  // store（含已注销但保留值的字段），保证跨步骤任务类型稳定。
  const selectedCreateJobType = Form.useWatch("job_type", { form: createJobForm, preserve: true }) ?? CREATE_JOB_DEFAULTS.job_type;

  const canRead = hasPermission("line.read") || hasPermission("line.manage");
  const canManage = hasPermission("line.manage") || hasPermission("tower.manage");
  // 防雷按钮级：fl.* 细码，manage 兼容
  const canFlCreate = hasPermission("fl.create") || canManage;
  const canFlStart = hasPermission("fl.start") || canManage;
  const canFlCancel = hasPermission("fl.cancel") || canManage;
  const canFlDelete = hasPermission("fl.delete") || canManage;
  const canFlExport = hasPermission("fl.export") || canManage;
  const canReadLogs = hasPermission("celery.read") || hasPermission("celery.manage");
  const [logModalOpen, setLogModalOpen] = useState(false);
  const [logModalTaskId, setLogModalTaskId] = useState<string | null>(null);
  const [logModalTitle, setLogModalTitle] = useState(t("任务执行日志"));

  const openLogViewer = useCallback((taskId: string | null | undefined, label: string, title: string) => {
    if (!taskId || !canReadLogs) {
      return;
    }
    setLogModalTaskId(taskId);
    setLogModalTitle(`${label} - ${title}`);
    setLogModalOpen(true);
  }, [canReadLogs]);

  const linesQuery = useQuery({
    queryKey: ["/api/v1/lines"],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/lines");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as LineListResponse;
    },
  });

  const jobsListPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (keyword.trim()) {
      params.set("keyword", keyword.trim());
    }
    if (voltageFilter != null) {
      params.set("voltage_kv", String(voltageFilter));
    }
    if (towerTypeFilter) {
      params.set("tower_type", towerTypeFilter);
    }
    if (statusFilter) {
      params.set("status", statusFilter);
    }
    // 2026-11-10：防雷计算页只列计算类任务（normal/tongtiao/risk），
    // 改造类（mitigation/scenario/report）只在防雷改造页面展示
    params.set("job_types", "normal,tongtiao,risk");
    const query = params.toString();
    return `/api/v1/fl-analysis/jobs${query ? `?${query}` : ""}`;
  }, [keyword, paginationCurrent, paginationPageSize, voltageFilter, towerTypeFilter, statusFilter]);

  const jobsQuery = useQuery({
    queryKey: [jobsListPath, searchNonce],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth(jobsListPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as FlAnalysisJobListResponse;
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免每次点击查询时列表闪空
    placeholderData: (previousData) => previousData,
    // 状态更新完全由 WS 主题订阅（admin.fl-analysis）驱动：job.* 事件局部重取、
    // tower_done 事件就地 patch 进度（见下方 useTopicSubscription），**不设任何定时轮询**。
    // 2026-11-08：原实现无条件 10s 轮询运行中任务，配合 isFetching 遮罩会让列表每 10s
    // 闪一层 Spin（视觉上就是整页刷新），已彻底移除；断连丢事件的补偿由下方
    // 「重连后 invalidate 一次」兜底，不靠轮询维持一致性。
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const jobs = useMemo(() => jobsQuery.data?.items ?? [], [jobsQuery.data?.items]);
  const total = jobsQuery.data?.total ?? 0;
  // 点击「查询」/切换筛选/翻页时 queryKey 变化，placeholderData 会保留上一份数据占位，
  // 此时 isLoading 恒为 false，必须叠加 isPlaceholderData 才能给出 loading 反馈。
  // 不用 isFetching：WS 事件驱动的局部重取同样会置 isFetching，那会让卡片/列表
  // 无故闪一层遮罩（2026-11-08 移除定时轮询时一并解决的抖动问题）。
  // isError 时不继续转圈：查询失败但保留占位数据的场景下，错误已由下方 toast 提示，
  // 避免遮罩一直挂着；下一次重试成功即恢复正常。
  const jobsLoading = jobsQuery.isLoading || (jobsQuery.isPlaceholderData && !jobsQuery.isError);

  const selectedLine = useMemo(() => {
    return linesQuery.data?.items.find((item) => item.id === selectedLineId) ?? null;
  }, [linesQuery.data?.items, selectedLineId]);

  useEffect(() => {
    const firstLine = linesQuery.data?.items[0];
    if (firstLine && !createJobForm.getFieldValue("line_id")) {
      createJobForm.setFieldsValue({ line_id: firstLine.id });
    }
  }, [createJobForm, linesQuery.data?.items]);

  // 新建任务：打开弹窗即清空上一次遗留的表单数据（任务名/线路/杆塔勾选/计算方法/高级参数等），
  // 全部回到初始默认值；线路默认回填第一条可用线路，与首次打开行为保持一致
  // （lines 尚未加载完成时 line_id 留空，由上面的 effect 在线路数据到达后兜底回填）。
  const openCreateJobModal = useCallback(() => {
    createJobForm.resetFields();
    createJobForm.setFieldsValue(CREATE_JOB_DEFAULTS);
    const firstLine = linesQuery.data?.items[0];
    if (firstLine) {
      createJobForm.setFieldValue("line_id", firstLine.id);
    }
    setCreateModalEpoch((epoch) => epoch + 1);
    setCreateModalOpen(true);
  }, [createJobForm, linesQuery.data?.items]);

  const invalidateFlAnalysisQueries = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && query.queryKey[0].startsWith("/api/v1/fl-analysis"),
    });
  }, [queryClient]);

  // 方案B（2026-09-16）：按事件名过滤，避免列表被高频 tower_step 事件反复刷新。
  // fl_analysis.tower_step（塔内二分迭代细节，单塔 ~100+ 次/任务）只在任务并发时
  // 密集推送，列表页无需为它整表重取；仅任务状态（job.*）与塔完成（tower_done）
  // 影响展示，才触发更新。
  //
  // 2026-11-07 精准更新：事件 payload 均带 job_id（见 fl_analysis_service._publish_change），
  // 只刷新目标任务自身的记录，不再 invalidate 整个 /api/v1/fl-analysis 前缀
  // （旧行为会把列表 + 所有打开的任务详情 Tab 的详情/结果全部重取）。
  // - tower_done（每塔一次，高频）：目标任务详情+结果精准失效；列表进度字段就地
  //   patch（result_tower_count/fractional_progress），不重取整表、不触发 loading 遮罩。
  // - job.* 状态变化（低频）：目标任务详情+结果精准失效；列表重取以反映新增/删除/状态列。
  // - 详情 Tab 自身仍有 10s 轮询兜底，事件丢失也能最终一致。
  // tower_done 高频事件的列表进度就地 patch 已提取为共享工具（防雷改造页同用）
  const patchJobProgressInListCaches = useCallback((jobId: string, payload: Record<string, unknown>) => {
    patchFlJobProgressInListCaches(queryClient, jobId, payload);
  }, [queryClient]);

  useTopicSubscription(
    "admin.fl-analysis",
    useCallback(
      (event) => {
        const name = typeof event?.name === "string" ? event.name : "";
        if (!name.startsWith("fl_analysis.job.") && name !== "fl_analysis.tower_done") {
          return;
        }
        const payloadJobId = typeof event?.payload?.job_id === "string" ? event.payload.job_id : "";
        const refreshTargetJob = () => {
          if (!payloadJobId) {
            return;
          }
          queryClient.invalidateQueries({ queryKey: ["/api/v1/fl-analysis/jobs/detail", payloadJobId] });
          queryClient.invalidateQueries({ queryKey: ["/api/v1/fl-analysis/jobs/results", payloadJobId] });
        };
        if (name === "fl_analysis.tower_done") {
          refreshTargetJob();
          if (payloadJobId) {
            patchJobProgressInListCaches(payloadJobId, event.payload ?? {});
          }
          return;
        }
        // 任务状态变化（created/queued/running/success/failed/cancelled/deleted）
        refreshTargetJob();
        queryClient.invalidateQueries({
          predicate: (query) =>
            Array.isArray(query.queryKey)
            && typeof query.queryKey[0] === "string"
            && (query.queryKey[0] === "/api/v1/fl-analysis/jobs" || query.queryKey[0].startsWith("/api/v1/fl-analysis/jobs?")),
        });
      },
      [queryClient, patchJobProgressInListCaches],
    ),
  );

  // WS 断线重连后的补偿：断连期间推送的事件已丢失，若只靠订阅会出现「状态永久停在
  // 处理中」的假象（这也是原先必须无脑轮询的原因）。这里只在「曾经连上过 → 断开 →
  // 又连上」时补一次列表与已打开详情的重取，首次连接不重复请求（首载本身已在拉取）。
  const wsEverConnectedRef = useRef(false);
  const wsWasConnectedRef = useRef(false);
  useEffect(() => {
    if (wsConnected) {
      const isReconnect = wsEverConnectedRef.current && !wsWasConnectedRef.current;
      wsEverConnectedRef.current = true;
      wsWasConnectedRef.current = true;
      if (isReconnect) {
        void queryClient.invalidateQueries({
          predicate: (query) =>
            Array.isArray(query.queryKey)
            && typeof query.queryKey[0] === "string"
            && query.queryKey[0].startsWith("/api/v1/fl-analysis"),
        });
      }
      return;
    }
    wsWasConnectedRef.current = false;
  }, [queryClient, wsConnected]);

  const jobListError = jobsQuery.error instanceof Error ? jobsQuery.error.message : "";
  useToastFeedback({
    errorMessage: error || jobListError,
    successMessage: success,
    clearError: () => setError(""),
    clearSuccess: () => setSuccess(""),
  });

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
    const pane = anchor.closest<HTMLElement>(".admin-fl-analysis-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    const paginationEl = anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? FL_ANALYSIS_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = paginationEl?.getBoundingClientRect().height ?? FL_ANALYSIS_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - FL_ANALYSIS_TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight - 16 - 4);
    const clampedHeight = Math.max(FL_ANALYSIS_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollHeight);
    };
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollHeight]);

  useEffect(() => {
    const frameId = window.requestAnimationFrame(updateTableScrollHeight);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [updateTableScrollHeight, viewMode, jobs.length]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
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
  }, [updateTableScrollHeight, viewMode, jobs.length]);

  async function createAndStartJob(payload: Record<string, unknown>): Promise<FlAnalysisJobDetail> {
    const createResponse = await fetchWithAuth("/api/v1/fl-analysis/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!createResponse.ok) {
      throw new Error(await readApiError(createResponse));
    }
    const created = (await createResponse.json()) as { job: FlAnalysisJobDetail };

    const startResponse = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${created.job.id}/start`, {
      method: "POST",
    });
    if (!startResponse.ok) {
      throw new Error(await readApiError(startResponse));
    }
    const started = (await startResponse.json()) as { job: FlAnalysisJobDetail };
    return started.job;
  }

  function buildCreateJobPayload(values: CreateJobFormValues): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      line_id: values.line_id,
      job_name: values.job_name.trim() || null,
      job_type: values.job_type,
    };
    if (values.job_type === "normal" || values.job_type === "tongtiao") {
      const executionOptions: Record<string, unknown> = {
        current_waveform: values.current_waveform,
        flashover_method: values.flashover_method,
        altitude_correction: values.altitude_correction,
        induced_voltage_formula: values.induced_voltage_formula,
        head_time_min_us: values.head_time_min_us,
        head_time_max_us: values.head_time_max_us,
        head_time_step_us: values.head_time_step_us,
        tail_time_min_us: values.tail_time_min_us,
        tail_time_max_us: values.tail_time_max_us,
        tail_time_step_us: values.tail_time_step_us,
        fanji_naleishuiping_method: values.fanji_naleishuiping_method,
        raoji_naleishuiping_method: values.raoji_naleishuiping_method,
        fanji_tzl_method: values.fanji_tzl_method,
        raoji_tzl_method: values.raoji_tzl_method,
        include_tower_ids: values.include_tower_ids,
      };
      // 普通/同跳计算：勾选的杆塔列表（空=全部杆塔）
      const selectedTowers = values.selected_tower_ids ?? [];
      if (selectedTowers.length > 0) {
        executionOptions.selected_tower_ids = selectedTowers;
      }
      payload.execution_options_json = executionOptions;
    }
    return payload;
  }

  const handleSearch = () => {
    // 每次点击「查询」都强制触发一次接口请求：
    // searchNonce 作为 queryKey 的一部分自增，保证即便关键词/分页均未变化（旧实现只对
    // 这种情况 refetchQueries，且目标 key 若已被 react-query 缓存会短路不发请求）也会
    // 产生新 key 重新拉取；关键词/分页照常提交并回到第 1 页。
    setKeyword(keywordInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  // 下拉筛选（电压等级/塔形）变化：立即生效——回第 1 页 + 强制请求。
  // 与关键字不同（需点「查询」提交），下拉选择语义明确，即时反馈体验更好。
  const handleVoltageFilterChange = (value: number | null) => {
    setVoltageFilter(value ?? null);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const handleTowerTypeFilterChange = (value: string | null) => {
    setTowerTypeFilter(value ?? null);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const handleStatusFilterChange = (value: string | null) => {
    setStatusFilter(value ?? null);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  // 电压等级选项：从线路列表推导（去重升序），任务只可能属于这些线路
  const voltageOptions = useMemo(() => {
    const levels = new Set<number>();
    for (const item of linesQuery.data?.items ?? []) {
      if (item.voltage_kv != null) {
        levels.add(item.voltage_kv);
      }
    }
    return [...levels].sort((a, b) => a - b).map((v) => ({ value: v, label: `${v} kV` }));
  }, [linesQuery.data?.items]);

  const createJobMutation = useMutation({
    mutationFn: async (values: CreateJobFormValues) => createAndStartJob(buildCreateJobPayload(values)),
    onSuccess: async (job) => {
      setError("");
      await invalidateFlAnalysisQueries();
      setCreateModalOpen(false);
      messageApi.success(`${formatJobType(job.job_type, mitigationMode(job), t)}${t("任务已创建并启动")}`);
      createJobForm.setFieldsValue({ job_name: "" });
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("分析任务创建失败"));
    },
  });

  const deleteJobMutation = useMutation({
    mutationFn: async (job: FlAnalysisJobSummary) => {
      const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${job.id}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return job;
    },
    onSuccess: async (job) => {
      setError("");
      await invalidateFlAnalysisQueries();
      messageApi.success(`${t("已删除防雷分析任务")}：${job.job_name || job.line_name || job.id}`);
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("防雷分析任务删除失败"));
    },
  });

  // 删除前二次确认（对齐雷电流幅值统计页的 modalApi.confirm 交互）
  const handleDeleteJob = (job: FlAnalysisJobSummary) => {
    modalApi.confirm({
      title: t("删除防雷分析任务"),
      content: `${t("确认删除任务")}「${job.job_name || job.line_name || job.id}」${t("吗？删除后不可恢复。")}`,
      okText: t("删除"),
      cancelText: t("取消"),
      okButtonProps: { danger: true },
      onOk: () => deleteJobMutation.mutate(job),
    });
  };

  // 取消运行中/排队中的任务：后端 revoke celery 任务 + 状态置「已取消」+ 清理残留 wine/tpbig 进程
  const cancelJobMutation = useMutation({
    mutationFn: async (job: FlAnalysisJobSummary) => {
      const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${job.id}/cancel`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      const payload = (await response.json()) as { status_written?: boolean };
      return { job, statusWritten: payload.status_written !== false };
    },
    onSuccess: async ({ job, statusWritten }) => {
      setError("");
      await invalidateFlAnalysisQueries();
      const label = job.job_name || job.line_name || job.id;
      if (statusWritten) {
        messageApi.success(`${t("已取消任务")}：${label}`);
      } else {
        // 任务正持有该行锁，状态由 worker 侧清理任务兜底写入（数秒内完成）
        messageApi.warning(`${t("已请求取消任务")}「${label}」，${t("状态更新中，稍后自动刷新")}`);
      }
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("任务取消失败"));
    },
  });

  const handleCancelJob = (job: FlAnalysisJobSummary) => {
    modalApi.confirm({
      title: t("取消任务"),
      content: `${t("确认取消任务")}「${job.job_name || job.line_name || job.id}」${t("吗？正在执行的计算会被终止，已计算出的部分结果会保留。")}`,
      okText: t("确认取消"),
      cancelText: t("再想想"),
      onOk: () => cancelJobMutation.mutate(job),
    });
  };

  // ---- 任务详情动态 Tab（LP-274：点击任务打开详情，可多开）----
  const [detailTabs, setDetailTabs] = useState<{ key: string; job: FlAnalysisJobSummary }[]>([]);

  const openJobDetail = useCallback((job: FlAnalysisJobSummary) => {
    const tabKey = job.id;
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === tabKey)) {
        return previous;
      }
      return [...previous, { key: tabKey, job }];
    });
    setActiveTabKey(tabKey);
  }, []);

  // 2026-10-02：系统消息点击直达——/admin/fl-analysis?job_id=xxx 自动打开该任务详情 Tab
  const searchParams = useSearchParams();
  const jobIdFromUrl = searchParams.get("job_id");
  useEffect(() => {
    if (!jobIdFromUrl || !fetchWithAuth) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${jobIdFromUrl}`);
        if (!response.ok) {
          return;
        }
        const data = (await response.json()) as { job?: FlAnalysisJobSummary } & FlAnalysisJobSummary;
        const job = data.job ?? (data as FlAnalysisJobSummary);
        if (!cancelled && job?.id) {
          openJobDetail(job);
        }
      } catch (error) {
        console.error("Failed to open job detail from URL:", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [jobIdFromUrl, openJobDetail, fetchWithAuth]);

  const handleDetailTabsEdit = useCallback((targetKey: string | ReactMouseEvent | ReactKeyboardEvent, action: "add" | "remove") => {
    if (action !== "remove") {
      return;
    }
    const key = String(targetKey);
    setDetailTabs((previous) => {
      const removedIndex = previous.findIndex((tab) => tab.key === key);
      const next = previous.filter((tab) => tab.key !== key);
      if (activeTabKey === key) {
        const fallback = next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY;
        setActiveTabKey(fallback);
      }
      return next;
    });
  }, [activeTabKey]);

  // 全局智能助手页面上下文：当前查看的防雷计算任务
  const activeJob = useMemo(
    () => detailTabs.find((tab) => tab.key === activeTabKey)?.job ?? null,
    [detailTabs, activeTabKey],
  );
  useAssistantPageContext({
    page_title: "防雷计算",
    summary: activeJob
      ? `正在查看防雷计算任务「${activeJob.job_name || activeJob.id}」（线路：${activeJob.line_name || "-"}，类型：${formatJobType(activeJob.job_type)}，状态：${activeJob.status}）`
      : "防雷计算页面，可创建、查看防雷计算任务及其杆塔结果",
    data: activeJob
      ? {
          job_id: activeJob.id,
          job_name: activeJob.job_name,
          line_name: activeJob.line_name,
          voltage_kv: activeJob.voltage_kv,
          job_type: activeJob.job_type,
          status: activeJob.status,
          total_tower_count: activeJob.total_tower_count,
          result_tower_count: activeJob.result_tower_count,
          fractional_progress: activeJob.fractional_progress,
          current_step_text: activeJob.current_step_text,
          error_message: activeJob.error_message,
        }
      : null,
  });

  // ---- 措施推荐 / 加装避雷器复算 / 报告生成 Modal 状态 ----
  const mitigationForm = Form.useForm<MitigationFormValues>()[0];
  const scenarioForm = Form.useForm<ScenarioFormValues>()[0];
  const reportForm = Form.useForm<ReportFormValues>()[0];
  const [mitigationOpen, setMitigationOpen] = useState(false);
  const [mitigationJob, setMitigationJob] = useState<FlAnalysisJobSummary | null>(null);
  const [mitigationRows, setMitigationRows] = useState<FlAnalysisTowerResultSummary[]>([]);
  const [mitigationTowerIds, setMitigationTowerIds] = useState<string[]>([]);
  const [scenarioOpen, setScenarioOpen] = useState(false);
  const [scenarioJob, setScenarioJob] = useState<FlAnalysisJobSummary | null>(null);
  const [scenarioRows, setScenarioRows] = useState<FlAnalysisTowerResultSummary[]>([]);
  const [scenarioBaseJobs, setScenarioBaseJobs] = useState<FlAnalysisJobSummary[]>([]);
  const [scenarioTowerIds, setScenarioTowerIds] = useState<string[]>([]);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportJob, setReportJob] = useState<FlAnalysisJobSummary | null>(null);
  const [reportRows, setReportRows] = useState<FlAnalysisTowerResultSummary[]>([]);
  const [reportTowerIds, setReportTowerIds] = useState<string[]>([]);

  const openMitigation = useCallback((job: FlAnalysisJobSummary, rows: FlAnalysisTowerResultSummary[]) => {
    setMitigationJob(job);
    setMitigationRows(rows);
    setMitigationTowerIds(rows.map((row) => row.tower_id));
    mitigationForm.setFieldsValue({ job_name: "", non_construction: false });
    setMitigationOpen(true);
  }, [mitigationForm]);

  const openScenario = useCallback((
    job: FlAnalysisJobSummary,
    rows: FlAnalysisTowerResultSummary[],
    baseJobs: FlAnalysisJobSummary[],
  ) => {
    setScenarioJob(job);
    setScenarioRows(rows);
    setScenarioBaseJobs(baseJobs);
    setScenarioTowerIds(rows.map((row) => row.tower_id));
    scenarioForm.setFieldsValue({ job_name: "", base_job_id: undefined });
    setScenarioOpen(true);
  }, [scenarioForm]);

  const openReport = useCallback((job: FlAnalysisJobSummary, rows: FlAnalysisTowerResultSummary[]) => {
    setReportJob(job);
    setReportRows(rows);
    setReportTowerIds(rows.map((row) => row.tower_id));
    reportForm.setFieldsValue({ job_name: "" });
    setReportOpen(true);
  }, [reportForm]);

  // ---- 措施推荐任务创建 ----
  const createMitigationMutation = useMutation({
    mutationFn: async (values: MitigationFormValues) => {
      const payload: Record<string, unknown> = {
        line_id: mitigationJob?.line_id,
        job_name: values.job_name.trim() || null,
        job_type: "mitigation",
        execution_options_json: {
          source_job_id: mitigationJob?.id,
          source_run_id: mitigationJob?.latest_run_id,
          selected_tower_ids: mitigationTowerIds,
          non_construction: values.non_construction,
        },
      };
      const response = await fetchWithAuth("/api/v1/fl-analysis/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as { job: FlAnalysisJobDetail };
    },
    onSuccess: async () => {
      await invalidateFlAnalysisQueries();
      setMitigationOpen(false);
      messageApi.success(t("措施推荐任务已创建"));
    },
    onError: (candidate) => {
      messageApi.error(candidate instanceof Error ? candidate.message : t("措施推荐任务创建失败"));
    },
  });

  // ---- 加装避雷器复算任务创建 ----
  const createScenarioMutation = useMutation({
    mutationFn: async (values: ScenarioFormValues) => {
      const payload: Record<string, unknown> = {
        line_id: scenarioJob?.line_id,
        job_name: values.job_name.trim() || null,
        job_type: "scenario",
        execution_options_json: {
          source_job_id: scenarioJob?.id,
          source_run_id: scenarioJob?.latest_run_id,
          base_job_id: values.base_job_id,
          selected_tower_ids: scenarioTowerIds,
        },
      };
      const response = await fetchWithAuth("/api/v1/fl-analysis/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as { job: FlAnalysisJobDetail };
    },
    onSuccess: async () => {
      await invalidateFlAnalysisQueries();
      setScenarioOpen(false);
      messageApi.success(t("加装避雷器复算任务已创建"));
    },
    onError: (candidate) => {
      messageApi.error(candidate instanceof Error ? candidate.message : t("加装避雷器复算任务创建失败"));
    },
  });

  // ---- 报告生成任务创建 ----
  const createReportMutation = useMutation({
    mutationFn: async (values: ReportFormValues) => {
      const payload: Record<string, unknown> = {
        line_id: reportJob?.line_id,
        job_name: values.job_name.trim() || null,
        job_type: "report",
        execution_options_json: {
          source_job_id: reportJob?.id,
          source_run_id: reportJob?.latest_run_id,
          selected_tower_ids: reportTowerIds,
        },
      };
      const response = await fetchWithAuth("/api/v1/fl-analysis/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as { job: FlAnalysisJobDetail };
    },
    onSuccess: async () => {
      await invalidateFlAnalysisQueries();
      setReportOpen(false);
      messageApi.success(t("报告生成任务已创建"));
    },
    onError: (candidate) => {
      messageApi.error(candidate instanceof Error ? candidate.message : t("报告生成任务创建失败"));
    },
  });


  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }

  if (!user) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">{t("请先登录后再查看防雷分析结果。")}</Typography.Text>
          <Button>
            <Link href="/">{t("返回首页")}</Link>
          </Button>
        </Space>
      </Card>
    );
  }

  if (!canRead) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">{t("你没有访问该页面的权限（需要 `line.read` 或 `line.manage`）。")}</Typography.Text>
          <Button>
            <Link href="/">{t("返回首页")}</Link>
          </Button>
        </Space>
      </Card>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleDetailTabsEdit}
        className="modo-page-tabs"
        tabBarExtraContent={
          <Space>
            {canFlCreate && (
              <Button type="primary" onClick={openCreateJobModal}>
                {t("新建任务")}
              </Button>
            )}
          </Space>
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: <>{t("防雷计算")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-fl-analysis-list-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("电压等级")} style={{ marginBottom: 0 }}>
                      <Select
                        value={voltageFilter}
                        allowClear
                        placeholder={t("全部电压")}
                        options={voltageOptions}
                        onChange={handleVoltageFilterChange}
                        style={{ width: 120 }}
                      />
                    </Form.Item>
                    <Form.Item label={t("塔形")} style={{ marginBottom: 0 }}>
                      <Select
                        value={towerTypeFilter}
                        allowClear
                        placeholder={t("全部塔形")}
                        options={FL_TOWER_TYPE_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))}
                        onChange={handleTowerTypeFilterChange}
                        style={{ width: 130 }}
                      />
                    </Form.Item>
                    <Form.Item label={t("状态")} style={{ marginBottom: 0 }}>
                      <Select
                        value={statusFilter}
                        allowClear
                        placeholder={t("全部状态")}
                        options={FL_JOB_STATUS_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))}
                        onChange={handleStatusFilterChange}
                        style={{ width: 120 }}
                      />
                    </Form.Item>
                    <Form.Item label={t("关键字")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        value={keywordInput}
                        allowClear
                        onChange={(event) => setKeywordInput(event.target.value)}
                        placeholder={t("按任务名/线路名/线路编码筛选")}
                        onPressEnter={handleSearch}
                      />
                    </Form.Item>
                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleSearch}
                        className="admin-search-btn" loading={jobsLoading}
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

                 {jobs.length === 0 && !jobsLoading ? (
                  <Empty description={t("暂无防雷分析任务")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                ) : viewMode === "card" ? (
                  <>
                    <div className="admin-fl-analysis-card-region">
                      <div className="admin-power-lines-card-scroll">
                        <JobCardList jobs={jobs} onDeleteJob={handleDeleteJob} onCancelJob={handleCancelJob} canReadLogs={canReadLogs} onOpenLog={openLogViewer} onOpenDetail={openJobDetail} />
                      </div>
                      {jobsLoading && (
                        // 遮罩锚定「卡片区可视范围」而不是卡片内容总高度，滚动/卡片变多时 spinner 不漂移
                        <div className="admin-fl-analysis-card-loading" aria-busy="true">
                          <Spin />
                        </div>
                      )}
                    </div>
                    <div className="admin-power-lines-pagination">
                      <ModoPagination
                        current={pagination.current}
                        pageSize={pagination.pageSize}
                        total={total}
                        onChange={(page, pageSize) => {
                          setPagination({ current: page, pageSize });
                        }}
                        showSizeChanger
                        showTotal={(total) => `${t("共")} ${total} ${t("条")}`}
                      />
                    </div>
                  </>
                ) : (
                  <div
                    ref={tableScrollAnchorRef}
                    className="admin-fl-analysis-table-view"
                    style={{ "--admin-fl-analysis-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                  >
                    <JobTable
                      jobs={jobs}
                      loading={jobsLoading}
                      total={total}
                      pagination={pagination}
                      onPaginationChange={(next) => setPagination(next)}
                      scrollY={tableScrollY}
                      onDeleteJob={handleDeleteJob}
                      onCancelJob={handleCancelJob}
                      canReadLogs={canReadLogs}
                      onOpenLog={openLogViewer}
                      onOpenDetail={openJobDetail}
                    />
                  </div>
                )}
              </div>
            ),
          },
          ...detailTabs.map((tab) => ({
            key: tab.key,
            label: (
              <>{tab.job.job_name || tab.job.line_name || tab.job.line_code || t("任务详情")}</>
            ),
            closable: true,
            children: (
              <JobDetailTabView
                job={tab.job}
                jobs={jobs}
                canManage={canManage}
                canReadLogs={canReadLogs}
                onOpenMitigation={openMitigation}
                onOpenScenario={openScenario}
                onOpenReport={openReport}
                onOpenLog={openLogViewer}
              />
            ),
          })),
        ]}
      />

      <Modal
        title={t("新建防雷任务")}
        open={createModalOpen}
        width={880}
        footer={null}
        onCancel={() => {
          if (createJobMutation.isPending) {
            return;
          }
          setCreateModalOpen(false);
        }}
        destroyOnHidden={false}
      >
        <CreateJobForm
          form={createJobForm}
          open={createModalOpen}
          openEpoch={createModalEpoch}
          submitting={createJobMutation.isPending}
          onCancel={() => {
            if (createJobMutation.isPending) {
              return;
            }
            setCreateModalOpen(false);
          }}
          lines={linesQuery.data?.items ?? []}
          linesLoading={linesQuery.isLoading}
          selectedLine={selectedLine}
          selectedJobType={selectedCreateJobType}
          onSubmit={(values) => {
            createJobMutation.mutate(values);
          }}
        />
      </Modal>

      <TaskLogViewerDrawer
        taskId={logModalTaskId}
        title={logModalTitle}
        open={logModalOpen}
        onClose={() => setLogModalOpen(false)}
      />

      <MitigationModal
        open={mitigationOpen}
        selectedJob={mitigationJob}
        rows={mitigationRows}
        selectedTowerIds={mitigationTowerIds}
        form={mitigationForm}
        submitting={createMitigationMutation.isPending}
        onSelectedTowerIdsChange={setMitigationTowerIds}
        onSubmit={(values) => {
          createMitigationMutation.mutate(values);
        }}
        onCancel={() => setMitigationOpen(false)}
      />

      <ScenarioModal
        open={scenarioOpen}
        selectedJob={scenarioJob}
        rows={scenarioRows}
        baseJobs={scenarioBaseJobs}
        selectedTowerIds={scenarioTowerIds}
        form={scenarioForm}
        submitting={createScenarioMutation.isPending}
        onSelectedTowerIdsChange={setScenarioTowerIds}
        onSubmit={(values) => {
          createScenarioMutation.mutate(values);
        }}
        onCancel={() => setScenarioOpen(false)}
      />

      <ReportModal
        open={reportOpen}
        selectedJob={reportJob}
        rows={reportRows}
        selectedTowerIds={reportTowerIds}
        form={reportForm}
        submitting={createReportMutation.isPending}
        onSelectedTowerIdsChange={setReportTowerIds}
        onSubmit={(values) => {
          createReportMutation.mutate(values);
        }}
        onCancel={() => setReportOpen(false)}
      />
    </div>
  );
}
