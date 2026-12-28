import assert from "node:assert/strict";
import test from "node:test";

import {
  parseWikiLinkTokens,
  renderWikiLinksAsMarkdown,
  resolveWikiTarget,
  splitCitedDocumentTitles,
} from "./wiki-links.ts";

const docs = [
  { id: 1001, title: "地闪密度计算与使用说明", status: "published" },
  { id: 1002, title: "反击跳闸率公式", status: "published" },
];

test("parseWikiLinkTokens supports alias and ID forms", () => {
  const tokens = parseWikiLinkTokens("见 [[反击跳闸率公式|反击]]、[[1001]] 与 [[待创建]]");
  assert.deepEqual(
    tokens.map((token) => [token.target, token.alias]),
    [
      ["反击跳闸率公式", "反击"],
      ["1001", "1001"],
      ["待创建", "待创建"],
    ],
  );
});

test("resolveWikiTarget prefers ID and detects ambiguous titles", () => {
  assert.equal(resolveWikiTarget("1001", docs)?.title, "地闪密度计算与使用说明");
  assert.equal(resolveWikiTarget("反击跳闸率公式", docs)?.id, 1002);
  assert.equal(resolveWikiTarget("待创建", docs), null);
  assert.equal(
    resolveWikiTarget("同名", [
      { id: 1, title: "同名" },
      { id: 2, title: "同名" },
    ]),
    null,
  );
});

test("renderWikiLinksAsMarkdown turns links into clickable wiki hrefs", () => {
  const markdown = renderWikiLinksAsMarkdown(
    "依据 [[反击跳闸率公式|反击公式]] 与 [[新文档（草稿）]]",
    docs,
  );
  assert.equal(
    markdown,
    "依据 [反击公式](wiki:doc/1002) 与 [新文档（草稿）](wiki:new/%E6%96%B0%E6%96%87%E6%A1%A3%EF%BC%88%E8%8D%89%E7%A8%BF%EF%BC%89)",
  );
});

test("splitCitedDocumentTitles links known document citations", () => {
  const segments = splitCitedDocumentTitles("详见《反击跳闸率公式》和《未知文档》。", docs);
  assert.deepEqual(segments, [
    { type: "text", value: "详见" },
    { type: "citation", title: "反击跳闸率公式", docId: 1002 },
    { type: "text", value: "和" },
    { type: "citation", title: "未知文档", docId: null },
    { type: "text", value: "。" },
  ]);
});
