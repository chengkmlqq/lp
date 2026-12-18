<#
LP 防雷计算系统 —— 数据库增量升级脚本（Windows PowerShell / Docker Desktop）
适用：11-22 桌面包（a921721）→ 当前 dev（82e01fb，2026-12-17）。

用法（在 PowerShell 中，建议先 Set-ExecutionPolicy -Scope Process Bypass）：
  .\migrate.ps1 -DeployDir "D:\lp-deploy"
  .\migrate.ps1 -DeployDir "D:\lp-deploy" -SkipDbBackup   # 由 upgrade.ps1 调用时跳过重复备份

执行前自动 pg_dump -Fc 备份（除非 -SkipDbBackup）。
按核对后的顺序执行 9 个迁移；可重复执行（幂等）。
注意：务必在停掉 api/worker 后执行（LP-245/053 要求新后端不回写 shield_wire 列）。
#>
[CmdletBinding()]
param(
    [string]$DeployDir = $env:DEPLOY_DIR,
    [switch]$SkipDbBackup
)

# 注意：Windows PowerShell 5.1 在 $ErrorActionPreference='Stop' 下会把 psql 的 NOTICE
# （stderr）当成 NativeCommandError 终止脚本，因此用 Continue + 显式检查 $LASTEXITCODE。
$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$MigDir = Join-Path $ScriptDir 'migrations'

function Write-Log { param([string]$Message) Write-Host ("`n[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) }
function Fail { param([string]$Message) throw $Message }

# ---------- 定位部署目录 ----------
if ([string]::IsNullOrWhiteSpace($DeployDir)) {
    $parent = Split-Path -Parent $ScriptDir
    foreach ($cand in @($parent, (Join-Path $parent 'deploy'), (Get-Location).Path)) {
        if (Test-Path (Join-Path $cand 'compose.yml')) { $DeployDir = $cand; break }
    }
}
if ([string]::IsNullOrWhiteSpace($DeployDir) -or -not (Test-Path (Join-Path $DeployDir 'compose.yml'))) {
    Fail "找不到部署目录（需含 compose.yml）。用法：.\migrate.ps1 -DeployDir <部署目录>"
}
$DeployDir = (Resolve-Path $DeployDir).Path

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail "未找到 docker，请安装 Docker Desktop 并切换到 Linux 容器。" }
if (-not (Test-Path (Join-Path $DeployDir '.env'))) { Fail "部署目录缺少 .env，请确认路径正确。" }
& docker info 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "Docker 守护进程不可用，请先启动 Docker Desktop。" }

