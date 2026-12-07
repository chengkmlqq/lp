import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { resolveFilesUploadDisabledReason } from "./files-upload.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const pageSource = readFileSync(join(SRC, "app/admin/files/page.tsx"), "utf-8");
const i18nSource = readFileSync(join(SRC, "lib/i18n.tsx"), "utf-8");

test("LP-195: 挂载就绪时上传按钮可用，不显示禁用原因", () => {
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: true,
      uploadPending: false,
      mountCode: "local-files",
      listLoading: false,
      listFailed: false,
    }),
    null,
  );
});

test("LP-195: 目录加载中/加载失败/无挂载时分别给出可读原因", () => {
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: true,
      uploadPending: false,
      mountCode: "",
      listLoading: true,
      listFailed: false,
    }),
    "正在加载目录信息，暂不可上传",
  );
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: true,
      uploadPending: false,
      mountCode: "",
      listLoading: false,
      listFailed: true,
    }),
    "目录加载失败，暂不可上传，请刷新重试",
  );
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: true,
      uploadPending: false,
      mountCode: "",
      listLoading: false,
      listFailed: false,
    }),
    "当前目录没有可用的存储挂载，暂不可上传",
  );
});

test("LP-195: 上传中由按钮文案说明，无权限时不渲染按钮，都不额外提示", () => {
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: true,
      uploadPending: true,
      mountCode: "local-files",
      listLoading: false,
      listFailed: false,
    }),
    null,
  );
  assert.equal(
    resolveFilesUploadDisabledReason({
      canManage: false,
      uploadPending: false,
      mountCode: "",
      listLoading: false,
      listFailed: false,
    }),
    null,
  );
});

test("LP-195: 页面在上传按钮外层使用 Tooltip 展示禁用原因", () => {
  assert.ok(pageSource.includes("resolveFilesUploadDisabledReason"), "页面应使用统一的禁用原因计算");
  assert.ok(
    pageSource.includes("<Tooltip title={uploadDisabledReason ? t(uploadDisabledReason) : undefined}>"),
    "禁用原因应通过 Tooltip 展示在按钮旁",
  );
  assert.ok(
    /disabled=\{uploadDisabled\}/.test(pageSource),
    "上传按钮与 Upload 应共用同一禁用判断",
  );
});

test("LP-195: 三条禁用原因都有英文词条，英文界面不回落中文", () => {
  for (const reason of [
    "正在加载目录信息，暂不可上传",
    "目录加载失败，暂不可上传，请刷新重试",
    "当前目录没有可用的存储挂载，暂不可上传",
  ]) {
    assert.ok(i18nSource.includes(`"${reason}":`), `EN_DICT 缺少「${reason}」的英文映射`);
  }
});
