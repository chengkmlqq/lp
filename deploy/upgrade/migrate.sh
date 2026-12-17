#!/usr/bin/env bash
# =============================================================
# LP 防雷计算系统 —— 数据库增量升级脚本（PostgreSQL）
# 适用：11-22 桌面包（a921721）→ 当前 dev（82e01fb，2026-12-17）。
#
# 用法：
#   ./migrate.sh /path/to/deploy
#   DEPLOY_DIR=/path/to/deploy ./migrate.sh
#   SKIP_DB_BACKUP=1 ./migrate.sh /path/to/deploy   # 由 upgrade.sh 调用时跳过重复备份
#
# 执行前自动 pg_dump -Fc 备份（除非 SKIP_DB_BACKUP=1）。
# 按核对后的顺序执行 9 个迁移；可重复执行（幂等）。
# 已升级过旧包（20261216）的环境也可直接用本脚本补齐新增迁移（自动跳过已应用项）。
# 注意：务必在停掉 api/worker 后执行（LP-245/053 要求新后端不回写 shield_wire 列）。
# =============================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG_DIR="$SCRIPT_DIR/migrations"

log()  { printf '\n[%s] %s\n' "$(date '+%F %T')" "$*"; }
warn() { printf '\n[WARN] %s\n' "$*" >&2; }
die()  { printf '\n[ERROR] %s\n' "$*" >&2; exit 1; }
trap 'die "迁移失败（行 $LINENO）：$BASH_COMMAND"' ERR

DEPLOY_DIR="${1:-${DEPLOY_DIR:-}}"
if [[ -z "$DEPLOY_DIR" ]]; then
  for cand in "$SCRIPT_DIR/.." "$SCRIPT_DIR/../deploy" "$PWD"; do
    [[ -f "$cand/compose.yml" ]] && { DEPLOY_DIR="$cand"; break; }
  done
fi
[[ -n "$DEPLOY_DIR" && -f "$DEPLOY_DIR/compose.yml" ]] || \
  die "找不到部署目录（需含 compose.yml）。用法：$0 /path/to/deploy"
DEPLOY_DIR="$(cd "$DEPLOY_DIR" && pwd)"
cd "$DEPLOY_DIR"

docker info >/dev/null 2>&1 || die "Docker 守护进程不可用。"
command -v sed >/dev/null 2>&1 || die "缺少 sed。"

env_get() { sed -n "s/^$1=//p" .env | head -n 1; }
PGUSER="$(env_get POSTGRES_USER)"; PGUSER="${PGUSER:-lp}"
PGDB="$(env_get POSTGRES_DB)";     PGDB="${PGDB:-lp}"

psql_db() { docker compose exec -T db psql -U "$PGUSER" -d "$PGDB" "$@"; }

# ---------- 备份 ----------
STAMP="$(date +%Y%m%d_%H%M%S)"
BACKUP_DIR="$DEPLOY_DIR/backup/migrate_$STAMP"
mkdir -p "$BACKUP_DIR"
if [[ "${SKIP_DB_BACKUP:-0}" != "1" ]]; then
  log "备份数据库 -> $BACKUP_DIR/db_pre_migrate_$STAMP.dump"
  docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$BACKUP_DIR/db_pre_migrate_$STAMP.dump"
  [[ -s "$BACKUP_DIR/db_pre_migrate_$STAMP.dump" ]] || die "数据库备份为空，中止迁移。"
else
  warn "SKIP_DB_BACKUP=1：跳过备份（由调用方 upgrade.sh 统一备份）。"
fi

# ---------- 迁移清单（已核对顺序与幂等性）----------
# 顺序理由：
#   048~051 基础结构/菜单/改名，互不依赖；
#   052 下线 ATP 模型测试（删表/菜单，破坏性但幂等）；
#   20261210(LP-226) 先订正发布/生效语义并建立唯一索引；
#   20261214(LP-246) 再订正生效分裂态并加 DB 断言；
#   053(LP-245) 删 shield_wire 维度——它会重编版本号，放在 226/246 之后
#   避免破坏 226 依赖 version='v3' 的匹配，且此时唯一索引/断言均已就位；
#   add_wind_density_gb2021(LP-259) 最后执行，为地闪密度批次补 GB/T 40621 口径字段。
#   seed_atp_dimensions.sql 已废弃，不在清单内；048 rollback 也不执行。
MIGRATIONS=(
  "048_add_wind_model_mapping.sql"
  "049_wind_density_reuse_prep_batch.sql"
  "050_rename_zv_impedance_param_names.sql"
  "051_rename_wind_data_prep_menu.sql"
  "052_remove_atp_model_test_and_test_lines.sql"
  "20261210_lp226_publish_active_semantics.sql"
  "20261214_lp246_publish_active_consistency.sql"
  "053_remove_shield_wire_dimension.sql"
  "add_wind_density_gb2021.sql"
)
for f in "${MIGRATIONS[@]}"; do
  [[ -f "$MIG_DIR/$f" ]] || die "缺少迁移文件：$MIG_DIR/$f"
done

# 053 自带「shield_wire 已删则抛异常」守卫；重跑时按列存在性跳过。
HAS_SHIELD_WIRE="$(psql_db -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='atp_asset_version' AND column_name='shield_wire';" 2>/dev/null | tr -d '[:space:]')"
[[ "$HAS_SHIELD_WIRE" =~ ^[0-9]+$ ]] || die "无法读取 atp_asset_version.shield_wire 列状态。"

for f in "${MIGRATIONS[@]}"; do
  if [[ "$f" == 053_* && "$HAS_SHIELD_WIRE" = "0" ]]; then
    log "跳过 $f（shield_wire 维度已移除，迁移已应用）"
    continue
  fi
  log "执行迁移：$f"
  #  226/246 脚本顶部的 CREATE TABLE xxx_bak AS SELECT 不可重复；
  #  本包已有 pg_dump 备份，统一改为 IF NOT EXISTS 以保证幂等。
  sed -E 's/^CREATE TABLE (atp_asset_version_bak_lp[0-9_]+) AS SELECT/CREATE TABLE IF NOT EXISTS \1 AS SELECT/' \
    "$MIG_DIR/$f" | psql_db -v ON_ERROR_STOP=1 -q -f -
done

# ---------- 迁移后校验 ----------
log "迁移后校验（以下三项期望均为 0）..."
psql_db -tAc "
SELECT 'shield_wire_cols_left', count(*) FROM information_schema.columns
  WHERE table_name IN ('atp_model','atp_asset_version') AND column_name='shield_wire';
SELECT 'multi_active_rows', count(*) FROM (
  SELECT model_id FROM atp_asset_version
  WHERE is_active = TRUE AND model_id IS NOT NULL GROUP BY model_id HAVING count(*) > 1
) t;
SELECT 'split_active_rows', count(*) FROM atp_asset_version
  WHERE is_active = TRUE
    AND (is_published IS DISTINCT FROM TRUE OR publish_state IS DISTINCT FROM 'published');
"

log "数据库迁移完成。备份目录：$BACKUP_DIR"
