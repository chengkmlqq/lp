import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");
const pageSource = readFileSync(join(SRC, "app/admin/wind-farm-calc/page.tsx"), "utf-8");
const detailSource = readFileSync(join(SRC, "components/wind-farm-calc-detail-view.tsx"), "utf-8");

/** EN_DICT 中以中文原文声明的 key。 */
const dictKeys = new Set(
  [...i18nSource.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)].map((match) => match[1]),
);

/** 页面里通过 t("原文") 调用的 key。 */
function tKeys(source: string): string[] {
  return [...source.matchAll(/t\("((?:[^"\\]|\\.)*)"\)/g)].map((match) => match[1]);
}

test("风电场计算列表页所有 t() key 都有英文字典映射", () => {
  const missing = [...new Set(tKeys(pageSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("风电场计算详情页所有 t() key 都有英文字典映射", () => {
  const missing = [...new Set(tKeys(detailSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("标题、按钮、卡片元信息标签均有英文译文", () => {
  for (const key of ["风电场计算", "新建计算", "数据导入批次", "风机数"]) {
    assert.equal(dictKeys.has(key), true, `缺少词条: ${key}`);
  }
});
