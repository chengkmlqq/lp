"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

// 防雷改造（合并页，2026-09-27）：
// 由 4 个页面（任务列表 / 高杆塔成因分析 / 改造措施推荐 / 措施推荐(非建线)）合并而来，
// 外层 2 个 Tab：①任务列表 ②成因分析与措施推荐（内部用「任务类型」Segmented 切换）。
// 后端逻辑对齐 C# MyCanShu_2/MyCanShu_3 状态机（普通计算/同跳任务作前驱）。

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { vmOptIcon } from "@/components/view-mode-option";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Empty,
  Form,
  Input,
  message,
  Modal,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Timeline,
  Tooltip,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { useQuery, useQueryClient } from "@tanstack/react-query";


import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { Card } from "@/components/ui-antd";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import type {
  FlAnalysisJobDetail,
  FlAnalysisJobListResponse,
  FlAnalysisJobSummary,
  FlAnalysisTowerResultSummary,
} from "@/types/auth";
import { readApiError } from "@/lib/api";
import { patchFlJobProgressInListCaches } from "@/components/fl-analysis/job-progress-patch";
import { formatDateTime, formatJobStatus, formatRiskLevel, riskColor, runningProgressPercent, statusColor } from "@/components/fl-analysis/types";
import { AdminStatusIndicator } from "@/components/admin-status-indicator";
import { toneFromTagColor } from "@/lib/admin-status-tone";
import { RetrofitCreateModal } from "@/components/fl-analysis/retrofit-create-modal";

const TABLE_MIN_SCROLL_Y = 180;
const TABLE_HEADER_HEIGHT = 56;
const TABLE_PAGINATION_HEIGHT = 64;
const TABLE_BOTTOM_GAP = 8;

// ⚠️ 2026-09-30 页面重构(参考 fl-analysis 页):只保留「防雷改造」任务列表单 Tab，
// 「改造」入口改为 tabBarExtraContent 按钮 → 弹窗(选前置计算任务+勾选高风险塔+提交)。
// 成因分析已并入「防雷计算」详情（result-table「原因分析」列）。
const LIST_TAB_KEY = "jobs";

type DetailTabItem = {
  key: string;
  label: React.ReactNode;
  closable: boolean;
  children: React.ReactNode;
};

type RetrofitTaskItem = FlAnalysisJobSummary & {
  retrofit_type?: string | null;
};

