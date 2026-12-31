-- LP-346：修复存量库 admin.docs_view（操作文档）菜单 visible=FALSE 导致无法访问（PostgreSQL，幂等）
-- MySQL 版见 mysql/061_fix_docs_view_menu_visibility.sql
-- 背景：存量行（早于 056 的旧种子）status='enabled' 但 visible=FALSE，
--       而侧栏菜单树与 /admin/docs-view 路由守卫均按 status='enabled' AND visible 过滤，
--       导致 admin 既看不到「操作文档」入口、直接访问也提示「无法访问」。
-- 说明：仅一次性修正该行可见性；之后管理员如需隐藏可通过 /admin/menus 显式关闭，本迁移不会再次覆盖。

BEGIN;

UPDATE menus
SET visible = TRUE
WHERE code = 'admin.docs_view'
  AND status = 'enabled'
  AND visible = FALSE;

-- 兜底：确保 admin 角色已绑定该菜单（幂等）
INSERT INTO role_menus (role_id, menu_id)
SELECT r.id, m.id
FROM roles r
JOIN menus m ON m.code = 'admin.docs_view'
WHERE r.code = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM role_menus rm WHERE rm.role_id = r.id AND rm.menu_id = m.id
  );

COMMIT;
