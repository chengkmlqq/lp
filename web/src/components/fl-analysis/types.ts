import type {
  FlAnalysisJobDetail,
  FlAnalysisJobSummary,
  FlAnalysisTowerResultSummary,
} from "@/types/auth";
import type { ReactNode } from "react";

/**
 * 动态详情选项卡项（LP-274）。
 * key 用杆塔唯一标识去重，label 含塔号 + 风险等级 Tag，closable 允许关闭，
 * 与地闪密度统计页的 detailTabs 模式保持一致。
 */
export type DetailTabItem = {
  key: string;
  label: ReactNode;
  closable: boolean;
  children: ReactNode;
};

export type CreateJobFormValues = {
  job_name: string;
  line_id: string;
  job_type: "normal" | "tongtiao" | "risk";
  current_waveform: "heidler" | "double_slope" | "double_exponential";
  flashover_method: "guideline" | "intersection" | "leader_development";
  altitude_correction: "none" | "formula1" | "formula2";
  induced_voltage_formula: "formula1" | "formula2";
  head_time_min_us: number;
  head_time_max_us: number;
  head_time_step_us: number;
  tail_time_min_us: number;
  tail_time_max_us: number;
  tail_time_step_us: number;
  fanji_naleishuiping_method: "guicheng" | "atp";
  raoji_naleishuiping_method: "guicheng" | "atp";
  fanji_tzl_method: "none" | "guicheng" | "egm";
  raoji_tzl_method: "none" | "guicheng" | "egm";
  include_tower_ids: string[];
  /** 普通/同跳计算勾选的杆塔 ID 列表（空=全部杆塔） */
  selected_tower_ids: string[];
};

export type MitigationFormValues = {
  job_name: string;
  non_construction: boolean;
};

export type ScenarioFormValues = {
  job_name: string;
  base_job_id: string;
};

export type ReportFormValues = {
  job_name: string;
};

export type ReasonDetail = {
  code: string;
  label: string;
  value?: unknown;
  standard_value?: unknown;
  grade?: number | null;
  triggered?: boolean;
};

export type MitigationAction = {
  code: string;
  label: string;
  summary: string;
  current_value?: unknown;
  target_value?: unknown;
  unit?: string;
  phases?: string[];
};

export type WorkflowRange = {
  min?: number | null;
  max?: number | null;
  step?: number | null;
};

export type WorkflowSummary = {
  current_waveform?: string;
  flashover_method?: string;
  altitude_correction?: string;
  induced_voltage_formula?: string;
  head_time_range_us?: WorkflowRange;
  tail_time_range_us?: WorkflowRange;
  scan_point_count?: number;
};

export type ScanPoint = {
  head_time_us?: number | null;
  tail_time_us?: number | null;
  risk_level?: string | null;
  score?: number | null;
  counterstrike_withstand_ka?: number | null;
  counterstrike_trip_rate?: number | null;
  shielding_withstand_ka?: number | null;
  shielding_trip_rate?: number | null;
  flashover_phase?: string | null;
  dominant_phase_set?: string | null;
};

export type SelectedCase = {
  head_time_us?: number | null;
  tail_time_us?: number | null;
  risk_level?: string | null;
  score?: number | null;
  flashover_phase?: string | null;
  dominant_phase_set?: string | null;
};

export type PhaseResult = {
  phase: string;
  circuit?: string | null;
  shielding_withstand_ka?: number | null;
  shielding_trip_rate?: number | null;
  counterstrike_withstand_ka?: number | null;
  counterstrike_trip_rate?: number | null;
};

export type MultiPhaseResult = {
  phase_count: number;
  label: string;
  flashover_phase?: string | null;
  counterstrike_withstand_ka?: number | null;
  trip_rate?: number | null;
};

export const CREATE_JOB_DEFAULTS: CreateJobFormValues = {
  job_name: "",
  line_id: "",
  job_type: "normal",
  current_waveform: "heidler",
  flashover_method: "intersection",
  altitude_correction: "none",
  induced_voltage_formula: "formula1",
  head_time_min_us: 2.6,
  head_time_max_us: 2.6,
  head_time_step_us: 0.1,
  tail_time_min_us: 50,
  tail_time_max_us: 50,
  tail_time_step_us: 1,
  fanji_naleishuiping_method: "atp",
  raoji_naleishuiping_method: "atp",
  fanji_tzl_method: "guicheng",
  raoji_tzl_method: "egm",
  include_tower_ids: [],
  selected_tower_ids: [],
};

export function formatRiskLevel(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "high") return t("高风险");
  if (value === "medium") return t("中风险");
  if (value === "low") return t("低风险");
  return value || "-";
}

