-- LP-163: 下线 ATP 模型测试 + 测试线路管理整条链路（MySQL 版）
-- Date: 2026-12-04
--
-- ⚠️ 破坏性变更：会 DROP 三张表（atp_asset_run / atp_test_line / atp_test_line_circuit）。
-- 执行前必须先备份（mysqldump --databases lp --tables ...），回滚见 PG 版迁移注释。

START TRANSACTION;

DELETE FROM role_menus
WHERE menu_id IN (SELECT id FROM menus WHERE code = 'admin.atp_test_lines');

DELETE FROM menus
WHERE code = 'admin.atp_test_lines';

DROP TABLE IF EXISTS atp_test_line_circuit;
DROP TABLE IF EXISTS atp_test_line;
DROP TABLE IF EXISTS atp_asset_run;

COMMIT;
