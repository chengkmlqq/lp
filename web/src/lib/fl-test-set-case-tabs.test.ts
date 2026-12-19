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

// 截取 calc Tab 的 children 区块（从 key: "calc" 到下一个 key: "expected"）
function calcTabBlock(): string {
  const start = drawerSource.indexOf('key: "calc"');
  const end = drawerSource.indexOf('key: "expected"');
  assert.ok(start >= 0 && end > start, "应能定位 calc Tab 区块");
  return drawerSource.slice(start, end);
}

test("LP-265: fl_calc 用例表单已删除「基本信息」Tab，仅保留三个 Tab", () => {
  assert.ok(!drawerSource.includes('key: "basic"'), "不应残留 key: \"basic\" 的 Tab");
  assert.ok(!drawerSource.includes('label: t("基本信息")'), "不应残留「基本信息」Tab 标签");
  for (const key of ['key: "tower"', 'key: "calc"', 'key: "expected"']) {
    assert.ok(drawerSource.includes(key), `应保留 ${key} Tab`);
  }
  assert.equal(
    (drawerSource.match(/key: "(tower|calc|expected)"/g) ?? []).length,
    3,
    "fl_calc 用例表单应恰好三个 Tab",
  );
});

test("LP-265: 计算方式与适配器已移入「计算参数」Tab 顶部", () => {
  const block = calcTabBlock();
  assert.ok(block.includes('name="calc_kind" label={t("计算方式")} required'), "计算方式应带必填校验且位于计算参数 Tab");
  assert.ok(block.includes('name="external_adapter" label={t("适配器")}'), "适配器应位于计算参数 Tab");
  // 两个字段位于计算方法区之前
  assert.ok(
    block.indexOf('name="calc_kind"') < block.indexOf('name="fanji_naleishuiping_method"'),
    "计算方式应排在计算方法区之前",
  );
  assert.ok(block.includes('key: "basic"') === false, "calc 区块不应重新引入 basic Tab");
});

test("LP-265: 说明文字与计算方式联动、默认值、提交映射保持不变", () => {
  const block = calcTabBlock();
  assert.ok(
    block.includes("用例自带杆塔参数与计算参数，无需再准备测试线路和测试塔"),
    "自包含用例的说明段落不应丢失",
  );
  assert.ok(!drawerSource.includes("此用例由历史任务转换，绑定真实线路"), "LP-268: 不应残留绑定真实线路的只读说明");
  assert.ok(!drawerSource.includes("boundRealLine"), "LP-268: 不应残留 boundRealLine 只读分支");
  assert.ok(!drawerSource.includes("杆塔参数为绑定线路的只读展示"), "LP-268: 不应残留只读展示 Alert");
  assert.ok(drawerSource.includes('Form.useWatch("calc_kind", form)'), "同跳联动 useWatch 应保留");
  assert.ok(drawerSource.includes('calc_kind: editingCase?.calc_kind ?? "normal"'), "默认值应保留");
  assert.ok(drawerSource.includes("calc_kind: values.calc_kind,"), "提交映射应保留");
  assert.ok(
    drawerSource.includes('external_adapter: values.external_adapter ?? prevParams.external_adapter ?? "wine"'),
    "external_adapter 提交映射应保留",
  );
});

test("LP-265: 移动字段所用 i18n 文案均有映射", () => {
  for (const key of ["计算方式", "适配器", "普通计算", "同跳计算", "计算参数"]) {
    assert.ok(i18nSource.includes(`"${key}":`), `i18n 应包含「${key}」映射`);
  }
});