export function formatJobType(jobType: string, nonConstruction = false, t: (s: string) => string = (s) => s): string {
  if (jobType === "risk") return t("风险评估");
  if (jobType === "mitigation") return nonConstruction ? t("措施推荐(非建线)") : t("措施推荐");
  if (jobType === "normal") return t("普通计算");
  if (jobType === "tongtiao") return t("同跳计算");
  if (jobType === "report") return t("报告");
  if (jobType === "scenario") return t("加装避雷器复算");
  return jobType || "-";
}

export function formatCurrentWaveform(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "heidler") return "Heidler";
  if (value === "double_slope") return t("双斜角");
  if (value === "double_exponential") return t("双指数");
  return value || "-";
}

export function formatFlashoverMethod(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "guideline") return t("规程法");
  if (value === "intersection") return t("相交法");
  if (value === "leader_development") return t("先导发展法");
  return value || "-";
}

export function formatAltitudeCorrection(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "none") return t("无");
  if (value === "formula1") return t("推荐公式1");
  if (value === "formula2") return t("推荐公式2");
  return value || "-";
}

/**
 * 工作流枚举字段（雷电流波形 / 闪络判据 / 海拔修正）的展示统一走静态 formatter：
 * 后台已按稳定枚举值落库，静态映射即权威中文名，无需前端再拉维度字典转换
 * （2026-11-06：移除维度字典转换，避免详情页每次打开多打一次字典接口）。
 */

export function formatInducedVoltageFormula(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "formula1") return t("公式1");
  if (value === "formula2") return t("公式2");
  return value || "-";
}

export function formatExternalAdapter(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  if (value === "wine") return "Wine / ATP";
  if (value === "atp") return t("原生 ATP");
  if (value === "placeholder") return t("规则近似");
  if (value === "custom") return t("自定义");
  return value || "-";
}

export function riskColor(value: string | null | undefined): string {
  if (value === "high") return "red";
  if (value === "medium") return "orange";
  if (value === "low") return "green";
  return "default";
}

export function statusColor(value: string | null | undefined): string {
  if (value === "success") return "green";
  if (value === "failed" || value === "blocked") return "red";
  if (value === "running") return "blue";
  if (value === "queued") return "cyan";
  return "default";
}

/**
 * 任务整体进度百分比（0~99）：已完成塔数 + 当前塔内部比例 fractional，上限 99
 * （运行中不显示 100%）。卡片视图与列表视图共用的同一条进度口径。
 */
export function runningProgressPercent(job: FlAnalysisJobSummary | FlAnalysisJobDetail | null | undefined): number {
  if (!job?.total_tower_count || job.total_tower_count <= 0) {
    return 0;
  }
  return Math.min(
    99,
    Math.round(((job.result_tower_count + (job.fractional_progress || 0)) / job.total_tower_count) * 100),
  );
}

/**
 * 任务是否禁止打开详情：pending/queued 时一根杆塔都还没跑完，打开只会看到空页，
 * 因此禁用详情入口。running 状态不锁定——杆塔逐根完成、结果逐条落库，
 * 允许用户在计算过程中打开详情查看已跑完杆塔的部分结果。
 */
export const DETAIL_LOCKED_STATUSES = new Set(["pending", "queued"]);

export function isJobDetailLocked(job: FlAnalysisJobSummary | FlAnalysisJobDetail | null): boolean {
  if (!job) {
    return false;
  }
  return DETAIL_LOCKED_STATUSES.has(job.status);
}

/**
 * 可取消的任务状态（与后端 `cancel_job` 的可取消集合保持一致）。
 * 仅待处理/排队中/处理中可取消；已结束（success/failed/cancelled）不可取消。
 */
export const CANCELLABLE_STATUSES = new Set(["pending", "queued", "running"]);

export function isJobCancellable(job: FlAnalysisJobSummary | FlAnalysisJobDetail | null | undefined): boolean {
  if (!job) {
    return false;
  }
  return CANCELLABLE_STATUSES.has(job.status);
}

/** 任务状态中文文案（含 cancelled/blocked），列表与卡片统一口径。 */
export function formatJobStatus(value: string | null | undefined, t: (s: string) => string = (s) => s): string {
  const status = (value || "").trim();
  const map: Record<string, string> = {
    pending: "待处理",
    queued: "排队中",
    running: "处理中",
    blocked: "阻塞",
    success: "已完成",
    failed: "失败",
    cancelled: "已取消",
  };
  const label = map[status];
  return label ? t(label) : status || "-";
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  // 亚洲/上海时区，日期部分用横杠连接（YYYY-MM-DD HH:mm:ss），避免 toLocaleString 的斜杠格式
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  const pad = (n: string) => n.padStart(2, "0");
  const hh = pad(map.hour ?? "00");
  const mm = pad(map.minute ?? "00");
  const ss = pad(map.second ?? "00");
  return `${map.year}-${pad(map.month ?? "01")}-${pad(map.day ?? "01")} ${hh}:${mm}:${ss}`;
}

