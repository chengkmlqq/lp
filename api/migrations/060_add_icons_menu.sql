-- LP-313：补齐「图标总览」菜单（/admin/icons）并授权给 admin 角色（PostgreSQL，幂等）
-- MySQL 版见 mysql/060_add_icons_menu.sql
-- 说明：/admin/platform-data 是旧入口，前端固定 redirect 到 /admin/platform-data/export，
--       该页由权限守卫按“父路径存在已授权子菜单”放行，无需重复建菜单。
-- 父目录优先挂现有「系统调试」(admin.debug)，否则挂「系统管理」(admin.system)。

BEGIN;

INSERT INTO menus (code, name, path, icon, parent_id, type, sort_order, status, visible, cacheable, component, permission_code)
SELECT
    'admin.icons',
    '图标总览',
    '/admin/icons',
    'AppstoreOutlined',
    COALESCE(
        (SELECT id FROM menus WHERE code = 'admin.debug' AND status = 'enabled' AND visible = TRUE LIMIT 1),
        (SELECT id FROM menus WHERE code = 'admin.system' AND status = 'enabled' AND visible = TRUE LIMIT 1)
    ),
    'menu',
    32,
    'enabled',
    TRUE,
    FALSE,
    NULL,
    'menu.read'
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.icons');

-- 已存在但未挂父级（如早期被自动补齐为顶级）时，补挂到可用目录。
UPDATE menus
SET parent_id = COALESCE(
    (SELECT id FROM menus WHERE code = 'admin.debug' AND status = 'enabled' AND visible = TRUE LIMIT 1),
    (SELECT id FROM menus WHERE code = 'admin.system' AND status = 'enabled' AND visible = TRUE LIMIT 1)
)
WHERE code = 'admin.icons'
  AND parent_id IS NULL
  AND COALESCE(
      (SELECT id FROM menus WHERE code = 'admin.debug' AND status = 'enabled' AND visible = TRUE LIMIT 1),
      (SELECT id FROM menus WHERE code = 'admin.system' AND status = 'enabled' AND visible = TRUE LIMIT 1)
  ) IS NOT NULL;

INSERT INTO role_menus (role_id, menu_id)
SELECT r.id, m.id
FROM roles r
JOIN menus m ON m.code = 'admin.icons'
WHERE r.code = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM role_menus rm WHERE rm.role_id = r.id AND rm.menu_id = m.id
  );

COMMIT;
