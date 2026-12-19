import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");
const drawer = readFileSync(
  join(SRC, "components/fl-test-sets/fl-test-set-detail-drawer.tsx"),
  "utf-8",
);

function calcTabBlock(): string {
  const start = drawer.indexOf('key: "calc"');
  const end = drawer.indexOf('key: "expected"');
  assert.ok(start >= 0 && end > start, "应能定位 calc Tab 区块");
  return drawer.slice(start, end);
}

test("LP-267: 计算参数 Tab 含 ATP 模型版本组字段与四场景", () => {
  const calc = calcTabBlock();
  assert.ok(calc.includes('name="model_version_group"'), "应在计算参数 Tab 增加版本组字段");
  assert.ok(drawer.includes('["fanji", "反击 fanji"]'), "应包含反击 fanji 场景");
  assert.ok(drawer.includes('["raoji1", "绕击 A 相 raoji1"]'), "应包含绕击 A 相");
  assert.ok(drawer.includes('["raoji2", "绕击 B 相 raoji2"]'), "应包含绕击 B 相");
  assert.ok(drawer.includes('["raoji3", "绕击 C 相 raoji3"]'), "应包含绕击 C 相");
});

test("LP-267: 版本组选择器读取全部版本且标注测试专用", () => {
  assert.ok(drawer.includes("/api/v1/atp/assets?${params.toString()}"), "应复用 ATP 资产列表接口");
  assert.ok(drawer.includes("new URLSearchParams({ scene_type: scene, limit: \"200\" })"), "应按场景筛选资产");
  assert.ok(drawer.includes('limit: "200"'), "应拉取足够多的版本");
  assert.ok(
    drawer.includes("仅用于测试，可指定任意版本（含未发布/未生效），不受当前生效版本影响。"),
    "应有测试专用提示",
  );
  assert.ok(drawer.includes("全部历史版本按模型分组"), "应说明按模型分组展示历史版本");
});

test("LP-267: 保存映射到 adapter_config_json，关闭时移除该键", () => {
  assert.ok(drawer.includes("adapterConfig.model_version_group = Object.fromEntries"), "保存时应写入版本组");
  assert.ok(drawer.includes("delete adapterConfig.model_version_group"), "关闭时应移除版本组");
  assert.ok(drawer.includes("params.adapter_config_json = adapterConfig"), "应把 adapter 配置写回用例参数");
  assert.ok(drawer.includes("initial.model_version_group = adapterConfig.model_version_group"), "编辑时应回填版本组");
});

test("LP-267: 版本组校验要求四场景齐全", () => {
  assert.ok(drawer.includes("请为四个场景全部选择版本"), "缺场景时应给出明确校验提示");
  assert.ok(drawer.includes('VERSION_GROUP_SCENES.filter(([scene]) => !groupValue[scene])'), "应逐场景校验完整性");
});
