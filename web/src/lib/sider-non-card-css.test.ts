import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(HERE, "..", "app/globals.css"), "utf-8");

test("LP-324: ATP 模型/参数模板/文档左树融入面板，移除独立水晶卡片", () => {
  const block = CSS.match(
    /(\.admin-design-content \.admin-atp-models-page-body \.admin-atp-models-sider-card,\n\.admin-design-content \.admin-documents-page-body \.admin-documents-tree-card) \{([^}]*)\}/,
  );
  assert.ok(block, "必须存在 LP-324 左树融入面板规则块");

  const declarations = block[2];
  assert.match(declarations, /background: transparent !important/);
  assert.match(declarations, /border: 0 !important/);
  assert.match(declarations, /border-right: 1px solid #e3e9f2 !important/);
  assert.match(declarations, /border-radius: 0 !important/);
  assert.match(declarations, /box-shadow: none !important/);

  assert.match(CSS, /\.admin-atp-models-page-body \.admin-atp-models-sider-card::before,\n\.admin-design-content \.admin-documents-page-body \.admin-documents-tree-card::before \{\n  content: none !important;/);
  assert.match(CSS, /\.admin-atp-models-page-body \.admin-atp-models-resize-handle,\n\.admin-design-content \.admin-documents-page-body \.admin-documents-resize-handle \{\n  width: 12px;/);
  assert.match(CSS, /\.admin-atp-models-page-body \.admin-tpl-main \{\n  padding-left: 12px;/);
});
