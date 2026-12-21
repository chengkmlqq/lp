-- 2026-12-21：菜单「风电场计算」改名为「风电场机组雷击风险评估」——MySQL 版。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- PG 版见 ../054_rename_wind_farm_calc_menu.sql

UPDATE menus
SET name = '风电场机组雷击风险评估'
WHERE code = 'admin.wind_farm_calc'
  AND name = '风电场计算';
