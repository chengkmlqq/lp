"use client";
import { useI18n } from "@/lib/i18n";
import { translateAnalysisText } from "@/lib/analysis-text";

import { useMemo, type ReactNode } from "react";
import { Alert, Button, Empty, Space, Spin, Table, Tag, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";

import type {
  FlAnalysisJobSummary,
  FlAnalysisTowerResultSummary,
} from "@/types/auth";

import {
  buildArresterTooltip,
  formatRiskLevel,
  hasArresterStatus,
  readArresterStatus,
  readCurrentRisk,
  readCurrentScore,
  readObject,
  readOptionalNumber,
  readOptionalString,
  readSelectedCase,
  readString,
  readTowerAtpModels,
  riskColor,
  type AtpRaojiPhase,
} from "./types";
import { readTripRateMethod, tripRateTitle } from "./detail-shared";

/**
 * LP-233：绕击三相模型展示。
 * 三相实际命中同一个模型（asset_code 去掉相别场景后一致）时缩写为 `raoji1/2/3 noM`；
 * 否则逐相列出 `A:... B:... C:...`，避免误以为三相用了同一模型。
 */
function formatRaojiModels(phases: AtpRaojiPhase[]): string {
  if (phases.length === 0) return "-";
  const identity = (phase: AtpRaojiPhase): string => {
    if (phase.assetCode && phase.sceneType) {
      const code = phase.assetCode.toLowerCase();
      return code
        .replace(phase.sceneType.toLowerCase(), "raoji")
        .replace(/-{2,}/g, "-");
    }
    return [phase.arresterConfig, phase.version].filter(Boolean).join("-");
  };
  const identities = phases.map(identity);
  const sameModel =
    identities.length === 3 && identities.every((id) => Boolean(id) && id === identities[0]);
  if (sameModel) {
    const scenes = phases.map((phase) => phase.sceneType ?? "?");
    const minLength = Math.min(...scenes.map((scene) => scene.length));
    let prefix = "";
    for (let i = 0; i < minLength; i += 1) {
      if (scenes.every((scene) => scene[i] === scenes[0][i])) prefix += scenes[0][i];
      else break;
    }
    const rests = scenes.map((scene) => scene.slice(prefix.length));
    const sceneLabel = rests.every((rest) => rest === "")
      ? scenes[0]
      : `${prefix}${rests.join("/")}`;
    const config = phases[0].arresterConfig;
    return config ? `${sceneLabel} ${config}` : sceneLabel;
  }
  return phases
    .map((phase) => `${phase.phase}:${phase.assetCode ?? phase.assetName ?? "-"}`)
    .join("  ");
}

type ResultTableProps = {
  selectedJob: FlAnalysisJobSummary | null;
  selectedWaveformJobType: "normal" | "tongtiao" | null;
  rows: FlAnalysisTowerResultSummary[];
  loading: boolean;
  error: unknown;
  onOpenDetail: (row: FlAnalysisTowerResultSummary) => void;
  /** 表格右上方附加操作区（如导出结果按钮） */
  headerExtra?: ReactNode;
};

export function ResultTable({
  selectedJob,
  selectedWaveformJobType,
  rows,
  loading,
  error,
  onOpenDetail,
  headerExtra,
}: ResultTableProps) {
  const { t, lang } = useI18n();
  // 跳闸率单位按该任务实际使用的计算方法决定；同跳固定 反击=规程 / 绕击=EGM。
  // 方法缺失按“无单位”处理，避免历史任务显示错误单位。
  const executionOptions = readObject(selectedJob?.execution_options_json);
  const fanjiTzlMethod = selectedWaveformJobType === "tongtiao"
    ? "guicheng"
    : readTripRateMethod(executionOptions, "fanji_tzl_method");
  const raojiTzlMethod = readTripRateMethod(executionOptions, "raoji_tzl_method");
  const columns = useMemo<ColumnsType<FlAnalysisTowerResultSummary>>(() => {
    const resultColumns: ColumnsType<FlAnalysisTowerResultSummary> = [
      {
        title: t("序号"),
        dataIndex: "seq_no",
        width: 80,
      },
      {
        title: t("杆塔号"),
        dataIndex: "tower_no",
        width: 120,
      },
      {
        title: t("塔型"),
        dataIndex: "tower_type",
        width: 100,
        render: (value: string | null) => value || "-",
      },
      // LP-233：ATP 模型按塔展示（任务级只是首塔代表资产），紧邻塔型之后、风险列之前
      {
        title: t("ATP模型"),
        key: "atp_model",
        width: 260,
        render: (_value, row) => {
          const { fanji, raojiPhases } = readTowerAtpModels(row);
          if (!fanji && raojiPhases.length === 0) {
            return <Typography.Text type="secondary">-</Typography.Text>;
          }
          const tooltip = (
            <div style={{ fontSize: 12 }}>
              {fanji ? (
                <div>
                  <strong>{t("反击")}：</strong>
                  {[
                    fanji.assetName && `${t("名称")}：${fanji.assetName}`,
                    fanji.assetCode && `${t("编码")}：${fanji.assetCode}`,
                    fanji.version && `${t("版本")}：${fanji.version}`,
                    fanji.arresterConfig && `${t("避雷器配置")}：${fanji.arresterConfig}`,
                  ].filter(Boolean).join(" · ")}
                </div>
              ) : null}
              {raojiPhases.map((phase) => (
                <div key={phase.phase}>
                  <strong>{t(`${phase.phase}相`)}：</strong>
                  {[
                    phase.assetName && `${t("名称")}：${phase.assetName}`,
                    phase.assetCode && `${t("编码")}：${phase.assetCode}`,
                    phase.version && `${t("版本")}：${phase.version}`,
                    phase.sceneType && `${t("场景")}：${phase.sceneType}`,
                    phase.arresterConfig && `${t("避雷器配置")}：${phase.arresterConfig}`,
                  ].filter(Boolean).join(" · ")}
                </div>
              ))}
            </div>
          );
          const fanjiText = `${t("反击")}: ${fanji?.assetCode ?? fanji?.assetName ?? "-"}`;
          const raojiText = `${t("绕击")}: ${formatRaojiModels(raojiPhases)}`;
          return (
            <Tooltip title={tooltip}>
              <div style={{ fontSize: 12, lineHeight: 1.5 }}>
                <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {fanjiText}
                </div>
                <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {raojiText}
                </div>
              </div>
            </Tooltip>
          );
        },
      },
      // LP-235：逐相避雷器安装状态，紧邻塔型之后、风险等级之前，便于对照耐雷水平
      {
        title: t("避雷器(A/B/C)"),
        key: "arrester",
        width: 140,
        render: (_value, row) => {
          const status = readArresterStatus(row);
          if (!hasArresterStatus(status)) {
            return <Typography.Text type="secondary">-</Typography.Text>;
          }
          const phaseTag = (label: string, value: string) => (
            <Tag
              color={value === "是" ? "green" : value === "否" ? "default" : undefined}
              style={{ marginInlineEnd: 0 }}
            >
              {label}{t(value || "-")}
            </Tag>
          );
          return (
            <Tooltip title={buildArresterTooltip(row, t)}>
              <Space size={2}>
                {phaseTag("A", status.a)}
                {phaseTag("B", status.b)}
                {phaseTag("C", status.c)}
              </Space>
            </Tooltip>
          );
        },
      },
    ];

    if (selectedJob?.job_type === "mitigation") {
      resultColumns.push(
        {
          title: t("当前风险"),
          key: "current_risk_level",
          width: 110,
          render: (_value, row) => <Tag color={riskColor(readCurrentRisk(row))}>{formatRiskLevel(readCurrentRisk(row), t)}</Tag>,
        },
        {
          title: t("预期风险"),
          dataIndex: "risk_level",
          width: 110,
          render: (value: string | null) => <Tag color={riskColor(value)}>{formatRiskLevel(value, t)}</Tag>,
        },
      );
    } else {
      resultColumns.push({
        title: t("风险等级"),
        dataIndex: "risk_level",
        width: 120,
        render: (value: string | null) => <Tag color={riskColor(value)}>{formatRiskLevel(value, t)}</Tag>,
      });
    }

    // ⚠️ 2026-09-30 成因分析并入防雷计算详情：读 result_json.cause_analysis
    // 按内容换行/截断：限定列宽，多行 clamp（最多 3 行）超出省略，悬停 Tooltip 展示完整文本，
    // 避免单列过长挤压其他列。
    resultColumns.push({
      title: t("原因分析"),
      key: "cause_analysis",
      width: 240,
      render: (_value, row) => {
        const cause = readObject(row.result_json).cause_analysis;
        if (typeof cause === "string" && cause.trim()) {
          return (
            <Typography.Paragraph
              ellipsis={{ rows: 3, tooltip: translateAnalysisText(cause, lang) }}
              style={{ fontSize: 12, marginBottom: 0 }}
            >
              {translateAnalysisText(cause, lang)}
            </Typography.Paragraph>
          );
        }
        return <Typography.Text type="secondary">-</Typography.Text>;
      },
    });

    if (selectedWaveformJobType === "normal" || selectedWaveformJobType === "tongtiao") {
      resultColumns.push(
        {
          title: t("最不利点(μs)"),
          key: "selected_case",
          width: 160,
          render: (_value, row) => {
            const selectedCase = readSelectedCase(row);
            const head = selectedCase.head_time_us;
            const tail = selectedCase.tail_time_us;
            if (typeof head !== "number" || typeof tail !== "number") {
              return "-";
            }
            return `${head}/${tail}`;
          },
        },
      );
    }

    if (selectedWaveformJobType === "normal") {
      resultColumns.push(
        {
          title: t("反击耐雷水平(kA)"),
          key: "counterstrike_withstand_ka",
          width: 140,
          render: (_value, row) => readOptionalNumber(readObject(row.result_json), "counterstrike_withstand_ka") ?? "-",
        },
        {
          title: tripRateTitle(t, "反击跳闸率", fanjiTzlMethod),
          key: "counterstrike_trip_rate",
          width: 120,
          render: (_value, row) => readOptionalNumber(readObject(row.result_json), "counterstrike_trip_rate") ?? "-",
        },
        {
          title: t("绕击耐雷水平(kA)"),
          key: "shielding_withstand_ka",
          width: 140,
          render: (_value, row) => readOptionalNumber(readObject(row.result_json), "shielding_withstand_ka") ?? "-",
        },
        {
          title: tripRateTitle(t, "绕击跳闸率", raojiTzlMethod),
          key: "shielding_trip_rate",
          width: 120,
          render: (_value, row) => readOptionalNumber(readObject(row.result_json), "shielding_trip_rate") ?? "-",
        },
      );
    }

    if (selectedWaveformJobType === "tongtiao") {
      resultColumns.push(
        {
          title: t("主导相组"),
          key: "dominant_phase_set",
          width: 120,
          render: (_value, row) => readOptionalString(readObject(row.result_json), "dominant_phase_set") ?? "-",
        },
        {
          title: t("闪络相"),
          key: "flashover_phase",
          width: 160,
          render: (_value, row) => readOptionalString(readObject(row.result_json), "flashover_phase") ?? "-",
        },
        {
          title: tripRateTitle(t, "同跳跳闸率", fanjiTzlMethod),
          key: "counterstrike_trip_rate",
          width: 120,
          render: (_value, row) => readOptionalNumber(readObject(row.result_json), "counterstrike_trip_rate") ?? "-",
        },
      );
    }

    if (selectedJob?.job_type === "mitigation") {
      resultColumns.push(
        {
          title: t("改造结论"),
          key: "recommendation_result",
          width: 140,
          render: (_value, row) => readString(readObject(row.result_json), "recommendation_result"),
        },
        {
          title: t("当前得分"),
          key: "current_score",
          width: 100,
          render: (_value, row) => {
            const value = readCurrentScore(row);
            return value === null ? "-" : String(value);
          },
        },
      );
    }

    resultColumns.push(
      {
        title: t("详情"),
        key: "actions",
        width: 110,
        render: (_value, row) => (
          <Button
            size="small"
            onClick={() => {
              onOpenDetail(row);
            }}
          >
            {t("查看详情")}
          </Button>
        ),
      },
    );

    return resultColumns;
  }, [onOpenDetail, selectedJob?.job_type, selectedWaveformJobType, fanjiTzlMethod, raojiTzlMethod, t, lang]);

  if (loading) {
    return (
      <div className="flex w-full items-center justify-center py-8">
        <Spin />
      </div>
    );
  }

  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        message={error instanceof Error ? error.message : t("结果表加载失败")}
      />
    );
  }

  if (rows.length === 0) {
    return <Empty description={t("当前任务暂无分级结果")} />;
  }

  return (
    <>
      {headerExtra ? (
        <div className="flex items-center justify-between mb-3">
          <div className="fl-create-form-block-title" style={{ marginBottom: 0 }}>{t("杆塔明细")}</div>
          {headerExtra}
        </div>
      ) : null}
      <Table<FlAnalysisTowerResultSummary>
        rowKey="id"
        columns={columns}
        dataSource={rows}
        pagination={false}
        scroll={{ x: "max-content" }}
      />
    </>
  );
}
