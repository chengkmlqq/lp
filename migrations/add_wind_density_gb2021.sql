-- LP-259：风电场地闪密度新增 GB/T 40621—2021 口径字段。
-- density_standard: gb2021（默认，国标八级新口径）/ legacy（旧口径，用于灰度回滚）
-- manual_years: 手动指定的有效观测年数（对应离线 --lightning-years），NULL 表示自动/固定。
ALTER TABLE wind_lightning_density_batch
    ADD COLUMN IF NOT EXISTS density_standard VARCHAR(16) NOT NULL DEFAULT 'gb2021';

ALTER TABLE wind_lightning_density_batch
    ADD COLUMN IF NOT EXISTS manual_years DOUBLE PRECISION NULL;
