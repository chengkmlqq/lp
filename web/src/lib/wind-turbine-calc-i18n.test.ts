import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");
const pageSource = readFileSync(join(SRC, "app/admin/wind-turbine-calc/page.tsx"), "utf-8");
const detailSource = readFileSync(join(SRC, "components/wind-turbine-calc-detail-view.tsx"), "utf-8");

/** 只取 EN_DICT：t() 只查这张表，MENU_LABELS_EN 里的同名 key 不能算已翻译。 */
const dictSource = i18nSource.slice(
  i18nSource.indexOf("export const EN_DICT"),
  i18nSource.indexOf("export const MENU_LABELS_EN"),
);
const dictKeys = new Set(
  [...dictSource.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)].map((match) => match[1]),
);

/** 页面里通过 t("原文") 调用的 key。 */
function tKeys(source: string): string[] {
  return [...source.matchAll(/t\("((?:[^"\\]|\\.)*)"\)/g)].map((match) => match[1]);
}

test("LP-196: 单风机计算列表页所有 t() key 都有 EN_DICT 映射", () => {
  const missing = [...new Set(tKeys(pageSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("LP-196: 单风机计算详情页所有 t() key 都有 EN_DICT 映射", () => {
  const missing = [...new Set(tKeys(detailSource))].filter((key) => !dictKeys.has(key));
  assert.deepEqual(missing, [], `缺少英文映射: ${missing.join(", ")}`);
});

test("LP-196: 标题、按钮、卡片元信息与分页文案均有英文译文", () => {
  for (const key of [
    "单风机计算",
    "新建计算",
    "轮毂高度",
    "叶片长度",
    "起始雷电流",
    "角度数",
    "接闪器径向位置",
    "共 {total} 条",
  ]) {
    assert.equal(dictKeys.has(key), true, `缺少词条: ${key}`);
  }
});

test("LP-196: 卡片视图分页走共享 i18n 总数文案", () => {
  assert.ok(pageSource.includes('from "@/components/biz/modo-pagination"'), "应使用共享分页组件");
  assert.ok(!pageSource.includes("showTotal"), "页面不应覆盖 showTotal");
  assert.ok(!/共\s*\$\{/.test(pageSource), "页面不应硬编码中文总条数");
});
