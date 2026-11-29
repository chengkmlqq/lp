-- LP-152：菜单「风电场数据准备」改名为「数据导入」。
-- 幂等：仅更新仍为旧名的行；已是新名或已被手工改名时不触碰。
-- 本菜单不在 seed_service.DEFAULT_MENUS 中（由迁移 043 播种），全新库先 043 再本迁移，
-- 最终名为新名；存量库由本迁移更新。等价的启动链路逻辑见
-- app/core/database.py::rename_wind_data_prep_menu。MySQL 版见
-- mysql/051_rename_wind_data_prep_menu.sql
-- 模块内部标识（code / 权限码 / API 前缀 / 表名 / 任务名）保持不变。

UPDATE menus
SET name = '数据导入'
WHERE code = 'admin.wind_data_prep'
  AND name = '风电场数据准备';
