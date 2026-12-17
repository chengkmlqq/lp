#!/usr/bin/env bash
# =============================================================
# LP 防雷计算系统 —— 一键升级脚本（Windows Docker Desktop / Git Bash / WSL2）
# 适用：从 11-22 桌面发布包（源码 a921721）升级到当前 dev（82e01fb，2026-12-17）。
#
# 用法：
#   DEPLOY_DIR=/path/to/deploy ./upgrade.sh
#   ./upgrade.sh /path/to/deploy
#   ENABLE_LP253=1 ./upgrade.sh /path/to/deploy     # 同时启用 LP-253 并发（见 README）
#
# 可选环境变量：
#   DEPLOY_DIR      部署目录（含 compose.yml / .env / .env.prod / data）
#   ENABLE_LP253    1=叠加本包 compose.lp253.yml 启用并发；默认 0（保持串行，最安全）
#   FORCE=1         即使存在运行中防雷任务也继续（不推荐）
#
# 流程：预检 → 确认无运行任务 → 备份(DB/data/app/data/minio/配置) →
#       停应用服务 → 导入三个镜像 → 执行数据库迁移 → 重建服务 → 健康检查
# 失败即停（set -Eeuo pipefail + ERR trap）；幂等，可重复执行。
# =============================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMG_DIR="$SCRIPT_DIR/images"

log()  { printf '\n[%s] %s\n' "$(date '+%F %T')" "$*"; }
warn() { printf '\n[WARN] %s\n' "$*" >&2; }
die()  { printf '\n[ERROR] %s\n' "$*" >&2; exit 1; }
trap 'die "命令失败（行 $LINENO）：$BASH_COMMAND"' ERR

# ---------- 定位部署目录 ----------
DEPLOY_DIR="${DEPLOY_DIR:-${1:-}}"
if [[ -z "$DEPLOY_DIR" ]]; then
  for cand in "$SCRIPT_DIR/.." "$SCRIPT_DIR/../deploy" "$PWD"; do
    [[ -f "$cand/compose.yml" ]] && { DEPLOY_DIR="$cand"; break; }
  done
fi
[[ -n "$DEPLOY_DIR" && -f "$DEPLOY_DIR/compose.yml" ]] || \
  die "找不到部署目录（需含 compose.yml）。用法：DEPLOY_DIR=/path/to/deploy $0"
DEPLOY_DIR="$(cd "$DEPLOY_DIR" && pwd)"

# ---------- 预检 ----------
command -v docker >/dev/null 2>&1 || die "未找到 docker，请安装 Docker Desktop 并切换到 Linux 容器。"
docker info >/dev/null 2>&1 || die "Docker 守护进程不可用，请先启动 Docker Desktop。"
docker compose version >/dev/null 2>&1 || die "当前 docker 不支持 compose 子命令，请升级 Docker Desktop。"
cd "$DEPLOY_DIR"
[[ -f .env && -f .env.prod ]] || die "部署目录缺少 .env / .env.prod，请确认路径正确。"
for t in api web worker; do
  [[ -s "$IMG_DIR/fquiz-${t}_latest.tar" ]] || die "缺少镜像包：$IMG_DIR/fquiz-${t}_latest.tar"
done

env_get() { sed -n "s/^$1=//p" .env | head -n 1; }
PGUSER="$(env_get POSTGRES_USER)"; PGUSER="${PGUSER:-lp}"
PGDB="$(env_get POSTGRES_DB)";     PGDB="${PGDB:-lp}"
API_PORT="$(env_get API_PORT)";    API_PORT="${API_PORT:-8000}"
WEB_PORT="$(env_get WEB_PORT)";    WEB_PORT="${WEB_PORT:-3001}"

# compose 文件参数：升级始终保持用户既有 compose.yml 原样（不覆盖凭据/定制项）。
COMPOSE_ARGS=(-f compose.yml)
if [[ "${ENABLE_LP253:-0}" = "1" && -f "$SCRIPT_DIR/compose.lp253.yml" ]]; then
  COMPOSE_ARGS+=(-f "$SCRIPT_DIR/compose.lp253.yml")
  log "已叠加 LP-253 并发覆盖文件 compose.lp253.yml"
fi
compose() { docker compose "${COMPOSE_ARGS[@]}" "$@"; }

STAMP="$(date +%Y%m%d_%H%M%S)"
BACKUP_DIR="$DEPLOY_DIR/backup/upgrade_$STAMP"
mkdir -p "$BACKUP_DIR"
log "本次备份目录：$BACKUP_DIR"

