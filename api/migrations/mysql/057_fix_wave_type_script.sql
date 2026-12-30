-- LP-291：修复 wave_type 参数注册表脚本对非数值 current_type 抛 ValueError（MySQL 版，同 ../057）
-- 幂等；存量库执行后无需重启即可由脚本沙箱识别 wave_code()。

UPDATE atp_param_definition
SET script_code = 'result = wave_code(pick("profile", "current_type"))',
    description = '来源：profile.current_type。口径：数值/中英文波形别名归一为 1 Heidler、2 双斜角、3 双指数；空值、line_prepared 等占位串回退 1（与 build_context / C# 默认分支一致）。',
    updated_at = CURRENT_TIMESTAMP
WHERE code = 'wave_type'
  AND (script_code IS NULL OR script_code <> 'result = wave_code(pick("profile", "current_type"))');
