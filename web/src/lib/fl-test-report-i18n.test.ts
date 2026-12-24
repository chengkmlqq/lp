import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { buildReportHtml } from "./fl-test-report-html.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const drawerSource = readFileSync(
  join(SRC, "components/fl-test-sets/fl-test-run-drawer.tsx"),
  "utf-8",
);
const reportSource = readFileSync(
  join(SRC, "components/fl-test-sets/fl-test-run-report.tsx"),
  "utf-8",
);
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

const sampleReport = {
  run_id: "run-1",
  report_id: "RPT-20261220-RUN000",
  status: "partial",
  overview: { total: 2, passed: 1, failed: 1, pending_manual: 0, pass_rate: 50.0 },
  meta: {
    set_id: "set-1",
    set_name: "ATP-500kV-shangzi",
    category: "fl_calc",
    calc_kind: "normal",
    voltage_kv: 500,
    tower_type: "shangzi",
    scenarios: ["fanji", "raoji1", "raoji2", "raoji3"],
    started_at: "2026-12-20T15:06:37Z",
    finished_at: "2026-12-20T15:48:55Z",
    duration_ms: 2538000,
    generated_at: "2026-12-20T15:48:55Z",
    note: "版本组用例指定四场景资产版本，无视当前生效版本；生效对照用例不设版本组，按系统自动选模。",
  },
  cases: [
    {
      index: 1,
      case_id: "case-1",
      run_case_id: "rc-1",
      case_name: "M1-v1",
      job_id: "job-1",
      arrester_config: "M1",
      version: "v1",
      scene_asset_versions: { fanji: "v1", raoji1: "v1", raoji2: "v1", raoji3: "v1" },
      withstand_ka: { A: 138.2, B: 132.7, C: 130.1 },
      trip_rate: 0.0421,
      verdict: "manual_pass",
      status: "success",
      error_message: null,
      failure_reason: null,
    },
    {
      index: 2,
      case_id: "case-2",
      run_case_id: "rc-2",
      case_name: "<script>alert(1)</script>",
      job_id: "job-2",
      arrester_config: "noM",
      version: "生效对照",
      scene_asset_versions: { fanji: "v2(active)", raoji1: "v2(active)", raoji2: "v2(active)", raoji3: "v2(active)" },
      withstand_ka: { A: null, B: null, C: null },
      trip_rate: null,
      verdict: "manual_fail",
      status: "failed",
      error_message: "ATP 超时",
      failure_reason: "C 相绕击耐雷水平缺失",
    },
  ],
  failures: [
    {
      run_case_id: "rc-2",
      case_name: "<script>alert(1)</script>",
      kind: "failed",
      reason: "C 相绕击耐雷水平缺失",
      job_id: "job-2",
    },
  ],
};

test("LP-271: run 抽屉新增「测试报告」页签并复用报告组件", () => {
  assert.ok(drawerSource.includes('import { FlTestRunReportView }'), "应引入在线测试报告组件");
  assert.ok(drawerSource.includes('key: "report"'), "抽屉应含测试报告页签");
  assert.ok(drawerSource.includes('label: t("测试报告")'), "页签文案需接入 i18n");
  assert.ok(drawerSource.includes("<FlTestRunReportView"), "页签应渲染报告组件");
  assert.ok(drawerSource.includes("onOpenLog={openCaseLog}"), "报告日志应复用 LP-266 的日志抽屉");
  assert.ok(drawerSource.includes("onOpenDetail={openReportDetail}"), "报告详情应复用 run 详情展开能力");
  assert.ok(drawerSource.includes('setActiveTab("cases")'), "详情应切回用例明细页签");
});

test("LP-271: 导出链接可通过 ?runId 打开对应执行详情", () => {
  const tabSource = readFileSync(
    join(SRC, "components/fl-test-sets/fl-test-set-tab.tsx"),
    "utf-8",
  );
  assert.ok(
    tabSource.includes('new URLSearchParams(window.location.search).get("runId")'),
    "测试集页应识别导出链接中的 runId",
  );
  assert.ok(tabSource.includes("openRunTab(runId)"), "应打开对应执行的详情动态选项卡");
});