Push-Location $DeployDir
try {
    # ---------- 读取 .env ----------
    function Get-EnvValue {
        param([string]$Name, [string]$Default)
        $pattern = '^\s*' + [regex]::Escape($Name) + '\s*=\s*(.*)$'
        $line = Get-Content (Join-Path $DeployDir '.env') -Encoding UTF8 |
            Where-Object { $_ -match $pattern } | Select-Object -First 1
        if ($null -eq $line) { return $Default }
        if ($line -match $pattern) {
            $value = $Matches[1].Trim()
            if (-not [string]::IsNullOrEmpty($value)) { return $value }
        }
        return $Default
    }
    $script:PGUSER = Get-EnvValue 'POSTGRES_USER' 'lp'
    $script:PGDB   = Get-EnvValue 'POSTGRES_DB' 'lp'

    function Invoke-Psql {
        param([string[]]$PsqlArgs)
        # 注意：psql 的 NOTICE 走 stderr，这里丢弃以免 PowerShell 把 Notice 当错误；
        # 成功/失败以 $LASTEXITCODE 判断。
        $result = & docker compose exec -T db psql -U $script:PGUSER -d $script:PGDB @PsqlArgs 2>$null
        if ($LASTEXITCODE -ne 0) { Fail ("psql 执行失败（参数：{0}）" -f ($PsqlArgs -join ' ')) }
        return $result
    }

    $stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
    $backupDir = Join-Path $DeployDir ("backup\migrate_" + $stamp)
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

    # ---------- 备份（写入容器内临时文件再 docker compose cp 出来，避免 PowerShell 破坏二进制流）----------
    if (-not $SkipDbBackup) {
        Write-Log "备份数据库 -> $backupDir"
        & docker compose exec -T db sh -c 'mkdir -p /tmp; pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/lp_migrate_dump.dump'
        if ($LASTEXITCODE -ne 0) { Fail "pg_dump 执行失败。" }
        $dump = Join-Path $backupDir ("db_pre_migrate_" + $stamp + ".dump")
        & docker compose cp 'db:/tmp/lp_migrate_dump.dump' $dump
        if ($LASTEXITCODE -ne 0) { Fail "备份文件复制失败。" }
        & docker compose exec -T db rm -f /tmp/lp_migrate_dump.dump | Out-Null
        if (-not (Test-Path $dump) -or (Get-Item $dump).Length -eq 0) { Fail "数据库备份为空，中止迁移。" }
    } else {
        Write-Warning "已指定 -SkipDbBackup：跳过备份（由 upgrade.ps1 统一备份）。"
    }

    # ---------- 迁移清单（顺序与 migrate.sh 一致）----------
    $migrations = @(
        '048_add_wind_model_mapping.sql'
        '049_wind_density_reuse_prep_batch.sql'
        '050_rename_zv_impedance_param_names.sql'
        '051_rename_wind_data_prep_menu.sql'
        '052_remove_atp_model_test_and_test_lines.sql'
        '20261210_lp226_publish_active_semantics.sql'
        '20261214_lp246_publish_active_consistency.sql'
        '053_remove_shield_wire_dimension.sql'
        'add_wind_density_gb2021.sql'
    )
    foreach ($f in $migrations) {
        if (-not (Test-Path (Join-Path $MigDir $f))) { Fail "缺少迁移文件：$MigDir\$f" }
    }

    # 053 自带「shield_wire 已删则抛异常」守卫；重跑时按列存在性跳过。
    $hasShieldWireRaw = Invoke-Psql @('-tAc', "SELECT count(*) FROM information_schema.columns WHERE table_name='atp_asset_version' AND column_name='shield_wire';")
    $hasShieldWire = ($hasShieldWireRaw | Out-String).Trim()
    if ($hasShieldWire -notmatch '^\d+$') { Fail "无法读取 atp_asset_version.shield_wire 列状态。" }

    & docker compose exec -T db mkdir -p /tmp/lp_migrate | Out-Null
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    foreach ($f in $migrations) {
        if ($f -like '053_*' -and $hasShieldWire -eq '0') {
            Write-Log "跳过 $f（shield_wire 维度已移除，迁移已应用）"
            continue
        }
        Write-Log "执行迁移：$f"
        # 226/246 顶部 CREATE TABLE xxx_bak AS SELECT 不可重复；改为 IF NOT EXISTS（等价于 bash 版 sed）。
        $content = [System.IO.File]::ReadAllText((Join-Path $MigDir $f), [System.Text.Encoding]::UTF8)
        $content = [regex]::Replace($content, '(?m)^CREATE TABLE (atp_asset_version_bak_lp[0-9_]+) AS SELECT', 'CREATE TABLE IF NOT EXISTS $1 AS SELECT')
        $tmpFile = Join-Path $env:TEMP ("lp_migrate_" + $f)
        [System.IO.File]::WriteAllText($tmpFile, $content, $utf8NoBom)
        try {
            & docker compose cp $tmpFile "db:/tmp/lp_migrate/$f"
            if ($LASTEXITCODE -ne 0) { Fail "复制迁移文件失败：$f" }
            Invoke-Psql @('-v', 'ON_ERROR_STOP=1', '-q', '-f', "/tmp/lp_migrate/$f") | Out-Null
        } finally {
            & docker compose exec -T db rm -f "/tmp/lp_migrate/$f" | Out-Null
            Remove-Item $tmpFile -Force -ErrorAction SilentlyContinue
        }
    }

    # ---------- 迁移后校验（三项期望均为 0）----------
    Write-Log "迁移后校验（以下三项期望均为 0）..."
    $validateSql = @"
SELECT 'shield_wire_cols_left', count(*) FROM information_schema.columns
  WHERE table_name IN ('atp_model','atp_asset_version') AND column_name='shield_wire';
SELECT 'multi_active_rows', count(*) FROM (
  SELECT model_id FROM atp_asset_version
  WHERE is_active = TRUE AND model_id IS NOT NULL GROUP BY model_id HAVING count(*) > 1
) t;
SELECT 'split_active_rows', count(*) FROM atp_asset_version
  WHERE is_active = TRUE
    AND (is_published IS DISTINCT FROM TRUE OR publish_state IS DISTINCT FROM 'published');
"@
    Invoke-Psql @('-tAc', $validateSql)

    Write-Log "数据库迁移完成。备份目录：$backupDir"
} finally {
    Pop-Location
}
