"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Button,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Typography,
  type TableColumnsType,
} from "antd";


import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { AdminStatusIndicator } from "@/components/admin-status-indicator";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { readApiError } from "@/lib/api";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import type { ScheduledTaskListResponse, ScheduledTaskRunResponse, ScheduledTaskSummary } from "@/types/auth";

type StatusFilter = "all" | "enabled" | "disabled" | ScheduledTaskSummary["status"];

type FormState = {
  task_key: string;
  name: string;
  description: string;
  cron_expression: string;
  timezone: string;
  retain_days: number;
  enabled: boolean;
};


const STATUS_FILTER_OPTIONS = [
  { label: "全部", value: "all" },
  { label: "已启用", value: "enabled" },
  { label: "已禁用", value: "disabled" },
  { label: "空闲", value: "idle" },
  { label: "已排队", value: "queued" },
  { label: "运行中", value: "running" },
  { label: "成功", value: "success" },
  { label: "失败", value: "failed" },
] as const satisfies ReadonlyArray<{ label: string; value: StatusFilter }>;

const TIMEZONE_OPTIONS = [
  { label: "Asia/Shanghai", value: "Asia/Shanghai" },
  { label: "UTC", value: "UTC" },
] as const;

const LIST_TAB_KEY = "list";

const TABLE_MIN_SCROLL_Y = 180;
const TABLE_FALLBACK_RESERVE = 220;
const TABLE_EXTRA_HEIGHT = 15;

function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  return date.toLocaleString();
}

function renderStatus(value: ScheduledTaskSummary["status"], t: (s: string) => string = (s) => s) {
  if (value === "success") {
    return <AdminStatusIndicator tone="success">{t("成功")}</AdminStatusIndicator>;
  }
  if (value === "failed") {
    return <AdminStatusIndicator tone="error">{t("失败")}</AdminStatusIndicator>;
  }
  if (value === "running") {
    return <AdminStatusIndicator tone="running" pulsing>{t("运行中")}</AdminStatusIndicator>;
  }
  if (value === "queued") {
    return <AdminStatusIndicator tone="running">{t("已排队")}</AdminStatusIndicator>;
  }
  if (value === "disabled") {
    return <AdminStatusIndicator tone="neutral">{t("已禁用")}</AdminStatusIndicator>;
  }
  return <AdminStatusIndicator tone="neutral">{t("空闲")}</AdminStatusIndicator>;
}

function renderTaskType(value: ScheduledTaskSummary["task_type"], t: (s: string) => string = (s) => s) {
  if (value === "syslog_cleanup") {
    return t("系统日志清理");
  }
  if (value === "fl_run_cleanup") {
    return t("防雷计算产物清理");
  }
  if (value === "atp_runs_cleanup") {
    return t("ATP 运行目录清理");
  }
  if (value === "raster_cache_cleanup") {
    return t("DEM 栅格缓存清理");
  }
  return value;
}

