-- 2026-12-21：菜单「风电场计算」改名为「风电场机组雷击风险评估」。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- 全新库由 044 播种（044 已直接写新名），本迁移对存量库生效。
-- 等价的启动链路逻辑见 app/core/database.py::rename_wind_calc_menus。
-- MySQL 版见 mysql/054_rename_wind_farm_calc_menu.sql
-- 模块内部标识（code / 权限码 / API 前缀 / 表名 / 任务名）保持不变。

UPDATE menus
SET name = '风电场机组雷击风险评估'
WHERE code = 'admin.wind_farm_calc'
  AND name = '风电场计算';
