/**
 * LP 工具广场 · 专属图标组件库
 *
 * 来源：design/tool-square-icons/svg/*.svg（24×24 网格 · 线宽 1.75 · round 端点）
 * 主描边使用 currentColor（继承文本色），强调元素固定品牌蓝 #3261CE。
 * 用法：<LpToolIconLightningCalc size={32} /> 或通过 <LpToolIcon name="lightning-calc" />
 */

import type { CSSProperties } from "react";

export type LpToolIconName =
  // ── 广场与业务计算 ──
  | "square"
  | "lightning-calc"
  | "atp-simulation"
  | "waveform-analysis"
  | "fault-replay"
  | "fault-analysis"
  | "lightning-density"
  | "wind-lightning-density"
  | "lightning-currents"
  | "lightning-retrofit"
  | "lightning-tower"
  | "traveling-wave"
  | "elevation"
  | "elevation-records"
  | "wind-turbine"
  | "wind-farm-calc"
  | "wind-data-prep"
  // ── ATP / 计算引擎 ──
  | "matlab-engine"
  | "atp-params"
  | "atp-param-templates"
  | "atp-test-sets"
  | "atp-test-lines"
  // ── 基础数据 ──
  | "power-lines"
  | "tower-models"
  | "platform-data"
  | "dimensions"
  // ── AI ──
  | "ai-assistant"
  | "ai-models"
  // ── 数据与文件 ──
  | "data-import"
  | "data-export"
  | "files"
  | "documents"
  | "docs-view"
  | "report"
  // ── 系统管理 ──
  | "overview"
  | "users"
  | "roles"
  | "menus"
  | "system-params"
  | "system-messages"
  | "syslog"
  | "task-schedule"
  | "scheduled-tasks"
  | "task-monitor"
  | "workers"
  | "icon-library"
  | "settings"
  // ── 界面与状态语义（v1.2 现场 UI 调研补充）──
  | "voltage-level"
  | "fault-phase"
  | "reclosing"
  | "location-tag"
  | "sample-points"
  | "ng-value"
  | "line-length"
  | "version-tag"
  | "tag"
  | "card-view"
  | "list-view"
  | "status-processing"
  | "status-success"
  | "status-failed"
  | "refresh"
  | "logout"
  // ── 字段与操作语义（v1.3 字段行统一补充）──
  | "sample-count"
  | "peak-value"
  | "polarity"
  | "return-lines"
  | "result-count"
  | "history-record"
  | "search"
  | "plus"
  // ── 操作按钮语义（v1.4 按钮图标统一补充）──
  | "eye"
  | "edit"
  | "more"
  | "delete"
  | "send"
  | "question"
  | "link"
  | "stop"
  | "copy"
  | "key";

export const LP_TOOL_ICON_NAMES: LpToolIconName[] = [
  "square",
  "lightning-calc",
  "atp-simulation",
  "waveform-analysis",
  "fault-replay",
  "fault-analysis",
  "lightning-density",
  "wind-lightning-density",
  "lightning-currents",
  "lightning-retrofit",
  "lightning-tower",
  "traveling-wave",
  "elevation",
  "elevation-records",
  "wind-turbine",
  "wind-farm-calc",
  "wind-data-prep",
  "matlab-engine",
  "atp-params",
  "atp-param-templates",
  "atp-test-sets",
  "atp-test-lines",
  "power-lines",
  "tower-models",
  "platform-data",
  "dimensions",
  "ai-assistant",
  "ai-models",
  "data-import",
  "data-export",
  "files",
  "documents",
  "docs-view",
  "report",
  "overview",
  "users",
  "roles",
  "menus",
  "system-params",
  "system-messages",
  "syslog",
  "task-schedule",
  "scheduled-tasks",
  "task-monitor",
  "workers",
  "icon-library",
  "settings",
  "voltage-level",
  "fault-phase",
  "reclosing",
  "location-tag",
  "sample-points",
  "ng-value",
  "line-length",
  "version-tag",
  "tag",
  "card-view",
  "list-view",
  "status-processing",
  "status-success",
  "status-failed",
  "refresh",
  "logout",
  "sample-count",
  "peak-value",
  "polarity",
  "return-lines",
  "result-count",
  "history-record",
  "search",
  "plus",
  "eye",
  "edit",
  "more",
  "delete",
  "send",
  "question",
  "link",
  "stop",
  "copy",
  "key",
];

export type LpToolIconProps = {
  /** 渲染尺寸（px），档位：16 / 20 / 24 / 32 / 48 */
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
  /**
   * 装饰性用法：图标置于已有语义的容器（如带 aria-label 的图标按钮）内时，
   * 设为 true 使 SVG 变为 aria-hidden，避免图标名覆盖容器语义。
   */
  decorative?: boolean;
};

function createToolIcon(name: LpToolIconName, label: string, paths: React.ReactNode) {
  function Icon({ size = 24, className, style, title, decorative }: LpToolIconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        {...(decorative
          ? { "aria-hidden": true }
          : { role: "img", "aria-label": title ?? label })}
        className={className}
        style={style}
      >
        {title && !decorative ? <title>{title}</title> : null}
        <g
          id={`lp-tool/${name}`}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {paths}
        </g>
      </svg>
    );
  }
  Icon.displayName = `LpToolIcon${name.replace(/(^|-)([a-z])/g, (_, __, c) => c.toUpperCase())}`;
  return Icon;
}

// ─── 各图标路径定义（与 svg/*.svg 严格一致，改动请两处同步） ───