function formatBytes(value: unknown): string {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

/** 把后端清理任务的 last_result_json 摘要成一行，供结果列直接展示。 */
function describeLastResult(result: Record<string, unknown> | undefined, t: (s: string) => string): string {
  if (!result || typeof result !== "object") {
    return "";
  }
  const parts: string[] = [];
  if (result.scanned !== undefined) {
    parts.push(`${t("扫描")} ${Number(result.scanned) || 0}`);
  }
  if (result.deleted_count !== undefined) {
    parts.push(`${t("删除")} ${Number(result.deleted_count) || 0}`);
  }
  if (result.freed_bytes !== undefined) {
    parts.push(`${t("释放")} ${formatBytes(result.freed_bytes)}`);
  }
  return parts.join(" / ");
}

const CRON_MONTH_LABELS = [
  "一月", "二月", "三月", "四月", "五月", "六月",
  "七月", "八月", "九月", "十月", "十一月", "十二月",
];
const CRON_WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const CRON_MONTH_NAMES_EN = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const CRON_WEEKDAY_NAMES_EN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

type CronPart = "minute" | "hour" | "dom" | "month" | "dow";

function cronPartUnit(part: CronPart): string {
  if (part === "minute") return "分钟";
  if (part === "hour") return "小时";
  if (part === "dom") return "日";
  if (part === "month") return "月";
  return "天";
}

function cronValueLabel(part: CronPart, raw: string): string {
  const upper = raw.toUpperCase();
  if (part === "month") {
    const nameIndex = CRON_MONTH_NAMES_EN.indexOf(upper);
    if (nameIndex >= 0) {
      return CRON_MONTH_LABELS[nameIndex];
    }
  }
  if (part === "dow") {
    const nameIndex = CRON_WEEKDAY_NAMES_EN.indexOf(upper);
    if (nameIndex >= 0) {
      return CRON_WEEKDAY_LABELS[nameIndex];
    }
  }

  const value = Number(raw);
  if (Number.isNaN(value)) {
    return raw;
  }
  if (part === "month") {
    return CRON_MONTH_LABELS[value - 1] ?? raw;
  }
  if (part === "dow") {
    // 标准 cron 中 0 和 7 都表示周日
    return CRON_WEEKDAY_LABELS[value % 7] ?? raw;
  }
  if (part === "minute" || part === "hour") {
    return String(value).padStart(2, "0");
  }
  return String(value);
}

/** 把单个 cron 字段的列表 / 区间 / 步长翻译为中文片段。 */
function describeCronField(field: string, part: CronPart): string {
  const unit = cronPartUnit(part);
  return field.split(",").map((piece) => {
    const [range, step] = piece.split("/");
    if (range === "*") {
      return step ? `每 ${step} ${unit}` : "每";
    }
    let base: string;
    if (range.includes("-")) {
      const [from, to] = range.split("-");
      base = `${cronValueLabel(part, from)}至${cronValueLabel(part, to)}`;
    } else {
      base = cronValueLabel(part, range);
    }
    return step ? `${base}起每 ${step} ${unit}` : base;
  }).join("、");
}

/** 把标准 5 段 cron 表达式翻译为人类可读的中文描述（解析失败时返回空串/提示，不影响原表达式展示）。 */
function describeCron(expression: string): string {
  const fields = (expression ?? "").trim().split(/\s+/).filter(Boolean);
  if (fields.length === 0) {
    return "";
  }
  if (fields.length !== 5) {
    return "无法识别的 Cron 表达式";
  }

  const [minute, hour, dom, month, dow] = fields;
  const stepOf = (value: string): number | null => {
    const matched = /^\*\/(\d+)$/.exec(value);
    return matched ? Number(matched[1]) : null;
  };
  const minuteStep = stepOf(minute);
  const hourStep = stepOf(hour);

  // 高频表达式给出简短描述，避免“每天 每分钟”这类累赘表述
  if (dom === "*" && month === "*" && dow === "*") {
    if (minute === "*" && hour === "*") {
      return "每分钟";
    }
    if (minuteStep !== null && hour === "*") {
      return `每 ${minuteStep} 分钟`;
    }
    if (hourStep !== null && minute === "*") {
      return `每 ${hourStep} 小时`;
    }
  }

  let day: string;
  if (month !== "*") {
    day = `每年${describeCronField(month, "month")}`;
    if (dom !== "*") {
      day += `${describeCronField(dom, "dom")}日`;
    }
    if (dow !== "*") {
      day += `的${describeCronField(dow, "dow")}`;
    }
  } else if (dom !== "*") {
    day = `每月${describeCronField(dom, "dom")}日`;
    if (dow !== "*") {
      day += `或${describeCronField(dow, "dow")}`;
    }
  } else if (dow !== "*") {
    day = `每${describeCronField(dow, "dow")}`;
  } else {
    day = "每天";
  }

  let time: string;
  if (minuteStep !== null) {
    time = `${describeCronField(hour, "hour")}时的每 ${minuteStep} 分钟`;
  } else if (hourStep !== null) {
    time = minute === "0"
      ? `每 ${hourStep} 小时`
      : `每 ${hourStep} 小时的第 ${describeCronField(minute, "minute")} 分钟`;
  } else if (hour === "*") {
    time = `每小时的第 ${describeCronField(minute, "minute")} 分钟`;
  } else if (minute === "*") {
    time = `${describeCronField(hour, "hour")}时每分钟`;
  } else {
    time = `${describeCronField(hour, "hour")}:${describeCronField(minute, "minute")}`;
  }

  return `${day} ${time}`;
}

export default function AdminScheduledTasksPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const [formApi] = Form.useForm<FormState>();
  // 编辑弹窗里实时预览 cron 含义，保存前就能看出表达式写错没有
  const cronPreview = Form.useWatch("cron_expression", formApi);

  const [keywordInput, setKeywordInput] = useState("");
  const [keyword, setKeyword] = useState("");
  // 手动刷新计数：每次点击「查询」都自增并作为 queryKey 的一部分，强制走一次接口，
  // 即使关键词/状态筛选未变化、或目标结果此前已被 react-query 缓存，也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [tableScrollY, setTableScrollY] = useState(TABLE_MIN_SCROLL_Y);
  const [runningId, setRunningId] = useState<number | null>(null);
  // 前端分页（列表接口一次性全量返回，由 Table 本地翻页）
  const [tablePagination, setTablePagination] = useState({ current: 1, pageSize: 20 });
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);

  const canRead = hasPermission("celery.read") || hasPermission("celery.manage");
  const canManage = hasPermission("celery.manage");

  const listPath = useMemo(() => {
    const params = new URLSearchParams();
    if (keyword.trim()) {
      params.set("keyword", keyword.trim());
    }
    if (statusFilter !== "all") {
      params.set("status", statusFilter);
    }
    const qs = params.toString();
    return `/api/v1/admin/scheduled-tasks${qs ? `?${qs}` : ""}`;
  }, [keyword, statusFilter]);

  const listQuery = useQuery({
    queryKey: [listPath, searchNonce],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth(listPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as ScheduledTaskListResponse;
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免每次点击查询/刷新时列表闪空
    placeholderData: (previousData) => previousData,
  });

  // 全局智能助手页面上下文：定时任务管理
  const scheduledTasks = listQuery.data?.items ?? [];
  const editingTask = editingId != null ? scheduledTasks.find((item) => item.id === editingId) ?? null : null;
  useAssistantPageContext({
    page_title: "定时任务管理",
    summary: editingTask
      ? `正在编辑定时任务「${editingTask.name}」（Cron：${editingTask.cron_expression}，时区：${editingTask.timezone}，保留天数：${editingTask.retain_days}，${editingTask.enabled ? "已启用" : "已禁用"}）`
      : `定时任务管理页面，共 ${listQuery.data?.total ?? scheduledTasks.length} 个任务，可调整 Cron、保留天数与启用状态或手动触发执行`,
    data: editingTask
      ? {
          task_id: editingTask.id,
          task_key: editingTask.task_key,
          name: editingTask.name,
          task_type: editingTask.task_type,
          cron_expression: editingTask.cron_expression,
          timezone: editingTask.timezone,
          retain_days: editingTask.retain_days,
          enabled: editingTask.enabled,
          status: editingTask.status,
        }
      : { total: listQuery.data?.total ?? scheduledTasks.length },
  });

  const handleSearch = () => {
    // 每次点击「查询」都强制触发一次接口请求：searchNonce 作为 queryKey 的一部分自增，
    // 即便关键词/状态筛选均未变化（旧实现仅 invalidateQueries，目标 key 已被 react-query
    // 缓存时会短路不发请求）也会产生新 key 重新拉取；关键词照常提交。
    setKeyword(keywordInput);
    setSearchNonce((n) => n + 1);
  };

  const refreshList = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && query.queryKey[0].startsWith("/api/v1/admin/scheduled-tasks"),
    });
  }, [queryClient]);

  useTopicSubscription("admin.scheduled-tasks", useCallback(() => {
    void refreshList();
  }, [refreshList]));

  const resetForm = useCallback(() => {
    setEditingId(null);
    formApi.setFieldsValue({
      task_key: "",
      name: "",
      description: "",
      cron_expression: "0 3 * * *",
      timezone: "Asia/Shanghai",
      retain_days: 30,
      enabled: true,
    });
  }, [formApi]);

  const closeEditor = useCallback(() => {
    setEditorOpen(false);
    resetForm();
  }, [resetForm]);

  const startEdit = useCallback((item: ScheduledTaskSummary) => {
    setError("");
    setSuccess("");
    setEditingId(item.id);
    formApi.setFieldsValue({
      task_key: item.task_key,
      name: item.name,
      description: item.description ?? "",
      cron_expression: item.cron_expression,
      timezone: item.timezone,
      retain_days: item.retain_days,
      enabled: item.enabled,
    });
    setEditorOpen(true);
  }, [formApi]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!canManage) {
        throw new Error(t("缺少 celery.manage 权限"));
      }

      const values = await formApi.validateFields();

      // 只允许更新 cron_expression / retain_days / enabled 字段
      const response = await fetchWithAuth(`/api/v1/admin/scheduled-tasks/${editingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: values.cron_expression.trim(),
          retain_days: values.retain_days,
          enabled: values.enabled,
        }),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return "updated" as const;
    },
    onSuccess: async () => {
      setError("");
      setSuccess(t("定时任务已更新"));
      closeEditor();
      await refreshList();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("保存失败"));
    },
  });

  const runMutation = useMutation({
    mutationFn: async (item: ScheduledTaskSummary) => {
      const response = await fetchWithAuth(`/api/v1/admin/scheduled-tasks/${item.id}/run`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as ScheduledTaskRunResponse;
    },
    onSuccess: async (payload) => {
      setError("");
      setSuccess(payload.celery_task_id ? `${t("任务已触发")}，Celery ID: ${payload.celery_task_id}` : t("任务已触发"));
      await refreshList();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("执行失败"));
    },
  });

  const runTask = useCallback(async (item: ScheduledTaskSummary) => {
    setRunningId(item.id);
    try {
      await runMutation.mutateAsync(item);
    } finally {
      setRunningId(null);
    }
  }, [runMutation]);

  // 手动执行会立刻触发一次系统清理任务，先二次确认避免误触；确认后仍复用原执行逻辑
  const confirmRunTask = useCallback((item: ScheduledTaskSummary) => {
    Modal.confirm({
      title: t("立即执行定时任务"),
      content: `${t("确定立即执行任务")}「${item.name}」${t("吗？系统会立即触发一次该任务。")}`,
      okText: t("立即执行"),
      cancelText: t("取消"),
      centered: true,
      onOk: () => {
        void runTask(item);
      },
    });
  }, [runTask, t]);

  useToastFeedback({
    errorMessage: error || (listQuery.error instanceof Error ? listQuery.error.message : ""),
    successMessage: success,
    clearError: () => setError(""),
    clearSuccess: () => setSuccess(""),
  });

  const items = listQuery.data?.items ?? [];

  const columns = useMemo<TableColumnsType<ScheduledTaskSummary>>(() => {
    const baseColumns: TableColumnsType<ScheduledTaskSummary> = [
      {
        title: t("任务"),
        key: "name",
        width: 150,
        render: (_, record) => (
          <Space direction="vertical" size={0} style={{ width: "100%", minWidth: 0 }}>
            <Typography.Text strong ellipsis={{ tooltip: record.name }} style={{ display: "block", maxWidth: "100%" }}>
              {record.name}
            </Typography.Text>
            <Typography.Text
              type="secondary"
              className="font-mono text-xs"
              ellipsis={{ tooltip: record.task_key }}
              style={{ display: "block", maxWidth: "100%" }}
            >
              {record.task_key}
            </Typography.Text>
          </Space>
        ),
      },
      {
        title: t("类型"),
        dataIndex: "task_type",
        key: "task_type",
        width: 80,
        render: (value: ScheduledTaskSummary["task_type"]) => renderTaskType(value, t),
      },
      {
        title: t("Cron / 时区"),
        key: "cron",
        // 列宽收窄以适配 1078px 内容区，超长表达式/描述通过省略号 + tooltip 查看
        width: 160,
        render: (_, record) => {
          const cronDescription = describeCron(record.cron_expression);
          return (
            <Space direction="vertical" size={0} style={{ width: "100%", minWidth: 0 }}>
              <Typography.Text
                className="font-mono text-xs"
                ellipsis={{ tooltip: record.cron_expression }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {record.cron_expression}
              </Typography.Text>
              <Typography.Text
                type="secondary"
                className="text-xs"
                ellipsis={{ tooltip: cronDescription }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {cronDescription}
              </Typography.Text>
              <Typography.Text
                type="secondary"
                className="text-xs"
                ellipsis={{ tooltip: record.timezone }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {record.timezone}
              </Typography.Text>
            </Space>
          );
        },
      },
      {
        title: t("状态"),
        key: "status",
        width: 80,
        render: (_, record) => (
          <Space direction="vertical" size={4}>
            {renderStatus(record.status, t)}
            <AdminStatusIndicator tone={record.enabled ? "success" : "neutral"}>
              {record.enabled ? t("已启用") : t("已禁用")}
            </AdminStatusIndicator>
          </Space>
        ),
      },
      {
        title: t("最近执行 / 下次执行"),
        key: "runtime",
        width: 180,
        render: (_, record) => {
          const lastRun = formatDateTime(record.last_run_at);
          const nextRun = formatDateTime(record.next_run_at);
          return (
            <Space direction="vertical" size={0} style={{ width: "100%", minWidth: 0 }}>
              <Typography.Text
                className="text-xs"
                ellipsis={{ tooltip: lastRun }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {lastRun}
              </Typography.Text>
              <Typography.Text
                type="secondary"
                className="text-xs"
                ellipsis={{ tooltip: nextRun }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {nextRun}
              </Typography.Text>
            </Space>
          );
        },
      },
      {
        title: t("结果"),
        key: "result",
        width: 220,
        render: (_, record) => {
          const cleanupSummary = describeLastResult(record.last_result_json, t);
          const successText = `${t("最近成功：")}${formatDateTime(record.last_success_at)}`;
          const resultText = record.last_error_message || `${t("已累计执行")} ${record.run_count} ${t("次")}`;
          return (
            <Space direction="vertical" size={0} style={{ width: "100%", minWidth: 0 }}>
              <Typography.Text
                type="secondary"
                className="text-xs"
                ellipsis={{ tooltip: successText }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {successText}
              </Typography.Text>
              <Typography.Text
                type={record.last_error_message ? "danger" : "secondary"}
                className="text-xs"
                ellipsis={{ tooltip: resultText }}
                style={{ display: "block", maxWidth: "100%" }}
              >
                {resultText}
              </Typography.Text>
              {cleanupSummary ? (
                <Typography.Text
                  type="secondary"
                  className="text-xs"
                  ellipsis={{ tooltip: cleanupSummary }}
                  style={{ display: "block", maxWidth: "100%" }}
                >
                  {cleanupSummary}
                </Typography.Text>
              ) : null}
            </Space>
          );
        },
      },
    ];

    if (canManage) {
      baseColumns.push({
        title: t("操作"),
        key: "actions",
        width: 100,
        render: (_, record) => (
          <ModoActionGroup
            actions={[
              { key: "edit", label: t("编辑"), onClick: () => startEdit(record) },
              {
                key: "run",
                label: t("执行"),
                loading: runningId === record.id,
                onClick: () => confirmRunTask(record),
              },
            ]}
          />
        ),
      });
    }

    return baseColumns;
  }, [canManage, confirmRunTask, runningId, startEdit, t]);

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(TABLE_MIN_SCROLL_Y, nextHeight + TABLE_EXTRA_HEIGHT);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    updateTableScrollY();
  }, [items.length, listQuery.isFetching, error, success, updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollY);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }

    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollY);
    });
    resizeObserver.observe(anchor);

    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollY]);

  if (initializing) {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Spin />
      </div>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问定时任务管理页面。")}</p>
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
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `celery.read`）。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={LIST_TAB_KEY}
        className="modo-page-tabs"
        items={[
          {
            key: LIST_TAB_KEY,
            label: <>{t("定时任务管理")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin_scheduled_tasks_list_pane">
                <div className="admin-filter-bar">
                  <Form layout="inline">
                    <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Input
                        value={keywordInput}
                        allowClear
                        onChange={(event) => setKeywordInput(event.currentTarget.value)}
                        placeholder={t("按任务键/名称/Cron 筛选")}
                        onPressEnter={handleSearch}
                      />
                    </Form.Item>

                    <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                      <Select<StatusFilter>
                        value={statusFilter}
                        options={[...STATUS_FILTER_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))]}
                        onChange={(value) => setStatusFilter(value)}
                      />
                    </Form.Item>

                    <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                      <Button
                        htmlType="button"
                        icon={<LpToolIcon name="search" size={14} />}
                        onClick={handleSearch}
                        className="admin-search-btn" loading={listQuery.isFetching}
                      >
                        {t("查询")}
                      </Button>
                    </Form.Item>
                  </Form>
                </div>

                <div
                  ref={tableScrollAnchorRef}
                  className="admin-scheduled-tasks-table-anchor"
                  style={{ "--admin-scheduled-tasks-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                >
                  <Table<ScheduledTaskSummary>
                    rowKey="id"
                    loading={listQuery.isFetching}
                    dataSource={items}
                    columns={columns}
                    tableLayout="fixed"
                    scroll={{ x: 970, y: tableScrollY }}
                    pagination={modoTablePagination({
                      current: tablePagination.current,
                      pageSize: tablePagination.pageSize,
                      onChange: (nextPage, nextPageSize) => {
                        setTablePagination((previous) =>
                          nextPageSize !== previous.pageSize
                            ? { current: 1, pageSize: nextPageSize }
                            : { current: nextPage, pageSize: nextPageSize },
                        );
                      },
                    })}
                    locale={{
                      emptyText: <Empty description={t("暂无定时任务。")} image={Empty.PRESENTED_IMAGE_SIMPLE} />,
                    }}
                  />
                </div>
              </div>
            ),
          },
        ]}
      />

      {canManage ? (
        <Modal
          title={t("编辑定时任务")}
          open={editorOpen}
          forceRender
          onCancel={closeEditor}
          width={760}
          destroyOnHidden
          footer={(
            <Space>
              <Button type="primary" loading={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
                {saveMutation.isPending ? t("提交中...") : t("保存")}
              </Button>
            </Space>
          )}
        >
          <Form<FormState> form={formApi} layout="vertical">
            <div className="grid gap-4 md:grid-cols-2">
              <Form.Item
                name="task_key"
                label={t("任务键")}
                extra={t("由系统代码定义，不可修改")}
              >
                <Input disabled placeholder="syslog.cleanup.default" />
              </Form.Item>
              <Form.Item name="name" label={t("任务名称")}>
                <Input disabled placeholder={t("系统日志定时清理")} />
              </Form.Item>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Form.Item
                name="cron_expression"
                label={t("Cron 表达式")}
                rules={[{ required: true, message: t("请输入 Cron 表达式") }]}
                extra={(
                  <Space direction="vertical" size={0}>
                    <span>{t("格式：分钟 小时 日 月 周，例如 `0 3 * * *`。")}</span>
                    <span>{describeCron(cronPreview)}</span>
                  </Space>
                )}
              >
                <Input placeholder="0 3 * * *" />
              </Form.Item>
              <Form.Item name="timezone" label={t("时区")} rules={[{ required: true, message: t("请选择时区") }]}>
                <Select options={[...TIMEZONE_OPTIONS]} disabled />
              </Form.Item>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Form.Item
                name="retain_days"
                label={t("数据保留天数")}
                rules={[{ required: true, message: t("请输入保留天数") }]}
                extra={t("设为 0 表示永久保留、跳过清理。")}
              >
                <InputNumber min={0} max={3650} className="w-full" />
              </Form.Item>
              <Form.Item name="enabled" label={t("启用状态")} valuePropName="checked">
                <Switch checkedChildren={t("启用")} unCheckedChildren={t("停用")} />
              </Form.Item>
            </div>

            <Form.Item name="description" label={t("说明")}>
              <Input.TextArea rows={4} placeholder={t("说明任务用途、影响范围和运行窗口。")} disabled />
            </Form.Item>
          </Form>
        </Modal>
      ) : null}
    </div>
  );
}
