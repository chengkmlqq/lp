import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const DETAIL_VIEWS = [
  "wind-data-prep-detail-view.tsx",
  "wind-farm-calc-detail-view.tsx",
  "wind-lightning-density-detail-view.tsx",
  "wind-turbine-calc-detail-view.tsx",
];

const ERROR_TEXTS = [
  "记录不存在或已被删除",
  "链接中的记录 ID 无效，请返回列表重新选择记录。",
  "请检查链接是否正确，或返回列表重新选择记录。",
  "详情加载失败",
];

test("四个风电详情视图均校验 ID 并接入统一错误边界", () => {
  for (const file of DETAIL_VIEWS) {
    const source = readFileSync(join(SRC, "components", file), "utf-8");
    assert.match(source, /isValidWindDetailId\(/, `${file} 缺少 ID 合法性校验`);
    assert.match(source, /<WindDetailQueryBoundary/, `${file} 缺少详情错误边界`);
    assert.match(source, /backToListHref="\/admin\/wind-/, `${file} 缺少返回列表链接`);
  }
});

test("详情标题不把原始路径 ID 当标题兜底", () => {
  for (const file of DETAIL_VIEWS) {
    const source = readFileSync(join(SRC, "components", file), "utf-8");
    assert.doesNotMatch(
      source,
      /title(?:Text)?\s*=\s*[^;\n]*\b(batchId|jobId)\b/,
      `${file} 标题仍以原始 ID 兜底`,
    );
  }
  const shellSource = readFileSync(join(SRC, "components/wind-detail-route-shell.tsx"), "utf-8");
  assert.match(shellSource, /isValidWindDetailId\(recordId\)/);
  assert.doesNotMatch(shellSource, /batch_name \|\| recordId/);
});

test("错误态文案均有英文映射", () => {
  const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");
  for (const text of ERROR_TEXTS) {
    assert.ok(i18nSource.includes(`"${text}":`), `缺少英文映射: ${text}`);
  }
});

test("getJson 抛出带 HTTP 状态的 ApiError 以支持 404 分流", () => {
  const apiSource = readFileSync(join(SRC, "lib/api.ts"), "utf-8");
  assert.match(
    apiSource,
    /throw new ApiError\(await readApiError\(response\), \{ status: response\.status \}\)/,
  );
});