export const LpToolIconSquare = createToolIcon("square", "工具广场", (
  <>
    <rect x="13.5" y="3.5" width="7" height="7" rx="2" />
    <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="2" />
    <rect x="3.5" y="3.5" width="7" height="7" rx="2" stroke="#3261CE" />
  </>
));

export const LpToolIconLightningCalc = createToolIcon("lightning-calc", "防雷计算", (
  <>
    <path d="M7 20.5 L10.8 5.5" />
    <path d="M17 20.5 L13.2 5.5" />
    <path d="M10.8 5.5 H13.2" />
    <path d="M8.6 10.2 H15.4" />
    <path d="M9.7 14.5 H14.3" />
    <path d="M5 20.5 H19" />
    <path d="M13.6 9.5 L10.9 13.9 H13.6 L11 17.8" stroke="#3261CE" />
  </>
));

export const LpToolIconAtpSimulation = createToolIcon("atp-simulation", "ATP 电磁暂态仿真", (
  <>
    <path d="M3 14 H6.5 L8.8 6.5" />
    <path d="M8.8 6.5 L11.5 18.5 L14 9.5 L15.8 14" stroke="#3261CE" />
    <path d="M15.8 14 H21" />
  </>
));

export const LpToolIconWaveformAnalysis = createToolIcon("waveform-analysis", "波形分析", (
  <>
    <path d="M4.5 3.5 V20.5 H21" />
    <path d="M4.5 12 C6.2 5.5 9 5.5 12 12 S17.8 18.5 19.5 12" stroke="#3261CE" />
  </>
));

export const LpToolIconFaultReplay = createToolIcon("fault-replay", "故障复现", (
  <>
    <path d="M12 4 A8 8 0 1 1 5.07 8" />
    <path d="M9.5 2.2 L12 4 L9.5 5.8" />
    <path d="M13.2 8.2 L10.6 13 H13.2 L10.9 17.6" stroke="#3261CE" />
  </>
));

export const LpToolIconLightningDensity = createToolIcon("lightning-density", "雷电流密度", (
  <>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <circle cx="9.2" cy="10.2" r="1.9" fill="#3261CE" stroke="none" />
    <circle cx="14.8" cy="13.2" r="1.3" fill="#3261CE" stroke="none" />
    <circle cx="8.2" cy="15.6" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="16.3" cy="8.3" r="0.9" fill="currentColor" stroke="none" />
  </>
));

export const LpToolIconElevation = createToolIcon("elevation", "高程数据", (
  <>
    <path d="M2.5 20.5 H21.5" />
    <path d="M2.5 20.5 L9.5 7.5 L13.5 15.5" />
    <path d="M11.6 13 L15.5 7.5 L21.5 20.5" />
    <circle cx="18" cy="4.8" r="2.1" stroke="#3261CE" />
  </>
));

