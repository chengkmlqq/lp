"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

// 系统总览 —— 可配置卡片渲染器
// 卡片类型与后端 overview_config_service.WIDGET_TYPES 一一对应；
// 数据全部来自 GET /api/v1/admin/overview（前端按配置过滤/拼装，不再新增后端统计接口）。

import { useI18n } from "@/lib/i18n";
import Link from "next/link";
import { Card, Col, Row, Tag, Typography } from "antd";
import {
  AreaChartOutlined,
  BlockOutlined,
  ClockCircleOutlined,
  ColumnHeightOutlined,
  DatabaseOutlined,
  ExperimentOutlined,
  FileImageOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  NodeIndexOutlined,
  ProfileOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SlidersOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";

import type { ComponentType, ReactNode, RefAttributes } from "react";
import type { CardProps } from "antd";

const { Text } = Typography;

export type OverviewWidgetType = "asset_stats" | "task_summary" | "task_states" | "quick_links";

export type OverviewWidget = {
  type: OverviewWidgetType;
  title?: string | null;
  span: number;
  props: Record<string, unknown>;
};

export type OverviewAssetStat = {
  key: string;
  label: string;
  count: number;
  route: string | null;
};

export type OverviewStateBucket = {
  key: string;
  label: string;
  count: number;
};

export type OverviewData = {
  generated_at: string;
  assets: OverviewAssetStat[];
  tasks: {
    total: number;
    queue_pending_total: number;
    scheduled_tasks: number;
    state_buckets: OverviewStateBucket[];
  };
};

const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const STATE_COLORS: Record<string, string> = {
  SUCCESS: "green",
  FAILURE: "red",
  STARTED: "processing",
  PENDING: "default",
  RECEIVED: "default",
  RETRY: "orange",
  REVOKED: "default",
};

// 资产图标映射（与后端 overview_service._ASSET_SOURCES 的 key 对应；未命中回落 DatabaseOutlined）
const ASSET_ICONS: Record<string, ReactNode> = {
  line: <NodeIndexOutlined />,
  line_tower: <ColumnHeightOutlined />,
  tower_model: <BlockOutlined />,
  atp_asset: <ExperimentOutlined />,
  atp_param_template: <ProfileOutlined />,
  atp_param_definition: <SlidersOutlined />,
  lightning_amplitude: <ThunderboltOutlined />,
  lightning_distribution: <AreaChartOutlined />,
  elevation_file_record: <FileImageOutlined />,
  file_index: <FolderOpenOutlined />,
  document: <LpToolIcon name="documents" size={14} />,
  user: <LpToolIcon name="users" size={14} />,
  role: <SafetyCertificateOutlined />,
};

// 徽标语义色：线路/塔沿用品牌蓝，ATP 用紫，闪电用橙，文件/系统对象用灰。
// 仅在组件内指定类名，不修改主题 token（品牌主色保持不变）。
type IconTone = "brand" | "purple" | "orange" | "neutral";

const ICON_TONE_CLASS: Record<IconTone, string> = {
  brand: "bg-[var(--ant-color-primary-bg)] text-[var(--ant-color-primary)]",
  purple: "bg-[#f3f0ff] text-[#722ed1]",
  orange: "bg-[#fff2e8] text-[#d4380d]",
  neutral: "bg-[var(--ant-color-fill-tertiary)] text-[var(--ant-color-text)]",
};

const ASSET_ICON_TONES: Record<string, IconTone> = {
  line: "brand",
  line_tower: "brand",
  tower_model: "brand",
  atp_asset: "purple",
  atp_param_template: "purple",
  atp_param_definition: "purple",
  lightning_amplitude: "orange",
  lightning_distribution: "orange",
  elevation_file_record: "neutral",
  file_index: "neutral",
  document: "neutral",
  user: "neutral",
  role: "neutral",
};

export const WIDGET_TYPE_META: Record<OverviewWidgetType, { label: string; defaultTitle: string; hint: string }> = {
  asset_stats: { label: "资产统计", defaultTitle: "系统资产统计", hint: "各业务对象的数量，可勾选要展示的类别" },
  task_summary: { label: "任务总览", defaultTitle: "任务总览", hint: "历史任务总数 / 队列积压 / 定时任务" },
  task_states: { label: "任务状态", defaultTitle: "任务状态分布", hint: "任务状态标签墙" },
  quick_links: { label: "快捷入口", defaultTitle: "快捷入口", hint: "自定义常用页面链接" },
};

export function widgetDefaultTitle(type: OverviewWidgetType, t: (s: string) => string = (s) => s): string {
  const meta = WIDGET_TYPE_META[type];
  return meta ? t(meta.defaultTitle) : t("卡片");
}

/** MODO 统计瓦片：图标徽标 + 数值，可点击的带 hover 反馈；0 值/无路由降级为弱化态。 */
function StatTile({
  label,
  value,
  icon,
  href,
  tone = "brand",
}: {
  label: string;
  value: number;
  icon: ReactNode;
  href?: string | null;
  tone?: IconTone;
}) {
  const isEmpty = value === 0;
  const isDisabled = !href;
  // 0 值或无路由时徽标去色，避免空数据仍以强调色和大号数字呈现。
  const badgeClass =
    isEmpty || isDisabled
      ? "bg-[var(--ant-color-fill-tertiary)] text-[var(--ant-color-text-secondary)]"
      : ICON_TONE_CLASS[tone];

  const body = (
    <div
      className={[
        "flex h-full items-center gap-3 rounded-md border border-[var(--ant-color-border-secondary)]",
        "bg-[var(--ant-color-fill-quaternary)] px-4 py-3 shadow-[0_2px_5px_0_rgba(36,46,67,0.1)]",
        href
          ? "transition-colors hover:bg-[var(--ant-color-fill-tertiary)]"
          : "cursor-default opacity-60",
      ].join(" ")}
    >
      <span
        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[18px] ${badgeClass}`}
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-col">
        {/* 标签用正文色 #242E43，在浅灰底上对比度远高于 WCAG AA 的 4.5:1 */}
        <span className="truncate text-xs leading-5 text-[var(--ant-color-text)]">{label}</span>
        <span
          className={`text-2xl font-semibold leading-8 ${
            isEmpty || isDisabled
              ? "text-[var(--ant-color-text-secondary)]"
              : "text-[var(--ant-color-text-heading)]"
          } ${href ? "transition-colors group-hover:text-[var(--ant-color-primary)]" : ""}`}
        >
          {value}
        </span>
      </span>
    </div>
  );
  if (!href) return body;
  return (
    <Link href={href} className="group block h-full no-underline" prefetch={false}>
      {body}
    </Link>
  );
}

function AssetStatsCard({ widget, data }: { widget: OverviewWidget; data: OverviewData }) {
  const { t } = useI18n();
  const selectedKeys = Array.isArray(widget.props.asset_keys)
    ? (widget.props.asset_keys as string[])
    : data.assets.map((item) => item.key);
  const items = data.assets.filter((item) => selectedKeys.includes(item.key));

  return (
    // flex-wrap + flex-1：每行自动排满（宽屏 13 项 -> 5+5+3），末行剩余瓦片会拉伸铺满，
    // 不会出现「4×3+1」那种只有一个孤零零小卡的末行。
    <div className="flex flex-wrap gap-3">
      {items.map((item) => (
        <div key={item.key} className="min-w-[200px] flex-1">
          <StatTile
            label={t(item.label)}
            value={item.count}
            icon={ASSET_ICONS[item.key] ?? <DatabaseOutlined />}
            href={item.route}
            tone={ASSET_ICON_TONES[item.key] ?? "neutral"}
          />
        </div>
      ))}
      {items.length === 0 ? <Text type="secondary">{t("未选择任何资产类别")}</Text> : null}
    </div>
  );
}

function TaskSummaryCard({ data }: { data: OverviewData }) {
  const { t } = useI18n();
  const items = [
    { label: t("历史任务总数"), value: data.tasks.total, icon: <HistoryOutlined /> },
    { label: t("队列积压任务数"), value: data.tasks.queue_pending_total, icon: <ClockCircleOutlined /> },
    { label: t("定时任务数"), value: data.tasks.scheduled_tasks, icon: <ScheduleOutlined /> },
  ];
  return (
    <Row gutter={[12, 12]}>
      {items.map((item) => (
        <Col key={item.label} xs={24} sm={8}>
          <StatTile label={item.label} value={item.value} icon={item.icon} />
        </Col>
      ))}
    </Row>
  );
}

function TaskStatesCard({ data }: { data: OverviewData }) {
  const { t } = useI18n();
  if (data.tasks.state_buckets.length === 0) {
    return <Text type="secondary">{t("暂无任务历史记录")}</Text>;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {data.tasks.state_buckets.map((bucket) => (
        <Tag key={bucket.key} color={STATE_COLORS[bucket.key] ?? "default"}>
          {t(bucket.label)} · {bucket.count}
        </Tag>
      ))}
    </div>
  );
}

interface QuickLinkItem {
  label: string;
  href: string;
}

function QuickLinksCard({ widget }: { widget: OverviewWidget }) {
  const { t } = useI18n();
  const links = (Array.isArray(widget.props.links) ? widget.props.links : []) as QuickLinkItem[];
  if (links.length === 0) {
    return <Text type="secondary">{t("尚未配置快捷入口")}</Text>;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {links.map((link, index) => (
        <Link
          key={`${link.href}-${index}`}
          href={link.href}
          prefetch={false}
          className="no-underline"
        >
          <Tag color="blue" style={{ cursor: "pointer", padding: "4px 10px", fontSize: 13 }}>
            {t(link.label)}
          </Tag>
        </Link>
      ))}
    </div>
  );
}

/** 渲染单张配置卡片；未知类型返回 null（前端兜底，不白屏）。 */
export function OverviewWidgetCard({ widget, data }: { widget: OverviewWidget; data: OverviewData }) {
  const { t } = useI18n();
  const title = t(widget.title?.trim() || widgetDefaultTitle(widget.type, t));
  let body: ReactNode = null;
  switch (widget.type) {
    case "asset_stats":
      body = <AssetStatsCard widget={widget} data={data} />;
      break;
    case "task_summary":
      body = <TaskSummaryCard data={data} />;
      break;
    case "task_states":
      body = <TaskStatesCard data={data} />;
      break;
    case "quick_links":
      body = <QuickLinksCard widget={widget} />;
      break;
    default:
      body = null;
  }
  if (body === null) return null;
  return (
    <AntCard title={title} size="small" style={{ height: "100%" }}>
      {body}
    </AntCard>
  );
}
