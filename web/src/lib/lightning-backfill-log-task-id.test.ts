import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HISTORY_FILE = join(__dirname, "../components/lightning-current-backfill-history.tsx");
const TYPES_FILE = join(__dirname, "../types/auth.ts");

const history = readFileSync(HISTORY_FILE, "utf-8");
const types = readFileSync(TYPES_FILE, "utf-8");

test("LP-262: LightningAmplitudeBackfillLine type exposes celery_task_id", () => {
  const typeBlock = types.match(/export type LightningAmplitudeBackfillLine = \{[\s\S]*?\n\};/);
  assert.ok(typeBlock, "LightningAmplitudeBackfillLine 类型应存在");
  assert.ok(
    /celery_task_id:\s*string\s*\|\s*null/.test(typeBlock[0]),
    "幅值回填行类型应带 celery_task_id（真实 celery id），供日志查看使用",
  );
});

test("LP-262: amplitude mode log entry opens by celery_task_id, not DB task_id", () => {
  // 幅值模式的更多菜单「日志」入口必须用 celery_task_id（task_id 是 DB 主键，查不到日志）
  const amplitudeLog = history.match(
    /canReadLogs && row\.celery_task_id[\s\S]*?key: "log"[\s\S]*?openLogViewer\(row\.celery_task_id,/,
  );
  assert.ok(
    amplitudeLog,
    "幅值模式「日志」入口应按 row.celery_task_id 打开日志查看器（不能用 DB 主键 row.task_id）",
  );
});

test("LP-262: amplitude progress / delete / detail keep using DB primary key task_id", () => {
  // 进度轮询接口按 DB id 查，delete/detail 亦按 DB id —— 方案 A 保留这些语义
  assert.ok(
    /getTaskId: \(row\) => row\.task_id,[\s\S]*?taskPath: \(taskId\) => `\/api\/v1\/lightning-currents\/backfill-tasks\/\$\{taskId\}`/.test(
      history,
    ),
    "幅值模式进度同步仍按 row.task_id（DB 主键）轮询",
  );
  assert.ok(
    /deleteBackfillMutation\.mutateAsync\(row\.task_id\)/.test(history),
    "删除仍按 row.task_id（DB 主键）",
  );
  assert.ok(
    /setDetailTaskId\(row\.task_id\)/.test(history),
    "查看详情仍按 row.task_id（DB 主键）",
  );
});

test("LP-262: line mode log entry unchanged (task_id is already a celery id)", () => {
  // 线路模式摘要的 task_id 本来就是 celery id，不得改动
  const taskColumnsBlock = history.match(/const taskColumns = useMemo[\s\S]*?\n  \);/);
  assert.ok(taskColumnsBlock, "taskColumns 定义应存在");
  assert.ok(
    /openLogViewer\(row\.task_id,/.test(taskColumnsBlock[0]),
    "线路模式「日志」入口仍按 row.task_id（该模式本就是 celery id）打开",
  );
});
