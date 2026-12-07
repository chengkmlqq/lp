import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");
const exportPageSource = readFileSync(join(SRC, "app/admin/platform-data/export/page.tsx"), "utf-8");
const jobsPanelSource = readFileSync(join(SRC, "app/admin/platform-data/jobs-panel.tsx"), "utf-8");
const sharedSource = readFileSync(join(SRC, "app/admin/platform-data/shared.tsx"), "utf-8");

/** EN_DICT 的 key 集合（只取 t() 实际查询的英文词典，不含菜单专用词典）。 */
function enDictKeys(source: string): Set<string> {
  const start = source.indexOf("export const EN_DICT");
  const end = source.indexOf("export const MENU_LABELS_EN");
  assert.ok(start >= 0 && end > start, "无法定位 EN_DICT 代码块");
  const block = source.slice(start, end);
  const keys = new Set<string>();
  for (const match of block.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)) {
    keys.add(match[1]);
  }
  return keys;
}

/** 源码中 t("字面量") 调用用到的 key。 */
function usedKeys(source: string): Set<string> {
  const keys = new Set<string>();
  for (const match of source.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)) {
    keys.add(match[1]);
  }
  return keys;
}

test("LP-185: 导出页的 Tab 标题走 t() 且英文词典已收录「数据导出」", () => {
  assert.ok(
    exportPageSource.includes('label: t("数据导出")'),
    "导出页 Tab 标题应通过 t(\"数据导出\") 渲染",
  );
  const keys = enDictKeys(i18nSource);
  assert.ok(keys.has("数据导出"), "EN_DICT 应包含「数据导出」词条（仅在 MENU_LABELS_EN 中不算数）");
});

test("LP-185: 导出页全部 t() 文案在英文词典中有对应翻译", () => {
  const keys = enDictKeys(i18nSource);
  for (const source of [exportPageSource, jobsPanelSource, sharedSource]) {
    const missing = [...usedKeys(source)].filter((key) => !keys.has(key));
    assert.deepEqual(missing, [], `缺少英文词条: ${missing.join(" | ")}`);
  }
});

test("LP-185: 导出页分页总数由共享分页组件走 i18n，页面不自行拼接", () => {
  assert.ok(jobsPanelSource.includes("<ModoPagination"), "任务列表分页应使用共享 ModoPagination");
  assert.ok(!jobsPanelSource.includes("showTotal"), "页面不应覆盖 showTotal，应由共享组件提供 i18n 文案");
  assert.ok(!/共\s*\$\{/.test(jobsPanelSource), "页面不应硬编码中文「共 X 条」总数文案");
  assert.ok(i18nSource.includes('"共 {total} 条": "Total: {total}"'), "EN_DICT 应包含总数文案英文映射");
});
