import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import * as XLSX from "xlsx";

import { generateWindTurbineTemplate } from "./excel-import-utils.ts";

test("风机点位模板使用机组型号/叶片型号列", () => {
  const dir = mkdtempSync(join(tmpdir(), "lp-wind-template-"));
  const previous = process.cwd();
  process.chdir(dir);
  try {
    generateWindTurbineTemplate();
    const workbook = XLSX.read(readFileSync(join(dir, "风机点位模板.xlsx")), {
      type: "buffer",
    });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], {
      header: 1,
    });
    assert.deepEqual(rows[0], ["风机编号", "机组型号", "叶片型号", "经度", "纬度"]);
    assert.deepEqual(rows[1], ["1", "WTG_1", "B_7", "114.50476", "23.79996"]);
  } finally {
    process.chdir(previous);
  }
});
