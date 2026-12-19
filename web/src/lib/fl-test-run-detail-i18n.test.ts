import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const drawerSource = readFileSync(
  join(SRC, "components/fl-test-sets/fl-test-run-drawer.tsx"),
  "utf-8",
);
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

// 截取「操作」列区块，避免把别处的按钮误判为用例行操作
function actionsBlock(): string {
  const start = drawerSource.indexOf('title: t("操作")');
  const end = drawerSource.indexOf("// eslint-disable-next-line react-hooks/exhaustive-deps");
  assert.ok(start >= 0 && end > start, "应能定位用例任务表操作列区块");
  return drawerSource.slice(start, end);
}

test("LP-266: 用例行新增日志入口，复用防雷计算的 TaskLogViewerDrawer", () => {
  assert.ok(
    drawerSource.includes('import { TaskLogViewerDrawer } from "@/components/task-log-viewer"'),
    "应直接复用防雷计算页的 TaskLogViewerDrawer",
  );
  assert.ok(drawerSource.includes("<TaskLogViewerDrawer"), "抽屉内应渲染日志查看组件");
  const actions = actionsBlock();
  assert.ok(actions.includes('t("日志")'), "操作列应有「日志」按钮");
  assert.ok(actions.includes("row.job_id && canReadLogs"), "仅当用例有 job_id 且有日志权限时可点日志");
  assert.ok(
    drawerSource.includes('hasPermission("celery.read") || hasPermission("celery.manage")'),
    "日志权限口径应与防雷计算页一致（celery.read / celery.manage）",
  );
});

test("LP-266: 日志按底层防雷任务的 celery task_id 打开，与防雷计算页一致", () => {
  assert.ok(drawerSource.includes("fetchFlJobDetail"), "应由 job_id 读取底层防雷任务详情");
  assert.ok(
    drawerSource.includes("job.task_id || row.job_id"),
    "日志 key 取任务详情的 task_id（派发失败时回退 job_id），不能直接拿 job_id 当有日志的任务",
  );
  assert.ok(
    drawerSource.includes('setLogTitle(`${row.case_name} - ${t("任务执行日志")}`)'),
    "用例日志标题应带用例名且复用防雷计算页的标题文案",
  );
});

test("LP-266: 展开结果嵌入防雷计算详情组件，不再只显示简化杆塔表", () => {
  assert.ok(
    drawerSource.includes('import { JobDetailTabView } from "@/components/fl-analysis/job-detail-tab-view"'),
    "应直接复用防雷计算详情页组件",
  );
  assert.ok(drawerSource.includes("<JobDetailTabView"), "展开行应渲染 JobDetailTabView");
  assert.ok(!drawerSource.includes("CaseJobResults"), "不应保留旧的四列简化结果组件");
  assert.ok(!drawerSource.includes("TowerResultRow"), "不应保留旧的简化结果行类型");
  assert.ok(drawerSource.includes("canManage={false}"), "用例详情不应暴露派生新任务操作");
  assert.ok(
    drawerSource.includes("onOpenLog={openLogViewer}"),
    "详情内杆塔日志入口应接到同一个日志抽屉",
  );
});

test("LP-266: 原有 run 汇总、重跑/人工判定/取消功能保持不变", () => {
  const actions = actionsBlock();
  for (const key of ["查看结果", "收起结果", "重跑", "人工判定", "判定通过", "判定不通过"]) {
    assert.ok(actions.includes(`t("${key}")`), `操作列应保留「${key}」`);
  }
  for (const key of ["执行详情", "状态", "进度", "通过", "失败", "待人工", "发起时间", "耗时", "取消整批执行"]) {
    assert.ok(drawerSource.includes(`t("${key}")`), `应保持 run 级「${key}」`);
  }
  assert.ok(drawerSource.includes("cancelRunMutation"), "run 级取消逻辑应保留");
  assert.ok(drawerSource.includes("verdictMutation"), "人工判定逻辑应保留");
  assert.ok(drawerSource.includes("rerunMutation"), "重跑逻辑应保留");
});

test("LP-266: 新增与复用文案均有 EN_DICT 映射", () => {
  for (const key of [
    "日志",
    "查看日志",
    "任务执行日志",
    "获取日志失败",
    "任务详情加载失败",
    "暂无任务详情",
    "执行详情",
    "查看结果",
    "收起结果",
    "取消整批执行",
    "重跑",
    "人工判定",
    "判定通过",
    "判定不通过",
  ]) {
    assert.ok(i18nSource.includes(`"${key}":`), `i18n 应包含「${key}」映射`);
  }
});
