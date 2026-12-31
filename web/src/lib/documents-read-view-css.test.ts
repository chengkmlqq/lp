import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(HERE, "..", "app/globals.css"), "utf-8");
const DOCUMENTS_PAGE = readFileSync(join(HERE, "..", "app/admin/documents/page.tsx"), "utf-8");
const DOCS_VIEW_PAGE = readFileSync(join(HERE, "..", "app/admin/docs-view/page.tsx"), "utf-8");
const SHARED_MARKDOWN = readFileSync(join(HERE, "..", "components/biz/document-markdown.tsx"), "utf-8");

test("LP-351: 文档管理默认阅读双视图（左目录 + 右内容）", () => {
  // 默认进入阅读态，右上角提供 阅读/列表 切换
  assert.match(DOCUMENTS_PAGE, /useState<PageMode>\("read"\)/);
  assert.match(DOCUMENTS_PAGE, /admin-documents-view-toolbar/);
  assert.match(DOCUMENTS_PAGE, /\{ label: t\("阅读"\), value: "read" \}/);
  assert.match(DOCUMENTS_PAGE, /\{ label: t\("列表"\), value: "list" \}/);

  // URL 直达：?doc=<id> 读取 + replaceState 同步
  assert.match(DOCUMENTS_PAGE, /new URLSearchParams\(window\.location\.search\)\.get\("doc"\)/);
  assert.match(DOCUMENTS_PAGE, /history\.replaceState/);

  // 自动选中目录第一个文档（或 ?doc=/上次阅读记忆）
  assert.match(DOCUMENTS_PAGE, /allTreeDocs\[0\]\?\.id/);
  assert.match(DOCUMENTS_PAGE, /lp-admin-documents-last-doc/);

  // 编辑按钮固定在右栏文档头部；查看抽屉下线
  assert.match(DOCUMENTS_PAGE, /admin-documents-reader-actions/);
  assert.doesNotMatch(DOCUMENTS_PAGE, /viewDocumentOpen/);
  assert.doesNotMatch(DOCUMENTS_PAGE, /title=\{viewDocument\?\.title/);

  // 列表视图操作列由「查看」改为「阅读」
  assert.match(DOCUMENTS_PAGE, /label: t\("阅读"\),\s*\n\s*onClick: \(\) => openDocumentInReader\(record\.id\)/);

  // 移动端顶部抽屉式目录
  assert.match(DOCUMENTS_PAGE, /placement="top"/);
});

test("LP-351: 阅读双视图 CSS 就位且左目录融入面板", () => {
  const toc = CSS.match(/\.admin-documents-toc \{([^}]*)\}/);
  assert.ok(toc, "必须存在 .admin-documents-toc 规则块");
  assert.match(toc[1], /background: transparent/);

  const sider = CSS.match(/\.admin-documents-toc-sider \{([^}]*)\}/);
  assert.ok(sider, "必须存在 .admin-documents-toc-sider 规则块（280px 左目录）");
  assert.match(sider[1], /width: 280px/);

  const body = CSS.match(/\.admin-documents-read-body \{([^}]*)\}/);
  assert.ok(body, "必须存在 .admin-documents-read-body 规则块");
  assert.match(body[1], /display: flex/);
  assert.match(body[1], /overflow: hidden/);

  assert.match(CSS, /\.admin-documents-reader-header \{/);
  assert.match(CSS, /\.admin-documents-reader-body \{/);
  // 章节悬浮操作默认隐藏、hover 显示
  assert.match(CSS, /\.admin-documents-toc-chapter-more \{[^}]*opacity: 0/);
  assert.match(
    CSS,
    /\.admin-documents-toc-menu \.ant-menu-submenu-title:hover \.admin-documents-toc-chapter-more,\n\.admin-documents-toc-chapter-more:focus-visible \{\n  opacity: 1;/,
  );
});

test("LP-351: Markdown 渲染管线抽为公共组件，两页共用", () => {
  // 公共组件封装 ReactMarkdown + rehype + wiki 双链渲染
  assert.match(SHARED_MARKDOWN, /export function DocumentMarkdown/);
  assert.match(SHARED_MARKDOWN, /renderWikiLinksAsMarkdown/);
  assert.match(SHARED_MARKDOWN, /rehypeHighlight/);
  assert.match(SHARED_MARKDOWN, /rehypeSlug/);

  // documents 与 docs-view 均使用公共组件，页面内不再各自内联 ReactMarkdown 管线
  assert.match(DOCUMENTS_PAGE, /import \{ DocumentMarkdown \} from "@\/components\/biz\/document-markdown"/);
  assert.match(DOCS_VIEW_PAGE, /import \{ DocumentMarkdown \} from "@\/components\/biz\/document-markdown"/);
  assert.doesNotMatch(DOCUMENTS_PAGE, /<ReactMarkdown/);
  assert.doesNotMatch(DOCS_VIEW_PAGE, /<ReactMarkdown/);
});