# ---------- 1) 确认无运行中防雷任务 ----------
log "检查运行中的防雷任务 ..."
ACTIVE_SQL="SELECT count(*) FROM fl_analysis_job WHERE status IN ('pending','running','queued','processing','submitted','not_started');"
ACTIVE="$(docker compose exec -T db psql -U "$PGUSER" -d "$PGDB" -tAc "$ACTIVE_SQL" 2>/dev/null | tr -d '[:space:]')"
[[ "$ACTIVE" =~ ^[0-9]+$ ]] || die "无法查询任务状态（返回：$ACTIVE）。请确认 db 容器正在运行。"
if [[ "$ACTIVE" != "0" && "${FORCE:-0}" != "1" ]]; then
  die "仍有 $ACTIVE 个执行中/排队中的防雷任务。请等待完成或取消后再升级；确需继续请显式设置 FORCE=1。"
fi
log "运行中任务数：$ACTIVE"

# ---------- 2) 备份 ----------
log "备份数据库（pg_dump -Fc）..."
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$BACKUP_DIR/db_$STAMP.dump"
[[ -s "$BACKUP_DIR/db_$STAMP.dump" ]] || die "数据库备份为空，中止升级。"

log "备份 data/app、data/minio 与配置 ..."
[[ -d data/app ]]    && tar czf "$BACKUP_DIR/data_app_$STAMP.tar.gz"    -C "$DEPLOY_DIR" data/app
[[ -d data/minio ]]  && tar czf "$BACKUP_DIR/data_minio_$STAMP.tar.gz"  -C "$DEPLOY_DIR" data/minio
tar czf "$BACKUP_DIR/config_$STAMP.tar.gz" -C "$DEPLOY_DIR" compose.yml .env .env.prod nginx.conf 2>/dev/null || \
  warn "部分配置文件备份失败（不影响数据备份）。"

# ---------- 3) 停应用服务（保留 db/redis/minio/web/proxy，迁移需要 DB 在线）----------
# 只停会读写 DB 的 api / 各类 worker / celery-beat / flower；web/proxy 不碰表结构，
# 保持运行，避免升级后被遗漏而停摆（web 会在第 6 步单独重建）。
mapfile -t ALL_SERVICES < <(compose config --services)
STOP_LIST=()
for s in "${ALL_SERVICES[@]}"; do
  case "$s" in
    db|redis|minio|minio-init|web|proxy) continue ;;
  esac
  STOP_LIST+=("$s")
done
if (( ${#STOP_LIST[@]} > 0 )); then
  log "停止应用服务：${STOP_LIST[*]}"
  compose stop "${STOP_LIST[@]}"
fi

# ---------- 4) 导入镜像 ----------
for t in api web worker; do
  log "导入镜像 fquiz-$t:latest ..."
  docker load -i "$IMG_DIR/fquiz-${t}_latest.tar"
  docker image inspect "fquiz-$t:latest" >/dev/null 2>&1 || die "镜像 fquiz-$t:latest 导入失败。"
done

# ---------- 5) 数据库迁移（复用迁移脚本，备份已在上面完成）----------
log "执行数据库增量迁移 ..."
SKIP_DB_BACKUP=1 bash "$SCRIPT_DIR/migrate.sh" "$DEPLOY_DIR"

# ---------- 6) 重建服务 ----------
log "重建服务：api web wine-worker celery-beat flower ..."
compose up -d --force-recreate api web wine-worker celery-beat flower

# ---------- 7) 健康检查 ----------
log "健康检查（最长约 3 分钟）..."
check_url() {
  local name="$1" url="$2" i
  for i in $(seq 1 60); do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then
      printf '  %-16s OK\n' "$name"
      return 0
    fi
    sleep 3
  done
  die "$name 健康检查失败：$url（请用 'docker compose logs api web' 查看日志）"
}
check_url "/health"       "http://127.0.0.1:${API_PORT}/health"
check_url "/api/v1/ping"  "http://127.0.0.1:${API_PORT}/api/v1/ping"
check_url "登录页"        "http://127.0.0.1:${WEB_PORT}/login"

compose ps
log "升级完成。升级前备份位于：$BACKUP_DIR"
log "如启用 LP-253 并发后异常，去掉 ENABLE_LP253=1 重新执行本脚本即可回到串行模式。"
