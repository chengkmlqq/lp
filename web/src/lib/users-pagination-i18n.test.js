import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const pageSource = readFileSync(join(SRC, "app/admin/users/page.tsx"), "utf-8");
const presetSource = readFileSync(join(SRC, "components/biz/modo-pagination/table-preset.ts"), "utf-8");
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

test("LP-187: 用户管理页分页走共享预设，不自行拼接总数文案", () => {
  assert.ok(
    pageSource.includes("pagination={modoTablePagination("),
    "列表视图分页应使用 modoTablePagination 共享预设",
  );
  assert.ok(!pageSource.includes("showTotal"), "页面不应覆盖 showTotal，总数文案由共享预设提供 i18n");
  assert.ok(!/共\s*\$\{/.test(pageSource), "页面不应硬编码中文「共 X 条」总数文案");
});

test("LP-187: 用户管理页总数按真实结果计数，空列表显示 0 条", () => {
  assert.ok(
    /total:\s*usersQuery\.data\?\.total\s*\?\?\s*0,/.test(pageSource),
    "total 应直接取接口结果（缺省 0），不得用 Math.max(..., 1) 把空列表抬成 1 条",
  );
  assert.ok(
    !/Math\.max\(\s*usersQuery\.data\?\.total/.test(pageSource),
    "用户页分页总数不应再包 Math.max",
  );
});

test("LP-187: 共享预设总数文案使用 formatTotalCount，英文输出 Total", () => {
  assert.ok(/showTotal:\s*formatTotalCount/.test(presetSource), "modoTablePagination 的 showTotal 应为 formatTotalCount");
  assert.ok(
    i18nSource.includes('"共 {total} 条": "Total: {total}"'),
    "EN_DICT 应包含总数文案的英文映射",
  );
});