export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

export function readObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "-";
}

export function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

export function readOptionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" ? value : null;
}

// ---- LP-235：逐相避雷器状态（结果接口直接给出，已由后端归一化为 是/否/空） ----
export type ArresterStatus = { a: string; b: string; c: string };

export function readArresterStatus(row: FlAnalysisTowerResultSummary | null): ArresterStatus {
  const norm = (value: unknown): string => {
    const s = typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
    return s === "是" || s === "否" ? s : "";
  };
  return {
    a: norm(row?.arrester_a),
    b: norm(row?.arrester_b),
    c: norm(row?.arrester_c),
  };
}

export function hasArresterStatus(status: ArresterStatus): boolean {
  return Boolean(status.a || status.b || status.c);
}

/** 反击模型实际使用的避雷器配置（如 noM / M123） */
export function readArresterModelConfig(row: FlAnalysisTowerResultSummary | null): string | null {
  return readOptionalString(readObject(row?.result_json), "counterstrike_arrester_config");
}

/** 绕击 A/B/C 相各自模型配置（raoji1/2/3 的 arrester_config） */
export function formatRaojiArresterConfig(row: FlAnalysisTowerResultSummary | null): string {
  const byPhase = readObject(readObject(row?.result_json).shielding_raoji_assets_by_phase);
  const configs = ["A相", "B相", "C相"].map((phase) =>
    readOptionalString(readObject(byPhase[phase]), "arrester_config")
  );
  return configs.some(Boolean) ? configs.map((value) => value || "-").join(" / ") : "-";
}

export function buildArresterTooltip(
  row: FlAnalysisTowerResultSummary | null,
  t: (s: string) => string
): string {
  const { a, b, c } = readArresterStatus(row);
  if (!hasArresterStatus({ a, b, c })) {
    return "-";
  }
  const parts = [
    `${t("A相")}：${t(a || "-")}`,
    `${t("B相")}：${t(b || "-")}`,
    `${t("C相")}：${t(c || "-")}`,
  ];
  const model = readArresterModelConfig(row);
  if (model) {
    parts.push(`${t("反击模型")}：${model}`);
  }
  return parts.join("；");
}

export function formatArresterDetail(
  row: FlAnalysisTowerResultSummary | null,
  t: (s: string) => string
): string {
  const { a, b, c } = readArresterStatus(row);
  if (!hasArresterStatus({ a, b, c })) {
    return "-";
  }
  return [
    `${t("A相")} ${t(a || "-")}`,
    `${t("B相")} ${t(b || "-")}`,
    `${t("C相")} ${t(c || "-")}`,
  ].join(" / ");
}

export function preparationColor(ready: boolean): string {
  return ready ? "green" : "red";
}

export function readDownloadFilename(headerValue: string | null, fallback: string): string {
  if (!headerValue) {
    return fallback;
  }
  const utf8Matched = /filename\*=UTF-8''([^;]+)/i.exec(headerValue);
  if (utf8Matched?.[1]) {
    try {
      return decodeURIComponent(utf8Matched[1]);
    } catch {
      return utf8Matched[1];
    }
  }
  const matched = /filename="?([^"]+)"?/i.exec(headerValue);
  return matched?.[1] ?? fallback;
}

export function readArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function readReasonDetails(row: FlAnalysisTowerResultSummary | null): ReasonDetail[] {
  const value = row ? readObject(row.result_json).reason_details : null;
  return readArray<ReasonDetail>(value);
}

export function readMitigationActions(row: FlAnalysisTowerResultSummary | null): MitigationAction[] {
  const value = row ? readObject(row.result_json).mitigation_actions : null;
  return readArray<MitigationAction>(value);
}

export function readWorkflow(row: FlAnalysisTowerResultSummary | null): WorkflowSummary {
  return readObject(row ? readObject(row.result_json).workflow : null) as WorkflowSummary;
}

export function readSelectedCase(row: FlAnalysisTowerResultSummary | null): SelectedCase {
  return readObject(row ? readObject(row.result_json).selected_case : null) as SelectedCase;
}

export function readScanPoints(row: FlAnalysisTowerResultSummary | null): ScanPoint[] {
  return readArray<ScanPoint>(row ? readObject(row.result_json).scan_points : null);
}

/** 结果可信性告警（如 ATP 二分贴搜索上限未闪络），空数组表示可信 */
export function readResultWarnings(row: FlAnalysisTowerResultSummary | null): string[] {
  const value = row ? readObject(row.result_json).result_warnings : null;
  return readArray<unknown>(value)
    .map((item) => (typeof item === "string" ? item : String(item ?? "")))
    .filter((item) => item.trim().length > 0);
}

