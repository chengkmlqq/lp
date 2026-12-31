"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

/**
 * 防雷测试集管理（测试集页「防雷测试」Tab）。
 *
 * 集合按类别（fl_calc 防雷计算 / retrofit 防雷改造）组织用例；本组件提供
 * 集合列表（新建/编辑/删除/停用）与动态选项卡详情入口（用例管理 + 批量执行 + 历史）。
 * 布局对齐线路管理页：ModoTabs 列表页 + 筛选栏 + 卡片/列表双视图 + 外置底部分页。
 * 数据源：GET/POST/PATCH/DELETE /api/v1/fl-test-sets 系列接口。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { vmOptIcon } from "@/components/view-mode-option";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Empty,
  Form,
  Input,
  Modal,
  Radio,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ClockCircleOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
  SettingOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "@/lib/i18n";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { fetchWithAuth, readApiError } from "@/lib/api";
import type {
  FlTestBatchRunItem,
  FlTestBatchRunResponse,
  FlTestSetCategory,
  FlTestSetListResponse,
  FlTestSetSummary,
} from "@/types/fl-test-set";
import { formatDateTime } from "@/lib/datetime";
import { FlTestSetDetailPanel } from "@/components/fl-test-sets/fl-test-set-detail-drawer";
import { FlTestRunPanel } from "@/components/fl-test-sets/fl-test-run-drawer";

const LIST_TAB_KEY = "list";
const ACTIVE_RUN_TIP = "该测试集已有执行中的任务，请等待完成后再发起";
const isActiveRun = (status: string | null | undefined) => status === "pending" || status === "running";

type DetailTabDescriptor =
  | { key: string; label: string; kind: "set"; testSet: FlTestSetSummary }
  | { key: string; label: string; kind: "run"; runId: string };
const TABLE_MIN_SCROLL_Y = 180;
const TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const TABLE_BOTTOM_GAP = 8;

// 首载/筛选查询期间的列表骨架，保持列表形状，避免只转圈导致页面闪跳。
function FlTestSetListSkeleton({ viewMode }: { viewMode: "card" | "list" }) {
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

export function FlTestSetTab() {
  const { t } = useI18n();
  const { user, hasPermission } = useAuth();
  const { modal: modalApi } = App.useApp();
  const queryClient = useQueryClient();
  const [categoryFilter, setCategoryFilter] = useState<"all" | FlTestSetCategory>("all");
  const [keywordDraft, setKeywordDraft] = useState("");
  const [keyword, setKeyword] = useState("");
  // 每次点击「查询」自增并作为 queryKey 一部分强制触发接口（连点由按钮 loading 防堆叠）
  const [searchNonce, setSearchNonce] = useState(0);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  const [editingSet, setEditingSet] = useState<FlTestSetSummary | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  // 动态选项卡：固定「测试集列表」+ 可关闭的测试集详情 / 执行详情 Tab
  const [tabsState, setTabsState] = useState<{ activeKey: string; tabs: DetailTabDescriptor[] }>({
    activeKey: LIST_TAB_KEY,
    tabs: [],
  });
  // 跨测试集批量执行：列表页多选 + 结果摘要 + run 详情入口
  const [selectedSetIds, setSelectedSetIds] = useState<string[]>([]);
  const [batchResult, setBatchResult] = useState<FlTestBatchRunResponse | null>(null);
  const [form] = Form.useForm();
  const [tableScrollY, setTableScrollY] = useState(TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);

  const canRead =
    hasPermission("line.read") || hasPermission("line.manage") || hasPermission("atp.read") || hasPermission("atp.run") || hasPermission("atp.manage");
  const canManage = hasPermission("fl.create") || hasPermission("line.manage") || hasPermission("atp.manage");
  const canDelete = hasPermission("fl.delete") || hasPermission("line.manage") || hasPermission("atp.manage");
  const canRun = hasPermission("fl.start") || hasPermission("fl.create") || hasPermission("line.manage") || hasPermission("atp.manage");

  const openSetTab = useCallback((testSet: FlTestSetSummary) => {
    const key = `set:${testSet.id}`;
    const label = `${t("测试集")} - ${testSet.name}`;
    setTabsState((prev) => ({
      activeKey: key,
      tabs: prev.tabs.some((tab) => tab.key === key)
        ? prev.tabs.map((tab) => (tab.key === key ? { ...tab, label } : tab))
        : [...prev.tabs, { key, label, kind: "set", testSet }],
    }));
  }, [t]);

  const openRunTab = useCallback((runId: string, context?: string) => {
    const key = `run:${runId}`;
    const label = `${t("执行详情")} - ${context ? `${context} · ` : ""}${runId.slice(0, 8)}`;
    setTabsState((prev) => ({
      activeKey: key,
      tabs: prev.tabs.some((tab) => tab.key === key)
        ? prev.tabs.map((tab) => (tab.key === key ? { ...tab, label } : tab))
        : [...prev.tabs, { key, label, kind: "run", runId }],
    }));
  }, [t]);

  const closeTab = useCallback((key: string) => {
    setTabsState((prev) => {
      const removedIndex = prev.tabs.findIndex((tab) => tab.key === key);
      if (removedIndex < 0) return prev;
      const next = prev.tabs.filter((tab) => tab.key !== key);
      if (prev.activeKey !== key) return { ...prev, tabs: next };
      const fallback = next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY;
      return { activeKey: fallback, tabs: next };
    });
  }, []);

  const handleTabsEdit = useCallback(
    (targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
      if (action === "remove") closeTab(String(targetKey));
    },
    [closeTab],
  );

  // 全局智能助手页面上下文：当前查看的测试集 / 执行详情
  const activeTabDescriptor = tabsState.tabs.find((tab) => tab.key === tabsState.activeKey) ?? null;
  const activeTestSet = activeTabDescriptor?.kind === "set" ? activeTabDescriptor.testSet : null;
  useAssistantPageContext({
    page_title: "测试集管理",
    summary: activeTestSet
      ? `正在查看测试集「${activeTestSet.name}」（分类：${activeTestSet.category}，状态：${activeTestSet.status}，用例数：${activeTestSet.case_count}）`
      : activeTabDescriptor?.kind === "run"
        ? `正在查看测试执行详情（执行 ID：${activeTabDescriptor.runId}）`
        : "测试集管理页面，可管理防雷测试集并批量发起测试任务",
    data: activeTestSet
      ? {
          test_set_id: activeTestSet.id,
          name: activeTestSet.name,
          category: activeTestSet.category,
          status: activeTestSet.status,
          description: activeTestSet.description,
          case_count: activeTestSet.case_count,
          enabled_case_count: activeTestSet.enabled_case_count,
          last_run: activeTestSet.last_run,
        }
      : activeTabDescriptor?.kind === "run"
        ? { run_id: activeTabDescriptor.runId }
        : null,
  });

  // 测试报告导出 HTML 的「日志/详情」链接通过 ?runId= 定位到具体执行，打开执行详情动态 Tab。
  const deepLinkHandledRef = useRef(false);
  useEffect(() => {
    if (deepLinkHandledRef.current || !user || !canRead) return;
    const runId = new URLSearchParams(window.location.search).get("runId");
    if (!runId) return;
    deepLinkHandledRef.current = true;
    // 深链只在首次具备权限时同步激活一次对应动态 Tab，避免语言切换等重渲染再次抢占激活态
    // eslint-disable-next-line react-hooks/set-state-in-effect
    openRunTab(runId);
  }, [user, canRead, openRunTab]);

  const listPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (categoryFilter !== "all") params.set("category", categoryFilter);
    if (keyword.trim()) params.set("keyword", keyword.trim());
    return `/api/v1/fl-test-sets?${params.toString()}`;
  }, [categoryFilter, keyword, paginationCurrent, paginationPageSize]);

  const setsQuery = useQuery({
    queryKey: [listPath, searchNonce],
    enabled: !!user && canRead,
    refetchInterval: (query) => {
      const items = (query.state.data as FlTestSetListResponse | undefined)?.items;
      return items?.some((row) => isActiveRun(row.last_run?.status)) ? 10000 : false;
    },
    queryFn: async () => {
      const response = await fetchWithAuth(listPath);
      if (!response.ok) throw new Error(await readApiError(response));
      return (await response.json()) as FlTestSetListResponse;
    },
    // 分页/筛选变化时保留上一份数据作占位，避免列表闪空
    placeholderData: (previousData) => previousData,
  });

  const listError = setsQuery.error instanceof Error ? setsQuery.error.message : "";

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && query.queryKey[0].startsWith("/api/v1/fl-test-sets"),
    });
  }, [queryClient]);

  const saveMutation = useMutation({
    mutationFn: async (values: { name: string; category: FlTestSetCategory; description?: string; status?: string }) => {
      const url = editingSet ? `/api/v1/fl-test-sets/${editingSet.id}` : "/api/v1/fl-test-sets";
      const response = await fetchWithAuth(url, {
        method: editingSet ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      setCreateOpen(false);
      setEditingSet(null);
      invalidate();
    },
    onError: (error: Error) => modalApi.error({ title: t("保存测试集失败"), content: error.message }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (setId: string) => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/${setId}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: (_data: unknown, setId: string) => {
      invalidate();
      closeTab(`set:${setId}`);
    },
    onError: (error: Error) => modalApi.error({ title: t("删除测试集失败"), content: error.message }),
  });

  const batchRunMutation = useMutation({
    mutationFn: async () => {
      const response = await fetchWithAuth("/api/v1/fl-test-sets/runs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // 列表页不按用例筛选：case_ids 缺省 = 各集全部 enabled 用例
          sets: selectedSetIds.map((setId) => ({ set_id: setId, case_ids: null })),
        }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return (await response.json()) as FlTestBatchRunResponse;
    },
    onSuccess: (result) => {
      setBatchResult(result);
      setSelectedSetIds([]);
      invalidate();
    },
    onError: (error: Error) => modalApi.error({ title: t("批量执行失败"), content: error.message }),
  });

  const toggleSetSelection = (setId: string, checked: boolean) => {
    setSelectedSetIds((prev) =>
      checked ? Array.from(new Set([...prev, setId])) : prev.filter((id) => id !== setId),
    );
  };

  const openCreate = () => {
    setEditingSet(null);
    form.setFieldsValue({ name: "", category: categoryFilter === "all" ? "fl_calc" : categoryFilter, description: "", status: "enabled" });
    setCreateOpen(true);
  };

  const openEdit = (row: FlTestSetSummary) => {
    setEditingSet(row);
    form.setFieldsValue({ name: row.name, category: row.category, description: row.description, status: row.status });
    setCreateOpen(true);
  };

  const confirmDelete = (row: FlTestSetSummary) => {
    modalApi.confirm({
      title: t("删除测试集"),
      content: t("将同时删除其全部用例与执行记录（已创建的计算任务保留）。"),
      okButtonProps: { danger: true, loading: deleteMutation.isPending },
      onOk: () => deleteMutation.mutateAsync(row.id),
    });
  };

  const handleSearch = () => {
    setKeyword(keywordDraft);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };
  const handleResetFilters = () => {
    setKeywordDraft("");
    setKeyword("");
    setCategoryFilter("all");
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  // 表格高度自适应视口（口径与线路管理页一致：由列表面板 padding-box 底边推导）
  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") return;
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) return;
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-fl-test-sets-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    const paginationEl = pane?.querySelector<HTMLElement>(".admin-list-view-pagination")
      ?? anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = paginationEl?.getBoundingClientRect().height ?? TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight + TABLE_BOTTOM_GAP - 20);
    const clampedHeight = Math.max(TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollHeight);
    };
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollHeight]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const frameId = window.requestAnimationFrame(updateTableScrollHeight);
    return () => window.cancelAnimationFrame(frameId);
  }, [updateTableScrollHeight, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") return;
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) return;
    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollHeight);
    });
    resizeObserver.observe(anchor);
    return () => resizeObserver.disconnect();
  }, [updateTableScrollHeight, viewMode]);

  const columns = useMemo<ColumnsType<FlTestSetSummary>>(
    () => [
      {
        title: t("名称"),
        dataIndex: "name",
        ellipsis: { showTitle: true },
        render: (value: string, row) => (
          <Space size={8}>
            <Typography.Text strong>{value}</Typography.Text>
            {row.status === "disabled" ? <Tag>{t("已停用")}</Tag> : null}
          </Space>
        ),
      },
      {
        title: t("类别"),
        dataIndex: "category",
        width: 110,
        render: (value: FlTestSetCategory) =>
          value === "retrofit" ? <Tag color="teal">{t("防雷改造")}</Tag> : <Tag color="blue">{t("防雷计算")}</Tag>,
      },
      {
        title: t("用例数"),
        width: 110,
        render: (_: unknown, row) => (
          <Typography.Text>
            {row.enabled_case_count}/{row.case_count}
          </Typography.Text>
        ),
      },
      {
        title: t("最近执行"),
        width: 200,
        render: (_: unknown, row) =>
          row.last_run ? (
            <Space size={6}>
              <FlTestRunStatusTag status={row.last_run.status} />
              <Typography.Text type="secondary">{formatDateTime(row.last_run.create_date)}</Typography.Text>
            </Space>
          ) : (
            <Typography.Text type="secondary">-</Typography.Text>
          ),
      },
      {
        title: t("描述"),
        dataIndex: "description",
        ellipsis: { showTitle: true },
        render: (value: string) => (
          <Typography.Text type="secondary">{value || "-"}</Typography.Text>
        ),
      },
      {
        title: t("操作"),
        key: "actions",
        width: 200,
        fixed: "right" as const,
        render: (_: unknown, row) => (
          <ModoActionGroup
            actions={[
              {
                key: "cases",
                label: t("用例与执行"),
                icon: <SettingOutlined />,
                onClick: () => openSetTab(row),
              },
              {
                key: "edit",
                label: t("编辑"),
                icon: <LpToolIcon name="edit" size={14} />,
                visible: canManage,
                onClick: () => openEdit(row),
              },
              {
                key: "delete",
                label: t("删除"),
                icon: <LpToolIcon name="delete" size={14} />,
                danger: true,
                visible: canDelete,
                onClick: () => confirmDelete(row),
              },
            ]}
          />
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, canManage, canDelete, openEdit, openSetTab, confirmDelete, deleteMutation],
  );

  if (!user || !canRead) {
    return (
      <Empty description={<Typography.Text type="secondary">{t("当前账号无防雷测试权限。")}</Typography.Text>} />
    );
  }

  const items = setsQuery.data?.items ?? [];
  const total = setsQuery.data?.total ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        className="modo-page-tabs"
        activeKey={tabsState.activeKey}
        onChange={(key) => setTabsState((prev) => ({ ...prev, activeKey: key }))}
        onEdit={handleTabsEdit}
        tabBarExtraContent={
          <Space size={8}>
            {canRun ? (
              <Button
                icon={<PlayCircleOutlined />}
                disabled={selectedSetIds.length === 0 || batchRunMutation.isPending}
                loading={batchRunMutation.isPending}
                title={selectedSetIds.length === 0 ? t("请先勾选要执行的测试集") : undefined}
                onClick={() => batchRunMutation.mutate()}
              >
                {t("批量执行")}{selectedSetIds.length ? ` (${selectedSetIds.length})` : ""}
              </Button>
            ) : null}
            {canManage ? (
              <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={openCreate}>
                {t("新建测试集")}
              </Button>
            ) : null}
          </Space>
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: t("测试集列表"),
            closable: false,
            children: (
              <div className="modo-page-card admin-fl-test-sets-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("类别")} colon={false} style={{ marginBottom: 0 }}>
                      <Select<"all" | FlTestSetCategory>
                        value={categoryFilter}
                        style={{ width: 120 }}
                        onChange={(value) => {
                          setCategoryFilter(value);
                          setPagination((prev) => ({ ...prev, current: 1 }));
                        }}
                        options={[
                          { value: "all", label: t("全部") },
                          { value: "fl_calc", label: t("防雷计算") },
                          { value: "retrofit", label: t("防雷改造") },
                        ]}
                      />
                    </Form.Item>
                    <Form.Item
                      label={t("名称/描述")}
                      colon={false}
                      className="admin-filter-keyword-item"
                      style={{ marginBottom: 0 }}
                    >
                      <Input
                        value={keywordDraft}
                        allowClear
                        onChange={(event) => setKeywordDraft(event.target.value)}
                        placeholder={t("搜索测试集名称/描述")}
                        onPressEnter={handleSearch}
                      />
                    </Form.Item>
                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        type="primary"
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleSearch}
                        loading={setsQuery.isFetching}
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

                {listError && (
                  <Alert
                    type="error"
                    showIcon
                    message={listError || t("加载失败")}
                    style={{ marginBottom: 16 }}
                  />
                )}

                {items.length === 0 ? (
                  setsQuery.isFetching ? (
                    <FlTestSetListSkeleton viewMode={viewMode} />
                  ) : (
                    <div className="flex w-full flex-1 flex-col items-center justify-center gap-3 py-10">
                      <Empty description={t("暂无测试集")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                      <Space size={12}>
                        {canManage ? (
                          <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={openCreate}>
                            {t("新建测试集")}
                          </Button>
                        ) : null}
                        <Button type="link" onClick={handleResetFilters}>
                          {t("清除筛选")}
                        </Button>
                      </Space>
                    </div>
                  )
                ) : (
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {viewMode === "card" ? (
                      <>
                        <div className="admin-fl-test-sets-card-scroll">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                            {items.map((item) => (
                              <FlTestSetCard
                                key={item.id}
                                set={item}
                                canManage={canManage}
                                canDelete={canDelete}
                                canRun={canRun}
                                selectable={canRun && item.status === "enabled" && !isActiveRun(item.last_run?.status)}
                                selected={selectedSetIds.includes(item.id)}
                                onSelect={(checked) => toggleSetSelection(item.id, checked)}
                                onOpen={(row) => openSetTab(row)}
                                onEdit={openEdit}
                                onDelete={confirmDelete}
                              />
                            ))}
                          </div>
                        </div>
                        {setsQuery.isFetching ? (
                          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--ant-color-bg-layout)_60%,transparent)]">
                            <Spin />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-fl-test-sets-table-view"
                        style={{ "--admin-fl-test-sets-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                      >
                        <Table<FlTestSetSummary>
                          rowKey="id"
                          size="small"
                          columns={columns}
                          dataSource={items}
                          loading={setsQuery.isFetching}
                          rowSelection={{
                            selectedRowKeys: selectedSetIds,
                            getCheckboxProps: (row) => ({
                              disabled: row.status === "disabled" || isActiveRun(row.last_run?.status),
                            }),
                            onChange: (keys) => setSelectedSetIds(keys.map(String)),
                          }}
                          sticky
                          pagination={false}
                          scroll={{ y: tableScrollY, x: 1080 }}
                          tableLayout="fixed"
                          locale={{ emptyText: <Empty description={t("暂无测试集")} /> }}
                        />
                      </div>
                    )}
                    <ModoPagination
                      current={pagination.current}
                      pageSize={pagination.pageSize}
                      total={total}
                      onChange={(page, pageSize) => {
                        setPagination({ current: page, pageSize });
                      }}
                      containerClassName="admin-list-view-pagination"
                    />
                  </div>
                )}
              </div>
            ),
          },
          ...tabsState.tabs.map((tab) => ({
            key: tab.key,
            label: tab.label,
            closable: true,
            children:
              tab.kind === "set" ? (
                <FlTestSetDetailPanel testSet={tab.testSet} onOpenRun={openRunTab} />
              ) : (
                <FlTestRunPanel runId={tab.runId} />
              ),
          })),
        ]}
      />
      <Modal
        title={editingSet ? t("编辑测试集") : t("新建测试集")}
        open={createOpen}
        onCancel={() => {
          setCreateOpen(false);
          setEditingSet(null);
        }}
        confirmLoading={saveMutation.isPending}
        onOk={() => form.submit()}
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(values) => saveMutation.mutate(values)}
        >
          <Form.Item name="category" label={t("类别")} required>
            <Radio.Group disabled={!!editingSet}>
              <Radio.Button value="fl_calc">{t("防雷计算")}</Radio.Button>
              <Radio.Button value="retrofit">{t("防雷改造")}</Radio.Button>
            </Radio.Group>
          </Form.Item>
          <Form.Item
            name="name"
            label={t("名称")}
            rules={[{ required: true, message: t("请输入测试集名称") }]}
          >
            <Input maxLength={255} placeholder={t("例如：115kV 主流程回归")} />
          </Form.Item>
          <Form.Item name="description" label={t("描述")}>
            <Input.TextArea rows={3} maxLength={8000} />
          </Form.Item>
          <Form.Item name="status" label={t("状态")}>
            <Radio.Group>
              <Radio value="enabled">{t("启用中（停用后仍可查看，不可执行）")}</Radio>
              <Radio value="disabled">{t("已停用")}</Radio>
            </Radio.Group>
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title={t("批量执行结果")}
        open={!!batchResult}
        onCancel={() => setBatchResult(null)}
        width={760}
        footer={<Button type="primary" onClick={() => setBatchResult(null)}>{t("知道了")}</Button>}
      >
        {batchResult ? (
          <>
            <Alert
              type={batchResult.failed > 0 ? "warning" : "success"}
              showIcon
              style={{ marginBottom: 12 }}
              message={
                <Space size={6} wrap>
                  <span>{t("共提交")} {batchResult.total} {t("个测试集")}</span>
                  <Tag color="success">{t("成功")} {batchResult.succeeded}</Tag>
                  <Tag color="warning">{t("跳过")} {batchResult.skipped}</Tag>
                  <Tag color="error">{t("失败")} {batchResult.failed}</Tag>
                </Space>
              }
            />
            <Table<FlTestBatchRunItem>
              rowKey={(row) => `${row.set_id}-${row.status}-${row.run_id ?? ""}`}
              size="small"
              dataSource={batchResult.items}
              pagination={false}
              columns={[
                {
                  title: t("测试集"),
                  dataIndex: "set_name",
                  render: (name: string, row) => name || row.set_id,
                },
                {
                  title: t("结果"),
                  dataIndex: "status",
                  width: 90,
                  render: (status: string) => {
                    const map: Record<string, { color: string; label: string }> = {
                      success: { color: "success", label: t("已执行") },
                      skipped: { color: "warning", label: t("已跳过") },
                      failed: { color: "error", label: t("失败") },
                    };
                    const item = map[status] ?? { color: "default", label: status };
                    return <Tag color={item.color}>{item.label}</Tag>;
                  },
                },
                {
                  title: t("说明"),
                  dataIndex: "error_message",
                  render: (msg: string | null) => (
                    <Typography.Text type="secondary">{msg || "-"}</Typography.Text>
                  ),
                },
                {
                  title: t("操作"),
                  key: "actions",
                  width: 100,
                  render: (_: unknown, row) =>
                    row.run_id ? (
                      <Button
                        size="small"
                        type="link"
                        onClick={() => {
                          if (!row.run_id) return;
                          setBatchResult(null);
                          openRunTab(row.run_id, row.set_name);
                        }}
                      >
                        {t("查看结果")}
                      </Button>
                    ) : (
                      <Typography.Text type="secondary">-</Typography.Text>
                    ),
                },
              ]}
              locale={{ emptyText: <Empty description={t("无执行结果")} /> }}
            />
          </>
        ) : null}
      </Modal>
    </div>
  );
}

interface FlTestSetCardProps {
  set: FlTestSetSummary;
  canManage: boolean;
  canDelete: boolean;
  canRun: boolean;
  selectable: boolean;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpen: (set: FlTestSetSummary) => void;
  onEdit: (set: FlTestSetSummary) => void;
  onDelete: (set: FlTestSetSummary) => void;
}

function FlTestSetCard({
  set,
  canManage,
  canDelete,
  canRun,
  selectable,
  selected,
  onSelect,
  onOpen,
  onEdit,
  onDelete,
}: FlTestSetCardProps) {
  const { t } = useI18n();
  return (
    <Card
      size="small"
      hoverable
      className="admin-fl-test-sets-set-card"
      role="button"
      tabIndex={0}
      aria-label={`${t("查看测试集")}：${set.name}`}
      onClick={() => onOpen(set)}
      onKeyDown={(event) => {
        // 仅在焦点落在卡片本身时响应，避免卡内按钮的 Enter/Space 冒泡重复打开
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(set);
        }
      }}
    >
      <div className="flex h-full flex-col">
        <div className="admin-fl-test-sets-set-card-title flex items-center gap-2 px-4 py-3">
          {selectable ? (
            <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
              <Checkbox
                checked={selected}
                onChange={(event) => onSelect(event.target.checked)}
                aria-label={t("选择测试集")}
              />
            </span>
          ) : isActiveRun(set.last_run?.status) && canRun ? (
            <Tooltip title={t(ACTIVE_RUN_TIP)}>
              <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                <Checkbox disabled aria-label={t("选择测试集")} />
              </span>
            </Tooltip>
          ) : null}
          <ExperimentOutlined className="text-base text-gray-500" />
          <Typography.Text strong className="truncate flex-1" ellipsis={{ tooltip: set.name }}>
            {set.name}
          </Typography.Text>
          <Tag color={set.category === "retrofit" ? "teal" : "blue"} className="shrink-0">
            {set.category === "retrofit" ? t("防雷改造") : t("防雷计算")}
          </Tag>
          {set.status === "disabled" ? <Tag className="shrink-0">{t("已停用")}</Tag> : null}
        </div>

        <div className="flex flex-1 flex-col gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <UnorderedListOutlined className="shrink-0 text-xs text-gray-500" />
            <Typography.Text type="secondary" className="min-w-0 text-xs whitespace-nowrap">
              {t("用例数")}：{set.enabled_case_count}/{set.case_count}
            </Typography.Text>
          </div>
          {/* 时间不参与压缩：放不下时整体换行到下一行，保证完整日期时间可读（悬停另有 Tooltip 兜底） */}
          <div className="flex min-h-[22px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <ClockCircleOutlined className="shrink-0 text-xs text-gray-500" />
            <Typography.Text type="secondary" className="shrink-0 text-xs whitespace-nowrap">
              {t("最近执行")}：
            </Typography.Text>
            {set.last_run ? (
              <>
                <span className="shrink-0 whitespace-nowrap">
                  <FlTestRunStatusTag status={set.last_run.status} />
                </span>
                <Typography.Text
                  type="secondary"
                  className="shrink-0 text-xs whitespace-nowrap"
                  ellipsis={{ tooltip: formatDateTime(set.last_run.create_date) }}
                >
                  {formatDateTime(set.last_run.create_date)}
                </Typography.Text>
              </>
            ) : (
              <Typography.Text type="secondary" className="shrink-0 text-xs">-</Typography.Text>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <LpToolIcon name="documents" size={14} className="shrink-0 text-xs text-gray-500" />
            <Typography.Text type="secondary" className="min-w-0 flex-1 text-xs truncate" title={set.description || undefined}>
              {t("描述")}：{set.description || "-"}
            </Typography.Text>
          </div>
        </div>

        <div className="admin-fl-test-sets-set-card-actions flex items-center justify-end px-4 py-2">
          <Space size="small" className="shrink-0">
            <Tooltip title={t("用例与执行")}>
              <Button
                type="text"
                size="small"
                icon={<SettingOutlined />}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpen(set);
                }}
              />
            </Tooltip>
            {canManage ? (
              <Tooltip title={t("编辑")}>
                <Button
                  type="text"
                  size="small"
                  icon={<LpToolIcon name="edit" size={14} />}
                  onClick={(event) => {
                    event.stopPropagation();
                    onEdit(set);
                  }}
                />
              </Tooltip>
            ) : null}
            {canDelete ? (
              <Tooltip title={t("删除")}>
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<LpToolIcon name="delete" size={14} />}
                  onClick={(event) => {
                    event.stopPropagation();
                    onDelete(set);
                  }}
                />
              </Tooltip>
            ) : null}
          </Space>
        </div>
      </div>
    </Card>
  );
}

