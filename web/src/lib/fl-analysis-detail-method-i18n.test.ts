import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const detailSource = readFileSync(
  resolve(process.cwd(), "src/components/fl-analysis/detail-shared.tsx"),
  "utf8",
);
const i18nSource = readFileSync(resolve(process.cwd(), "src/lib/i18n.tsx"), "utf8");

test("LP-332: 计算方法 atp 枚举值翻译为 ATP，兼容大小写", () => {
  assert.ok(detailSource.includes('atp: "ATP"'), "METHOD_TEXT 应包含 atp → ATP 映射");
  assert.ok(detailSource.includes("v.trim().toLowerCase()"), "showMethod 应归一化枚举值大小写");
});

test("LP-332: ATP模型值不重复标签前缀且有英文映射", () => {
  assert.ok(!detailSource.includes("ATP模型：按杆塔自动匹配"), "不应残留重复的「ATP模型：」前缀");
  assert.ok(detailSource.includes('t("按杆塔自动匹配（见下方杆塔明细）")'), "应展示无前缀文案");
  assert.ok(
    i18nSource.includes('"按杆塔自动匹配（见下方杆塔明细）": "Auto-matched per tower (see tower details below)"'),
    "EN_DICT 应包含新文案的英文映射",
  );
  assert.ok(!i18nSource.includes("ATP模型：按杆塔自动匹配"), "EN_DICT 不应残留旧前缀文案");
});
