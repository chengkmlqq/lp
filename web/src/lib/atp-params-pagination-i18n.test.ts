import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const pageSource = readFileSync(join(SRC, "app/admin/atp-params/page.tsx"), "utf-8");
const paginationSource = readFileSync(join(SRC, "components/biz/modo-pagination/index.tsx"), "utf-8");
const presetSource = readFileSync(join(SRC, "components/biz/modo-pagination/table-preset.ts"), "utf-8");
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

test("LP-183: ATP 参数管理页分页走共享组件，不自行拼接总数文案", () => {
  assert.ok(
    pageSource.includes('from "@/components/biz/modo-pagination"'),
    "页面应从共享分页组件导入 ModoPagination / modoTablePagination",
  );
  assert.ok(pageSource.includes("<ModoPagination"), "卡片视图应使用 ModoPagination");
  assert.ok(pageSource.includes("pagination={modoTablePagination("), "列表视图应使用 modoTablePagination");
  assert.ok(!pageSource.includes("showTotal"), "页面不应覆盖 showTotal，统一由共享分页组件提供 i18n 文案");
  assert.ok(!/共\s*\$\{/.test(pageSource), "页面不应硬编码中文「共 X 条」总数文案");
});

test("LP-183: 共享分页组件的总数文案使用 formatTotalCount", () => {
  assert.ok(
    /showTotal\s*=\s*formatTotalCount/.test(paginationSource),
    "ModoPagination 的 showTotal 默认值应为 formatTotalCount",
  );
  assert.ok(
    /showTotal:\s*formatTotalCount/.test(presetSource),
    "modoTablePagination 预设的 showTotal 应为 formatTotalCount",
  );
});

test("LP-183: 总数文案在中英文下分别输出对应语言", () => {
  assert.ok(
    i18nSource.includes('"共 {total} 条": "Total: {total}"'),
    "EN_DICT 应包含总数文案的英文映射",
  );
  assert.ok(
    i18nSource.includes('EN_DICT["共 {total} 条"]'),
    "formatTotalCount 在英文环境下应读取 EN_DICT 映射",
  );
});