export function FlTestRunStatusTag({ status }: { status: string | null | undefined }) {
  const { t } = useI18n();
  const map: Record<string, { color: string; label: string }> = {
    pending: { color: "default", label: t("待执行") },
    running: { color: "processing", label: t("执行中") },
    success: { color: "success", label: t("全部通过") },
    partial: { color: "warning", label: t("部分通过") },
    failed: { color: "error", label: t("失败") },
    cancelled: { color: "default", label: t("已取消") },
  };
  const item = map[status ?? ""] ?? { color: "default", label: status ?? "-" };
  return <Tag color={item.color}>{item.label}</Tag>;
}

export function FlTestVerdictTag({ verdict }: { verdict: string | null | undefined }) {
  const { t } = useI18n();
  const map: Record<string, { color: string; label: string }> = {
    auto_pass: { color: "success", label: t("自动通过") },
    auto_fail: { color: "error", label: t("自动不通过") },
    pending_manual: { color: "warning", label: t("待人工判定") },
    manual_pass: { color: "success", label: t("人工通过") },
    manual_fail: { color: "error", label: t("人工不通过") },
  };
  const item = map[verdict ?? ""] ?? { color: "default", label: verdict ?? "-" };
  return <Tag color={item.color}>{item.label}</Tag>;
}

export function FlTestJobStatusTag({ status }: { status: string | null | undefined }) {
  const { t } = useI18n();
  const map: Record<string, { color: string; label: string }> = {
    pending: { color: "default", label: t("排队中") },
    queued: { color: "processing", label: t("已入队") },
    running: { color: "processing", label: t("计算中") },
    blocked: { color: "warning", label: t("阻塞") },
    success: { color: "success", label: t("成功") },
    failed: { color: "error", label: t("失败") },
    cancelled: { color: "default", label: t("已取消") },
  };
  const item = map[status ?? ""] ?? { color: "default", label: status ?? "-" };
  return <Tag color={item.color}>{item.label}</Tag>;
}