export default function AdminLightningRetrofitPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const [messageApi, contextHolder] = message.useMessage();
  const queryClient = useQueryClient();

  const canRead = hasPermission("line.read") || hasPermission("line.manage");
  const canManage = hasPermission("line.manage") || hasPermission("tower.manage");

  // ── Tab / 任务类型 ──────────────────────────────────────────────
  // 动态选项卡：固定「防雷改造任务」列表，点任务「查看详情」在当前页 append 动态详情 tab（不跳转页面），可关闭
  const [detailTabs, setDetailTabs] = useState<DetailTabItem[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  // 详情 Tab 对应的业务记录（供全局智能助手读取当前查看的数据）
  const [detailRecordMap, setDetailRecordMap] = useState<Record<string, FlAnalysisJobSummary>>({});

  // ── 任务列表（Tab1）────────────────────────────────────────────
  const [keywordInput, setKeywordInput] = useState("");
  const [keyword, setKeyword] = useState("");
  const [searchNonce, setSearchNonce] = useState(0);
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const [tableScrollY, setTableScrollY] = useState(TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);

  // ── 改造弹窗（2026-09-30：仿 fl-analysis「新建任务」入口）──────
  const [retrofitOpen, setRetrofitOpen] = useState(false);

  // ── 任务列表查询（Tab1）────────────────────────────────────────
  const jobsListPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    // 2026-09-30：防雷改造页只列改造类任务；防雷计算任务(normal/tongtiao)
    // 只在「改造」弹窗里作为前置任务下拉出现。
    params.set("job_types", "mitigation,scenario,report");
    if (keyword.trim()) {
      params.set("keyword", keyword.trim());
    }
    const query = params.toString();
    return `/api/v1/fl-analysis/jobs${query ? `?${query}` : ""}`;
  }, [keyword, paginationCurrent, paginationPageSize]);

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
    placeholderData: (previousData) => previousData,
  });

  const jobs = useMemo(() => jobsQuery.data?.items ?? [], [jobsQuery.data?.items]);
  const total = jobsQuery.data?.total ?? 0;

  const handleSearch = () => {
    setKeyword(keywordInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const handleDeleteJob = async (job: FlAnalysisJobSummary) => {
    const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${job.id}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      throw new Error(await readApiError(response));
    }
    await jobsQuery.refetch();
    messageApi.success(`${t("已删除防雷改造任务：")}${job.job_name || job.line_name || job.id}`);
  };

  // 查看详情 → 当前页动态追加详情 tab（严格参照线路管理 openDetail，不跳转页面）
  const handleViewDetail = (job: FlAnalysisJobSummary) => {
    const key = job.id;
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === key)) {
        return previous;
      }
      return [
        ...previous,
        {
          key,
          label: <>{t("防雷改造详情")} - {job.job_name || job.line_name || job.line_code || job.id}</>,
          closable: true,
          children: <RetrofitJobDetail jobId={job.id} />,
        },
      ];
    });
    setDetailRecordMap((prev) => ({ ...prev, [key]: job }));
    setActiveTabKey(key);
  };

  const handleTabsEdit = useCallback(
    (targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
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
    },
    [detailTabs, activeTabKey],
  );

  // 全局智能助手页面上下文：当前查看的防雷改造任务
  const activeRecord = detailRecordMap[activeTabKey] ?? null;
  useAssistantPageContext({
    page_title: "防雷改造",
    summary: activeRecord
      ? `正在查看防雷改造任务「${activeRecord.job_name || activeRecord.line_name || activeRecord.id}」（线路：${activeRecord.line_name || "-"}，状态：${activeRecord.status}）`
      : "防雷改造页面，可创建、查看防雷改造任务及其措施与报告",
    data: activeRecord
      ? {
          job_id: activeRecord.id,
          job_name: activeRecord.job_name,
          line_name: activeRecord.line_name,
          voltage_kv: activeRecord.voltage_kv,
          job_type: activeRecord.job_type,
          status: activeRecord.status,
          total_tower_count: activeRecord.total_tower_count,
          result_tower_count: activeRecord.result_tower_count,
          error_message: activeRecord.error_message,
        }
      : null,
  });

  // 从任务列表 ?jobId= 跳转：直接打开该任务详情动态 tab（不跳转）
  useEffect(() => {
    if (!user || !canRead) {
      return;
    }
    const jobIdFromUrl = new URLSearchParams(window.location.search).get("jobId");
    if (!jobIdFromUrl) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${jobIdFromUrl}`);
        if (!response.ok) {
          return;
        }
        const data = (await response.json()) as { job: FlAnalysisJobSummary };
        const targetLineId = data.job?.line_id;
        if (!cancelled && targetLineId) {
          // ?jobId= 直达：打开该任务详情动态 tab（不跳转）；成因分析工作区不再预选线路
          handleViewDetail(data.job);
        }
      } catch {
        // 预选失败不阻断页面
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, canRead, fetchWithAuth]);

  // ⚠️ 2026-09-30：措施推荐任务创建逻辑已整体迁至 RetrofitCreateModal 弹窗组件
  // （选前置计算任务 → 勾选高风险塔 → 创建并启动），本页只保留任务列表 + 详情动态 Tab。
  const invalidateMeasureQueries = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) => Array.isArray(query.queryKey) && query.queryKey[0]?.startsWith?.("/api/v1/fl-analysis/jobs"),
    });
  }, [queryClient]);

  // 2026-11-07 精准更新（对齐防雷计算页）：本 topic 同时承载防雷计算与改造任务的事件。
  // tower_done 每塔推送一次（单任务上百次），旧实现每次都 invalidate 全部
  // /api/v1/fl-analysis/jobs 前缀查询（列表整表重取）；改为就地 patch 目标任务
  // 的进度字段，不重取、不闪 loading。仅 job.* 状态变化（低频）才重取列表。
  useTopicSubscription("admin.fl-analysis", useCallback((event) => {
    const name = typeof event?.name === "string" ? event.name : "";
    if (!name.startsWith("fl_analysis.job.") && name !== "fl_analysis.tower_done") {
      return;
    }
    const payloadJobId = typeof event?.payload?.job_id === "string" ? event.payload.job_id : "";
    if (name === "fl_analysis.tower_done") {
      patchFlJobProgressInListCaches(queryClient, payloadJobId, event.payload ?? {});
      return;
    }
    void invalidateMeasureQueries();
  }, [queryClient, invalidateMeasureQueries]));

  useTopicSubscription("admin.lightning-retrofit", useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (query) => Array.isArray(query.queryKey) && String(query.queryKey[0]).includes("lightning-retrofit"),
    });
  }, [queryClient]));

  // ── 动态表体高度（共用）─────────────────────────────────────────
  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }
    const anchorTop = anchor.getBoundingClientRect().top;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    const paginationEl = anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? TABLE_HEADER_HEIGHT;
    const paginationHeight = paginationEl?.getBoundingClientRect().height ?? TABLE_PAGINATION_HEIGHT;
    const available = window.innerHeight - anchorTop - TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight - 16);
    const clampedHeight = Math.max(TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || viewMode !== "list") {
      return;
    }
    const frameId = window.requestAnimationFrame(updateTableScrollHeight);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [updateTableScrollHeight, jobs.length, viewMode, activeTabKey]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined" || viewMode !== "list") {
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
  }, [updateTableScrollHeight, viewMode, activeTabKey]);

  useToastFeedback({
    errorMessage:
      jobsQuery.error instanceof Error ? jobsQuery.error.message : "",
    successMessage: "",
    clearError: () => {},
    clearSuccess: () => {},
  });

  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }

  if (!user) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">{t("请先登录后再访问防雷改造页面。")}</Typography.Text>
        </Space>
      </Card>
    );
  }

  if (!canRead) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">{t("你没有访问该页面的权限（需要 `line.read` 或 `line.manage`）。")}</Typography.Text>
        </Space>
      </Card>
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
            <Space>
              {canManage ? (
                <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={() => setRetrofitOpen(true)}>
                  {t("改造")}
                </Button>
              ) : null}
            </Space>
          }
          items={[
            {
              key: LIST_TAB_KEY,
              label: <>{t("防雷改造")}</>,
              closable: false,
              children: renderJobsPane(),
            },
            ...detailTabs,
          ]}
        />
      </div>

      {/* 改造弹窗：选前置防雷计算任务 → 勾选高风险杆塔 → 创建并启动措施任务 */}
      <RetrofitCreateModal
        open={retrofitOpen}
        onClose={() => setRetrofitOpen(false)}
        onCreated={() => {
          void invalidateMeasureQueries();
        }}
      />
    </>
  );

  // ── Tab1：任务列表 ──────────────────────────────────────────────
  function renderJobsPane() {
    const columns: ColumnsType<RetrofitTaskItem> = [
      {
        title: t("任务名"),
        dataIndex: "job_name",
        key: "job_name",
        ellipsis: true,
        render: (value, job) => value || job.line_name || job.line_code || "-",
      },
      {
        title: t("线路"),
        key: "line",
        ellipsis: true,
        render: (_value, job) => job.line_name || job.line_code || "-",
      },
      {
        title: t("类型"),
        dataIndex: "job_type",
        key: "job_type",
        width: 150,
        render: (_value, job) => formatJobType(job.job_type, readMitigationMode(job), t),
      },
      {
        title: t("状态"),
        dataIndex: "status",
        key: "status",
        width: 140,
        render: (value, job) => (
          <Space direction="vertical" size={2} style={{ width: "100%" }}>
            <AdminStatusIndicator
              tone={toneFromTagColor(statusColor(value))}
              pulsing={value === "running"}
            >
              {formatJobStatus(value, t)}
            </AdminStatusIndicator>
            {value === "running" ? (
              <Progress
                percent={runningProgressPercent(job)}
                size="small"
                strokeColor="var(--accent-9)"
                trailColor="var(--ant-color-border-secondary)"
              />
            ) : null}
          </Space>
        ),
      },
      {
        title: t("创建时间"),
        dataIndex: "create_date",
        key: "create_date",
        width: 180,
        render: (value) => formatDateTime(value),
      },
      {
        title: t("杆塔数"),
        dataIndex: "total_tower_count",
        key: "total_tower_count",
        width: 100,
        align: "right" as const,
      },
      {
        title: t("结果数"),
        dataIndex: "result_tower_count",
        key: "result_tower_count",
        width: 100,
        align: "right" as const,
      },
      {
        title: t("操作"),
        key: "operation",
        width: 160,
        fixed: "right",
        render: (_value, job) => (
          <ModoActionGroup
            actions={[
              { key: "detail", label: t("详情"), onClick: () => handleViewDetail(job) },
              {
                key: "delete",
                label: t("删除"),
                danger: true,
                disabled: ["queued", "running"].includes(job.status),
                onClick: () => handleDeleteJob(job),
              },
            ]}
          />
        ),
      },
    ];

    return (
      <div className="modo-page-card admin-power-lines-list-pane">
        <div className="admin-filter-bar">
          <Form layout="inline">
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
                className="admin-search-btn" loading={jobsQuery.isFetching}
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

        {jobsQuery.error && (
          <Alert
            type="error"
            showIcon
            message={jobsQuery.error instanceof Error ? jobsQuery.error.message : t("加载失败")}
          />
        )}

        {jobs.length === 0 ? (
          jobsQuery.isFetching ? (
            <div className="flex w-full flex-1 items-center justify-center">
              <Spin />
            </div>
          ) : (
            <Empty description={t("暂无防雷改造任务")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
          )
        ) : viewMode === "list" ? (
          <div
            ref={tableScrollAnchorRef}
            className="admin-power-lines-table-view"
            style={{ "--admin-power-lines-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
          >
            <Table<RetrofitTaskItem>
              rowKey="id"
              columns={columns}
              dataSource={jobs}
              loading={jobsQuery.isFetching}
              tableLayout="fixed"
              pagination={modoTablePagination({
                current: pagination.current,
                pageSize: pagination.pageSize,
                total,
                onChange: (page, pageSize) => {
                  setPagination({ current: page, pageSize });
                },
              })}
              scroll={{ x: 1200, y: tableScrollY }}
              locale={{
                emptyText: (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无防雷改造任务")} />
                ),
              }}
            />
          </div>
        ) : (
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="admin-power-lines-card-scroll">
              <Spin spinning={jobsQuery.isFetching} className="admin-card-view-spin">
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                  {jobs.map((job) => (
                    <Card
                      key={job.id}
                      size="small"
                      hoverable
                      className="admin-power-lines-line-card"
                      onClick={() => handleViewDetail(job)}
                    >
                      <div className="flex flex-col">
                        <div className="admin-power-lines-line-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
                          <Typography.Text
                            strong
                            className="truncate flex-1"
                            title={job.job_name || job.line_name || job.line_code || "-"}
                            ellipsis={{ tooltip: true }}
                          >
                            {job.job_name || job.line_name || job.line_code || "-"}
                          </Typography.Text>
                          <div className="flex flex-shrink-0 items-center gap-2">
                            <Badge status={retrofitJobBadgeStatus(job.status)} />
                            <Typography.Text type="secondary" className="text-xs">{formatJobStatus(job.status, t)}</Typography.Text>
                          </div>
                        </div>
                        <div className="flex flex-col gap-2 px-4 py-3">
                          <div className="flex items-center gap-2">
                            <LpToolIcon name="power-lines" size={14} className="text-gray-500" />
                            <Typography.Text
                              type="secondary"
                              className="text-xs truncate"
                              title={`${t("线路：")}${job.line_name || job.line_code || "-"}`}
                              ellipsis={{ tooltip: true }}
                            >
                              {t("线路：")}{job.line_name || job.line_code || "-"}
                            </Typography.Text>
                          </div>
                          <div className="flex items-center gap-2">
                            <LpToolIcon name="lightning-retrofit" size={14} className="text-gray-500" />
                            <Typography.Text type="secondary" className="text-xs">{t("类型：")}</Typography.Text>
                            <Tag color={readMitigationMode(job) ? "orange" : "blue"} className="text-xs">
                              {formatJobType(job.job_type, readMitigationMode(job), t)}
                            </Tag>
                          </div>
                          <div className="flex items-center gap-2">
                            <LpToolIcon name="task-schedule" size={14} className="text-gray-500" />
                            <Typography.Text type="secondary" className="text-xs">
                              {t("创建：")}{formatDateTime(job.create_date)}
                            </Typography.Text>
                          </div>
                          {job.status === "running" ? (
                            <div className="flex items-center gap-2">
                              <Progress
                                percent={runningProgressPercent(job)}
                                size="small"
                                style={{ flex: 1 }}
                                strokeColor="var(--accent-9)"
                                trailColor="var(--ant-color-border-secondary)"
                              />
                            </div>
                          ) : null}
                        </div>
                        <div className="admin-power-lines-line-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
                          <div />
                          <Space size="small" className="shrink-0">
                            <Tooltip title={t("查看详情")}>
                              <Button
                                type="text"
                                size="small"
                                icon={<LpToolIcon name="eye" size={14} />}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  handleViewDetail(job);
                                }}
                              />
                            </Tooltip>
                            <Tooltip title={t("删除")}>
                              <Button
                                type="text"
                                size="small"
                                danger
                                disabled={["queued", "running"].includes(job.status)}
                                icon={<LpToolIcon name="delete" size={14} />}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  handleDeleteJob(job);
                                }}
                              />
                            </Tooltip>
                          </Space>
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              </Spin>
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
                showTotal={(totalCount) => `${t("共")} ${totalCount} ${t("条")}`}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

}

// ── helpers ──────────────────────────────────────────────────────
function formatJobType(jobType: string, nonConstruction = false, t: (s: string) => string = (s) => s): string {
  if (jobType === "risk") return t("风险评估");
  if (jobType === "mitigation") return nonConstruction ? t("措施推荐(非建线)") : t("措施推荐");
  if (jobType === "normal") return t("普通计算");
  if (jobType === "tongtiao") return t("同跳计算");
  if (jobType === "report") return t("报告");
  if (jobType === "scenario") return t("加装避雷器复算");
  return jobType || "-";
}

function readMitigationMode(job: FlAnalysisJobSummary | FlAnalysisJobDetail | null): boolean {
  if (!job) return false;
  const options = job.execution_options_json as Record<string, unknown> | undefined;
  return Boolean(options?.non_construction);
}

function retrofitJobBadgeStatus(
  value: string | null | undefined,
): "success" | "processing" | "error" | "default" | "warning" {
  if (value === "success") return "success";
  if (value === "failed" || value === "blocked") return "error";
  if (value === "running" || value === "queued") return "processing";
  return "default";
}

// ⚠️ 2026-09-30：isHighRisk 判定逻辑已迁入 RetrofitCreateModal（弹窗默认勾选高风险塔）

// ── 动态详情 Tab 内容：防雷改造任务详情（信息 + 塔结果）────────────
function RetrofitJobDetail({ jobId }: { jobId: string }) {
  const { t } = useI18n();
  const { user, fetchWithAuth, hasPermission } = useAuth();
  const canRead = hasPermission("line.read") || hasPermission("line.manage");
  const [rows, setRows] = useState<FlAnalysisTowerResultSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });

  // 过滤栏：输入态与「已生效」态分离，只有点「查询」/回车才把输入值带入请求（与线路管理详情页一致）。
  const [keywordInput, setKeywordInput] = useState("");
  const [currentRiskInput, setCurrentRiskInput] = useState<string | undefined>(undefined);
  const [expectedRiskInput, setExpectedRiskInput] = useState<string | undefined>(undefined);
  const [conclusionInput, setConclusionInput] = useState<string | undefined>(undefined);
  const [mitigationInput, setMitigationInput] = useState("");
  const [appliedFilters, setAppliedFilters] = useState({
    keyword: "",
    currentRiskLevel: "",
    expectedRiskLevel: "",
    conclusion: "",
    mitigationKeyword: "",
  });
  // 每次点「查询」自增并进入请求参数（后端忽略该参数），保证输入/条件未变时也能强制重取。
  const [searchNonce, setSearchNonce] = useState(0);
  const [exporting, setExporting] = useState(false);

  // 优化过程弹窗：展示状态机逐轮计算过程（2026-09-30）
  const [processRow, setProcessRow] = useState<FlAnalysisTowerResultSummary | null>(null);

  const buildResultParams = useCallback((includePaging: boolean) => {
    const params = new URLSearchParams();
    if (includePaging) {
      params.set("limit", String(pagination.pageSize));
      params.set("offset", String((pagination.current - 1) * pagination.pageSize));
    }
    if (appliedFilters.keyword) params.set("keyword", appliedFilters.keyword);
    if (appliedFilters.currentRiskLevel) params.set("current_risk_level", appliedFilters.currentRiskLevel);
    if (appliedFilters.expectedRiskLevel) params.set("expected_risk_level", appliedFilters.expectedRiskLevel);
    if (appliedFilters.conclusion) params.set("conclusion", appliedFilters.conclusion);
    if (appliedFilters.mitigationKeyword) params.set("mitigation_keyword", appliedFilters.mitigationKeyword);
    // 缓存穿透：条件未变时点「查询」也能强制走一次接口
    params.set("_search", String(searchNonce));
    return params;
  }, [appliedFilters, pagination.current, pagination.pageSize, searchNonce]);

  const loadResults = useCallback(async () => {
    setLoading(true);
    try {
      const params = buildResultParams(true);
      const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${jobId}/results?${params.toString()}`);
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as { items: FlAnalysisTowerResultSummary[]; total: number };
      setRows(data.items ?? []);
      setTotal(data.total ?? 0);
    } finally {
      setLoading(false);
    }
  }, [fetchWithAuth, jobId, buildResultParams]);

  const handleSearch = () => {
    setAppliedFilters({
      keyword: keywordInput.trim(),
      currentRiskLevel: currentRiskInput ?? "",
      expectedRiskLevel: expectedRiskInput ?? "",
      conclusion: conclusionInput ?? "",
      mitigationKeyword: mitigationInput.trim(),
    });
    setPagination((previous) => ({ ...previous, current: 1 }));
    setSearchNonce((value) => value + 1);
  };

  const handleReset = () => {
    setKeywordInput("");
    setCurrentRiskInput(undefined);
    setExpectedRiskInput(undefined);
    setConclusionInput(undefined);
    setMitigationInput("");
    setAppliedFilters({
      keyword: "",
      currentRiskLevel: "",
      expectedRiskLevel: "",
      conclusion: "",
      mitigationKeyword: "",
    });
    setPagination((previous) => ({ ...previous, current: 1 }));
    setSearchNonce((value) => value + 1);
  };

  useEffect(() => {
    if (!user || !canRead) {
      return;
    }
    void loadResults();
  }, [user, canRead, loadResults]);

  // 2026-11-07 精准更新：每个详情 Tab 实例都会挂一个本 topic 订阅，旧实现任何任务
  // 的任何事件（含其他任务的 tower_done，每塔一次）都触发本 Tab 重取 results；
  // N 个 Tab = N 次无差别请求。改为只响应目标任务自身的事件：
  // - tower_done（每塔一次）→ 逐塔算完即入库，刷新本任务结果表；
  // - job.* 状态变化（如进入终态）→ 结果表可能有补充，一并刷新。
  // 2026-11-10：详情头部任务信息条已去掉，不再需要拉取任务本身。
  useTopicSubscription("admin.fl-analysis", useCallback((event) => {
    const name = typeof event?.name === "string" ? event.name : "";
    if (!name.startsWith("fl_analysis.job.") && name !== "fl_analysis.tower_done") {
      return;
    }
    const payloadJobId = typeof event?.payload?.job_id === "string" ? event.payload.job_id : "";
    if (payloadJobId !== jobId) {
      return;
    }
    void loadResults();
  }, [jobId, loadResults]));

  const handleExport = async () => {
    if (total === 0 || exporting) return;
    setExporting(true);
    try {
      // 不传 limit/offset：后端返回当前过滤条件下的全部命中结果（不限当前页）。
      const params = buildResultParams(false);
      const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${jobId}/results?${params.toString()}`);
      if (!response.ok) return;
      const data = (await response.json()) as { items: FlAnalysisTowerResultSummary[] };
      const exportRows = data.items ?? [];
      const headers = `${t("塔号")},${t("当前风险")},${t("预期风险")},${t("预期得分")},${t("措施建议")},${t("结论")}\n`;
      const lines = exportRows
        .map((row) => {
          const result = row.result_json ?? {};
          const current = formatRiskLevel(String(result.current_risk_level ?? row.risk_level ?? "-"), t);
          const expected = formatRiskLevel(String(result.expected_risk_level ?? "-"), t);
          const score = result.expected_score ?? "-";
          const recommendation = result.mitigation_recommendation ?? "-";
          const conclusion = result.recommendation_result ?? result.summary_text ?? "-";
          return `${row.tower_no ?? "-"},${current},${expected},${score},${String(recommendation).replace(/[",\n]/g, " ")},${String(conclusion).replace(/[",\n]/g, " ")}`;
        })
        .join("\n");
      const blob = new Blob([headers + lines], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${t("防雷改造任务")}-${jobId.slice(0, 8)}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const columns: ColumnsType<FlAnalysisTowerResultSummary> = [
    {
      title: t("塔号"),
      dataIndex: "tower_no",
      key: "tower_no",
      width: 120,
      render: (value) => value || "-",
    },
    {
      title: t("当前风险"),
      key: "current_risk",
      width: 120,
      render: (_value, row) => {
        const result = (row.result_json ?? {}) as Record<string, unknown>;
        const current = String(result.current_risk_level ?? row.risk_level ?? "-");
        return <Tag color={riskColor(current)}>{formatRiskLevel(current, t)}</Tag>;
      },
    },
    {
      title: t("预期风险"),
      key: "expected_risk",
      width: 120,
      render: (_value, row) => {
        const result = (row.result_json ?? {}) as Record<string, unknown>;
        const expected = String(result.expected_risk_level ?? "-");
        return <Tag color={riskColor(expected)}>{formatRiskLevel(expected, t)}</Tag>;
      },
    },
    {
      title: t("预期得分"),
      key: "expected_score",
      width: 100,
      align: "right" as const,
      render: (_value, row) => {
        const result = (row.result_json ?? {}) as Record<string, unknown>;
        return String(result.expected_score ?? "-");
      },
    },
    {
      title: t("措施建议"),
      key: "recommendation",
      ellipsis: true,
      render: (_value, row) => {
        const recommendation = (row.result_json ?? {}).mitigation_recommendation;
        return typeof recommendation === "string" ? recommendation : "-";
      },
    },
    {
      title: t("结论"),
      key: "conclusion",
      width: 180,
      render: (_value, row) => {
        const conclusion = (row.result_json ?? {}).recommendation_result;
        if (typeof conclusion === "string") {
          return <Tag color={conclusion.includes("避雷器") ? "orange" : "green"}>{t(conclusion)}</Tag>;
        }
        return "-";
      },
    },
    {
      title: t("优化过程"),
      key: "process",
      width: 100,
      render: (_value, row) => {
        const steps = (row.result_json ?? {}).mitigation_process;
        if (!Array.isArray(steps) || steps.length === 0) {
          return <Typography.Text type="secondary">-</Typography.Text>;
        }
        return (
          <Button
            type="link"
            size="small"
            style={{ padding: 0 }}
            onClick={() => setProcessRow(row)}
          >
            {t("查看过程")}
          </Button>
        );
      },
    },
  ];

  return (
    <div className="modo-page-card admin-power-lines-list-pane">
      <div className="admin-filter-bar">
        <Form layout="inline" className="admin-retrofit-filter-form flex flex-wrap items-center gap-2">
          <Form.Item label={t("关键词")} style={{ marginBottom: 0 }}>
            <Input
              value={keywordInput}
              allowClear
              style={{ width: 180 }}
              onChange={(event) => setKeywordInput(event.target.value)}
              placeholder={t("按塔号/模型筛选")}
              onPressEnter={handleSearch}
            />
          </Form.Item>
          <Form.Item label={t("当前风险")} style={{ marginBottom: 0 }}>
            <Select<string>
              value={currentRiskInput}
              allowClear
              placeholder={t("全部")}
              style={{ width: 108 }}
              options={[
                { value: "high", label: t("高风险") },
                { value: "medium", label: t("中风险") },
                { value: "low", label: t("低风险") },
              ]}
              onChange={(value) => setCurrentRiskInput(value ?? undefined)}
            />
          </Form.Item>
          <Form.Item label={t("预期风险")} style={{ marginBottom: 0 }}>
            <Select<string>
              value={expectedRiskInput}
              allowClear
              placeholder={t("全部")}
              style={{ width: 108 }}
              options={[
                { value: "high", label: t("高风险") },
                { value: "medium", label: t("中风险") },
                { value: "low", label: t("低风险") },
              ]}
              onChange={(value) => setExpectedRiskInput(value ?? undefined)}
            />
          </Form.Item>
          <Form.Item label={t("结论")} style={{ marginBottom: 0 }}>
            <Select<string>
              value={conclusionInput}
              allowClear
              placeholder={t("全部")}
              style={{ width: 148 }}
              options={[
                { value: "arrester", label: t("需加装避雷器") },
                { value: "other", label: t("其它") },
              ]}
              onChange={(value) => setConclusionInput(value ?? undefined)}
            />
          </Form.Item>
          <Form.Item label={t("措施建议关键词")} style={{ marginBottom: 0 }}>
            <Input
              value={mitigationInput}
              allowClear
              style={{ width: 180 }}
              onChange={(event) => setMitigationInput(event.target.value)}
              placeholder={t("按措施建议筛选")}
              onPressEnter={handleSearch}
            />
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <Button
              htmlType="button"
              icon={<LpToolIcon name="search" size={14} />}
              onClick={handleSearch}
              className="admin-search-btn"
            >
              {t("查询")}
            </Button>
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <Button htmlType="button" onClick={handleReset}>
              {t("重置")}
            </Button>
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <Button onClick={() => void handleExport()} loading={exporting} disabled={total === 0}>
              {t("导出结果")}
            </Button>
          </Form.Item>
        </Form>
      </div>
      <div
        className="admin-power-lines-table-view"
        style={{ "--admin-power-lines-table-body-min-height": "240px" } as CSSProperties}
      >
        <Table<FlAnalysisTowerResultSummary>
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          tableLayout="fixed"
          pagination={modoTablePagination({
            current: pagination.current,
            pageSize: pagination.pageSize,
            total,
            onChange: (page, pageSize) => {
              setPagination({ current: page, pageSize });
            },
          })}
          scroll={{ x: 1000, y: 240 }}
          locale={{
            emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无杆塔结果")} />,
          }}
        />
      </div>

      {/* 优化过程弹窗：状态机逐轮计算过程（2026-09-30） */}
      <Modal
        title={processRow ? `${t("优化过程")} - ${processRow.tower_no || processRow.tower_id}` : t("优化过程")}
        open={processRow !== null}
        onCancel={() => setProcessRow(null)}
        footer={<Button onClick={() => setProcessRow(null)}>{t("关闭")}</Button>}
        width={760}
      >
        {processRow ? (
          <ProcessTimeline row={processRow} />
        ) : null}
      </Modal>
    </div>
  );
}

/** 措施推荐状态机逐轮过程时间线（后端 result_json.mitigation_process） */
function ProcessTimeline({ row }: { row: FlAnalysisTowerResultSummary }) {
  const { t } = useI18n();
  const result = (row.result_json ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(result.mitigation_process) ? result.mitigation_process : [];
  if (steps.length === 0) {
    return (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={t("该杆塔无逐轮过程记录（历史任务未保存，重新生成任务后即可查看）。")}
      />
    );
  }
  const lastStep = steps[steps.length - 1] as Record<string, unknown>;
  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message={`${t("共")} ${steps.length} ${t("轮调参")}`}
        description={`${t("从「从轻到重试改参数，每轮用 ATP 重算验证」到")}${(lastStep.decision as string) || t("完成")}；${t("最终风险")}：${
          formatRiskLevel(typeof result.expected_risk_level === "string" ? result.expected_risk_level : null, t)
        }`}
      />
      <Timeline
        items={(steps as Record<string, unknown>[]).map((step) => {
          const changes = Array.isArray(step.changes) ? (step.changes as Record<string, unknown>[]) : [];
          const recomputed = step.recomputed as Record<string, unknown> | null | undefined;
          const decision = typeof step.decision === "string" && step.decision ? String(step.decision) : t("继续下一轮加重措施");
          const grades = (step.grades as Record<string, unknown>) || {};
          const riskLevel = typeof recomputed?.risk_level === "string" ? String(recomputed.risk_level) : null;
          return {
            color: riskLevel ? riskColor(riskLevel) : "blue",
            children: (
              <Space direction="vertical" size={4} style={{ width: "100%" }}>
                <Space wrap>
                  <Typography.Text strong>{t("第")} {String(step.step)} {t("轮")}</Typography.Text>
                  <Tag color="blue">{String(step.state ?? "-")}</Tag>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {t("分级")}：{t("绝缘")}{String(grades.insulator ?? "-")} / {t("接地")}{String(grades.ground ?? "-")} / {t("保护角")}{String(grades.protection ?? "-")}
                  </Typography.Text>
                </Space>
                {changes.length > 0 ? (
                  <Typography.Text>
                    {t("改动：")}
                    {changes.map((c, i) => (
                      <Tag key={i} color="purple" style={{ marginLeft: 4 }}>
                        {String(c.label ?? "")} {String(c.old ?? "")} → {String(c.new ?? "")} {String(c.unit ?? "")}
                      </Tag>
                    ))}
                  </Typography.Text>
                ) : (
                  <Typography.Text type="secondary">{t("本轮无参数改动")}</Typography.Text>
                )}
                {recomputed ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {t("ATP 重算：风险等级")}
                    {riskLevel ? (
                      <Tag color={riskColor(riskLevel)} style={{ marginLeft: 4 }}>{formatRiskLevel(riskLevel, t)}</Tag>
                    ) : (
                      <Tag style={{ marginLeft: 4 }}>-</Tag>
                    )}
                    {typeof recomputed.counterstrike_trip_rate === "number" ? `${t("，反击跳闸率 ")}${Number(recomputed.counterstrike_trip_rate).toFixed(4)}` : ""}
                    {typeof recomputed.shielding_trip_rate === "number" ? `${t("，绕击跳闸率 ")}${Number(recomputed.shielding_trip_rate).toFixed(4)}` : ""}
                  </Typography.Text>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>{t("本轮未重算（直接进入终态判定）")}</Typography.Text>
                )}
                <Typography.Text style={{ fontSize: 12, color: decision.includes("补装避雷器") ? "#cf1322" : "#1677ff" }}>
                  ▸ {decision}
                </Typography.Text>
              </Space>
            ),
          };
        })}
      />
    </Space>
  );
}
