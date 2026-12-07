import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const API = readFileSync(join(HERE, "api.ts"), "utf-8");

test("LP-197: 请求统一带 X-Lang，后端提示按界面语言输出", () => {
  assert.match(
    API,
    /import \{[^}]*detectBrowserLang[^}]*\} from "@\/lib\/i18n"/,
    "应引入 detectBrowserLang 以读取当前界面语言",
  );
  assert.ok(
    API.includes('headers.set("X-Lang", detectBrowserLang())'),
    "fetchWithAuth 应把界面语言写入 X-Lang 请求头",
  );
  assert.ok(
    API.includes('retryHeaders.set("X-Lang", detectBrowserLang())'),
    "401 重放请求同样应携带 X-Lang",
  );
});