test("LP-283: 测试集与执行详情改为动态选项卡，不再出现详情抽屉", () => {
  const tabSource = readFileSync(
    join(SRC, "components/fl-test-sets/fl-test-set-tab.tsx"),
    "utf-8",
  );
  const setPanelSource = readFileSync(
    join(SRC, "components/fl-test-sets/fl-test-set-detail-drawer.tsx"),
    "utf-8",
  );
  const runPanelSource = readFileSync(
    join(SRC, "components/fl-test-sets/fl-test-run-drawer.tsx"),
    "utf-8",
  );
  assert.ok(tabSource.includes('`set:${testSet.id}`'), "测试集详情 Tab 应按 setId 去重");
  assert.ok(tabSource.includes('`run:${runId}`'), "执行详情 Tab 应按 runId 去重");
  assert.ok(tabSource.includes("closable: false"), "列表 Tab 始终存在且不可关闭");
  assert.ok(tabSource.includes("onEdit={handleTabsEdit}"), "应接管 Tab 关闭与激活态回退");
  assert.ok(!setPanelSource.includes("<Drawer"), "测试集详情面板不应包含 Drawer 外壳");
  assert.ok(!runPanelSource.includes("<Drawer"), "执行详情面板不应包含 Drawer 外壳");
  assert.ok(runPanelSource.includes('variant="modal"'), "执行日志应改为 Modal，避免动态 Tab 内套抽屉");
});

test("LP-271: 在线报告与导出 HTML 共用后端报告接口", () => {
  assert.ok(
    reportSource.includes("/api/v1/fl-test-sets/runs/${runId}/report"),
    "在线报告应调用统一报告数据接口",
  );
  assert.ok(reportSource.includes("buildReportHtml(report, lang)"), "导出应按系统语言生成 HTML");
  assert.ok(reportSource.includes("URL.createObjectURL"), "导出应走浏览器下载");
  assert.ok(reportSource.includes("测试报告-${report.run_id}.html"), "导出文件名应带 run_id");
});

test("LP-271: 在线报告新增文案均有 EN_DICT 映射", () => {
  for (const key of [
    "测试报告", "用例明细", "场景资产版本", "耐雷水平 A/B/C (kA)", "生成时间",
    "测试集类别", "执行方式", "总耗时", "通过率", "用例总数", "导出 HTML",
    "HTML 报告已导出", "测试报告加载失败", "暂无测试报告", "防雷 ATP 模型测试报告",
    "kV", "用例粒度", "避雷器配置 × 模型版本（含生效对照）", "用例执行明细",
    "暂无用例明细", "失败 / 待人工项说明", "无失败或待人工项",
  ]) {
    assert.ok(i18nSource.includes(`"${key}":`), `i18n 应包含「${key}」映射`);
  }
});

test("LP-271: 导出 HTML 自包含、无外部依赖、双语且转义动态内容", () => {
  const zh = buildReportHtml(sampleReport as never, "zh");
  const en = buildReportHtml(sampleReport as never, "en");

  assert.ok(zh.startsWith("<!DOCTYPE html>"), "应为完整 HTML 文档");
  assert.ok(zh.includes("<style>"), "CSS 应内联");
  assert.ok(!zh.includes("<link"), "不得引用外部样式表");
  assert.ok(!zh.includes("src=\"http"), "不得引用外部脚本/图片");
  assert.ok(zh.includes('lang="zh-CN"') && en.includes('lang="en"'), "应按语言输出 lang 属性");

  assert.ok(zh.includes("防雷 ATP 模型测试报告"), "中文报告应有中文标题");
  assert.ok(en.includes("ATP Lightning Protection Model Test Report"), "英文报告应有英文标题");
  assert.ok(zh.includes("50.0%"), "应展示通过率");
  assert.ok(zh.includes("width:50%"), "进度条宽度应与通过率一致");
  assert.ok(zh.includes("138.2/132.7/130.1"), "应展示耐雷水平 A/B/C");
  assert.ok(zh.includes("0.0421"), "应展示跳闸率");
  assert.ok(zh.includes("v1/v1/v1/v1"), "应展示四场景资产版本");
  assert.ok(zh.includes("v2(active)/v2(active)/v2(active)/v2(active)"), "生效对照用例应标注 active");

  assert.ok(!zh.includes("<script>alert(1)</script>"), "动态内容必须转义，防止 XSS");
  assert.ok(zh.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "恶意字符串应被 HTML 转义");
  assert.ok(zh.includes("runId=run-1") && zh.includes("caseId=rc-2"), "失败项应带可跳转的日志/详情链接");
});
