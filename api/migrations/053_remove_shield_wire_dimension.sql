-- LP-245: 去掉 ATP 模型身份键里的 shield_wire 维度
-- Date: 2026-12-13
-- Target: PostgreSQL 17（线上 lp-pg）
--
-- 背景：五维身份键 电压 × 塔型 × 场景 × 避雷器配置 × shield_wire 中，
-- shield_wire 在 Web 选模链路上从未被正确传递，且 C# 桌面版用 ATP 目录名
-- （guxing / guxingd / ganzino）表达该差异，导致：
--   * 66kV guxing 的 with / single 同维并存、选模随机命中；
--   * 110/220 无地线模型挤进 with 维度做 v3 覆盖 v2（该批已下线，本脚本不处理）。
-- 决定：四维身份键（电压/塔型/场景/避雷器配置）；避雷线差异改为同一模型下
-- 的不同版本，同一时间只一个版本生效（依赖 uq_atp_asset_version_active_per_model）。
--
-- ⚠️ 部署顺序（硬性约束）：
--   1) 先全库备份（见下方 0），确认可回滚；
--   2) 切“新后端”（已不含 shield_wire 字段，不会重新加列）；
--   3) 跑本脚本（数据合并 + 删列）；
--   4) 跑文末校验 SQL，bad 全为 0 再放量。
--   旧后端读兼容视图 atp_asset 的 shield_wire 列，删列后不可用，故不可先跑本脚本。
--
-- 现网实测范围（执行前请再次核对）：全库仅 66kV 用了 single
--   atp_model: 8 行 single + 8 行配对 with；
--   atp_asset_version: 16 行 single；其余均为 with，无 none 取值。
-- 合并后 atp_model 预期 848 - 8 = 840，atp_asset_version 行数不变（1693）。
-- 存储路径（storage_root_path）保持原样：文件仍在原 MinIO 目录，不搬对象存储；
-- 存储路径里的老 guxingd / 6 段路径仅作历史追溯，不再参与选模。

-- 0) 执行前备份（若同名表已存在，换一个带时间戳的新名字）
-- CREATE TABLE atp_model_bak_lp245_20261213 AS SELECT * FROM atp_model;
-- CREATE TABLE atp_asset_version_bak_lp245_20261213 AS SELECT * FROM atp_asset_version;
-- 生产建议另做 pg_dump -Fc 全库快照（DDL + 数据），确保可回滚。

BEGIN;

-- 幂等守卫：shield_wire 已删则本脚本无需再跑。
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'atp_asset_version' AND column_name = 'shield_wire'
    ) THEN
        RAISE EXCEPTION 'LP-245 已应用（atp_asset_version.shield_wire 不存在），请勿重跑；如需重跑请先从备份恢复。';
    END IF;
END $$;

-- ─────────────────────────────────────────────────────────────
-- 1) 合并 66kV guxing 的 single / with 模型
--    每组 single 模型找到同四维（电压=66、塔型=guxing、场景、避雷器配置）
--    的 with 模型，把 single 的版本全部改挂到 with 模型并重编版本号，
--    只保留一个 is_active=true；随后删除 single 模型行。
--    version_code / code 原样保留（历史任务/导出/报告外部引用不失效）。
-- ─────────────────────────────────────────────────────────────
DO $$
DECLARE
    sw RECORD;
    v RECORD;
    target_id VARCHAR(32);
    active_id VARCHAR(32);
    max_ver INT;
    new_ver TEXT;
BEGIN
    FOR sw IN
        SELECT id, code, scene_type, arrester_config
        FROM atp_model
        WHERE voltage_level = '66'
          AND tower_type = 'guxing'
          AND COALESCE(NULLIF(shield_wire, ''), 'with') = 'single'
        ORDER BY code
    LOOP
        SELECT id INTO target_id
        FROM atp_model
        WHERE voltage_level = '66'
          AND tower_type = 'guxing'
          AND scene_type IS NOT DISTINCT FROM sw.scene_type
          AND arrester_config IS NOT DISTINCT FROM sw.arrester_config
          AND COALESCE(NULLIF(shield_wire, ''), 'with') = 'with'
        ORDER BY code
        LIMIT 1;

        IF target_id IS NULL THEN
            RAISE EXCEPTION
                'LP-245: 66kV guxing 单地线模型 % 找不到配对的双地线模型（scene=%/arrester=%），请人工核对',
                sw.code, sw.scene_type, sw.arrester_config;
        END IF;

        -- 合并后保留哪个版本生效：优先原 with 模型的生效版，否则 single 的生效版。
        SELECT id INTO active_id FROM atp_asset_version
        WHERE model_id = target_id AND is_active = TRUE ORDER BY id LIMIT 1;
        IF active_id IS NULL THEN
            SELECT id INTO active_id FROM atp_asset_version
            WHERE model_id = sw.id AND is_active = TRUE ORDER BY id LIMIT 1;
        END IF;

        -- 先清除 single 模型下的生效标记：改挂 model_id 时若源版本仍生效，
        -- 会与 with 模型原生效版短暂构成「同模型双生效」，撞部分唯一索引。
        UPDATE atp_asset_version SET is_active = FALSE WHERE model_id = sw.id;

        -- 目标模型内当前最大版本号（非 vN 格式按 0 计）。
        SELECT COALESCE(MAX(
            CASE WHEN version ~ '^v[0-9]+$'
                 THEN SUBSTRING(version FROM 2)::INT ELSE 0 END
        ), 0) INTO max_ver
        FROM atp_asset_version
        WHERE model_id = target_id;

        FOR v IN
            SELECT id, version
            FROM atp_asset_version
            WHERE model_id = sw.id
            ORDER BY CASE WHEN version ~ '^v[0-9]+$'
                          THEN SUBSTRING(version FROM 2)::INT ELSE 0 END, version
        LOOP
            max_ver := max_ver + 1;
            new_ver := 'v' || max_ver;
            UPDATE atp_asset_version
            SET model_id = target_id, version = new_ver, update_date = NOW()
            WHERE id = v.id;
            RAISE NOTICE '版本 % (% -> %) 改挂 model=%', v.id, v.version, new_ver, target_id;
        END LOOP;

        -- 互斥：先全失效，再恢复唯一生效版（满足部分唯一索引）。
        UPDATE atp_asset_version SET is_active = FALSE WHERE model_id = target_id;
        IF active_id IS NOT NULL THEN
            UPDATE atp_asset_version SET is_active = TRUE WHERE id = active_id;
        END IF;

        DELETE FROM atp_model WHERE id = sw.id;
        RAISE NOTICE '删除单地线模型 %（合并至 %）', sw.code, target_id;
    END LOOP;
