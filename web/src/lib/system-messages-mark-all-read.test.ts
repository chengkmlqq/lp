import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LAYOUT = readFileSync(join(__dirname, "../app/admin/layout.tsx"), "utf-8");

test("LP-248: 铃铛下拉由后端按未读过滤，不再只用最近 50 条前端过滤", () => {
  assert.match(
    LAYOUT,
    /\/api\/v1\/system-messages\/me\?read_status=unread&limit=50/,
    "loadMessages 应使用 read_status=unread 让后端过滤未读",
  );
});

test("LP-248: 全部已读调用后端全量接口，不再传当前 50 条 id", () => {
  assert.match(
    LAYOUT,
    /const markAllAsRead = useCallback\(/,
    "应存在 markAllAsRead 回调",
  );
  assert.match(
    LAYOUT,
    /fetchWithAuth\("\/api\/v1\/system-messages\/me\/mark-all-read"/,
    "markAllAsRead 应请求 mark-all-read 接口",
  );
  assert.ok(
    !/markAsRead\(messages\.map\(/m.test(LAYOUT),
    "全部已读不应再把当前加载的消息 id 传给单条标记接口",
  );
  assert.match(
    LAYOUT,
    /onClick=\{\(\) => void markAllAsRead\(\)\}/,
    "全部已读按钮应绑定 markAllAsRead",
  );
});

test("LP-248: 全部已读完成后刷新下拉与角标", () => {
  const block = LAYOUT.match(/const markAllAsRead = useCallback\([\s\S]*?\}, \[fetchWithAuth, loadMessages, loadUnreadCount\]\);/);
  assert.ok(block, "应找到 markAllAsRead 定义");
  assert.match(block[0], /await loadMessages\(\)/, "应刷新下拉列表");
  assert.match(block[0], /void loadUnreadCount\(\)/, "应刷新角标");
});
