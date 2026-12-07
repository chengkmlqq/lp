import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAGE_FILE = join(__dirname, "../app/admin/roles/page.tsx");
const I18N_FILE = join(__dirname, "./i18n.tsx");

const PAGE = readFileSync(PAGE_FILE, "utf-8");
const I18N = readFileSync(I18N_FILE, "utf-8");

test("LP-188: 角色菜单名按当前语言展示译文", () => {
  assert.ok(
    PAGE.includes('const { t, menuLabel } = useI18n()'),
    "应从 useI18n 取 menuLabel 用于菜单名翻译",
  );
  assert.ok(
    PAGE.includes('menuLabel(menu.code, menu.name)'),
    "菜单名应按 code / 中文名查译文，而不是直接用后端中文 name",
  );
  assert.ok(
    !PAGE.includes('new Map(menus.map((menu) => [menu.id, menu.name]))'),
    "不应再用原始中文菜单名构建映射",
  );
});

test("LP-188: 超出数量文案有正确空格与 i18n（and N more）", () => {
  assert.ok(
    PAGE.includes('t("等 {count} 个").replace("{count}", String(count))'),
    "超出数量应走统一 i18n 文案并替换数量占位符",
  );
  assert.ok(
    PAGE.includes('join(separator)} ${menuMoreText(menuLabels.length)}'),
    "省略文案前应保留空格，避免 and 与菜单名粘连",
  );
  assert.ok(
    I18N.includes('"等 {count} 个": "and {count} more"'),
    "英文应为规范的 and N more 格式",
  );
  assert.ok(
    !PAGE.includes('t("等")}${menuLabels.length}${t("个")}'),
    "不应再拼接无空格的 andNsamples",
  );
  assert.ok(
    !PAGE.includes('}等${menuLabels.length}个...'),
    "卡片视图不应再硬编码中文拼接文案",
  );
});

test("LP-188: 菜单名分隔符与角色菜单截图中的菜单均有译文", () => {
  assert.ok(PAGE.includes('const separator = t("、")'), "分隔符应随语言切换");
  for (const name of ["系统监控", "系统调试", "线路管理", "数据导入", "风电场计算", "单风机计算"]) {
    assert.ok(I18N.includes(`"${name}":`), `${name} 应有英文译文`);
  }
});
