/**
 * LP-271：测试报告 → 自包含单文件 HTML（内联 CSS、无外部依赖）。
 *
 * 在线报告视图与导出 HTML 共用同一份后端数据（GET .../runs/{run_id}/report），
 * 本模块只负责把数据渲染成可离线打开、可邮件转发的静态页面；文案按系统语言输出。
 */
import type { FlTestRunReport } from "@/types/fl-test-set";

type Lang = "zh" | "en";

const SCENES = ["fanji", "raoji1", "raoji2", "raoji3"] as const;

const LABELS = {
  zh: {
    title: "防雷 ATP 模型测试报告",
    testSet: "测试集",
    reportId: "report_id",
    generatedAt: "生成时间",
    total: "用例总数",
    passed: "通过",
    failed: "失败",
    pending: "待人工",
    passRate: "通过率",
    category: "测试集类别",
    flCalc: "防雷计算",
    retrofit: "防雷改造",
    calcKind: "执行方式",
    voltage: "电压等级",
    towerType: "塔型",
    granularity: "用例粒度",
    scenarios: "场景",
    startedAt: "开始时间",
    duration: "总耗时",
    detailTitle: "用例执行明细",
    colCase: "用例",
    colArrester: "避雷器配置",
    colVersion: "版本",
    colScene: "场景资产版本",
    colWithstand: "耐雷水平 A/B/C (kA)",
    colTrip: "跳闸率",
    colVerdict: "结论",
    colAction: "操作",
    log: "日志",
    detail: "详情",
    failuresTitle: "失败 / 待人工项说明",
    pass: "通过",
    fail: "失败",
    pendingManual: "待人工",
    manualPass: "人工通过",
    manualFail: "人工不通过",
    noFailures: "无失败或待人工项。",
    noCases: "暂无用例明细。",
    dash: "—",
    kv: "kV",
    granularityValue: "避雷器配置 × 模型版本（含生效对照）",
    normal: "普通计算（normal）",
    tongtiao: "同跳计算（tongtiao）",
    note: "版本组用例指定四场景资产版本，无视当前生效版本；生效对照用例不设版本组，按系统自动选模。",
  },
  en: {
    title: "ATP Lightning Protection Model Test Report",
    testSet: "Test set",
    reportId: "report_id",
    generatedAt: "Generated at",
    total: "Total cases",
    passed: "Passed",
    failed: "Failed",
    pending: "Manual review",
    passRate: "Pass rate",
    category: "Test set category",
    flCalc: "Lightning protection calculation",
    retrofit: "Lightning protection retrofit",
    calcKind: "Execution mode",
    voltage: "Voltage level",
    towerType: "Tower type",
    granularity: "Case granularity",
    scenarios: "Scenarios",
    startedAt: "Started at",
    duration: "Total duration",
    detailTitle: "Case execution details",
    colCase: "Case",
    colArrester: "Arrester config",
    colVersion: "Version",
    colScene: "Scene asset versions",
    colWithstand: "Withstand level A/B/C (kA)",
    colTrip: "Trip rate",
    colVerdict: "Verdict",
    colAction: "Actions",
    log: "Log",
    detail: "Details",
    failuresTitle: "Failed / manual-review items",
    pass: "Pass",
    fail: "Fail",
    pendingManual: "Manual",
    manualPass: "Manual pass",
    manualFail: "Manual fail",
    noFailures: "No failed or manual-review items.",
    noCases: "No case details.",
    dash: "—",
    kv: "kV",
    granularityValue: "Arrester config × model version (incl. active comparison)",
    normal: "Normal calculation (normal)",
    tongtiao: "Simultaneous trip (tongtiao)",
    note: "Version-group cases pin the four scene asset versions regardless of the currently active version; active-comparison cases set no version group and use automatic model selection.",
  },
} as const;

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNumber(value: number | null | undefined, digits = 4): string {
  if (value == null || !Number.isFinite(Number(value))) return esc(LABELS.zh.dash);
  return Number(value).toFixed(digits);
}

