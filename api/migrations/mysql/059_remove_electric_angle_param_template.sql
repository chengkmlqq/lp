-- LP-296：相角只保留后置覆盖逻辑（apply_electric_angle_slot），移除参数模板侧相角插值配置（MySQL 版，同 ../059）
-- 幂等；启动链路 purge_legacy_electric_angle_config 也会兜底清理嵌套引用。

DELETE FROM atp_param_definition WHERE code = 'electric_angle';

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS2A')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS2A');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS1A')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS1A');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS2B')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS2B');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS1B')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS1B');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS2C')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS2C');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.14XXSS1C')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.14XXSS1C');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.electric_angle')
WHERE JSON_VALID(slots_json) AND JSON_CONTAINS_PATH(slots_json, 'one', '$.electric_angle');

UPDATE atp_param_template
SET slots_json = JSON_REMOVE(slots_json, '$.electric_angle')
WHERE JSON_VALID(slots_json) AND CAST(slots_json AS CHAR) LIKE '%electric_angle%';

DELETE FROM atp_param_global
WHERE UPPER(slot) LIKE '14XXSS%'
   OR LOWER(slot) = 'electric_angle'
   OR COALESCE(expr, '') LIKE '%electric_angle%'
   OR COALESCE(when_expr, '') LIKE '%electric_angle%'
   OR COALESCE(value, '') LIKE '%electric_angle%';