END $$;

-- ─────────────────────────────────────────────────────────────
-- 2) 删除依赖 shield_wire 的索引（含 SQLAlchemy 可能自建的同名索引）
--    保留 uq_atp_asset_version_active_per_model（定义不含 shield_wire）。
-- ─────────────────────────────────────────────────────────────
DO $$
DECLARE idx RECORD;
BEGIN
    FOR idx IN
        SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema()
          AND tablename IN ('atp_model', 'atp_asset_version')
          AND indexdef ILIKE '%shield_wire%'
    LOOP
        EXECUTE format('DROP INDEX IF EXISTS %I', idx.indexname);
        RAISE NOTICE '删除索引 %', idx.indexname;
    END LOOP;
END $$;

-- 3) 兼容视图不能带已删除列：先删后建（037 建的视图投影含 shield_wire）。
DROP VIEW IF EXISTS atp_asset;

-- 4) 删列（视图与索引已在上面清理）
ALTER TABLE atp_model DROP COLUMN IF EXISTS shield_wire;
ALTER TABLE atp_asset_version DROP COLUMN IF EXISTS shield_wire;

-- 5) 按四维身份键重建索引
CREATE INDEX IF NOT EXISTS idx_atp_model_dim
    ON atp_model (voltage_level, tower_type, scene_type, arrester_config);
CREATE INDEX IF NOT EXISTS idx_atp_asset_version_dim_version
    ON atp_asset_version (voltage_level, tower_type, scene_type, arrester_config, version);
CREATE INDEX IF NOT EXISTS idx_atp_asset_version_active
    ON atp_asset_version (voltage_level, tower_type, scene_type, arrester_config, is_active);

-- 6) 重建兼容视图（供仍需按旧表名查询的只读场景；已去掉 shield_wire）
CREATE VIEW atp_asset AS
SELECT
    id, code, name, description, status,
    voltage_level, tower_type, scene_type, arrester_config,
    version, is_active, is_published, published_date, publish_state, release_notes,
    storage_mount_code, storage_root_path, tags_json, test_line_id,
    slots_json, model_format, format_check_json,
    analysis_status, analysis_error, analysis_token,
    analysis_started_at, analysis_finished_at,
    test_status, test_message, test_date,
    create_date, create_user, update_date, update_user
FROM atp_asset_version;

COMMIT;

-- ─────────────────────────────────────────────────────────────
-- 校验（任一 bad > 0 立即停止放量，按备份回滚）
-- ─────────────────────────────────────────────────────────────
-- A) 列已移除
SELECT 'shield_wire_cols_left' AS check, COUNT(*) AS bad
FROM information_schema.columns
WHERE table_name IN ('atp_model', 'atp_asset_version') AND column_name = 'shield_wire';

-- B) 66kV guxing 不再出现四维重复模型（期望 0）
SELECT 'dup_66_guxing_model' AS check, COUNT(*) AS bad
FROM (
    SELECT voltage_level, tower_type, scene_type, arrester_config
    FROM atp_model
    WHERE voltage_level = '66' AND tower_type = 'guxing'
    GROUP BY 1, 2, 3, 4 HAVING COUNT(*) > 1
) d;

-- C) 全库四维重复模型（期望 0）
SELECT 'dup_model_dim' AS check, COUNT(*) AS bad
FROM (
    SELECT voltage_level, tower_type, scene_type, arrester_config
    FROM atp_model GROUP BY 1, 2, 3, 4 HAVING COUNT(*) > 1
) d;

-- D) 每组至多一个生效版本（期望 0）
SELECT 'multi_active' AS check, COUNT(*) AS bad
FROM (
    SELECT model_id FROM atp_asset_version
    WHERE is_active = TRUE AND model_id IS NOT NULL
    GROUP BY model_id HAVING COUNT(*) > 1
) d;

-- E) (model_id, version) 组内唯一（期望 0）
SELECT 'dup_model_version' AS check, COUNT(*) AS bad
FROM (
    SELECT model_id, version FROM atp_asset_version
    WHERE model_id IS NOT NULL
    GROUP BY model_id, version HAVING COUNT(*) > 1
) d;

-- F) 行数核对（按执行前备份表的实际值替换期望值）
SELECT 'models' AS what, COUNT(*) AS cnt FROM atp_model;                 -- 期望 840
SELECT 'versions' AS what, COUNT(*) FROM atp_asset_version;              -- 期望与执行前一致（1693）
SELECT 'active_versions' AS what, COUNT(*) FROM atp_asset_version WHERE is_active = TRUE;
