import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(HERE, "..", "app/globals.css"), "utf-8");

test("LP-321: 水晶标题栏渐变只作用于标题栏容器，不重复命中 AntD 内部标题元素", () => {
  const block = CSS.match(
    /(\.admin-design-content \.ant-card > \.ant-card-head,\n\.admin-design-content \.ant-card \[class\*="-card-head"\][^{]*)\{([^}]*)\}/,
  );
  assert.ok(block, "必须存在水晶标题栏规则块");

  const selectors = block[1];
  const declarations = block[2];
  assert.match(selectors, /:not\(\[class\*="ant-card-head-"\]\)/, "通配符必须排除 AntD 的 .ant-card-head-wrapper / .ant-card-head-title");
  assert.match(declarations, /linear-gradient\(180deg, rgba\(255, 255, 255, 0\.72\)/);
  assert.match(declarations, /border-bottom: 1px solid rgba\(130, 160, 214, 0\.28\)/);
});
