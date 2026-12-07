import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");
const listPageSource = readFileSync(join(SRC, "app/admin/wind-data-prep/page.tsx"), "utf-8");
const detailSource = readFileSync(join(SRC, "components/wind-data-prep-detail-view.tsx"), "utf-8");

/** EN_DICT 中以中文原文声明的 key。 */
const dictKeys = new Set(
  [...i18nSource.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)].map((match) => match[1]),
);

/** 页面里通过 t("原文") 调用的 key。 */
function tKeys(source: string): string[] {
  return [...source.matchAll(/t\("((?:[^"\\]|\\.)*)"\)/g)].map((match) => match[1]);
}

test("数据导入列表页所有 t() key 都有英文字典映射", () => {
  const missing = [...new Set(tKeys(listPageSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("数据导入详情页所有 t() key 都有英文字典映射", () => {
  const missing = [...new Set(tKeys(detailSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("标题与卡片元信息标签均有英文译文", () => {
  for (const key of ["数据导入", "风电场", "风机数", "网格", "范围内落雷数", "S 基准值", "创建时间"]) {
    assert.equal(dictKeys.has(key), true, `缺少词条: ${key}`);
  }
});
