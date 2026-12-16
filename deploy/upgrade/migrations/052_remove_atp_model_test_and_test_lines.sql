-- LP-163: 下线 ATP 模型测试 + 测试线路管理整条链路
-- Date: 2026-12-04
--
-- 代码侧已删除 atp_asset_test_service / atp_test_line_service / AtpAssetRun / AtpTestLine
-- 及其 API、菜单注册；本迁移负责清理存量库里的菜单授权与数据表。
--
-- ⚠️ 破坏性变更：会 DROP 三张表（atp_asset_run / atp_test_line / atp_test_line_circuit）。
-- 执行前必须先备份（见下方回滚说明），确认无其它模块引用。
--
-- 回滚：
--   1) 用备份的 pg_dump(-Fc) 文件恢复三张表：
--        pg_restore -U lp -d lp --clean --if-exists /root/lp163_atp_test_backup.dump
--      （该备份同时含 menus / role_menus，恢复前先确认不会覆盖其它菜单改动；
--       如只需表结构+数据，可用 pg_restore -t 逐表恢复）
--   2) 菜单条目随备份恢复；若备份缺失，手工 INSERT code='admin.atp_test_lines'
--      到 menus 并补 admin 角色的 role_menus 关联（见 030_add_atp_test_line_menu.sql）。
--   3) 代码也要回滚到下线前的版本，否则 SQLAlchemy 不会映射这三张表。

BEGIN;

-- 1) 菜单与角色授权（先删关联再删菜单）
DELETE FROM role_menus
WHERE menu_id IN (SELECT id FROM menus WHERE code = 'admin.atp_test_lines');

DELETE FROM menus
WHERE code = 'admin.atp_test_lines';

-- 2) 数据表（先子表后主表）
DROP TABLE IF EXISTS atp_test_line_circuit;
DROP TABLE IF EXISTS atp_test_line;
DROP TABLE IF EXISTS atp_asset_run;

COMMIT;
