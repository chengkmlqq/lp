-- 2026-12-21：菜单「单风机计算」改名为「单机叶片雷击防护失效概率评估」。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- 全新库由 045 播种（045 已直接写新名），本迁移对存量库生效。
-- 等价的启动链路逻辑见 app/core/database.py::rename_wind_calc_menus。
-- MySQL 版见 mysql/055_rename_wind_turbine_calc_menu.sql
-- 模块内部标识（code / 权限码 / API 前缀 / 表名 / 任务名）保持不变。

UPDATE menus
SET name = '单机叶片雷击防护失效概率评估'
WHERE code = 'admin.wind_turbine_calc'
  AND name = '单风机计算';
