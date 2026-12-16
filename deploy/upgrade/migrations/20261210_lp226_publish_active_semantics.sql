-- LP-226 发布/生效语义订正（PostgreSQL，atp_asset_version）
--
-- 必须与代码改动在同一发布窗口完成，顺序：
--   停 API → 本脚本（备份 + 订正 + 建索引）→ 发新代码 → 启 API → 跑文末校验 SQL
-- 当前生产代码按 is_published 选版，若先改数据会让多发布版本下 limit(1) 随机命中旧版本；
-- 新代码按 is_active 选版，若后改数据会让 146 个模型暂时选不到资产。
--
-- 预计影响行数已在生产库实测：订正 1=292 行，订正 2=553 行，订正 3=292 行。

-- 0) 执行前备份（若同名表已存在，换一个带时间戳的新名字）
CREATE TABLE atp_asset_version_bak_lp226_20261210 AS SELECT * FROM atp_asset_version;

BEGIN;

-- 1) 146 个错配模型：激活已发布的 v3（无地线版本/N相修正），取消下线 v2 的生效。
--    预计 292 行：146 个 v2 取消生效 + 146 个 v3 生效（生效总数仍为 848）。
WITH target AS (
    SELECT model_id, id AS v3_id
    FROM atp_asset_version
    WHERE version = 'v3'
      AND is_published = TRUE
      AND publish_state = 'published'
      AND release_notes = '无地线版本（N相修正）'
)
UPDATE atp_asset_version v
SET is_active = (v.id IN (SELECT v3_id FROM target))
WHERE v.model_id IN (SELECT model_id FROM target)
  AND v.is_active IS DISTINCT FROM (v.id IN (SELECT v3_id FROM target));

-- 2) 553 行残留：publish_state 已是 published 但 is_published=false 的 v1，恢复已发布（未生效）。
UPDATE atp_asset_version
SET is_published = TRUE, update_date = NOW()
WHERE is_published = FALSE AND publish_state = 'published';

-- 3) 292 行下线态历史版本（146 v1 + 146 v2）恢复已发布（未生效）；offline 今后仅用于人工下线。
UPDATE atp_asset_version
SET is_published = TRUE, publish_state = 'published', update_date = NOW()
WHERE publish_state = 'offline' AND is_published = FALSE;

-- 4) 订正完成后再建部分唯一索引，避免订正过程中的双生效中间态撞索引。
CREATE UNIQUE INDEX IF NOT EXISTS uq_atp_asset_version_active_per_model
    ON atp_asset_version (model_id) WHERE is_active = TRUE AND model_id IS NOT NULL;

COMMIT;

-- 校验 SQL（订正前后各跑一次，预期值见注释）
SELECT count(*) AS models FROM atp_model;                                        -- 848
SELECT count(*) AS versions FROM atp_asset_version;                              -- 1693
SELECT count(*) AS published FROM atp_asset_version WHERE is_published = TRUE;   -- 1693
SELECT count(*) AS active FROM atp_asset_version WHERE is_active = TRUE;         -- 848
SELECT count(*) AS offline FROM atp_asset_version WHERE publish_state = 'offline'; -- 0
SELECT count(*) AS multi_active FROM (
    SELECT model_id FROM atp_asset_version
    WHERE is_active = TRUE GROUP BY model_id HAVING count(*) > 1
) t;                                                                            -- 0
SELECT count(*) AS active_but_unpublished FROM atp_asset_version
    WHERE is_active = TRUE AND is_published = FALSE;                            -- 0
