-- LP-291：修复 wave_type 参数注册表脚本对非数值 current_type 抛 ValueError
-- （'heidler' / 'line_prepared' 等），避免配置化参数解析被打断后静默回退
-- 到旧代码路径并把 guxing 降级成 ganzi。幂等；MySQL / PostgreSQL 通用。

UPDATE atp_param_definition
SET script_code = 'result = wave_code(pick("profile", "current_type"))',
    description = '来源：profile.current_type。口径：数值/中英文波形别名归一为 1 Heidler、2 双斜角、3 双指数；空值、line_prepared 等占位串回退 1（与 build_context / C# 默认分支一致）。',
    updated_at = CURRENT_TIMESTAMP
WHERE code = 'wave_type'
  AND (script_code IS NULL OR script_code <> 'result = wave_code(pick("profile", "current_type"))');
