-- LP-313：补齐「图标总览」菜单（/admin/icons）并授权给 admin 角色（MySQL 8，幂等）
-- PG 版见 ../060_add_icons_menu.sql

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
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.icons');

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
