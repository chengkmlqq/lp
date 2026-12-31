"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

/**
 * LP-271：测试集执行完成后的在线测试报告。
 *
 * 与「导出 HTML」共用 GET /api/v1/fl-test-sets/runs/{run_id}/report 的数据，
 * 在线视图渲染概览统计、元信息、用例明细与失败/待人工项说明；明细中的
 * 「日志」「详情」复用 run 详情面板已有的 TaskLogViewerDrawer 与展开详情能力。
 */
import { useMemo, useState, type CSSProperties } from "react";
import {
  Alert,
  App,
  Button,
  Card,
  Empty,
  Spin,
  Table,
  Tag,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";

import { useQuery } from "@tanstack/react-query";
import { useI18n } from "@/lib/i18n";
import { fetchWithAuth, readApiError } from "@/lib/api";
import { formatDateTime } from "@/lib/datetime";
import { buildReportHtml } from "@/lib/fl-test-report-html";
import type { FlTestReportCase, FlTestRunReport } from "@/types/fl-test-set";
import { FlTestVerdictTag } from "@/components/fl-test-sets/fl-test-set-tab";

const SCENES = ["fanji", "raoji1", "raoji2", "raoji3"];

/** 日志/详情跳转只需要这三个字段（用例明细行与失败项共用同一回调）。 */
type ReportRow = Pick<FlTestReportCase, "run_case_id" | "case_name" | "job_id">;

function formatDuration(ms: number | null): string {
  if (ms == null) return "-";
  const seconds = Math.round(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

function sceneVersionText(row: FlTestReportCase): string {
  return SCENES.map((scene) => row.scene_asset_versions?.[scene] || "—").join("/");
}

function withstandText(row: FlTestReportCase): string {
  return ["A", "B", "C"]
    .map((phase) => {
      const value = row.withstand_ka?.[phase];
      return value == null || !Number.isFinite(Number(value)) ? "—" : String(value);
    })
    .join("/");
}

const statStyle: CSSProperties = {
  flex: 1,
  minWidth: 150,
  background: "#fff",
  border: "1px solid #e5e8ed",
  borderRadius: 10,
  padding: "16px 18px",
};

export function FlTestRunReportView({
  runId,
  onOpenLog,
  onOpenDetail,
}: {
  runId: string;
  onOpenLog: (row: ReportRow) => void;
  onOpenDetail: (row: ReportRow) => void;
}) {
  const { t, lang } = useI18n();
  const { message } = App.useApp();
  const [exporting, setExporting] = useState(false);

  const reportQuery = useQuery({
    queryKey: ["/api/v1/fl-test-sets/runs", runId, "report"],
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/fl-test-sets/runs/${runId}/report`);
      if (!response.ok) throw new Error(await readApiError(response));
      return (await response.json()) as FlTestRunReport;
    },
  });

  const report = reportQuery.data;
  const overview = report?.overview;
  const meta = report?.meta;

  const columns = useMemo<ColumnsType<FlTestReportCase>>(
    () => [
      { title: "#", dataIndex: "index", width: 44 },
      { title: t("用例"), dataIndex: "case_name", ellipsis: { showTitle: true } },
      { title: t("避雷器配置"), dataIndex: "arrester_config", width: 110, render: (v: string) => v || "—" },
      { title: t("版本"), dataIndex: "version", width: 90, render: (v: string) => v || "—" },
      {
        title: t("场景资产版本"),
        key: "scene_asset_versions",
        width: 150,
        render: (_: unknown, row) => (
          <Typography.Text code title={SCENES.map((s) => `${s}: ${row.scene_asset_versions?.[s] || "—"}`).join(" · ")}>
            {sceneVersionText(row)}
          </Typography.Text>
        ),
      },
      {
        title: t("耐雷水平 A/B/C (kA)"),
        key: "withstand",
        width: 170,
        render: (_: unknown, row) => <Typography.Text code>{withstandText(row)}</Typography.Text>,
      },
      {
        title: t("跳闸率"),
        dataIndex: "trip_rate",
        width: 100,
        render: (v: number | null) => (v == null ? "—" : Number(v).toFixed(4)),
      },
      {
        title: t("结论"),
        dataIndex: "verdict",
        width: 120,
        render: (_: unknown, row) => <FlTestVerdictTag verdict={row.verdict} />,
      },
      {
        title: t("操作"),
        key: "actions",
        width: 130,
        render: (_: unknown, row) => (
          <span>
            <Button size="small" type="link" onClick={() => onOpenLog(row)} disabled={!row.job_id}>
              {t("日志")}
            </Button>
            <Button size="small" type="link" onClick={() => onOpenDetail(row)}>
              {t("详情")}
            </Button>
          </span>
        ),
      },
    ],
    [t, onOpenLog, onOpenDetail],
  );

  const handleExport = () => {
    if (!report) return;
    setExporting(true);
    try {
      const html = buildReportHtml(report, lang);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `测试报告-${report.run_id}.html`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      message.success(t("HTML 报告已导出"));
    } finally {
      setExporting(false);
    }
  };

  if (reportQuery.isLoading) {
    return <div className="flex w-full items-center justify-center py-16"><Spin /></div>;
  }
  if (reportQuery.error) {
    return (
      <Alert
        type="error"
        showIcon
        message={t("测试报告加载失败")}
        description={reportQuery.error instanceof Error ? reportQuery.error.message : undefined}
      />
    );
  }
  if (!report || !overview || !meta) {
    return <Empty description={t("暂无测试报告")} />;
  }

  const total = overview.total || 0;
  const pct = (n: number) => (total ? (n * 100) / total : 0);
  const stats = [
    { label: t("用例总数"), value: String(overview.total), color: undefined as string | undefined },
    { label: t("通过"), value: String(overview.passed), color: "#18a058" },
    { label: t("失败"), value: String(overview.failed), color: "#d03050" },
    { label: t("待人工"), value: String(overview.pending_manual), color: "#f0a020" },
    { label: t("通过率"), value: `${Number(overview.pass_rate).toFixed(1)}%`, color: undefined as string | undefined },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>{t("防雷 ATP 模型测试报告")}</Typography.Title>
          <Typography.Text type="secondary">
            {t("测试集")}：{meta.set_name} · {t("生成时间")}：{formatDateTime(meta.generated_at)}
          </Typography.Text>
        </div>
        <Button icon={<LpToolIcon name="data-import" size={14} />} loading={exporting} onClick={handleExport}>
          {t("导出 HTML")}
        </Button>
      </div>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
        {stats.map((stat) => (
          <div key={stat.label} style={statStyle}>
            <div style={{ fontSize: 30, fontWeight: 700, color: stat.color }}>{stat.value}</div>
            <div style={{ color: "#8a9099", fontSize: 13, marginTop: 4 }}>{stat.label}</div>
          </div>
        ))}
      </div>

      <Card size="small">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: "10px 30px", fontSize: 13 }}>
          <div><b>{t("测试集类别")}：</b>{meta.category === "retrofit" ? t("防雷改造") : t("防雷计算")}（{meta.category}）</div>
          <div><b>{t("执行方式")}：</b>{meta.calc_kind === "tongtiao" ? t("同跳计算") : t("普通计算")}</div>
          <div><b>{t("电压等级")}：</b>{meta.voltage_kv ?? "—"} {t("kV")}</div>
          <div><b>{t("塔型")}：</b>{meta.tower_type || "—"}</div>
          <div><b>{t("用例粒度")}：</b>{t("避雷器配置 × 模型版本（含生效对照）")}</div>
          <div><b>{t("场景")}：</b>{(meta.scenarios || SCENES).join(" / ")}</div>
          <div><b>{t("开始时间")}：</b>{formatDateTime(meta.started_at)}</div>
          <div><b>{t("总耗时")}：</b>{formatDuration(meta.duration_ms)}</div>
        </div>
        <div style={{ height: 10, borderRadius: 6, background: "#eef0f3", overflow: "hidden", display: "flex", marginTop: 14 }}>
          <i style={{ display: "block", height: "100%", background: "#18a058", width: `${pct(overview.passed)}%` }} />
          <i style={{ display: "block", height: "100%", background: "#d03050", width: `${pct(overview.failed)}%` }} />
          <i style={{ display: "block", height: "100%", background: "#f0a020", width: `${pct(overview.pending_manual)}%` }} />
        </div>
        {meta.note ? (
          <Typography.Text type="secondary" style={{ display: "block", fontSize: 12, marginTop: 10 }}>
            {t(meta.note)}
          </Typography.Text>
        ) : null}
      </Card>

      <Card size="small" title={t("用例执行明细")}>
        <Table<FlTestReportCase>
          rowKey="run_case_id"
          size="small"
          columns={columns}
          dataSource={report.cases}
          pagination={false}
          scroll={{ x: 1100 }}
          locale={{ emptyText: <Empty description={t("暂无用例明细")} /> }}
        />
      </Card>

      <Card size="small" title={t("失败 / 待人工项说明")}>
        {report.failures.length ? (
          report.failures.map((item) => (
            <div key={item.run_case_id} style={{ margin: "6px 0", fontSize: 12 }}>
              <b>{item.case_name}</b>：{item.reason}{" "}
              <Button size="small" type="link" onClick={() => onOpenLog(item)} disabled={!item.job_id}>
                {t("日志")}
              </Button>
              <Button size="small" type="link" onClick={() => onOpenDetail(item)}>
                {t("详情")}
              </Button>
            </div>
          ))
        ) : (
          <Typography.Text type="secondary">{t("无失败或待人工项")}</Typography.Text>
        )}
      </Card>
      <Tag color="default" style={{ alignSelf: "flex-start" }}>{report.report_id}</Tag>
    </div>
  );
}
