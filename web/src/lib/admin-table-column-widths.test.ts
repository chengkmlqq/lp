import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const scheduledSource = readFileSync(join(SRC, "app/admin/scheduled-tasks/page.tsx"), "utf-8");
const workersSource = readFileSync(join(SRC, "app/admin/workers/page.tsx"), "utf-8");
const messagesSource = readFileSync(join(SRC, "app/admin/system-messages/page.tsx"), "utf-8");

const CONTENT_WIDTH = 1078;

function sumColumnWidths(source: string, startMarker: string, endMarker: string): number {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `找不到列定义片段: ${startMarker}`);
  const segment = source.slice(start, end);
  const widths = [...segment.matchAll(/width:\s*(\d+)/g)].map((match) => Number(match[1]));
  assert.ok(widths.length > 0, `列定义片段缺少宽度: ${startMarker}`);
  return widths.reduce((total, width) => total + width, 0);
}

test("LP-314: 定时任务管理表格列宽不超过 1078px 且不使用固定操作列遮挡数据", () => {
  const total = sumColumnWidths(scheduledSource, "const columns = useMemo", "const updateTableScrollY");
  assert.ok(total <= CONTENT_WIDTH, `列宽合计 ${total}px 超出可用宽度 ${CONTENT_WIDTH}px`);
  assert.ok(!scheduledSource.includes('fixed: "right"'), "操作列不应固定在右侧遮挡数据列");
});

test("LP-314: Worker 列表视图表格列宽不超过 1078px 且不使用固定操作列", () => {
  const total = sumColumnWidths(workersSource, "const workerColumns = useMemo", "if (initializing)");
  assert.ok(total <= CONTENT_WIDTH, `列宽合计 ${total}px 超出可用宽度 ${CONTENT_WIDTH}px`);
  assert.ok(!workersSource.includes('fixed: "right"'), "操作列不应固定在右侧遮挡数据列");
});

test("LP-314: 系统消息列表视图表格列宽不超过 1078px 且不使用固定操作列", () => {
  const total = sumColumnWidths(messagesSource, "const columns: TableColumnsType", "if (initializing)");
  assert.ok(total <= CONTENT_WIDTH, `列宽合计 ${total}px 超出可用宽度 ${CONTENT_WIDTH}px`);
  assert.ok(!messagesSource.includes('fixed: "right"'), "操作列不应固定在右侧遮挡数据列");
});

test("LP-314: Worker 任务明细表提供横向滚动提示和常显滚动条样式", () => {
  assert.ok(workersSource.includes("tableLayout=\"fixed\""), "任务明细表应固定表格布局以落实收紧后的列宽");
  assert.ok(workersSource.includes("表格列较多，可横向滚动查看全部字段"), "任务明细表应给出横向滚动提示");
  const css = readFileSync(join(SRC, "app/globals.css"), "utf-8");
  assert.ok(css.includes(".admin-workers-detail-pane .ant-table-content"), "任务明细表应覆盖空态/非空态滚动容器");
});
