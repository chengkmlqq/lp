"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMemo } from "react";
import { Button, Dropdown, Empty, Progress, Spin, Table, Space } from "antd";
import type { MenuProps } from "antd";

import type { ColumnsType } from "antd/es/table";

import { useI18n } from "@/lib/i18n";
import { modoTablePagination } from "@/components/biz/modo-pagination";
import { AdminStatusIndicator } from "@/components/admin-status-indicator";
import { toneFromTagColor } from "@/lib/admin-status-tone";
import type { FlAnalysisJobSummary } from "@/types/auth";

import {
  formatDateTime,
  formatJobStatus,
  formatJobType,
  isJobCancellable,
  isJobDetailLocked,
  mitigationMode,
  runningProgressPercent,
  statusColor,
} from "./types";

type JobTableProps = {
  jobs: FlAnalysisJobSummary[];
  loading: boolean;
  total: number;
  pagination: { current: number; pageSize: number };
  onPaginationChange: (next: { current: number; pageSize: number }) => void;
  scrollY?: number;
  onDeleteJob: (job: FlAnalysisJobSummary) => void;
  /** 取消运行中/排队中的任务（终止执行 + 清理残留进程） */
  onCancelJob?: (job: FlAnalysisJobSummary) => void;
  canReadLogs?: boolean;
  onOpenLog?: (taskId: string | null | undefined, label: string, title: string) => void;
  /** 打开任务详情（查看结果） */
  onOpenDetail?: (job: FlAnalysisJobSummary) => void;
};

const LOCKED_STATUSES = new Set(["queued", "running"]);

function isJobLocked(job: FlAnalysisJobSummary) {
  return LOCKED_STATUSES.has(job.status);
}

export function JobTable({
  jobs,
  loading,
  total,
  pagination,
  onPaginationChange,
  scrollY,
  onDeleteJob,
  onCancelJob,
  canReadLogs,
  onOpenLog,
  onOpenDetail,
}: JobTableProps) {
  const { t } = useI18n();
  const columns = useMemo<ColumnsType<FlAnalysisJobSummary>>(() => [
    {
      title: t("任务名"),
      dataIndex: "job_name",
      key: "job_name",
      width: 180,
      ellipsis: true,
      render: (value: string | null, job) => value || job.line_name || job.line_code || "-",
    },
    {
      title: t("线路"),
      key: "line",
      width: 130,
      ellipsis: true,
      render: (_value, job) => job.line_name || job.line_code || "-",
    },
    {
      title: t("任务类型"),
      key: "job_type",
      width: 116,
      ellipsis: true,
      render: (_value, job) => formatJobType(job.job_type, mitigationMode(job), t),
    },
    {
      title: t("杆塔数"),
      dataIndex: "total_tower_count",
      key: "total_tower_count",
      width: 72,
      align: "center" as const,
    },
    {
      title: t("结果数"),
      dataIndex: "result_tower_count",
      key: "result_tower_count",
      width: 72,
      align: "center" as const,
    },
    {
      title: t("状态"),
      key: "status",
      width: 110,
      align: "center" as const,
      render: (_value, job) =>
        // 运行中在本列展示实时进度条（不再单独建「进度」列）；运行结束后进度条消失，展示状态标签
        job.status === "running" ? (
          <Progress percent={runningProgressPercent(job)} size="small" />
        ) : (
          <AdminStatusIndicator tone={toneFromTagColor(statusColor(job.status))}>
            {formatJobStatus(job.status, t)}
          </AdminStatusIndicator>
        ),
    },
    {
      // LP-335: 时间列 nowrap + ellipsis（溢出省略并带 tooltip），避免被固定操作列遮挡后显示成截断日期
      title: t("创建时间"),
      dataIndex: "create_date",
      key: "create_date",
      width: 170,
      ellipsis: true,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t("完成时间"),
      dataIndex: "finished_at",
      key: "finished_at",
      width: 170,
      ellipsis: true,
      render: (value: string | null) => formatDateTime(value),
    },
    ...(onDeleteJob
      ? [
          {
            title: t("操作"),
            key: "operation",
            width: 116,
            align: "center" as const,
            fixed: "right" as const,
            render: (_value: unknown, job: FlAnalysisJobSummary) => {
              const menuItems: MenuProps["items"] = [];
              if (onCancelJob && isJobCancellable(job)) {
                menuItems.push({
                  key: "cancel",
                  label: t("取消"),
                  onClick: () => onCancelJob(job),
                });
              }
              if (onDeleteJob) {
                menuItems.push({
                  key: "delete",
                  label: t("删除"),
                  danger: true,
                  disabled: isJobLocked(job),
                  onClick: () => onDeleteJob(job),
                });
              }
              return (
                <Space size={4}>
                  {onOpenDetail ? (
                    <Button
                      type="link"
                      size="small"
                      disabled={isJobDetailLocked(job)}
                      onClick={() => onOpenDetail(job)}
                    >
                      {t("详情")}
                    </Button>
                  ) : null}
                  {canReadLogs && onOpenLog ? (
                    <Button
                      type="link"
                      size="small"
                      disabled={!job.task_id}
                      onClick={() => onOpenLog(job.task_id, t("任务执行日志"), job.job_name || job.line_name || job.line_code || t("防雷任务"))}
                    >
                      {t("日志")}
                    </Button>
                  ) : null}
                  {menuItems.length > 0 ? (
                    <Dropdown menu={{ items: menuItems }} trigger={["click"]}>
                      <Button size="small" icon={<LpToolIcon name="more" size={14} />} />
                    </Dropdown>
                  ) : null}
                </Space>
              );
            },
          },
        ]
      : []),
  ], [onDeleteJob, onCancelJob, canReadLogs, onOpenLog, onOpenDetail]);

  if (jobs.length === 0 && loading) {
    // 无数据可展示时的首载/空结果：居中加载指示；有数据时由下方 Table 的 loading
    // 遮罩保留现有行，接口返回后再更新，避免查询开始时清空表格
    return (
      <div className="flex w-full flex-1 items-center justify-center">
        <Spin />
      </div>
    );
  }

  return (
    <Table<FlAnalysisJobSummary>
      rowKey="id"
      className="admin-fl-analysis-job-table"
      columns={columns}
      dataSource={jobs}
      loading={loading}
      pagination={modoTablePagination({
        current: pagination.current,
        pageSize: pagination.pageSize,
        total,
        onChange: (page, pageSize) => {
          onPaginationChange({ current: page, pageSize });
        },
      })}
      // LP-335: 各列宽度合计（1136px）已可在 1440px 视口（可视区约 1264px）内完整展示，
      // 不再出现固定操作列遮挡创建/完成时间的问题；更窄视口仍横向滚动
      scroll={{ x: 1136, y: scrollY }}
      locale={{
        emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无防雷分析任务")} />,
      }}
    />
  );
}
