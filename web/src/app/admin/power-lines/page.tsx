"use client";
import Link from "next/link";
import { LpToolIcon } from "@/lib/lp-tool-icons";
import { vmOptIcon } from "@/components/view-mode-option";
import dayjs from "dayjs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  App,
  Badge,
  Button,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Table,
  Tooltip,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { useCallback, useMemo, useState, useEffect, useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { AdminPowerLinesDetailView } from "./line-detail-view";

import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { PowerLineMapPanel } from "@/components/power-line-map-panel";
import { Card } from "@/components/ui-antd";
import { ModoPagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { useDimensionOptions } from "@/hooks/use-dimension-options";
import { readApiError } from "@/lib/api";
import { Alert } from "antd";
import type { LineListResponse, LineSummary } from "@/types/auth";

type LineFormValues = {
  name: string;
  voltage_level: string | null;
};

const EMPTY_LINE_FORM: LineFormValues = {
  name: "",
  voltage_level: null,
};

type DetailTabItem = {
  key: string;
  label: ReactNode;
  closable: boolean;
  children: ReactNode;
};

const LIST_TAB_KEY = "list";

const POWER_LINES_TABLE_MIN_SCROLL_Y = 180;
const POWER_LINES_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const POWER_LINES_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const POWER_LINES_TABLE_BOTTOM_GAP = 8;

// 首载/筛选查询期间的表格骨架，保持列表形状，避免只转圈导致页面闪跳。
// 骨架只在此页面文件内定义，不改动共享的 AdminPageLoading。
function PowerLinesListSkeleton({ viewMode }: { viewMode: "card" | "list" }) {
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

export default function AdminPowerLinesPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission, getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const { message: messageApi, modal: modalApi } = App.useApp();
  const [lineForm] = Form.useForm<LineFormValues>();
  const [keywordInput, setKeywordInput] = useState("");
  const [keyword, setKeyword] = useState("");
  // 筛选栏电压等级：Input 为下拉当前选中值（维度 code，即 kV 数值字符串），
  // Filter 为点「查询」后实际生效的过滤值，未选择时为 null（不过滤）
  const [voltageFilterInput, setVoltageFilterInput] = useState<string | undefined>(undefined);
  const [voltageFilter, setVoltageFilter] = useState<number | null>(null);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const [lineModalOpen, setLineModalOpen] = useState(false);
  // 查询计数：每次点击「查询」自增并作为 queryKey 一部分强制触发接口；连点防堆叠由
  // 查询按钮 loading 承担（在途期间按钮禁用），而不是靠缓存短路跳过请求
  const [searchNonce, setSearchNonce] = useState(0);
  const [editingLine, setEditingLine] = useState<LineSummary | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [detailTabs, setDetailTabs] = useState<DetailTabItem[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  // 详情 Tab 对应的线路记录（供全局智能助手读取当前查看的数据）
  const [detailRecordMap, setDetailRecordMap] = useState<Record<string, LineSummary>>({});
  const [viewMode, setViewMode] = useState<"card" | "list">("card");
  const [tableScrollY, setTableScrollY] = useState(POWER_LINES_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);

  // 电压等级选项来自维度管理的 voltage_level 类型。筛选栏与新建/编辑弹窗共用同一份选项，
  // 因此页面可见即拉取（React Query 按 queryKey 去重，弹窗开关不会触发重复请求）。
  // 维度接口不可用或类型未 seed 时 optionMap 为空，Select 走空态提示，不再回退到硬编码常量。
  const { optionMap: dimensionOptionMap, isLoading: dimensionOptionsLoading } = useDimensionOptions(
    { voltage_level: "voltage_level" },
    { enabled: true },
  );
  const voltageKvOptions = dimensionOptionMap.voltage_level;
  const editingVoltageKv = editingLine?.voltage_kv;
  const editingVoltageValue = editingVoltageKv != null ? String(editingVoltageKv) : null;
  const voltageOptions = useMemo(() => {
    const options = voltageKvOptions.map((item) => ({ value: item.value, label: item.label }));
    // 兼容历史数据：维度表中不存在的非标 kV 追加一次性选项，保证编辑时原值可回显且不被清空；
    // 保存仍按 Number(value) 提交，数值语义不变。
    if (editingVoltageValue !== null && !voltageKvOptions.some((item) => item.value === editingVoltageValue)) {
      options.unshift({ value: editingVoltageValue, label: `${editingVoltageValue} kV（历史值）` });
    }
    return options;
  }, [voltageKvOptions, editingVoltageValue]);

  const canLineRead = hasPermission("line.read") || hasPermission("line.manage");
  // 按钮级：manage 隐含全部细码（后端同样展开，老角色免重配）
  const canLineManage = hasPermission("line.manage");
  const canCreateLine = hasPermission("line.create") || canLineManage;
  const canUpdateLine = hasPermission("line.update") || canLineManage;
  const canDeleteLine = hasPermission("line.delete") || canLineManage;
  const canMap = hasPermission("line.map") || hasPermission("line.read") || canLineManage;
  // 与后端 /lines/{id}/towers 契约一致：具备 line.read/line.manage 亦可读取杆塔
  const canTowerRead = hasPermission("tower.read") || hasPermission("tower.manage") || canLineRead;
  // 说明：杆塔的新增/编辑/删除/导入/导出按钮都在详情视图/杆塔页内渲染。
  // 写操作口径统一为「能进页面即可操作」（页面可见性由菜单 role_menus 控制，
  // 接口层也不再校验权限码），本页不再重复定义 canTower* 写变量。
  const canRead = canLineRead || canTowerRead;

  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return POWER_LINES_TABLE_MIN_SCROLL_Y;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return POWER_LINES_TABLE_MIN_SCROLL_Y;
    }
    // 用「可滚动容器（列表面板）的 padding-box 底边」推导表体高度：
    // 1) 不用 anchor 自身高度反推（会被表体 min-height 撑大 → 正反馈逐次变高）
    // 2) 不用 window.innerHeight（漏掉面板底部 padding 与页面底边距 → 溢出 12px，出现多余纵向滚动条）
    // 3) 分页器上方 margin 16px + 4px 余量，确保容器内不产生滚动条
    const anchorTop = anchor.getBoundingClientRect().top;
    const pane = anchor.closest<HTMLElement>(".admin-power-lines-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const header = anchor.querySelector<HTMLElement>(".ant-table-header");
    // 分页器是卡片/列表共用的外置 ModoPagination，不在锚点内部；按面板取其实测高度，
    // 避免 anchor.querySelector(".ant-table-pagination") 落空后用 64px 回退而少算表体高度。
    const pagination = pane?.querySelector<HTMLElement>(".admin-list-view-pagination")
      ?? anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = header?.getBoundingClientRect().height ?? POWER_LINES_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = pagination?.getBoundingClientRect().height ?? POWER_LINES_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - POWER_LINES_TABLE_BOTTOM_GAP;
    // 与故障分析页一致：分页钉在面板底部，预留 16px 上方间距 + 4px 余量（共 20px）。
    // available 已扣除面板底部 8px 余量，这里加回后再扣分页高度与 20px 间距，避免表格下方留白。
    const nextHeight = Math.floor(available - headerHeight - paginationHeight + POWER_LINES_TABLE_BOTTOM_GAP - 20);
    return Math.max(POWER_LINES_TABLE_MIN_SCROLL_Y, nextHeight);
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
  const router = useRouter();
  const lineListPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (keyword.trim()) {
      params.set("keyword", keyword.trim());
    }
    if (voltageFilter != null) {
      params.set("voltage_kv", String(voltageFilter));
    }
    const query = params.toString();
    return `/api/v1/lines${query ? `?${query}` : ""}`;
  }, [keyword, voltageFilter, paginationCurrent, paginationPageSize]);
  const linesQuery = useQuery({
    queryKey: [lineListPath, searchNonce],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth(lineListPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as LineListResponse;
    },
    // 分页变化时保留上一份数据作占位，避免切换分页时列表闪空
    placeholderData: (previousData) => previousData,
  });
  const lineError = linesQuery.error instanceof Error ? linesQuery.error.message : "";
  useToastFeedback({
    // lineError 已在列表内以 Alert 内联展示，不再重复弹 toast
    errorMessage: error,
    successMessage: success,
    clearError: () => setError(""),
    clearSuccess: () => setSuccess(""),
  });
  const refreshLines = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && query.queryKey[0].startsWith("/api/v1/lines"),
    });
  }, [queryClient]);
  useTopicSubscription("admin.power-lines", useCallback(() => {
    void refreshLines();
  }, [refreshLines]));
  const lines = useMemo(() => linesQuery.data?.items ?? [], [linesQuery.data?.items]);
  const total = linesQuery.data?.total ?? 0;

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      const nextHeight = updateTableScrollHeight();
      setTableScrollY(nextHeight);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [updateTableScrollHeight, viewMode, lines.length]);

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
        const nextHeight = updateTableScrollHeight();
        setTableScrollY(nextHeight);
      });
    });
    resizeObserver.observe(anchor);
    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollHeight, viewMode, lines.length]);

  const handleSearch = () => {
    // 每次点击「查询」都触发一次接口请求（searchNonce 变化 → 新 queryKey）；
    // 连点防堆叠由查询按钮 loading 承担：在途期间按钮禁用，结果返回后才恢复可点
    setKeyword(keywordInput);
    setVoltageFilter(voltageFilterInput ? Number(voltageFilterInput) : null);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };
  const handleResetFilters = () => {
    setKeywordInput("");
    setVoltageFilterInput(undefined);
    setKeyword("");
    setVoltageFilter(null);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };
  const saveLineMutation = useMutation({
    mutationFn: async (values: LineFormValues) => {
      if (!canLineManage) {
        throw new Error(t("缺少 line.manage 权限"));
      }
      const payload = {
        name: values.name.trim(),
        // 维度项 code 为 kV 数值字符串（如 "110"），直接 Number 转换，提交语义不变
        voltage_kv: values.voltage_level ? Number(values.voltage_level) : null,
      };
      if (editingLine) {
        const response = await fetchWithAuth(`/api/v1/lines/${editingLine.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: payload.name,
            voltage_kv: payload.voltage_kv,
          }),
        });
        if (!response.ok) {
          throw new Error(await readApiError(response));
        }
        return { mode: "updated" as const, line: null as LineSummary | null };
      }
      const response = await fetchWithAuth("/api/v1/lines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      const createdLine = (await response.json()) as LineSummary;
      return { mode: "created" as const, line: createdLine };
    },
    onSuccess: async ({ mode, line }) => {
      setError("");
      messageApi.success(mode === "created" ? t("线路已创建，已进入杆塔列表") : t("线路已更新"));
      setLineModalOpen(false);
      setEditingLine(null);
      lineForm.resetFields();
      await refreshLines();
      // 新建成功后直接打开该线路的详情 Tab（含杆塔列表），无需用户再点击。
      if (mode === "created" && line) {
        openDetail(line);
      }
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("保存线路失败"));
    },
  });
  const deleteLineMutation = useMutation({
    mutationFn: async (lineId: string) => {
      const response = await fetchWithAuth(`/api/v1/lines/${lineId}`, { method: "DELETE" });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return lineId;
    },
    onSuccess: async () => {
      setError("");
      messageApi.success(t("线路已删除"));
      await refreshLines();
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("删除线路失败"));
    },
  });

  const openDetail = useCallback((line: LineSummary) => {
    const key = line.id;
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === key)) {
        return previous;
      }
      return [
        ...previous,
        {
          key,
          // 标签把线路名放在最前：ModoTabs 对非首标签做长度截断时保留的是线路名，
          // 多开几条线路仍能一眼区分（如「500kV昆罗线 - 详情」）。
          label: `${line.name || line.code} - ${t("详情")}`,
          closable: true,
          children: (
            <AdminPowerLinesDetailView
              lineId={line.id}
              canTowerRead={canTowerRead}
            />
          ),
        },
      ];
    });
    setDetailRecordMap((prev) => ({ ...prev, [key]: line }));
    setActiveTabKey(key);
  }, [canTowerRead, t]);

  const openPreview = useCallback((line: LineSummary) => {
    const key = `preview-${line.id}`;
    setDetailTabs((previous) => {
      const existing = previous.find((tab) => tab.key === key);
      if (existing) {
        return previous;
      }
      return [
        ...previous,
        {
          key,
          label: `${line.name || line.code} - ${t("预览")}`,
          closable: true,
          children: (
            <div className="modo-page-card admin-power-line-preview-pane">
              <PowerLineMapPanel lineId={line.id} accessToken={getAccessToken() ?? ""} />
            </div>
          ),
        },
      ];
    });
    setDetailRecordMap((prev) => ({ ...prev, [key]: line }));
    setActiveTabKey(key);
  }, [getAccessToken, t]);

  const handleTabsEdit = useCallback((targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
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

  // 全局智能助手页面上下文：当前查看的线路
  const activeRecord = detailRecordMap[activeTabKey] ?? null;
  useAssistantPageContext({
    page_title: "线路管理",
    summary: activeRecord
      ? `正在查看线路「${activeRecord.name || activeRecord.code}」（编码：${activeRecord.code}，电压等级：${activeRecord.voltage_kv ?? "-"} kV，杆塔数：${activeRecord.tower_count}，状态：${activeRecord.status}）`
      : "线路管理页面，可管理输电线路及其杆塔、参数与地图预览",
    data: activeRecord
      ? {
          line_id: activeRecord.id,
          code: activeRecord.code,
          name: activeRecord.name,
          voltage_kv: activeRecord.voltage_kv,
          status: activeRecord.status,
          tower_count: activeRecord.tower_count,
          estimated_length_km: activeRecord.estimated_length_km,
          progress: activeRecord.progress,
        }
      : null,
  });

  const openCreateLineModal = () => {
    setEditingLine(null);
    lineForm.setFieldsValue(EMPTY_LINE_FORM);
    setLineModalOpen(true);
  };
  const openEditLineModal = (line: LineSummary) => {
    setEditingLine(line);
    lineForm.setFieldsValue({
      name: line.name,
      // voltage_kv 即维度项 code（kV 数值字符串），直接 String 映射回下拉 value
      voltage_level: line.voltage_kv != null ? String(line.voltage_kv) : null,
    });
    setLineModalOpen(true);
  };
  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }
  if (!user) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">{t("请先登录后再访问线路管理页面。")}</Typography.Text>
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
          <Typography.Text type="secondary">{t("你没有访问该页面的权限（需要 `line.read` 或 `tower.read`）。")}</Typography.Text>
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
        className="modo-page-tabs"
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleTabsEdit}
        tabBarExtraContent={
          canCreateLine ? (
            <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={openCreateLineModal}>
              {t("新建线路")}
            </Button>
          ) : null
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: t("线路列表"),
            closable: false,
            children: (
              <div className="modo-page-card admin-power-lines-list-pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("线路名称")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        value={keywordInput}
                        allowClear
                        onChange={(event) => setKeywordInput(event.target.value)}
                        placeholder={t("按线路名称筛选")}
                        onPressEnter={handleSearch}
                      />
                    </Form.Item>
                    <Form.Item label={t("电压等级")} colon={false} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Select<string | undefined>
                        value={voltageFilterInput}
                        allowClear
                        showSearch
                        placeholder={t("请选择电压等级")}
                        options={voltageOptions}
                        onChange={(value) => setVoltageFilterInput(value)}
                        filterOption={(input, option) =>
                          String(option?.label ?? "").toLowerCase().includes(input.toLowerCase())}
                        notFoundContent={dimensionOptionsLoading ? <Spin size="small" /> : undefined}
                      />
                    </Form.Item>
                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        type="primary"
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleSearch}
                        loading={linesQuery.isFetching}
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

                {lineError && (
                  <Alert
                    type="error"
                    showIcon
                    message={lineError || t("加载失败")}
                    style={{ marginBottom: 16 }}
                  />
                )}

                {lines.length === 0 ? (
                  linesQuery.isFetching ? (
                    // 首载/空结果且请求进行中：展示列表/卡片骨架保持页面形状；
                    // 已有数据时走下方卡片/表格分支保留旧数据并叠加遮罩，避免查询开始时列表闪空
                    <PowerLinesListSkeleton viewMode={viewMode} />
                  ) : (
                    <div className="flex w-full flex-1 flex-col items-center justify-center gap-3 py-10">
                      <Empty description={t("暂无线路数据")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                      <Space size={12}>
                        {canCreateLine ? (
                          <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={openCreateLineModal}>
                            {t("新建线路")}
                          </Button>
                        ) : null}
                        <Button type="link" onClick={handleResetFilters}>
                          {t("清除筛选")}
                        </Button>
                      </Space>
                    </div>
                  )
                ) : (
                  // 卡片 / 列表两视图共用同一个受控服务端分页器：total 来自后端，
                  // 翻页与 pageSize 切换更新 pagination state 并驱动 lineListPath 重新请求
                  // limit/offset；切换视图不改 pagination state，故分页状态保持一致。
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {viewMode === "card" ? (
                      <>
                        <div className="admin-power-lines-card-scroll">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                            {lines.map((line) => (
                              <PowerLineCard
                                key={line.id}
                                line={line}
                                canLineManage={canLineManage}
                                canUpdateLine={canUpdateLine}
                                canDeleteLine={canDeleteLine}
                                canMap={canMap}
                                onEdit={openEditLineModal}
                                onDetail={openDetail}
                                onPreview={openPreview}
                                onDelete={() => {
                                  modalApi.confirm({
                                    title: t("删除线路"),
                                    content: `${t("确认删除线路")} ${line.name || line.code} ${t("吗？")}`,
                                    okText: t("删除"),
                                    cancelText: t("取消"),
                                    okButtonProps: { danger: true, loading: deleteLineMutation.isPending },
                                    onOk: async () => {
                                      await deleteLineMutation.mutateAsync(line.id);
                                    },
                                  });
                                }}
                                deleteLoading={deleteLineMutation.isPending}
                              />
                            ))}
                          </div>
                        </div>
                        {linesQuery.isFetching ? (
                          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--ant-color-bg-layout)_60%,transparent)]">
                            <Spin />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-power-lines-table-view"
                        style={{ "--admin-power-lines-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                      >
                        <PowerLineTable
                          lines={lines}
                          canLineManage={canLineManage}
                          onEdit={openEditLineModal}
                          onDetail={openDetail}
                          onPreview={openPreview}
                          loading={linesQuery.isFetching}
                          onDelete={(line) => {
                            modalApi.confirm({
                              title: t("删除线路"),
                              content: `${t("确认删除线路")} ${line.name || line.code} ${t("吗？")}`,
                              okText: t("删除"),
                              cancelText: t("取消"),
                              okButtonProps: { danger: true, loading: deleteLineMutation.isPending },
                              onOk: async () => {
                                await deleteLineMutation.mutateAsync(line.id);
                              },
                            });
                          }}
                          deleteLoading={deleteLineMutation.isPending}
                          scrollY={tableScrollY}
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
          ...detailTabs,
        ]}
      />

      <Modal
        title={editingLine ? t("编辑线路") : t("新建线路")}
        open={lineModalOpen}
        forceRender
        okText={editingLine ? t("保存") : t("创建")}
        confirmLoading={saveLineMutation.isPending}
        onCancel={() => {
          if (saveLineMutation.isPending) return;
          setLineModalOpen(false);
        }}
        onOk={async () => {
          const values = await lineForm.validateFields();
          saveLineMutation.mutate(values);
        }}
      >
        <Form<LineFormValues> form={lineForm} layout="vertical" initialValues={EMPTY_LINE_FORM}>
          <Form.Item
            name="name"
            label={t("线路名称")}
            rules={[{ required: true, message: t("请输入线路名称") }]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="voltage_level"
            label={t("电压等级")}
            rules={[{ required: true, message: t("请选择电压等级") }]}
          >
            <Select
              showSearch
              placeholder={t("请选择电压等级")}
              options={voltageOptions}
              filterOption={(input, option) =>
                String(option?.label ?? "").toLowerCase().includes(input.toLowerCase())}
              notFoundContent={
                dimensionOptionsLoading
                  ? <Spin size="small" />
                  : voltageOptions.length === 0
                    ? t("暂无可用电压等级，请在维度管理中配置")
                    : undefined
              }
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

interface PowerLineCardProps {
  line: LineSummary;
  canLineManage: boolean;
  canUpdateLine?: boolean;
  canDeleteLine?: boolean;
  canMap?: boolean;
  onEdit: (line: LineSummary) => void;
  onDetail: (line: LineSummary) => void;
  onPreview: (line: LineSummary) => void;
  onDelete: () => void;
  deleteLoading: boolean;
}

function PowerLineCard({ line, canLineManage, canUpdateLine, canDeleteLine, canMap, onEdit, onDetail, onPreview, onDelete, deleteLoading }: PowerLineCardProps) {
  const { t } = useI18n();
  return (
    <Card
      size="small"
      hoverable
      className="admin-power-lines-line-card"
      role="button"
      tabIndex={0}
      aria-label={`${t("查看线路详情")}：${line.name || line.code}`}
      onClick={() => onDetail(line)}
      onKeyDown={(event) => {
        // 仅在焦点落在卡片本身时响应，避免卡内按钮的 Enter/Space 冒泡重复打开详情
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onDetail(line);
        }
      }}
    >
      <div className="flex flex-col">
        <div className="admin-power-lines-line-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
          <LpToolIcon name="power-lines" size={16} className="text-gray-500" />
          <Typography.Text strong className="truncate flex-1">{line.name}</Typography.Text>
          {(line.status === "processing" || line.status === "disabled") && (
            <div className="flex flex-shrink-0 items-center gap-2">
              <Badge status={line.status === "processing" ? "processing" : "error"} />
              <Typography.Text type="secondary" className="text-xs">
                {line.status === "processing" ? t("处理中") : t("已停用")}
              </Typography.Text>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <LpToolIcon name="voltage-level" size={14} className="text-gray-500 shrink-0" />
            <Typography.Text type="secondary" className="text-xs">{t("电压等级")}：{line.voltage_kv ?? "-"} kV</Typography.Text>
          </div>
          <div className="flex items-center gap-2">
            <LpToolIcon name="power-lines" size={14} className="text-gray-500 shrink-0" />
            <Typography.Text type="secondary" className="text-xs">{t("杆塔总数")}：{line.tower_count}</Typography.Text>
          </div>
          <div className="flex items-center gap-2">
            <LpToolIcon name="line-length" size={14} className="text-gray-500 shrink-0" />
            <Typography.Text type="secondary" className="text-xs">
              {t("估算长度")}：{line.estimated_length_km != null && line.estimated_length_km > 0 ? `${line.estimated_length_km.toFixed(2)} km` : "-"}
            </Typography.Text>
          </div>
          <div className="flex items-center gap-2">
            <LpToolIcon name="task-schedule" size={14} className="text-gray-500" />
            <Typography.Text type="secondary" className="text-xs">
              {t("更新时间")}：{formatDateTime(line.update_date)}
            </Typography.Text>
          </div>
        </div>

        <div className="admin-power-lines-line-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          {line.status === "processing" ? (
            <Progress percent={Math.round(line.progress)} size="small" className="flex-1 max-w-40" />
          ) : (
            <div />
          )}
          <Space size="small" className="shrink-0">
            <Tooltip title={t("杆塔")}>
              <Button
                type="text"
                size="small"
                aria-label={t("杆塔")}
                icon={<LpToolIcon name="lightning-tower" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  onDetail(line);
                }}
              />
            </Tooltip>
            <Tooltip title={canMap === false ? t("无地图预览权限") : t("预览")}>
              <Button
                type="text"
                size="small"
                aria-label={canMap === false ? t("无地图预览权限") : t("预览")}
                icon={<LpToolIcon name="eye" size={14} />}
                disabled={canMap === false}
                onClick={(event) => {
                  event.stopPropagation();
                  if (canMap === false) return;
                  onPreview(line);
                }}
              />
            </Tooltip>
            <Dropdown
              menu={{
                items: [
                  {
                    key: "edit",
                    label: (
                      <Space size={4}>
                        <LpToolIcon name="edit" size={14} />
                        <span>{t("编辑")}</span>
                      </Space>
                    ),
                    disabled: canUpdateLine === false,
                    onClick: (event) => {
                      event.domEvent.stopPropagation();
                      if (canUpdateLine === false) return;
                      onEdit(line);
                    },
                  },
                  ...((canDeleteLine ?? canLineManage)
                    ? [
                        {
                          key: "delete",
                          label: (
                            <Space size={4}>
                              <LpToolIcon name="delete" size={14} />
                              <span>{t("删除")}</span>
                            </Space>
                          ),
                          danger: true,
                          disabled: deleteLoading,
                          onClick: (event) => {
                            event.domEvent.stopPropagation();
                            onDelete();
                          },
                        },
                      ]
                    : []),
                ],
              }}
              trigger={["click"]}
            >
              <Tooltip title={t("更多")}>
                <Button
                  type="text"
                  size="small"
                  aria-label={t("更多")}
                  icon={<LpToolIcon name="more" size={14} />}
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                />
              </Tooltip>
            </Dropdown>
          </Space>
        </div>
      </div>
    </Card>
  );
}

interface PowerLineTableProps {
  lines: LineSummary[];
  canLineManage: boolean;
  onEdit: (line: LineSummary) => void;
  onDetail: (line: LineSummary) => void;
  onPreview: (line: LineSummary) => void;
  onDelete: (line: LineSummary) => void;
  deleteLoading: boolean;
  /** 列表刷新中（保留旧数据仅显示加载遮罩） */
  loading?: boolean;
  scrollY?: number;
}

function PowerLineTable({ lines, canLineManage, onEdit, onDetail, onPreview, onDelete, deleteLoading, loading, scrollY = POWER_LINES_TABLE_MIN_SCROLL_Y }: PowerLineTableProps) {
  const { t } = useI18n();
  const columns: ColumnsType<LineSummary> = [
    {
      title: t("线路名称"),
      dataIndex: "name",
      key: "name",
      ellipsis: { showTitle: true },
    },
    {
      title: t("电压等级"),
      dataIndex: "voltage_kv",
      key: "voltage_kv",
      width: 198,
      render: (value: number | null) => `${value ?? "-"} kV`,
    },
    {
      title: t("杆塔总数"),
      dataIndex: "tower_count",
      key: "tower_count",
      width: 180,
      align: "right" as const,
    },
    {
      title: t("估算长度"),
      dataIndex: "estimated_length_km",
      key: "estimated_length_km",
      width: 216,
      render: (value: number | null) =>
        value != null && value > 0 ? `${value.toFixed(2)} km` : "-",
    },
    {
      title: t("更新时间"),
      dataIndex: "update_date",
      key: "update_date",
      width: 288,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: t("操作"),
      key: "actions",
      width: 160,
      fixed: "right",
      render: (_, line) => (
        <ModoActionGroup
          actions={[
            { key: "towers", label: t("杆塔"), onClick: () => onDetail(line) },
            { key: "preview", label: t("预览"), onClick: () => onPreview(line) },
            {
              key: "edit",
              label: t("编辑"),
              icon: <LpToolIcon name="edit" size={14} />,
              visible: canLineManage,
              onClick: () => onEdit(line),
            },
            {
              key: "delete",
              label: t("删除"),
              icon: <LpToolIcon name="delete" size={14} />,
              danger: true,
              visible: canLineManage,
              onClick: () => onDelete(line),
            },
          ]}
        />
      ),
    },
  ];

  return (
    <Table<LineSummary>
      rowKey="id"
      columns={columns}
      dataSource={lines}
      loading={loading}
      sticky
      pagination={false}
      scroll={{ x: 820, y: scrollY }}
      tableLayout="fixed"
    />
  );
}