export const LpToolIconWindTurbine = createToolIcon("wind-turbine", "风机计算", (
  <>
    <path d="M12 12.8 V20.5" />
    <path d="M8.5 20.5 H15.5" />
    <path d="M12 9.2 L12 4" />
    <path d="M13.56 11.9 L18.06 14.5" />
    <path d="M10.44 11.9 L5.94 14.5" />
    <circle cx="12" cy="11" r="1.8" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconDataImport = createToolIcon("data-import", "数据导入", (
  <>
    <path d="M4 7.2 V17.8 A6 2.3 0 0 0 16 17.8 V7.2" />
    <path d="M4 7.2 A6 2.3 0 0 1 16 7.2" />
    <path d="M4 12.5 A6 2.3 0 0 0 16 12.5" />
    <path d="M18.5 5 V11.8" stroke="#3261CE" />
    <path d="M16.2 9.5 L18.5 11.8 L20.8 9.5" stroke="#3261CE" />
  </>
));

export const LpToolIconDataExport = createToolIcon("data-export", "数据导出", (
  <>
    <path d="M4 7.2 V17.8 A6 2.3 0 0 0 16 17.8 V7.2" />
    <path d="M4 7.2 A6 2.3 0 0 1 16 7.2" />
    <path d="M4 12.5 A6 2.3 0 0 0 16 12.5" />
    <path d="M18.5 11.8 V5" stroke="#3261CE" />
    <path d="M16.2 7.3 L18.5 5 L20.8 7.3" stroke="#3261CE" />
  </>
));

export const LpToolIconTaskSchedule = createToolIcon("task-schedule", "任务调度", (
  <>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 7.5 V12 L15.2 14" stroke="#3261CE" />
  </>
));

export const LpToolIconReport = createToolIcon("report", "报告中心", (
  <>
    <rect x="5.5" y="3.5" width="13" height="17" rx="2" />
    <path d="M8.5 7.5 H15.5" />
    <path d="M9 16.5 V13" />
    <path d="M12 16.5 V9.5" />
    <path d="M15 16.5 V12" />
    <path d="M8.75 16.5 H15.25" stroke="#3261CE" />
  </>
));

export const LpToolIconAiAssistant = createToolIcon("ai-assistant", "AI 助手", (
  <>
    <path d="M3.5 7.5 A3 3 0 0 1 6.5 4.5 H17.5 A3 3 0 0 1 20.5 7.5 V13.5 A3 3 0 0 1 17.5 16.5 H12 L8 20.5 V16.5 H6.5 A3 3 0 0 1 3.5 13.5 Z" />
    <path d="M12 7.2 L12.9 10.6 L16.3 11.5 L12.9 12.4 L12 15.8 L11.1 12.4 L7.7 11.5 L11.1 10.6 Z" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconSettings = createToolIcon("settings", "系统配置", (
  <>
    <path d="M4 7 H11.45" />
    <path d="M16.75 7 H20" />
    <path d="M4 12 H5.25" />
    <path d="M10.55 12 H20" />
    <path d="M4 17 H13.9" />
    <path d="M19.2 17 H20" />
    <circle cx="14.1" cy="7" r="2.3" stroke="#3261CE" />
    <circle cx="7.9" cy="12" r="2.3" stroke="#3261CE" />
    <circle cx="16.55" cy="17" r="2.3" stroke="#3261CE" />
  </>
));

// ─── 第三批图标（界面与状态语义 · 2026-12-31 现场 UI 调研） ───

export const LpToolIconVoltageLevel = createToolIcon("voltage-level", "电压等级", (
  <>
    <path d="M4.5 16.5 H19.5" />
    <path d="M4.5 20.5 H19.5" />
    <path d="M13.6 3.5 L10.4 9.6 H13.4 L11.2 13.6" stroke="#3261CE" />
  </>
));

export const LpToolIconFaultPhase = createToolIcon("fault-phase", "故障相", (
  <>
    <path d="M4 7 H20" />
    <path d="M4 17 H20" />
    <path d="M4 12 H10" />
    <path d="M14 12 H20" />
    <path d="M10 12 L11.4 10.6 L12.6 13.4 L14 12" stroke="#3261CE" />
  </>
));

export const LpToolIconReclosing = createToolIcon("reclosing", "重合闸", (
  <>
    <path d="M4 14.5 H9" />
    <path d="M15 14.5 H20" />
    <path d="M9 14.5 L13.2 8.8" />
    <path d="M13.6 6.3 C15.6 5.3 17.9 6.6 18.7 8.9 M18.7 8.9 L18.4 6.6 M18.7 8.9 L16.5 9.4" stroke="#3261CE" />
  </>
));

export const LpToolIconLocationTag = createToolIcon("location-tag", "地点标签", (
  <>
    <g transform="translate(1.8 1.5) scale(0.85)" strokeWidth={2.06}>
      <path d="M20 10c0 4.993-5.545 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.545 20.193 4 14.993 4 10a8 8 0 0 1 16 0" />
      <circle cx="12" cy="10" r="2.6" stroke="#3261CE" />
    </g>
  </>
));

export const LpToolIconSamplePoints = createToolIcon("sample-points", "有效点数", (
  <>
    <rect x="4.5" y="4.5" width="15" height="15" rx="2" />
    <circle cx="8" cy="8.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="8.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="16" cy="8.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="8" cy="12" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="16" cy="12" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="8" cy="15.8" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="15.8" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="16" cy="15.8" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.5" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconNgValue = createToolIcon("ng-value", "整体Ng", (
  <>
    <circle cx="12" cy="12" r="4.6" />
    <path d="M5.4 8.7 A8.4 8.4 0 0 1 10.7 3.7" />
    <path d="M18.6 15.3 A8.4 8.4 0 0 1 13.3 20.3" />
    <circle cx="12" cy="12" r="1.6" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconLineLength = createToolIcon("line-length", "估算长度", (
  <>
    <path d="M4 12 H20" />
    <path d="M4 9.5 V14.5" />
    <path d="M20 9.5 V14.5" />
    <path d="M6.4 9.6 L4 12 L6.4 14.4" stroke="#3261CE" />
    <path d="M17.6 9.6 L20 12 L17.6 14.4" stroke="#3261CE" />
  </>
));

export const LpToolIconVersionTag = createToolIcon("version-tag", "版本标签", (
  <>
    <path d="M8 4.5 H16 A1.5 1.5 0 0 1 17.5 6 V17" />
    <rect x="4.5" y="7.5" width="11" height="13" rx="2" />
    <path d="M7.2 13.4 L9 15.2 L12.3 11.2" stroke="#3261CE" />
  </>
));

export const LpToolIconTag = createToolIcon("tag", "标签", (
  <>
    <g transform="translate(1.8 1.8) scale(0.85)" strokeWidth={2.06}>
      <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
      <circle cx="7.5" cy="7.5" r="0.8" fill="#3261CE" stroke="none" />
    </g>
  </>
));

export const LpToolIconCardView = createToolIcon("card-view", "卡片视图", (
  <>
    <rect x="5" y="4.5" width="14" height="6.5" rx="1.5" stroke="#3261CE" />
    <rect x="5" y="13" width="14" height="6.5" rx="1.5" />
  </>
));

export const LpToolIconListView = createToolIcon("list-view", "列表视图", (
  <>
    <path d="M9 6.5 H19" />
    <path d="M9 12 H19" stroke="#3261CE" />
    <path d="M9 17.5 H19" />
    <circle cx="5.5" cy="6.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="5.5" cy="12" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="5.5" cy="17.5" r="0.95" fill="currentColor" stroke="none" />
  </>
));

export const LpToolIconStatusProcessing = createToolIcon("status-processing", "处理中", (
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 3.5 A8.5 8.5 0 0 1 20.5 12" stroke="#3261CE" />
  </>
));

export const LpToolIconStatusSuccess = createToolIcon("status-success", "已完成", (
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M8 12.3 L11 15.3 L16.3 9.5" stroke="#3261CE" />
  </>
));

export const LpToolIconStatusFailed = createToolIcon("status-failed", "失败", (
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M9.2 9.2 L14.8 14.8 M14.8 9.2 L9.2 14.8" stroke="#3261CE" />
  </>
));

export const LpToolIconRefresh = createToolIcon("refresh", "刷新", (
  <>
    <g transform="translate(1.65 1.65) scale(0.85)" strokeWidth={2.06}>
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" stroke="#3261CE" />
    </g>
  </>
));

export const LpToolIconLogout = createToolIcon("logout", "退出登录", (
  <>
    <path d="M13.5 4.5 H7 A1.5 1.5 0 0 0 5.5 6 V18 A1.5 1.5 0 0 0 7 19.5 H13.5" />
    <path d="M10.5 12 H19.5" />
    <path d="M17 9.5 L19.5 12 L17 14.5" stroke="#3261CE" />
  </>
));

// ─── 第五批图标（操作按钮语义 · 2026-12-31 按钮图标统一） ───

export const LpToolIconEye = createToolIcon("eye", "查看", (
  <>
    <path d="M3 12 C5.8 7 9 5.2 12 5.2 C15 5.2 18.2 7 21 12 C18.2 17 15 18.8 12 18.8 C9 18.8 5.8 17 3 12 Z" />
    <circle cx="12" cy="12" r="3.2" />
    <circle cx="12" cy="12" r="1.15" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconEdit = createToolIcon("edit", "编辑", (
  <>
    <path d="M16.7 3.9 A2.25 2.25 0 0 1 19.9 7.1 L8.1 18.9 L4.2 19.9 L5.2 16 Z" />
    <path d="M14.6 6 L17.9 9.3" stroke="#3261CE" />
  </>
));

export const LpToolIconMore = createToolIcon("more", "更多", (
  <>
    <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.4" fill="#3261CE" stroke="none" />
    <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
  </>
));

export const LpToolIconDelete = createToolIcon("delete", "删除", (
  <>
    <path d="M4.5 7 H19.5" />
    <path d="M9.5 7 V5.7 A1.2 1.2 0 0 1 10.7 4.5 H13.3 A1.2 1.2 0 0 1 14.5 5.7 V7" />
    <path d="M6 7 L6.9 19 A1.6 1.6 0 0 0 8.5 20.5 H15.5 A1.6 1.6 0 0 0 17.1 19 L18 7" />
    <path d="M10.1 10.6 V16.9 M13.9 10.6 V16.9" stroke="#3261CE" />
  </>
));

export const LpToolIconSend = createToolIcon("send", "发送", (
  <>
    <path d="M20.8 3.2 L14 20.8 L10.4 13.2 L3.2 9.6 Z" />
    <path d="M20.8 3.2 L11 12.6" stroke="#3261CE" />
  </>
));

export const LpToolIconQuestion = createToolIcon("question", "帮助", (
  <>
    <circle cx="12" cy="12" r="8.25" />
    <path d="M9.5 9.6 A2.55 2.55 0 1 1 12.7 12.2 C12.2 12.55 12 12.95 12 13.5" stroke="#3261CE" />
    <circle cx="12" cy="16.9" r="1.15" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconLink = createToolIcon("link", "链接", (
  <>
    <path d="M10 7 L12.6 4.4 A3.6 3.6 0 0 1 17.8 9.6 L15.2 12.2" />
    <path d="M14 17 L11.4 19.6 A3.6 3.6 0 0 1 6.2 14.4 L8.8 11.8" />
    <path d="M9.4 14.6 L14.6 9.4" stroke="#3261CE" />
  </>
));

export const LpToolIconStop = createToolIcon("stop", "终止", (
  <>
    <circle cx="12" cy="12" r="8.25" />
    <rect x="9.4" y="9.4" width="5.2" height="5.2" rx="1.2" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconCopy = createToolIcon("copy", "复制", (
  <>
    <rect x="8.6" y="8.6" width="11.4" height="11.4" rx="2" stroke="#3261CE" />
    <path d="M15.6 8.6 V6 A1.9 1.9 0 0 0 13.7 4.1 H6 A1.9 1.9 0 0 0 4.1 6 V13.7 A1.9 1.9 0 0 0 6 15.6 H8.6" />
  </>
));

export const LpToolIconKey = createToolIcon("key", "密钥", (
  <>
    <circle cx="7.2" cy="12" r="3.7" />
    <path d="M10.9 12 H20.3" />
    <path d="M16.4 12 V15.2" stroke="#3261CE" />
    <path d="M20.3 12 V14.4" stroke="#3261CE" />
  </>
));

// ─── 第四批图标（字段与操作语义 · 2026-12-31 字段行统一） ───

export const LpToolIconSampleCount = createToolIcon("sample-count", "采样点数", (
  <>
    <path d="M9 4.5 V19.5" />
    <path d="M15 4.5 V19.5" />
    <path d="M5.5 8 H18.5" />
    <path d="M5.5 16 H18.5" />
  </>
));

export const LpToolIconPeakValue = createToolIcon("peak-value", "峰值", (
  <>
    <path d="M4 16 C6.5 16 7.5 15.5 9 14 C10.5 12.5 11 7 12 7 C13 7 13.5 12.5 15 14 C16.5 15.5 17.5 16 20 16" />
    <circle cx="12" cy="7" r="1.35" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconPolarity = createToolIcon("polarity", "极性", (
  <>
    <path d="M12 4 V9 M9.5 6.5 H14.5" stroke="#3261CE" />
    <path d="M9.5 17.5 H14.5" />
  </>
));

export const LpToolIconReturnLines = createToolIcon("return-lines", "回游线路数", (
  <>
    <path d="M4 12 H10.5" />
    <path d="M10.5 12 C13.5 12 14 8 17.5 8 H19" />
    <path d="M10.5 12 C13.5 12 14 16 17.5 16 H19" stroke="#3261CE" />
    <circle cx="20" cy="8" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="20" cy="16" r="0.95" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconResultCount = createToolIcon("result-count", "结果数", (
  <>
    <path d="M5 20.5 H19" />
    <path d="M8.5 20.5 V11" />
    <path d="M12 20.5 V14.5" />
    <path d="M15.5 20.5 V6.5" stroke="#3261CE" />
  </>
));

export const LpToolIconHistoryRecord = createToolIcon("history-record", "历史记录", (
  <>
    <path d="M12 4.5 A7.5 7.5 0 1 0 19.5 12" />
    <path d="M14.2 2.7 L11.9 4.5 L14.2 6.3" />
    <path d="M12 8.5 V12 L14.6 13.6" stroke="#3261CE" />
  </>
));

export const LpToolIconSearch = createToolIcon("search", "搜索", (
  <>
    <circle cx="11" cy="11" r="5.5" />
    <path d="M15.1 15.1 L19.5 19.5" />
  </>
));

export const LpToolIconPlus = createToolIcon("plus", "新建", (
  <>
    <path d="M12 5 V19" />
    <path d="M5 12 H19" />
  </>
));

// ─── 第二批图标（覆盖系统全部功能域，2026-12-31） ───

export const LpToolIconOverview = createToolIcon("overview", "系统总览", (
  <>
    <path d="M4.5 16.5 A8 8 0 1 1 19.5 16.5" />
    <path d="M12 13.7 L16.5 9.5" stroke="#3261CE" />
    <circle cx="12" cy="13.7" r="1.5" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconPowerLines = createToolIcon("power-lines", "线路管理", (
  <>
    <path d="M4 20.5 L6.5 6.5" />
    <path d="M9 20.5 L6.5 6.5" />
    <path d="M5.2 10.5 H7.8" />
    <path d="M15 20.5 L17.5 6.5" />
    <path d="M20 20.5 L17.5 6.5" />
    <path d="M16.2 10.5 H18.8" />
    <path d="M3 20.5 H21" />
    <path d="M6.5 6.5 C9.5 10 14.5 10 17.5 6.5" stroke="#3261CE" />
  </>
));

export const LpToolIconTowerModels = createToolIcon("tower-models", "杆塔模型", (
  <>
    <path d="M7 20.5 L10.5 4.5" />
    <path d="M17 20.5 L13.5 4.5" />
    <path d="M10.5 4.5 H13.5" />
    <path d="M8.4 8.5 H15.6" />
    <path d="M9.5 12 H14.5" />
    <path d="M10.6 15.5 H13.4" />
    <path d="M5 20.5 H19" />
    <path d="M9 8.5 V10.3 M15 8.5 V10.3" stroke="#3261CE" />
  </>
));

export const LpToolIconLightningCurrents = createToolIcon("lightning-currents", "雷电流", (
  <>
    <path d="M13.9 3.5 L10.9 9.5 H13.9 L11.3 15.4" />
    <path d="M3 17.5 H21" />
    <path d="M18.4 15.2 L20.9 17.5 L18.4 19.8" stroke="#3261CE" />
  </>
));

export const LpToolIconLightningRetrofit = createToolIcon("lightning-retrofit", "防雷改造", (
  <>
    <path d="M12 3.5 L19 6.3 V11.3 C19 16.3 15.9 19.7 12 21 C8.1 19.7 5 16.3 5 11.3 V6.3 Z" />
    <path d="M12.8 8 L10.4 12.5 H12.8 L10.9 16.5" stroke="#3261CE" />
  </>
));

export const LpToolIconLightningTower = createToolIcon("lightning-tower", "杆塔雷击", (
  <>
    <path d="M7.5 20.5 L9.8 9" />
    <path d="M16.5 20.5 L14.2 9" />
    <path d="M9.8 9 H14.2" />
    <path d="M8.8 12 H15.2" />
    <path d="M5.5 20.5 H18.5" />
    <path d="M12 3.5 V8.5" stroke="#3261CE" />
    <path d="M9.9 6.4 L12 8.5 L14.1 6.4" stroke="#3261CE" />
  </>
));

export const LpToolIconTravelingWave = createToolIcon("traveling-wave", "行波", (
  <>
    <path d="M3 12 C5.4 7.4 8.1 7.4 10.5 12 C12.9 16.6 15.6 16.6 18 12" />
    <path d="M18 12 H21 M18.9 9.9 L21 12 L18.9 14.2" stroke="#3261CE" />
  </>
));

export const LpToolIconFaultAnalysis = createToolIcon("fault-analysis", "故障分析", (
  <>
    <circle cx="10" cy="10.5" r="5.5" />
    <path d="M14.3 14.8 L19.3 19.8" />
    <path d="M6.6 12 C7.7 8.4 9.1 8.4 10.2 12 C11.3 15.6 12.7 15.6 13.8 12" stroke="#3261CE" />
  </>
));

export const LpToolIconWindFarmCalc = createToolIcon("wind-farm-calc", "风电场计算", (
  <>
    <path d="M3 20.5 H21" />
    <path d="M8 10.9 V20.5" />
    <path d="M5.5 20.5 H10.5" />
    <path d="M8 7.1 V4.8" />
    <path d="M9.65 9.95 L11.64 11.1" />
    <path d="M6.35 9.95 L4.36 11.1" />
    <circle cx="8" cy="9" r="1.4" fill="#3261CE" stroke="none" />
    <path d="M17 15.1 V20.5" />
    <path d="M14.7 20.5 H19.3" />
    <path d="M17 11.9 V10.3" />
    <path d="M18.39 14.3 L19.77 15.1" />
    <path d="M15.61 14.3 L14.23 15.1" />
    <circle cx="17" cy="13.5" r="1.1" fill="currentColor" stroke="none" />
  </>
));

export const LpToolIconWindDataPrep = createToolIcon("wind-data-prep", "风数据预处理", (
  <>
    <path d="M4.5 4.5 H19.5 L13.5 12 V19.5 H10.5 V12 Z" />
    <circle cx="12" cy="8.6" r="1.6" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconWindLightningDensity = createToolIcon("wind-lightning-density", "地闪密度统计（风电）", (
  <>
    <path transform="translate(1.8 1.75) scale(0.85)" strokeWidth={2.06} d="M17.5 19 H9 a7 7 0 1 1 6.71-9 h1.79 a4.5 4.5 0 1 1 0 9 Z" />
    <path d="M13 9.4 L10.9 13.2 H13.3 L11.4 16.6" stroke="#3261CE" />
  </>
));

export const LpToolIconMatlabEngine = createToolIcon("matlab-engine", "MATLAB 引擎", (
  <>
    <path d="M8 4.5 H5.5 V19.5 H8" />
    <path d="M16 4.5 H18.5 V19.5 H16" />
    <path d="M8.3 13.5 C9.4 9.8 11 9.8 12 13.5 S14.6 17.2 15.7 13.5" stroke="#3261CE" />
  </>
));

export const LpToolIconAtpParams = createToolIcon("atp-params", "ATP 参数", (
  <>
    <path d="M4.5 3.5 V20.5 H20.5" />
    <path d="M6.5 18 C8.5 18 9 6.5 12 6.5 C15 6.5 15.5 18 17.5 18" stroke="#3261CE" />
  </>
));

export const LpToolIconAtpParamTemplates = createToolIcon("atp-param-templates", "ATP 参数模板", (
  <>
    <path d="M15.5 6.5 V5.8 A1.8 1.8 0 0 0 13.7 4 H6.3 A1.8 1.8 0 0 0 4.5 5.8 V13.6 A1.8 1.8 0 0 0 6.3 15.4 H7" />
    <rect x="7.5" y="9" width="11.5" height="11.5" rx="1.8" />
    <path d="M10.5 13 H16 M10.5 16.5 H14" stroke="#3261CE" />
  </>
));

export const LpToolIconAtpTestSets = createToolIcon("atp-test-sets", "ATP 测试集", (
  <>
    <rect x="5" y="4.5" width="14" height="16" rx="2" />
    <path d="M9.5 4.5 V4 A1 1 0 0 1 10.5 3 H13.5 A1 1 0 0 1 14.5 4 V4.5" />
    <path d="M8 9.7 L9.6 11.3 L12.4 8.1" stroke="#3261CE" />
    <path d="M14 9.7 H16" />
    <path d="M8 13.6 L9.6 15.2 L12.4 12" />
    <path d="M14 13.6 H16" />
    <path d="M8 17.5 H12.4" />
    <path d="M14 17.5 H16" />
  </>
));

export const LpToolIconAtpTestLines = createToolIcon("atp-test-lines", "ATP 测试线路", (
  <>
    <circle cx="7" cy="14.5" r="1.7" />
    <circle cx="17" cy="14.5" r="1.7" />
    <path d="M8.7 14.5 H15.3" />
    <path d="M5.5 9.5 C7.3 5.9 9.7 5.9 11.5 9.5 C13.3 13.1 15.7 13.1 17.5 9.5" stroke="#3261CE" />
  </>
));

export const LpToolIconTaskMonitor = createToolIcon("task-monitor", "任务监控", (
  <>
    <rect x="4" y="4" width="16" height="14.5" rx="2" />
    <path d="M9.5 20.5 H14.5" />
    <path d="M12 18.5 V20.5" />
    <path d="M6.5 11.8 H9 L10.5 8 L12.5 14.5 L14 10 L15 11.8 H17.5" stroke="#3261CE" />
  </>
));

export const LpToolIconScheduledTasks = createToolIcon("scheduled-tasks", "定时任务", (
  <>
    <rect x="4" y="5" width="16" height="15.5" rx="2" />
    <path d="M8 3.5 V6.5" />
    <path d="M16 3.5 V6.5" />
    <path d="M4 9.5 H20" />
    <circle cx="12" cy="15" r="3" stroke="#3261CE" />
    <path d="M12 13.2 V15 L13.6 15.8" stroke="#3261CE" />
  </>
));

export const LpToolIconWorkers = createToolIcon("workers", "计算节点", (
  <>
    <rect x="4.5" y="4.5" width="15" height="6.5" rx="1.5" />
    <rect x="4.5" y="13" width="15" height="6.5" rx="1.5" />
    <circle cx="7.5" cy="7.75" r="1.1" fill="#3261CE" stroke="none" />
    <circle cx="7.5" cy="16.25" r="1.1" fill="currentColor" stroke="none" />
    <path d="M11 7.75 H16.5" />
    <path d="M11 16.25 H16.5" />
  </>
));

export const LpToolIconUsers = createToolIcon("users", "用户管理", (
  <>
    <circle cx="9" cy="8.2" r="3" />
    <path d="M4 20.5 C4 16 6.3 14.5 9 14.5 C11.7 14.5 14 16 14 20.5" />
    <circle cx="16.8" cy="9.4" r="2.4" stroke="#3261CE" />
    <path d="M15.2 20.5 C15.2 16.8 16.5 15.2 18.4 15.2" stroke="#3261CE" />
  </>
));

export const LpToolIconRoles = createToolIcon("roles", "权限管理", (
  <>
    <rect x="6" y="10.5" width="12" height="9.5" rx="2" />
    <path d="M9 10.5 V8 A3 3 0 0 1 15 8 V10.5" />
    <circle cx="12" cy="14.6" r="1.9" stroke="#3261CE" />
    <path d="M12 16.5 V18.3" stroke="#3261CE" />
  </>
));

export const LpToolIconMenus = createToolIcon("menus", "菜单管理", (
  <>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M9.5 4.5 V19.5" />
    <path d="M5.8 8.2 H7.4" />
    <path d="M5.8 12 H7.4" />
    <path d="M12.5 8.2 H17.5" />
    <path d="M12.5 12 H15.5" />
    <path d="M5.8 15.8 H7.4 M12.5 15.8 H17.5" stroke="#3261CE" />
  </>
));

export const LpToolIconSystemParams = createToolIcon("system-params", "系统参数", (
  <>
    <path d="M12 4 L18.93 8 V16 L12 20 L5.07 16 V8 Z" />
    <circle cx="12" cy="12" r="3.4" stroke="#3261CE" />
  </>
));

export const LpToolIconSystemMessages = createToolIcon("system-messages", "消息通知", (
  <>
    <path d="M12 3.5 C9.2 3.5 7.6 5.7 7.6 8.5 V12.3 C7.6 13.5 6.9 14.9 5.9 15.9 C5.2 16.6 5.6 17.8 6.6 17.8 H17.4 C18.4 17.8 18.8 16.6 18.1 15.9 C17.1 14.9 16.4 13.5 16.4 12.3 V8.5 C16.4 5.7 14.8 3.5 12 3.5 Z" />
    <path d="M13.4 19.6 A2 2 0 0 1 10.6 19.6" stroke="#3261CE" />
  </>
));

export const LpToolIconSyslog = createToolIcon("syslog", "审计日志", (
  <>
    <rect x="5.5" y="3.5" width="13" height="17" rx="2" />
    <path d="M8.5 8 H15.5" />
    <path d="M8.5 11.5 H13.5" />
    <circle cx="12" cy="15.8" r="2.6" stroke="#3261CE" />
    <path d="M10.9 15.8 L11.7 16.6 L13.3 14.9" stroke="#3261CE" />
  </>
));

export const LpToolIconFiles = createToolIcon("files", "文件管理", (
  <>
    <path d="M3.5 17.5 V6.3 A1.8 1.8 0 0 1 5.3 4.5 H9.3 L11.5 7 H18.7 A1.8 1.8 0 0 1 20.5 8.8 V17.5 A1.8 1.8 0 0 1 18.7 19.3 H5.3 A1.8 1.8 0 0 1 3.5 17.5 Z" />
    <path d="M3.5 9.2 H20.5" stroke="#3261CE" />
  </>
));

export const LpToolIconDocuments = createToolIcon("documents", "文档管理", (
  <>
    <path d="M3.5 4.5 H8 A3.5 3.5 0 0 1 11.5 8 V20 A2.8 2.8 0 0 0 8.7 17.2 H3.5 Z" />
    <path d="M20.5 4.5 H16 A3.5 3.5 0 0 0 12.5 8 V20 A2.8 2.8 0 0 1 15.3 17.2 H20.5 Z" stroke="#3261CE" />
    <path d="M12 8 V20" />
  </>
));

export const LpToolIconDocsView = createToolIcon("docs-view", "文档查看", (
  <>
    <rect x="4.5" y="3.5" width="12" height="17" rx="2" />
    <path d="M7.3 12.5 C8.7 10.2 12.3 10.2 13.7 12.5 C12.3 14.8 8.7 14.8 7.3 12.5 Z" />
    <circle cx="10.5" cy="12.5" r="1.15" fill="#3261CE" stroke="none" />
  </>
));

export const LpToolIconPlatformData = createToolIcon("platform-data", "平台数据", (
  <>
    <rect x="4" y="4.5" width="16" height="15" rx="2" />
    <path d="M9.3 4.5 V19.5" />
    <path d="M14.7 4.5 V19.5" />
    <path d="M4 10 H20" stroke="#3261CE" />
    <path d="M4 15 H20" />
  </>
));

export const LpToolIconIconLibrary = createToolIcon("icon-library", "图标库", (
  <>
    <rect x="4" y="4" width="6.4" height="6.4" rx="1.4" />
    <path d="M17.2 4.4 L20.6 10.4 H13.8 Z" stroke="#3261CE" />
    <circle cx="7.2" cy="17" r="3.2" />
    <path d="M17.2 13.4 L20.8 17 L17.2 20.6 L13.6 17 Z" />
  </>
));

export const LpToolIconDimensions = createToolIcon("dimensions", "维度管理", (
  <>
    <path d="M4 5.5 V11.5" />
    <path d="M20 5.5 V11.5" />
    <path d="M4 8.5 H20" />
    <path d="M6.4 6.2 L4 8.5 L6.4 10.8 M17.6 6.2 L20 8.5 L17.6 10.8" stroke="#3261CE" />
    <path d="M8 14 V19.5" />
    <path d="M16 14 V19.5" />
    <path d="M8 16.75 H16" />
    <path d="M9.8 15.3 L8 16.75 L9.8 18.2 M14.2 15.3 L16 16.75 L14.2 18.2" />
  </>
));

export const LpToolIconElevationRecords = createToolIcon("elevation-records", "高程记录", (
  <>
    <path d="M3.5 9 C6.5 6.8 9.5 7.2 12 8.7 C14.8 10.3 17.8 10.6 20.5 8.6" />
    <path d="M3.5 13.5 C6.5 11.3 9.5 11.7 12 13.2 C14.8 14.8 17.8 15.1 20.5 13.1" stroke="#3261CE" />
    <path d="M3.5 18 C6.5 15.8 9.5 16.2 12 17.7 C14.8 19.3 17.8 19.6 20.5 17.6" />
  </>
));

export const LpToolIconAiModels = createToolIcon("ai-models", "AI 模型管理", (
  <>
    <rect x="7" y="7" width="10" height="10" rx="1.8" />
    <path d="M9.7 7 V4.6" />
    <path d="M14.3 7 V4.6" />
    <path d="M9.7 17 V19.4" />
    <path d="M14.3 17 V19.4" />
    <path d="M7 9.7 H4.6" />
    <path d="M7 14.3 H4.6" />
    <path d="M17 9.7 H19.6" />
    <path d="M17 14.3 H19.6" />
    <rect x="10" y="10" width="4" height="4" rx="1" stroke="#3261CE" />
  </>
));

/** 名称 → 组件映射 */
export const LP_TOOL_ICON_MAP: Record<LpToolIconName, React.ComponentType<LpToolIconProps>> = {
  square: LpToolIconSquare,
  "lightning-calc": LpToolIconLightningCalc,
  "atp-simulation": LpToolIconAtpSimulation,
  "waveform-analysis": LpToolIconWaveformAnalysis,
  "fault-replay": LpToolIconFaultReplay,
  "lightning-density": LpToolIconLightningDensity,
  elevation: LpToolIconElevation,
  "wind-turbine": LpToolIconWindTurbine,
  "data-import": LpToolIconDataImport,
  "data-export": LpToolIconDataExport,
  "task-schedule": LpToolIconTaskSchedule,
  report: LpToolIconReport,
  "ai-assistant": LpToolIconAiAssistant,
  "ai-models": LpToolIconAiModels,
  settings: LpToolIconSettings,
  "voltage-level": LpToolIconVoltageLevel,
  "fault-phase": LpToolIconFaultPhase,
  reclosing: LpToolIconReclosing,
  "location-tag": LpToolIconLocationTag,
  "sample-points": LpToolIconSamplePoints,
  "ng-value": LpToolIconNgValue,
  "line-length": LpToolIconLineLength,
  "version-tag": LpToolIconVersionTag,
  tag: LpToolIconTag,
  "card-view": LpToolIconCardView,
  "list-view": LpToolIconListView,
  "status-processing": LpToolIconStatusProcessing,
  "status-success": LpToolIconStatusSuccess,
  "status-failed": LpToolIconStatusFailed,
  refresh: LpToolIconRefresh,
  logout: LpToolIconLogout,
  eye: LpToolIconEye,
  edit: LpToolIconEdit,
  more: LpToolIconMore,
  delete: LpToolIconDelete,
  send: LpToolIconSend,
  question: LpToolIconQuestion,
  link: LpToolIconLink,
  stop: LpToolIconStop,
  copy: LpToolIconCopy,
  key: LpToolIconKey,
  "sample-count": LpToolIconSampleCount,
  "peak-value": LpToolIconPeakValue,
  polarity: LpToolIconPolarity,
  "return-lines": LpToolIconReturnLines,
  "result-count": LpToolIconResultCount,
  "history-record": LpToolIconHistoryRecord,
  search: LpToolIconSearch,
  plus: LpToolIconPlus,
  overview: LpToolIconOverview,
  "power-lines": LpToolIconPowerLines,
  "tower-models": LpToolIconTowerModels,
  "lightning-currents": LpToolIconLightningCurrents,
  "lightning-retrofit": LpToolIconLightningRetrofit,
  "lightning-tower": LpToolIconLightningTower,
  "traveling-wave": LpToolIconTravelingWave,
  "fault-analysis": LpToolIconFaultAnalysis,
  "wind-farm-calc": LpToolIconWindFarmCalc,
  "wind-data-prep": LpToolIconWindDataPrep,
  "wind-lightning-density": LpToolIconWindLightningDensity,
  "matlab-engine": LpToolIconMatlabEngine,
  "atp-params": LpToolIconAtpParams,
  "atp-param-templates": LpToolIconAtpParamTemplates,
  "atp-test-sets": LpToolIconAtpTestSets,
  "atp-test-lines": LpToolIconAtpTestLines,
  users: LpToolIconUsers,
  roles: LpToolIconRoles,
  menus: LpToolIconMenus,
  "system-params": LpToolIconSystemParams,
  "system-messages": LpToolIconSystemMessages,
  syslog: LpToolIconSyslog,
  "task-monitor": LpToolIconTaskMonitor,
  "scheduled-tasks": LpToolIconScheduledTasks,
  workers: LpToolIconWorkers,
  files: LpToolIconFiles,
  documents: LpToolIconDocuments,
  "docs-view": LpToolIconDocsView,
  "platform-data": LpToolIconPlatformData,
  "icon-library": LpToolIconIconLibrary,
  dimensions: LpToolIconDimensions,
  "elevation-records": LpToolIconElevationRecords,
};

export function LpToolIcon({ name, ...props }: LpToolIconProps & { name: LpToolIconName }) {
  const Comp = LP_TOOL_ICON_MAP[name];
  return Comp ? <Comp {...props} /> : null;
}
