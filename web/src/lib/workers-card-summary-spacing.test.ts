import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const pageSource = readFileSync(join(SRC, "app/admin/workers/page.tsx"), "utf-8");

test("LP-194: Worker 监控页状态统计各段之间保留空格分隔", () => {
  const summaryLine = pageSource
    .split("\n")
    .find((line) => line.includes('t("个 Worker（筛选后）")') && line.includes('t("在线")'));

  assert.ok(summaryLine, "卡片视图底部状态行应包含筛选后 Worker 数、总数与在线数");
  assert.ok(
    summaryLine.includes('{t("个 Worker（筛选后）")} · '),
    "筛选后 Worker 数与总数之间应有空格分隔",
  );
  assert.ok(
    summaryLine.includes('{t("总")} · '),
    "总数与在线数之间应有空格分隔",
  );
  assert.ok(!summaryLine.includes("}·"), "分隔符前不应与相邻文字粘连");
});
