-- 2026-12-21：菜单「单风机计算」改名为「单机叶片雷击防护失效概率评估」——MySQL 版。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- PG 版见 ../055_rename_wind_turbine_calc_menu.sql

UPDATE menus
SET name = '单机叶片雷击防护失效概率评估'
WHERE code = 'admin.wind_turbine_calc'
  AND name = '单风机计算';
