"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Card,
  Empty,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  type TableColumnsType,
  type TabsProps,
} from "antd";
import {
  CalculatorOutlined,
} from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import {
  WindDetailHero,
  WindDetailPaginationFooter,
  WindDetailQueryBoundary,
  WindDetailSubline,
  isValidWindDetailId,
  type WindDetailPaginationConfig,
} from "@/components/wind-detail-layout";
import { WindFarmCalcStaticMap } from "@/components/wind-farm-calc-static-map";
import { WindFarm3DPreview } from "@/components/wind-farm-3d-preview";
import { getJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type {
  WindFarmCalcJobDetail,
  WindFarmCalcResultListResponse,
  WindFarmCalcResultRow,
} from "@/types/wind-farm-calc";
import { RISK_COLORS, RISK_LABELS } from "@/types/wind-farm-calc";

const { Text } = Typography;
const API_BASE = "/api/v1/wind-farm-calc";
// 排序固定为后端默认值；前端表格不再提供排序入口。
const RESULT_SORT_BY = "seq";
const RESULT_ORDER = "asc";
/** 表格 body 最小滚动高度，避免窗口很矮时表格被压成一条线。 */
const RESULT_TABLE_MIN_SCROLL_Y = 160;

/** 表头显式渲染灰色问号图标，悬浮显示解释文案；与地闪密度详情页表格范式一致。 */
function columnTitle(label: string, tip: string) {
  return (
    <span className="inline-flex items-center gap-1">
      {label}
      <Tooltip title={tip}>
        <LpToolIcon name="question" size={14} className="text-gray-400" />
      </Tooltip>
    </span>
  );
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (input: number) => String(input).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatNumber(value: number | null | undefined, digits = 5): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  return Number(value).toFixed(digits);
}

/**
 * 风电场计算详情视图。
 * 独立路由页与列表页的动态详情标签共用此组件，避免复制详情页逻辑；
 * 顶部「引擎 MD5」等状态字段保持不变。
 */
export function WindFarmCalcDetailView({ jobId }: { jobId: string }) {
  const { user } = useAuth();
  const { t } = useI18n();

  const [activeTab, setActiveTab] = useState("results");
  const [riskFilter, setRiskFilter] = useState<number | undefined>();
  const [suggestionFilter, setSuggestionFilter] = useState<number | undefined>();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [tableScrollY, setTableScrollY] = useState(RESULT_TABLE_MIN_SCROLL_Y);
  const resultsPaneRef = useRef<HTMLDivElement | null>(null);
  const tableAnchorRef = useRef<HTMLDivElement | null>(null);
  const paginationAnchorRef = useRef<HTMLDivElement | null>(null);

  const detailQuery = useQuery({
    queryKey: ["wind-farm-calc", "detail", jobId],
    enabled: Boolean(user) && isValidWindDetailId(jobId),
    queryFn: () => getJson<WindFarmCalcJobDetail>(`${API_BASE}/${jobId}`),
    refetchInterval: (queryResult) => {
      const status = queryResult.state.data?.status;
      return status === "processing" || status === "pending" ? 4000 : false;
    },
  });

  const resultsQuery = useQuery({
    queryKey: ["wind-farm-calc", "results", jobId, riskFilter, suggestionFilter, RESULT_SORT_BY, RESULT_ORDER, page, pageSize],
    enabled: Boolean(user) && isValidWindDetailId(jobId),
    queryFn: async () => {
      const query = new URLSearchParams();
      query.set("limit", String(pageSize));
      query.set("offset", String((page - 1) * pageSize));
      query.set("sort_by", RESULT_SORT_BY);
      query.set("order", RESULT_ORDER);
      if (riskFilter) query.set("risk_level", String(riskFilter));
      if (suggestionFilter) query.set("suggestion_code", String(suggestionFilter));
      return getJson<WindFarmCalcResultListResponse>(`${API_BASE}/${jobId}/results?${query.toString()}`);
    },
  });

  const detail = detailQuery.data;

  // 全局智能助手页面上下文：当前风电场计算任务详情
  useAssistantPageContext({
    page_title: "风电场雷击风险评估",
    summary: detail
      ? `正在查看风电场计算任务「${detail.name || jobId}」（状态：${detail.status}，风机数：${detail.turbine_count}，停机数：${detail.shutdown_count}）`
      : "风电场计算任务详情",
    data: detail
      ? {
          job_id: detail.id,
          name: detail.name,
          status: detail.status,
          progress: detail.progress,
          turbine_count: detail.turbine_count,
          risk_I_count: detail.risk_I_count,
          risk_II_count: detail.risk_II_count,
          risk_III_count: detail.risk_III_count,
          risk_IV_count: detail.risk_IV_count,
          shutdown_count: detail.shutdown_count,
          error_message: detail.error_message,
        }
      : { job_id: jobId },
  });

  const resultColumns = useMemo<TableColumnsType<WindFarmCalcResultRow>>(
    () => [
      {
        title: columnTitle(t("风机编号"), t("风机点位文件中的顺序编号，用于标识每台风机")),
        dataIndex: "turbine_no",
        key: "turbine_no",
        width: 130,
        render: (v: string | null) => v || "-",
      },
      {
        title: columnTitle(t("经纬度"), t("风机所在位置的经度与纬度，十进制度；经度在前、纬度在后")),
        key: "lonlat",
        width: 190,
        render: (_value, row) => `${formatNumber(row.lon, 4)}, ${formatNumber(row.lat, 4)}`,
      },
      {
        title: columnTitle(t("计算值 V"), t("后端按规程重算得到的风险判定值 V，与 S 共同参与风险等级判定")),
        dataIndex: "value_v",
        key: "value_v",
        width: 130,
        render: (v: number) => <Text strong>{formatNumber(v, 5)}</Text>,
      },
      {
        title: columnTitle(t("风险等级"), t("后端依据计算值 V 与 S 重算得到的风险等级（I~IV），以服务端结果为准；与 GBK 原文的差异见概览提示")),
        dataIndex: "risk_level",
        key: "risk_level",
        width: 110,
        render: (level: number) => <Tag color={RISK_COLORS[level]}>{RISK_LABELS[level] || level}</Tag>,
      },
      {
        title: columnTitle(t("停运建议"), t("依据该风机风险等级给出的处置建议：无 / 停运 / 集电线停运 / 风电场停运")),
        dataIndex: "suggestion_text",
        key: "suggestion_text",
        width: 150,
      },
      {
        title: columnTitle(t("回路号"), t("该风机所在的集电回路编号；为空表示未分配回路")),
        dataIndex: "circuit_no",
        key: "circuit_no",
        width: 100,
        render: (v: number | null) => v ?? "-",
      },
    ],
    [t],
  );

  const titleText = detail?.name || t("风电场计算");
  const completed = detail?.status === "completed";

  const activePagination: WindDetailPaginationConfig = {
    current: page,
    pageSize,
    total: resultsQuery.data?.total ?? 0,
    pageSizeOptions: [20, 50, 100],
    onChange: (nextPage, nextSize) => {
      setPage(nextPage);
      if (nextSize && nextSize !== pageSize) {
        setPageSize(nextSize);
        setPage(1);
      }
    },
  };

  /**
   * 分页移进「逐台结果」Tab 后表格不能再写死 scroll.y（LP-169 回归：分页被挤出可视区）。
   * 按「Tab 内容区底边 - 表格顶部 - 表头高度 - 分页高度 - 卡片下内边距」实测表体高度，
   * 窗口缩放/切 Tab/换页时重算，保证分页始终完整钉在右下角。
   */
  const updateTableScrollHeight = useCallback(() => {
    const pane = resultsPaneRef.current;
    const anchor = tableAnchorRef.current;
    if (!pane || !anchor || activeTab !== "results") return;
    const paneRect = pane.getBoundingClientRect();
    if (!paneRect.height) return; // 面板尚未挂载或处于隐藏 Tab
    const anchorTop = anchor.getBoundingClientRect().top;
    const headerHeight = anchor.querySelector<HTMLElement>(".ant-table-header")?.getBoundingClientRect().height ?? 0;
    const footerHeight = paginationAnchorRef.current?.getBoundingClientRect().height ?? 0;
    const cardBody = anchor.closest<HTMLElement>(".ant-card-body");
    const cardBodyPaddingBottom = Number.parseFloat(getComputedStyle(cardBody ?? anchor).paddingBottom) || 0;
    const available = paneRect.bottom - anchorTop - headerHeight - footerHeight - cardBodyPaddingBottom - 4;
    const nextHeight = Math.max(RESULT_TABLE_MIN_SCROLL_Y, Math.floor(available));
    setTableScrollY((previous) => (Math.abs(previous - nextHeight) <= 1 ? previous : nextHeight));
  }, [activeTab]);

  useEffect(() => {
    const frameId = window.requestAnimationFrame(updateTableScrollHeight);
    return () => window.cancelAnimationFrame(frameId);
  }, [updateTableScrollHeight, resultsQuery.data, page, pageSize]);

  useEffect(() => {
    const onResize = () => window.requestAnimationFrame(updateTableScrollHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [updateTableScrollHeight]);

  useEffect(() => {
    const pane = resultsPaneRef.current;
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => window.requestAnimationFrame(updateTableScrollHeight));
    observer.observe(pane);
    return () => observer.disconnect();
  }, [updateTableScrollHeight]);

  const tabItems: NonNullable<TabsProps["items"]> = [
    {
      key: "results",
      label: t("逐台结果"),
      children: (
        <div ref={resultsPaneRef} className="wind-farm-calc-results-tab">
          <Card size="small" className="wind-farm-calc-table-tab-card">
            <Space style={{ marginBottom: 12 }} wrap>
              <span>{t("风险等级")}:</span>
              <Select
                allowClear
                style={{ width: 120 }}
                placeholder={t("全部")}
                value={riskFilter}
                onChange={(v) => { setRiskFilter(v); setPage(1); }}
                options={[1, 2, 3, 4].map((level) => ({ value: level, label: `${t("风险")} ${RISK_LABELS[level]}` }))}
              />
              <span>{t("停运建议")}:</span>
              <Select
                allowClear
                style={{ width: 140 }}
                placeholder={t("全部")}
                value={suggestionFilter}
                onChange={(v) => { setSuggestionFilter(v); setPage(1); }}
                options={[
                  { value: 1, label: t("无") },
                  { value: 2, label: t("停运") },
                  { value: 3, label: t("停运(集电线)") },
                  { value: 4, label: t("停运(风电场)") },
                ]}
              />
            </Space>
            <div ref={tableAnchorRef} className="wind-farm-calc-table-anchor">
              <Table<WindFarmCalcResultRow>
                rowKey={(record) => String(record.seq)}
                size="small"
                loading={resultsQuery.isLoading}
                columns={resultColumns}
                dataSource={resultsQuery.data?.items ?? []}
                pagination={false}
                sticky
                scroll={{ x: 820, y: tableScrollY }}
                locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无结果")} /> }}
              />
            </div>
          </Card>
          <div ref={paginationAnchorRef} className="wind-farm-calc-results-pagination">
            <WindDetailPaginationFooter pagination={activePagination} />
          </div>
        </div>
      ),
    },
    {
      key: "map",
      label: t("风电场地图"),
      // 静态 PNG：仅在激活时挂载，带鉴权拉取服务端渲染的密度底图 + 风险点
      children: activeTab === "map" ? <WindFarmCalcStaticMap jobId={jobId} /> : null,
    },
    {
      key: "3d",
      label: t("3D 预览"),
      // LP-241：同样只在激活时挂载，切走即卸载并释放 WebGL 资源
      children: activeTab === "3d" ? <WindFarm3DPreview jobId={jobId} /> : null,
    },
  ];

  return (
    <WindDetailQueryBoundary
      id={jobId}
      query={detailQuery}
      backToListHref="/admin/wind-farm-calc"
    >
      <div className="wind-detail-pane">
        <WindDetailHero
          icon={<CalculatorOutlined />}
          title={titleText}
          titleTooltip={titleText}
          subline={
            <WindDetailSubline
              items={[
                <span key="start">{t("开始时间")} {formatDateTime(detail?.started_at)}</span>,
                <span key="finish">{t("结束时间")} {formatDateTime(detail?.finished_at)}</span>,
              ]}
            />
          }
          actions={
            completed ? null : (
              <Button size="small" type="primary" icon={<LpToolIcon name="refresh" size={14} />} onClick={() => void detailQuery.refetch()}>
                {t("刷新")}
              </Button>
            )
          }
        />

        {detail?.error_message ? (
          <Alert
            className="wind-detail-alert"
            type="error"
            showIcon
            message={t("失败原因")}
            description={detail.error_message}
          />
        ) : null}

        {detail && detail.risk_mismatch_count > 0 ? (
          <Alert
            className="wind-detail-alert"
            type="info"
            showIcon
            message={t("GBK 风险列与后端重算不一致")}
            description={t("以后端按 V 与 S 重算的风险等级为准，GBK 原文保留在结果表 raw_line 列。")}
          />
        ) : null}

        <Tabs
          className="admin-atp-models-detail-tabs wind-detail-tabs wind-farm-calc-detail-tabs"
          items={tabItems}
          activeKey={activeTab}
          onChange={setActiveTab}
        />
      </div>
    </WindDetailQueryBoundary>
  );
}
