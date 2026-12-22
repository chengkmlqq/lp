-- LP-273：风电场计算详情页「风电场地图」改为静态 PNG（GB/T 40621 密度底图 + 风险点）。
-- 任务完成时服务端渲染并存入对象存储，key 挂到 job；NULL 表示尚未生成。
ALTER TABLE wind_farm_calc_job
    ADD COLUMN IF NOT EXISTS map_object_key VARCHAR(512) NULL;
