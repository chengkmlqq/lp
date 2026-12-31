import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAGE_FILE = join(__dirname, "../app/admin/lightning-currents/page.tsx");
const I18N_FILE = join(__dirname, "./i18n.tsx");
const CSS_FILE = join(__dirname, "../app/globals.css");

test("LP-326: 使用此幅值的线路弹窗统计值可读且标签已翻译", () => {
  const page = readFileSync(PAGE_FILE, "utf-8");
  const i18n = readFileSync(I18N_FILE, "utf-8");
  const css = readFileSync(CSS_FILE, "utf-8");

  const modal = page.match(/\{\/\* 回填线路小窗 \*\/}[\s\S]*?<\/Modal>/)?.[0];
  assert.ok(modal, "backfill lines modal must exist");

  assert.ok(/width=\{780\}/.test(modal), "modal must be widened to 780px");
  assert.ok(/column=\{2\}/.test(modal), "Descriptions must use 2 columns");
  assert.ok(
    modal.includes('className="admin-lightning-currents-lines-modal-desc"'),
    "Descriptions must use the nowrap CSS class",
  );
  assert.ok(
    css.includes(".admin-lightning-currents-lines-modal-desc .ant-descriptions-item-content") &&
      css.includes("white-space: nowrap"),
    "Descriptions content must not wrap",
  );

  assert.ok(
    !modal.includes('label="current_a(kA)"') && !modal.includes('label="current_b(kA)"'),
    "raw API field names must not be exposed as labels",
  );
  assert.ok(modal.includes('label={t("A 相电流(kA)")}'), "phase A label must be translated");
  assert.ok(modal.includes('label={t("B 相电流(kA)")}'), "phase B label must be translated");
  assert.ok(i18n.includes('"A 相电流(kA)": "Phase A Current (kA)"'), "EN_DICT must include phase A label");
  assert.ok(i18n.includes('"B 相电流(kA)": "Phase B Current (kA)"'), "EN_DICT must include phase B label");

  assert.ok(/width: 180,\s+ellipsis: true,/.test(modal), "line code column must fit code and ellipsis");
  assert.ok(/width: 160,\s+ellipsis: true,/.test(modal), "prepared_at column must fit datetime and ellipsis");
  assert.ok(
    modal.includes("renderEllipsisCell(") &&
      page.includes('ellipsis={{ tooltip: text }}'),
    "long cell text must use ellipsis with tooltip",
  );
});
