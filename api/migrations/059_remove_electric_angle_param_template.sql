-- LP-296：相角只保留后置覆盖逻辑（apply_electric_angle_slot），移除参数模板侧相角插值配置。
--   1. 删除已下线的 electric_angle 参数定义；
--   2. 清理 atp_param_template.slots_json 中 14XXSS* 相角槽位及引用 electric_angle 的槽位；
--   3. 清理 atp_param_template.defaults_json / atp_param_global 中的 electric_angle / 14XXSS* 配置。
-- 幂等；MySQL 版见 mysql/059_remove_electric_angle_param_template.sql

DELETE FROM atp_param_definition WHERE code = 'electric_angle';

UPDATE atp_param_template AS t
SET slots_json = COALESCE((
    SELECT jsonb_object_agg(e.key, e.value)
    FROM jsonb_each(t.slots_json) AS e
    WHERE upper(e.key) NOT LIKE '14XXSS%'
      AND lower(e.key) <> 'electric_angle'
      AND e.value::text NOT LIKE '%electric_angle%'
), '{}'::jsonb),
    defaults_json = COALESCE(t.defaults_json, '{}'::jsonb) - 'electric_angle'
WHERE jsonb_typeof(t.slots_json) = 'object'
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_each(t.slots_json) AS e
      WHERE upper(e.key) LIKE '14XXSS%'
         OR lower(e.key) = 'electric_angle'
         OR e.value::text LIKE '%electric_angle%'
    )
    OR (COALESCE(t.defaults_json, '{}'::jsonb) ? 'electric_angle')
  );

DELETE FROM atp_param_global
WHERE upper(slot) LIKE '14XXSS%'
   OR lower(slot) = 'electric_angle'
   OR COALESCE(expr, '') LIKE '%electric_angle%'
   OR COALESCE(when_expr, '') LIKE '%electric_angle%'
   OR COALESCE(value, '') LIKE '%electric_angle%';
