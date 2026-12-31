"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

/**
 * 防雷测试执行详情面板（动态选项卡内容，测试任务的查看入口）。
 *
 * 展示一次批量执行（run）内逐用例的任务状态与评估结论；支持：
 * - 用例级重跑 / 人工判定（manual_pass / manual_fail）；
 * - 用例级「日志」：复用防雷计算的 TaskLogViewerDrawer 看底层防雷任务日志；
 * - 展开直接嵌入防雷计算详情 JobDetailTabView（分级结果表 / 杆塔详情抽屉 /
 *   计算过程 / 导出结果），与防雷计算详情页信息等价；
 * - run 级取消。任务本体不出现在防雷计算页面（test_run_case_id 标记隔离）。
 */
import { useCallback, useMemo, useState } from "react";
import type { Key } from "react";
import {
  Alert,
  App,
  Button,
  Descriptions,
  Dropdown,
  Empty,
  Space,
  Spin,
  Table,
  Tabs,
  Typography,
} from "antd";
import { CheckOutlined, CloseOutlined, RedoOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/components/auth-provider";
import { fetchWithAuth, readApiError } from "@/lib/api";
import { JobDetailTabView } from "@/components/fl-analysis/job-detail-tab-view";
import { TaskLogViewerDrawer } from "@/components/task-log-viewer";
import type { FlAnalysisJobDetail } from "@/types/auth";
import type { FlTestReportCase, FlTestRunCaseSummary, FlTestRunSummary } from "@/types/fl-test-set";
import { FlTestRunReportView } from "@/components/fl-test-sets/fl-test-run-report";
import { formatDateTime } from "@/lib/datetime";
import { FlTestJobStatusTag, FlTestRunStatusTag, FlTestVerdictTag } from "@/components/fl-test-sets/fl-test-set-tab";

/** 与防雷计算详情页共用同一个查询键，避免同一任务重复拉取详情。 */
const FL_JOB_DETAIL_QUERY_KEY = "/api/v1/fl-analysis/jobs/detail";

/** 用例绑定的底层防雷任务详情（含 task_id：任务日志按 celery task_id 存储）。 */
async function fetchFlJobDetail(jobId: string): Promise<FlAnalysisJobDetail> {
  const response = await fetchWithAuth(`/api/v1/fl-analysis/jobs/${jobId}`);
  if (!response.ok) throw new Error(await readApiError(response));
  return (await response.json()) as FlAnalysisJobDetail;
}

// 用例详情页不需要派生新任务（措施推荐/复算/报告），canManage=false 时操作栏不会渲染。
const noop = () => {};

function formatDuration(ms: number | null): string {
  if (ms == null) return "-";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

export function FlTestRunPanel({ runId }: { runId: string }) {
  const { t } = useI18n();
  const { hasPermission } = useAuth();
  const { modal: modalApi, message: messageApi } = App.useApp();
  const queryClient = useQueryClient();
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("cases");

  const canRun = hasPermission("fl.start") || hasPermission("fl.create") || hasPermission("line.manage") || hasPermission("atp.manage");
  const canJudge = hasPermission("fl.create") || hasPermission("line.manage") || hasPermission("atp.manage");
  // 日志权限口径与防雷计算页一致：celery.read / celery.manage。
  const canReadLogs = hasPermission("celery.read") || hasPermission("celery.manage");
  const [logTaskId, setLogTaskId] = useState<string | null>(null);
  const [logTitle, setLogTitle] = useState("");
  const [logOpen, setLogOpen] = useState(false);

  const openLogViewer = useCallback((taskId: string | null | undefined, label: string, title: string) => {
    if (!taskId || !canReadLogs) return;
    setLogTitle(`${label} - ${title}`);
    setLogTaskId(taskId);
    setLogOpen(true);
  }, [canReadLogs]);

  /** 用例行「日志」：先由 job_id 取详情拿到 celery task_id，再打开统一日志抽屉。 */
  const openCaseLog = useCallback(
    async (row: Pick<FlTestReportCase, "case_name" | "job_id">) => {
      if (!row.job_id) return;
      try {
        const job = await queryClient.fetchQuery({
          queryKey: [FL_JOB_DETAIL_QUERY_KEY, row.job_id],
          queryFn: () => fetchFlJobDetail(row.job_id as string),
        });
        setLogTitle(`${row.case_name} - ${t("任务执行日志")}`);
        // 任务派发失败时 task_id 可能为空，回退到 job_id（此时日志为空，抽屉会给出提示）。
        setLogTaskId(job.task_id || row.job_id);
        setLogOpen(true);
      } catch (error) {
        modalApi.error({
          title: t("获取日志失败"),
          content: error instanceof Error ? error.message : t("获取日志失败"),
        });
      }
    },
    [queryClient, modalApi, t],
  );

  /** 测试报告「详情」：切回用例明细页签并展开对应用例的防雷计算结果。 */
  const openReportDetail = useCallback((row: Pick<FlTestReportCase, "run_case_id">) => {
    setActiveTab("cases");
    setExpandedRowKey(row.run_case_id);
  }, []);

  const runQuery = useQuery({
    queryKey: ["/api/v1/fl-test-sets/runs", runId],
    enabled: !!runId,
    refetchInterval: (query) => {
      const status = (query.state.data as FlTestRunSummary | undefined)?.status;
      return status === "running" || status === "pending" ? 8000 : false;
    },
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/runs/${runId}`);
      if (!response.ok) throw new Error(await readApiError(response));
      return (await response.json()) as FlTestRunSummary;
    },
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/v1/fl-test-sets/runs", runId] });
  };

  const rerunMutation = useMutation({
    mutationFn: async (runCaseId: string) => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/run-cases/${runCaseId}/rerun`, { method: "POST" });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      messageApi.success(t("已重新发起该用例任务"));
      invalidate();
    },
    onError: (error: Error) => modalApi.error({ title: t("重跑失败"), content: error.message }),
  });

  const verdictMutation = useMutation({
    mutationFn: async ({ runCaseId, verdict }: { runCaseId: string; verdict: string }) => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/run-cases/${runCaseId}/verdict`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ verdict }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      messageApi.success(t("已记录人工判定"));
      invalidate();
    },
    onError: (error: Error) => modalApi.error({ title: t("人工判定失败"), content: error.message }),
  });

  const cancelRunMutation = useMutation({
    mutationFn: async () => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/runs/${runId}/cancel`, { method: "POST" });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      messageApi.success(t("已请求取消，状态更新中"));
      invalidate();
    },
    onError: (error: Error) => modalApi.error({ title: t("取消失败"), content: error.message }),
  });

  const run = runQuery.data;
  const cases = run?.cases ?? [];

  const columns = useMemo<ColumnsType<FlTestRunCaseSummary>>(
    () => [
      {
        title: t("用例"),
        dataIndex: "case_name",
        ellipsis: { showTitle: true },
      },
      {
        title: t("任务状态"),
        width: 120,
        render: (_: unknown, row) => <FlTestJobStatusTag status={row.job_status} />,
      },
      {
        title: t("评估结论"),
        width: 130,
        render: (_: unknown, row) => <FlTestVerdictTag verdict={row.verdict} />,
      },
      {
        title: t("耗时 / 时间"),
        width: 170,
        render: (_: unknown, row) => (
          <Typography.Text type="secondary">{formatDateTime(row.update_date)}</Typography.Text>
        ),
      },
      {
        title: t("操作"),
        key: "actions",
        width: 260,
        render: (_: unknown, row) => (
          <Space size={0}>
            {row.job_id && canReadLogs ? (
              <Button size="small" type="link" icon={<LpToolIcon name="documents" size={14} />} onClick={() => void openCaseLog(row)}>
                {t("日志")}
              </Button>
            ) : null}
            {row.job_id ? (
              <Button
                size="small"
                type="link"
                onClick={() => setExpandedRowKey((prev) => (prev === row.id ? null : row.id))}
              >
                {expandedRowKey === row.id ? t("收起结果") : t("查看结果")}
              </Button>
            ) : null}
            {canRun ? (
              <Button size="small" type="link" icon={<RedoOutlined />} onClick={() => rerunMutation.mutateAsync(row.id)}>
                {t("重跑")}
              </Button>
            ) : null}
            {canJudge ? (
              <Dropdown
                menu={{
                  items: [
                    { key: "pass", icon: <CheckOutlined />, label: t("判定通过") },
                    { key: "fail", icon: <CloseOutlined />, label: t("判定不通过") },
                  ],
                  onClick: ({ key }) =>
                    verdictMutation.mutateAsync({ runCaseId: row.id, verdict: key === "pass" ? "manual_pass" : "manual_fail" }),
                }}
              >
                <Button size="small" type="link">
                  {t("人工判定")}
                </Button>
              </Dropdown>
            ) : null}
          </Space>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, canRun, canJudge, canReadLogs, expandedRowKey, openCaseLog],
  );

  return (
    <>
      <div className="modo-page-card admin-fl-test-sets-pane admin-fl-test-sets-detail-pane">
        <div className="admin-fl-test-sets-detail-header">
          <Space size={8} wrap>
            <Typography.Text strong>{t("执行详情")}</Typography.Text>
            <Typography.Text type="secondary">{runId}</Typography.Text>
            {run ? <FlTestRunStatusTag status={run.status} /> : null}
          </Space>
          {run && (run.status === "running" || run.status === "pending") && canRun ? (
            <Button danger icon={<LpToolIcon name="stop" size={14} />} loading={cancelRunMutation.isPending} onClick={() => cancelRunMutation.mutateAsync()}>
              {t("取消整批执行")}
            </Button>
          ) : null}
        </div>
        {!run ? (
          <div className="flex flex-1 items-center justify-center"><Spin /></div>
        ) : (
          <Tabs
            activeKey={activeTab}
            onChange={setActiveTab}
            items={[
              {
                key: "cases",
                label: t("用例明细"),
                children: (
                  <>
                    <Descriptions size="small" column={4} style={{ marginBottom: 12 }}>
                      <Descriptions.Item label={t("状态")}>
                        <FlTestRunStatusTag status={run.status} />
                      </Descriptions.Item>
                      <Descriptions.Item label={t("进度")}>
                        {run.finished_cases}/{run.total_cases}
                      </Descriptions.Item>
                      <Descriptions.Item label={t("通过")}>{run.passed_cases}</Descriptions.Item>
                      <Descriptions.Item label={t("失败")}>{run.failed_cases}</Descriptions.Item>
                      <Descriptions.Item label={t("待人工")}>{run.pending_manual_cases}</Descriptions.Item>
                      <Descriptions.Item label={t("发起时间")}>{formatDateTime(run.create_date)}</Descriptions.Item>
                      <Descriptions.Item label={t("耗时")}>{formatDuration(run.duration_ms)}</Descriptions.Item>
                    </Descriptions>
                    <Table<FlTestRunCaseSummary>
                      rowKey="id"
                      size="small"
                      columns={columns}
                      dataSource={cases}
                      loading={runQuery.isLoading}
                      pagination={false}
                      expandable={{
                        expandedRowKeys: expandedRowKey ? [expandedRowKey] : [],
                        onExpandedRowsChange: (keys: readonly Key[]) =>
                          setExpandedRowKey(keys.length ? String(keys[keys.length - 1]) : null),
                        expandedRowRender: (row) =>
                          row.job_id ? (
                            <CaseJobDetail jobId={row.job_id} canReadLogs={canReadLogs} onOpenLog={openLogViewer} />
                          ) : null,
                        rowExpandable: (row) => !!row.job_id,
                      }}
                      locale={{ emptyText: <Empty description={t("没有用例执行记录")} /> }}
                    />
                  </>
                ),
              },
              {
                key: "report",
                label: t("测试报告"),
                children: (
                  <FlTestRunReportView
                    runId={runId}
                    onOpenLog={openCaseLog}
                    onOpenDetail={openReportDetail}
                  />
                ),
              },
            ]}
          />
        )}
      </div>
      <TaskLogViewerDrawer
        taskId={logTaskId}
        title={logTitle}
        open={logOpen}
        onClose={() => setLogOpen(false)}
        variant="modal"
      />
    </>
  );
}

/**
 * 用例展开后的结果详情：直接复用防雷计算详情页的 JobDetailTabView，
 * 得到分级结果表、杆塔详情抽屉、计算过程与结果导出，避免重复实现一套结果展示。
 * 用例任务一定是普通/同跳计算，canManage=false 时派生操作栏（措施推荐/复算/报告）不会渲染。
 */
function CaseJobDetail({
  jobId,
  canReadLogs,
  onOpenLog,
}: {
  jobId: string;
  canReadLogs: boolean;
  onOpenLog: (taskId: string | null | undefined, label: string, title: string) => void;
}) {
  const { t } = useI18n();
  const jobQuery = useQuery({
    queryKey: [FL_JOB_DETAIL_QUERY_KEY, jobId],
    queryFn: () => fetchFlJobDetail(jobId),
  });

  if (jobQuery.isLoading) {
    return <div className="flex w-full items-center justify-center py-8"><Spin /></div>;
  }
  if (jobQuery.error) {
    return (
      <Alert
        type="error"
        showIcon
        message={t("任务详情加载失败")}
        description={jobQuery.error instanceof Error ? jobQuery.error.message : undefined}
      />
    );
  }
  if (!jobQuery.data) {
    return <Empty description={t("暂无任务详情")} />;
  }

  const job = jobQuery.data;
  return (
    <JobDetailTabView
      job={job}
      jobs={[job]}
      canManage={false}
      canReadLogs={canReadLogs}
      onOpenMitigation={noop}
      onOpenScenario={noop}
      onOpenReport={noop}
      onOpenLog={onOpenLog}
    />
  );
}
