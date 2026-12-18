import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const drawerSource = readFileSync(
  join(SRC, "components/fl-test-sets/fl-test-set-detail-drawer.tsx"),
  "utf-8",
);
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

test("LP-264: 评估标准标签页不再显示填入 115kV/230kV 模板按钮", () => {
  assert.ok(!drawerSource.includes("填入 115kV 模板"), "不应残留「填入 115kV 模板」按钮");
  assert.ok(!drawerSource.includes("填入 230kV 模板"), "不应残留「填入 230kV 模板」按钮");
  assert.ok(!drawerSource.includes("METRIC_PRESET_115"), "不应残留 METRIC_PRESET_115 常量");
  assert.ok(!drawerSource.includes("METRIC_PRESET_230"), "不应残留 METRIC_PRESET_230 常量");
});

test("LP-264: i18n 已清理两条模板按钮文案", () => {
  assert.ok(!i18nSource.includes("填入 115kV 模板"), "EN_DICT 不应残留「填入 115kV 模板」映射");
  assert.ok(!i18nSource.includes("填入 230kV 模板"), "EN_DICT 不应残留「填入 230kV 模板」映射");
  assert.ok(!i18nSource.includes("Fill 115kV template"), "EN_DICT 不应残留英文模板文案");
  assert.ok(!i18nSource.includes("Fill 230kV template"), "EN_DICT 不应残留英文模板文案");
});

test("LP-264: 评估标准仍保留标题、加一条与空态提示", () => {
  assert.ok(drawerSource.includes("{t(\"结果评估标准\")}"), "应保留「结果评估标准」标题");
  assert.ok(drawerSource.includes("{t(\"加一条\")}"), "应保留「加一条」按钮");
  assert.ok(
    drawerSource.includes("未配置指标时执行结果将标记为「待人工判定」。"),
    "应保留指标空态提示",
  );
});
