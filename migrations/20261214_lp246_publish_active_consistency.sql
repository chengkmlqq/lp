-- LP-246 发布/生效分裂态订正（PostgreSQL，atp_asset_version）
--
-- 背景：is_active=true 但 is_published=false 或 publish_state!='published' 的
-- 分裂态会让「生效校验（读 publish_state）放过」与「防雷选版（读 is_published）
-- 查不到」行为分裂，进而静默换用其它避雷器配置的模型（noM → M1）。
-- 代码侧已在 activate_asset 统一双字段校验并在写入时对齐三者；本脚本负责
-- 一次性订正存量分裂行，并加 DB 级断言防止再出现。
--
-- 执行顺序：停 API → 备份 + 本脚本 → 发新代码 → 启 API → 跑文末校验 SQL。
-- 对存量分裂行统一「补发布」（保留生效，避免订正后选不到资产）而非下线。

-- 0) 执行前备份（若同名表已存在，换一个带时间戳的新名字）
CREATE TABLE atp_asset_version_bak_lp246_20261214 AS SELECT * FROM atp_asset_version;

BEGIN;

-- 1) 对齐分裂态：生效版本必须 is_published=true 且 publish_state='published'。
UPDATE atp_asset_version
SET is_published = TRUE,
    publish_state = 'published',
    published_date = COALESCE(published_date, NOW()),
    update_date = NOW()
WHERE is_active = TRUE
  AND (is_published IS DISTINCT FROM TRUE OR publish_state IS DISTINCT FROM 'published');

-- 2) DB 级断言：禁止 is_active=true 的分裂态再次出现（代码双字段校验之外的兜底）。
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'ck_atp_asset_version_active_published'
          AND conrelid = 'atp_asset_version'::regclass
    ) THEN
        ALTER TABLE atp_asset_version
            ADD CONSTRAINT ck_atp_asset_version_active_published
            CHECK (NOT is_active OR (is_published IS TRUE AND publish_state = 'published'));
    END IF;
END $$;

COMMIT;

-- 校验 SQL（预期 0）：生效分裂行
SELECT count(*) AS split_active_rows
FROM atp_asset_version
WHERE is_active = TRUE
  AND (is_published IS DISTINCT FROM TRUE OR publish_state IS DISTINCT FROM 'published');