export function readPhaseResults(row: FlAnalysisTowerResultSummary | null): PhaseResult[] {
  return readArray<PhaseResult>(row ? readObject(row.result_json).phase_results : null);
}

export function readMultiPhaseResults(row: FlAnalysisTowerResultSummary | null): MultiPhaseResult[] {
  return readArray<MultiPhaseResult>(row ? readObject(row.result_json).multi_phase_results : null);
}

export function readCurrentRisk(row: FlAnalysisTowerResultSummary): string | null {
  const value = readObject(row.result_json).current_risk_level;
  return typeof value === "string" ? value : null;
}

export function readCurrentScore(row: FlAnalysisTowerResultSummary): number | null {
  const value = readObject(row.result_json).current_score;
  return typeof value === "number" ? value : null;
}

// LP-233：单塔实际命中的 ATP 模型（反击主模型 + 绕击 A/B/C 相模型）。
// result_json 是自由 JSON，这里沿用 readObject/readOptionalString 做宽松读取，
// 兼容现代 ATP（asset_code/asset_name/version）与 legacy ATP（model_code/model_name/version_no）。
export type AtpRaojiPhase = {
  phase: "A" | "B" | "C";
  assetCode: string | null;
  assetName: string | null;
  version: string | null;
  sceneType: string | null;
  arresterConfig: string | null;
};

export type TowerAtpModels = {
  fanji: {
    assetCode: string | null;
    assetName: string | null;
    version: string | null;
    arresterConfig: string | null;
  } | null;
  raojiPhases: AtpRaojiPhase[];
};

export function readTowerAtpModels(row: FlAnalysisTowerResultSummary | null): TowerAtpModels {
  if (!row) return { fanji: null, raojiPhases: [] };
  const result = readObject(row.result_json);
  const execution = readObject(result.external_execution);

  const assetCode = readOptionalString(execution, "asset_code") ?? readOptionalString(execution, "model_code");
  const assetName = readOptionalString(execution, "asset_name") ?? readOptionalString(execution, "model_name");
  const version = readOptionalString(execution, "version") ?? readOptionalString(execution, "version_no");
  const arresterConfig = readOptionalString(execution, "arrester_config");
  const fanji = assetCode || assetName
    ? { assetCode, assetName, version, arresterConfig }
    : null;

  const byPhase = readObject(result.shielding_raoji_assets_by_phase);
  const raojiPhases: AtpRaojiPhase[] = [];
  (["A", "B", "C"] as const).forEach((phase) => {
    const record = readObject(byPhase[`${phase}相`] ?? byPhase[phase]);
    const code = readOptionalString(record, "asset_code");
    const name = readOptionalString(record, "asset_name");
    if (!code && !name) return;
    raojiPhases.push({
      phase,
      assetCode: code,
      assetName: name,
      version: readOptionalString(record, "version"),
      sceneType:
        readOptionalString(record, "scene_type") ??
        (code ? (/raoji[123]/i.exec(code)?.[0] ?? null) : null),
      arresterConfig: readOptionalString(record, "arrester_config"),
    });
  });

  return { fanji, raojiPhases };
}

export function mitigationMode(job: FlAnalysisJobDetail | FlAnalysisJobSummary | null): boolean {
  if (!job) {
    return false;
  }
  const options = readObject(job.execution_options_json);
  return Boolean(options.non_construction);
}

// LP-561: readMitigationMode 为 mitigationMode 的兼容别名（lightning-retrofit/high-risk-reason 仍在引用）
export const readMitigationMode = mitigationMode;

export function waveformJobType(job: FlAnalysisJobDetail | FlAnalysisJobSummary | null): "normal" | "tongtiao" | null {
  if (!job) {
    return null;
  }
  if (job.job_type === "normal" || job.job_type === "tongtiao") {
    return job.job_type;
  }
  if (job.job_type === "scenario") {
    const baseJobType = readOptionalString(readObject(job.execution_options_json), "base_job_type");
    return baseJobType === "tongtiao" ? "tongtiao" : "normal";
  }
  return null;
}

export function selectedTowerCount(job: FlAnalysisJobDetail | null): number {
  if (!job) {
    return 0;
  }
  const value = readObject(job.execution_options_json).selected_tower_ids;
  return Array.isArray(value) ? value.length : 0;
}

export function formatRangeSummary(range: WorkflowRange | undefined, t: (s: string) => string = (s) => s): string {
  if (!range) {
    return "-";
  }
  const min = typeof range.min === "number" ? range.min : null;
  const max = typeof range.max === "number" ? range.max : null;
  const step = typeof range.step === "number" ? range.step : null;
  if (min === null || max === null || step === null) {
    return "-";
  }
  return `${min} ~ ${max} / ${t("步长")} ${step}`;
}
