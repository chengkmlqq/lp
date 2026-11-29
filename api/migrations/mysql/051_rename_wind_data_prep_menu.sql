-- LP-152：菜单「风电场数据准备」改名为「数据导入」——MySQL 版。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- PG 版见 ../051_rename_wind_data_prep_menu.sql

UPDATE menus
SET name = '数据导入'
WHERE code = 'admin.wind_data_prep'
  AND name = '风电场数据准备';
