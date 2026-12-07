import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GLOBALS_CSS = join(__dirname, "../app/globals.css");
const ADMIN_LAYOUT = join(__dirname, "../app/admin/layout.tsx");

const CSS = readFileSync(GLOBALS_CSS, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
const LAYOUT = readFileSync(ADMIN_LAYOUT, "utf-8");

function ruleBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = CSS.match(new RegExp(`${escaped} \\{([^}]*)\\}`));
  assert.ok(match, `应存在 ${selector} 规则块`);
  return match[1];
}

test("LP-198: 二级子菜单不再用 flex 容器直接承载文本", () => {
  // display:flex 会把文本变成匿名 flex item，text-overflow:ellipsis 失效，
  // 超长英文菜单名会被直接裁切（实测 scrollWidth 161 > clientWidth 143）。
  const block = ruleBlock(".kb-nav-sub-item");
  assert.ok(!/display:\s*flex/.test(block), "二级子菜单项不应再使用 display:flex");
  assert.match(block, /white-space:\s*nowrap/, "子菜单名应保持单行");
  assert.match(block, /overflow:\s*hidden/, "子菜单项应裁剪溢出内容");
  assert.match(block, /text-overflow:\s*ellipsis/, "超长菜单名应显示省略号");
});

test("LP-198: 二级子菜单列足以区分 Export / Import", () => {
  // 160px 时两条菜单都截成「Base Data Package …」，仅凭省略号无法区分，
  // 因此列宽需 ≥180px，完整名称放不下时仍由省略号 + Tooltip 兜底。
  const block = ruleBlock(".kb-nav-sub");
  const width = Number(block.match(/width:\s*(\d+)px/)?.[1] ?? 0);
  assert.ok(width >= 180, `二级子菜单列宽应不小于 180px，当前为 ${width}px`);
});

test("LP-198: 二级子菜单悬停可查看完整名称", () => {
  assert.match(
    LAYOUT,
    /const label = menuLabel\(leaf\.code \|\| leaf\.id, leaf\.name\);/,
    "应先计算当前语言的完整菜单名",
  );
  const tooltipCount = LAYOUT.match(/<Tooltip title=\{label\} placement="right">/g)?.length ?? 0;
  assert.ok(tooltipCount >= 2, "桌面侧栏与移动端 Drawer 的子菜单都应带 Tooltip");
  assert.match(LAYOUT, /aria-label=\{label\}/, "子菜单项应保留无障碍完整名称");
});