function fmtDateTime(value: string | null | undefined, lang: Lang): string {
  if (!value) return esc(lang === "zh" ? LABELS.zh.dash : LABELS.en.dash);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return esc(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return esc(text);
}

function fmtDuration(ms: number | null | undefined, lang: Lang): string {
  if (ms == null) return esc(lang === "zh" ? LABELS.zh.dash : LABELS.en.dash);
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor((totalSeconds % 3600) / 60))}:${pad(totalSeconds % 60)}`;
}

function verdictClass(verdict: string | null | undefined): string {
  if (verdict === "auto_pass" || verdict === "manual_pass") return "ok";
  if (verdict === "auto_fail" || verdict === "manual_fail") return "bad";
  return "warn";
}

function verdictLabel(verdict: string | null | undefined, l: (typeof LABELS)[Lang]): string {
  switch (verdict) {
    case "auto_pass": return esc(l.pass);
    case "auto_fail": return esc(l.fail);
    case "manual_pass": return esc(l.manualPass);
    case "manual_fail": return esc(l.manualFail);
    case "pending_manual": return esc(l.pendingManual);
    default: return esc(l.pendingManual);
  }
}

function sceneVersionText(versions: Record<string, string> | undefined, lang: Lang): string {
  const dash = lang === "zh" ? LABELS.zh.dash : LABELS.en.dash;
  return SCENES.map((scene) => esc(versions?.[scene] || dash)).join("/");
}

function sceneVersionTitle(versions: Record<string, string> | undefined): string {
  return esc(SCENES.map((scene) => `${scene}: ${versions?.[scene] || "—"}`).join(" · "));
}

function withstandText(values: Record<string, number | null> | undefined, lang: Lang): string {
  const dash = lang === "zh" ? LABELS.zh.dash : LABELS.en.dash;
  return ["A", "B", "C"].map((phase) => {
    const value = values?.[phase];
    return value == null || !Number.isFinite(Number(value)) ? dash : esc(Number(value));
  }).join("/");
}

/** 导出链接：指向应用内 run 详情，携带 run_id 与 run_case_id 便于定位。离线时链接需联网访问。 */
function caseLinks(report: FlTestRunReport, runCaseId: string, l: (typeof LABELS)[Lang]): string {
  const origin = typeof location !== "undefined" ? location.origin : "";
  const base = `${origin}/admin/atp-test-sets?runId=${encodeURIComponent(report.run_id)}&caseId=${encodeURIComponent(runCaseId)}`;
  return `<a href="${esc(base)}&view=log" class="link">${esc(l.log)}</a> · <a href="${esc(base)}&view=detail" class="link">${esc(l.detail)}</a>`;
}

const CSS = `
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; background:#f5f6f8; color:#1f2329; }
  .wrap { max-width:1180px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:#8a9099; font-size:13px; margin-bottom:22px; }
  .card { background:#fff; border:1px solid #e5e8ed; border-radius:10px; padding:20px 22px; margin-bottom:18px; }
  .stats { display:flex; gap:16px; flex-wrap:wrap; }
  .stat { flex:1; min-width:150px; background:#fff; border:1px solid #e5e8ed; border-radius:10px; padding:16px 18px; }
  .stat .n { font-size:30px; font-weight:700; }
  .stat .l { color:#8a9099; font-size:13px; margin-top:4px; }
  .n.ok { color:#18a058; } .n.bad { color:#d03050; } .n.warn { color:#f0a020; }
  .bar { height:10px; border-radius:6px; background:#eef0f3; overflow:hidden; display:flex; margin-top:14px; }
  .bar i { display:block; height:100%; }
  .bar .p { background:#18a058; } .bar .f { background:#d03050; } .bar .w { background:#f0a020; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { padding:9px 10px; border-bottom:1px solid #eef0f3; text-align:left; }
  th { background:#fafbfc; color:#646a73; font-weight:600; }
  tr:hover td { background:#f8fafc; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .small { font-size:12px; color:#646a73; }
  .badge { display:inline-block; padding:2px 9px; border-radius:10px; font-size:12px; }
  .badge.ok { background:#e8f7ee; color:#18a058; }
  .badge.bad { background:#fdecef; color:#d03050; }
  .badge.warn { background:#fff4e2; color:#c47f00; }
  .link { color:#2080f0; text-decoration:none; }
  .meta { display:grid; grid-template-columns:repeat(2,1fr); gap:10px 30px; font-size:13px; }
  .meta b { color:#646a73; font-weight:500; }
  .note { font-size:12px; color:#8a9099; margin-top:10px; }
  h3.title { margin-top:0; font-size:15px; }
`.trim();

/** 把报告数据渲染为自包含单文件 HTML。 */
export function buildReportHtml(report: FlTestRunReport, lang: Lang): string {
  const l = LABELS[lang] ?? LABELS.zh;
  const { overview, meta } = report;
  const total = overview.total || 0;
  const pct = (n: number) => (total ? (n * 100) / total : 0);
  const passWidth = pct(overview.passed);
  const failWidth = pct(overview.failed);
  const pendingWidth = pct(overview.pending_manual);
  const calcKindText = meta.calc_kind === "tongtiao" ? l.tongtiao : l.normal;

  const metaRows: Array<[string, string]> = [
    [l.category, `${esc(meta.category === "retrofit" ? l.retrofit : l.flCalc)}（${esc(meta.category)}）`],
    [l.calcKind, esc(calcKindText)],
    [l.voltage, `${esc(meta.voltage_kv ?? l.dash)} ${esc(l.kv)}`],
    [l.towerType, esc(meta.tower_type || l.dash)],
    [l.granularity, esc(l.granularityValue)],
    [l.scenarios, esc((meta.scenarios || SCENES).join(" / "))],
    [l.startedAt, fmtDateTime(meta.started_at, lang)],
    [l.duration, fmtDuration(meta.duration_ms, lang)],
  ];

  const caseRows = report.cases.length
    ? report.cases.map((row) => {
        const cl = verdictClass(row.verdict);
        return `<tr>
      <td>${esc(row.index)}</td><td class="mono">${esc(row.case_name)}</td><td>${esc(row.arrester_config || l.dash)}</td><td>${esc(row.version || l.dash)}</td>
      <td class="mono small" title="${sceneVersionTitle(row.scene_asset_versions)}">${sceneVersionText(row.scene_asset_versions, lang)}</td>
      <td class="mono">${withstandText(row.withstand_ka, lang)}</td><td class="mono">${fmtNumber(row.trip_rate)}</td>
      <td><span class="badge ${cl}">${verdictLabel(row.verdict, l)}</span></td>
      <td>${caseLinks(report, row.run_case_id, l)}</td>
    </tr>`;
      }).join("")
    : `<tr><td colspan="9">${esc(l.noCases)}</td></tr>`;

  const failureItems = report.failures.length
    ? report.failures.map((item) => (
        `<p class="small" style="margin:6px 0;"><b>${esc(item.case_name)}</b>：${esc(item.reason)} ${caseLinks(report, item.run_case_id, l)}</p>`
      )).join("")
    : `<p class="small" style="margin:6px 0;">${esc(l.noFailures)}</p>`;

  return `<!DOCTYPE html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8">
<title>${esc(l.title)} · ${esc(meta.set_name)}</title>
<style>${CSS}</style></head><body><div class="wrap">
  <h1>${esc(l.title)}</h1>
  <div class="sub">${esc(l.testSet)}：${esc(meta.set_name)}　·　${esc(l.reportId)}：${esc(report.report_id)}　·　${esc(l.generatedAt)}：${fmtDateTime(meta.generated_at, lang)}</div>

  <div class="stats">
    <div class="stat"><div class="n">${esc(overview.total)}</div><div class="l">${esc(l.total)}</div></div>
    <div class="stat"><div class="n ok">${esc(overview.passed)}</div><div class="l">${esc(l.passed)}</div></div>
    <div class="stat"><div class="n bad">${esc(overview.failed)}</div><div class="l">${esc(l.failed)}</div></div>
    <div class="stat"><div class="n warn">${esc(overview.pending_manual)}</div><div class="l">${esc(l.pending)}</div></div>
    <div class="stat"><div class="n">${fmtNumber(overview.pass_rate, 1)}%</div><div class="l">${esc(l.passRate)}</div></div>
  </div>

  <div class="card">
    <div class="meta">${metaRows.map(([key, value]) => `<div><b>${key}：</b>${value}</div>`).join("")}</div>
    <div class="bar"><i class="p" style="width:${passWidth}%"></i><i class="f" style="width:${failWidth}%"></i><i class="w" style="width:${pendingWidth}%"></i></div>
    ${meta.note ? `<div class="note">${esc(lang === "en" ? l.note : meta.note)}</div>` : ""}
  </div>

  <div class="card">
    <h3 class="title">${esc(l.detailTitle)}</h3>
    <table>
      <thead><tr><th>#</th><th>${esc(l.colCase)}</th><th>${esc(l.colArrester)}</th><th>${esc(l.colVersion)}</th><th>${esc(l.colScene)}</th>
        <th>${esc(l.colWithstand)}</th><th>${esc(l.colTrip)}</th><th>${esc(l.colVerdict)}</th><th>${esc(l.colAction)}</th></tr></thead>
      <tbody>${caseRows}</tbody>
    </table>
  </div>

  <div class="card">
    <h3 class="title">${esc(l.failuresTitle)}</h3>
    ${failureItems}
  </div>
</div></body></html>`;
}
