import assert from "node:assert/strict";
import test from "node:test";

import { toneFromTagColor } from "./admin-status-tone.ts";

test("toneFromTagColor maps AntD status colors to UI spec tones", () => {
  assert.equal(toneFromTagColor("green"), "success");
  assert.equal(toneFromTagColor("success"), "success");
  assert.equal(toneFromTagColor("processing"), "running");
  assert.equal(toneFromTagColor("blue"), "running");
  assert.equal(toneFromTagColor("gold"), "warning");
  assert.equal(toneFromTagColor("orange"), "warning");
  assert.equal(toneFromTagColor("red"), "error");
  assert.equal(toneFromTagColor("volcano"), "error");
  assert.equal(toneFromTagColor("default"), "neutral");
  assert.equal(toneFromTagColor(undefined), "neutral");
});
