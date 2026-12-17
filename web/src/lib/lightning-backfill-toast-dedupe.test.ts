import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// LP-263 回归：一次回填只给一条清晰提示。
//
// 根因：后端按 celery 任务逐条发 started/completed 事件（批量 N 条线路 = N 个事件），
// 前端 WS 订阅里对每个 completed 都 setSuccess，经 useToastFeedback 弹 N 个成功提示；
// 再叠加提交时的 messageApi.success，用户看到连续多条提示。
//
// 修复口径：提交 toast 作为唯一成功提示；WS 的 started/completed 一律只刷新不弹提示；
// 失败分支仍通过 setError 提示。

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = join(__dirname, "..");

const currentsPage = readFileSync(
  join(SOURCE_ROOT, "app/admin/lightning-currents/page.tsx"),
  "utf-8",
);
const distributionPage = readFileSync(
  join(SOURCE_ROOT, "app/admin/lightning-distribution/page.tsx"),
  "utf-8",
);
const historyComponent = readFileSync(
  join(SOURCE_ROOT, "components/lightning-current-backfill-history.tsx"),
  "utf-8",
);

/** 从 `if/else if (name === "X") { ... }` 链中取出某个事件分支的语句体。 */
function branchBody(source: string, eventName: string): string {
  const needle = `name === "${eventName}"`;
  const namePos = source.indexOf(needle);
  assert.ok(namePos >= 0, `找不到 WS 事件分支：${eventName}`);
  const bodyStart = source.indexOf("{", namePos) + 1;
  assert.ok(bodyStart > namePos, `事件分支缺少语句体：${eventName}`);
  const nextBranch = source.indexOf("} else if (name ===", bodyStart);
  const chainEnd = source.indexOf("}, [refreshAll])", bodyStart);
  const bodyEnd = nextBranch >= 0 ? nextBranch : chainEnd;
  assert.ok(bodyEnd > bodyStart, `无法确定事件分支结束位置：${eventName}`);
  return source.slice(bodyStart, bodyEnd);
}

test("LP-263: 幅值回填 WS backfill.completed 只刷新，不再弹成功提示", () => {
  const body = branchBody(currentsPage, "backfill.completed");
  assert.ok(
    !/setSuccess\(/.test(body),
    "backfill.completed 不得 setSuccess：批量回填时每个任务一个 completed 事件，会连续弹 N 个提示",
  );
  assert.ok(/refreshAll\(\)/.test(body), "backfill.completed 仍须刷新列表以更新进度/结果");
});

test("LP-263: 幅值回填失败仍通过 setError 提示", () => {
  assert.ok(
    /setError\(/.test(branchBody(currentsPage, "backfill.failed")),
    "backfill.failed 须保留错误提示",
  );
});

test("LP-263: 提交幅值回填时保留唯一一条汇总 toast", () => {
  assert.ok(
    /回填任务已提交[\s\S]{0,80}accepted\.length/.test(historyComponent),
    "bulk 提交须汇总为一条「回填任务已提交（N 条线路）」提示",
  );
});

test("LP-263: 地闪密度回填 WS started/completed/draw_completed 只刷新不弹提示", () => {
  for (const eventName of [
    "density_backfill.started",
    "density_backfill.completed",
    "distribution.lp_draw_completed",
  ]) {
    const body = branchBody(distributionPage, eventName);
    assert.ok(
      !/setSuccess\(/.test(body),
      `${eventName} 不得 setSuccess：会与提交 toast 叠加、批量时连续弹多条`,
    );
    assert.ok(/refreshAll\(\)/.test(body), `${eventName} 仍须刷新列表`);
  }
});

test("LP-263: 地闪密度回填失败仍提示，提交时保留唯一一条 toast", () => {
  for (const eventName of ["density_backfill.failed", "distribution.lp_draw_failed"]) {
    assert.ok(
      /setError\(/.test(branchBody(distributionPage, eventName)),
      `${eventName} 须保留错误提示`,
    );
  }
  assert.ok(
    /messageApi\.success\(t\("地闪密度回填任务已提交，进度见下方列表"\)\)/.test(distributionPage),
    "地闪密度回填提交须保留一条确认 toast",
  );
});
