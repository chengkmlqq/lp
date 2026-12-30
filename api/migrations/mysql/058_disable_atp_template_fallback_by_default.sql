-- LP-292：收紧 atp_param_template.fallback_enabled 默认值为 0，
-- 并关闭存量启用中的塔型回退，避免配置路径静默把 guxing 换成 ganzi。
-- PG 版见 ../058_disable_atp_template_fallback_by_default.sql

ALTER TABLE atp_param_template ALTER COLUMN fallback_enabled SET DEFAULT 0;
UPDATE atp_param_template SET fallback_enabled = 0 WHERE fallback_to IS NOT NULL AND fallback_enabled = 1;
