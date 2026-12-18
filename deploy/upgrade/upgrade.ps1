<#
LP 防雷计算系统 —— 一键升级脚本（Windows PowerShell / Docker Desktop）
适用：11-22 桌面包（源码 a921721）→ 当前 dev（82e01fb，2026-12-17）。

用法（建议先以管理员 PowerShell 执行：Set-ExecutionPolicy -Scope Process Bypass）：
  .\upgrade.ps1 -DeployDir "D:\lp-deploy"
  .\upgrade.ps1 -DeployDir "D:\lp-deploy" -EnableLP253   # 同时启用 LP-253 并发（见 README）
  .\upgrade.ps1 -DeployDir "D:\lp-deploy" -Force          # 存在运行中防雷任务时也继续（不推荐）

流程：预检 → 确认无运行任务 → 备份(DB/data/app/data/minio/配置) →
      停应用服务 → 导入三个镜像 → 调用 migrate.ps1 执行数据库迁移 →
      重建服务 → 健康检查。失败即停（每个原生命令均显式检查 $LASTEXITCODE）；幂等可重复执行。
#>
[CmdletBinding()]
param(
    [string]$DeployDir,
    [switch]$EnableLP253,
    [switch]$Force
)

# 注意：Windows PowerShell 5.1 在 $ErrorActionPreference='Stop' 下会把原生命令写到
# stderr 的内容（如 psql 的 NOTICE）包装成 NativeCommandError 并终止脚本，因此这里
# 用 Continue，所有 docker/psql 调用均通过 $LASTEXITCODE 显式检查失败即 Fail。
$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ImgDir = Join-Path $ScriptDir 'images'

function Write-Log { param([string]$Message) Write-Host ("`n[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) }
function Write-Warn2 { param([string]$Message) Write-Warning $Message }
function Fail { param([string]$Message) throw $Message }

# ---------- 定位部署目录 ----------
if ([string]::IsNullOrWhiteSpace($DeployDir)) { $DeployDir = $env:DEPLOY_DIR }
if ([string]::IsNullOrWhiteSpace($DeployDir)) {
    $parent = Split-Path -Parent $ScriptDir
    foreach ($cand in @($parent, (Join-Path $parent 'deploy'), (Get-Location).Path)) {
        if (Test-Path (Join-Path $cand 'compose.yml')) { $DeployDir = $cand; break }
    }
}
if ([string]::IsNullOrWhiteSpace($DeployDir) -or -not (Test-Path (Join-Path $DeployDir 'compose.yml'))) {
    Fail "找不到部署目录（需含 compose.yml）。用法：.\upgrade.ps1 -DeployDir <部署目录>"
}
$DeployDir = (Resolve-Path $DeployDir).Path

# ---------- 预检 ----------
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail "未找到 docker，请安装 Docker Desktop 并切换到 Linux 容器。" }
& docker info 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "Docker 守护进程不可用，请先启动 Docker Desktop。" }
& docker compose version 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "当前 docker 不支持 compose 子命令，请升级 Docker Desktop。" }
if (-not (Test-Path (Join-Path $DeployDir '.env')) -or -not (Test-Path (Join-Path $DeployDir '.env.prod'))) {
    Fail "部署目录缺少 .env / .env.prod，请确认路径正确。"
}
foreach ($t in @('api', 'web', 'worker')) {
    $tar = Join-Path $ImgDir ("fquiz-" + $t + "_latest.tar")
    if (-not (Test-Path $tar) -or (Get-Item $tar).Length -eq 0) { Fail "缺少镜像包：$tar" }
}

Push-Location $DeployDir
try {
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
    $script:PGUSER  = Get-EnvValue 'POSTGRES_USER' 'lp'
    $script:PGDB    = Get-EnvValue 'POSTGRES_DB' 'lp'
    $script:APIPORT = Get-EnvValue 'API_PORT' '8000'
    $script:WEBPORT = Get-EnvValue 'WEB_PORT' '3001'

    # compose 参数：始终保持用户既有 compose.yml 原样，不覆盖凭据/定制项。
    $script:ComposeArgs = @('-f', 'compose.yml')
    if ($EnableLP253 -and (Test-Path (Join-Path $ScriptDir 'compose.lp253.yml'))) {
        $script:ComposeArgs += @('-f', (Join-Path $ScriptDir 'compose.lp253.yml'))
        Write-Log "已叠加 LP-253 并发覆盖文件 compose.lp253.yml"
    }
    function Invoke-Compose {
        param([string[]]$CArgs)
        & docker compose @script:ComposeArgs @CArgs
        if ($LASTEXITCODE -ne 0) { Fail ("docker compose 失败：{0}" -f ($CArgs -join ' ')) }
    }
    function Invoke-PsqlScalar {
        param([string]$Sql)
        $result = & docker compose exec -T db psql -U $script:PGUSER -d $script:PGDB -tAc $Sql 2>$null
        if ($LASTEXITCODE -ne 0) { Fail "psql 查询失败，请确认 db 容器正在运行。" }
        return ($result | Out-String).Trim()
    }

    $stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
    $backupDir = Join-Path $DeployDir ("backup\upgrade_" + $stamp)
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    Write-Log "本次备份目录：$backupDir"

    # ---------- 1) 确认无运行中防雷任务 ----------
    Write-Log "检查运行中的防雷任务 ..."
    $active = Invoke-PsqlScalar "SELECT count(*) FROM fl_analysis_job WHERE status IN ('pending','running','queued','processing','submitted','not_started');"
    if ($active -notmatch '^\d+$') { Fail "无法查询任务状态（返回：$active）。请确认 db 容器正在运行。" }
    if ($active -ne '0' -and -not $Force) {
        Fail "仍有 $active 个执行中/排队中的防雷任务。请等待完成或取消后再升级；确需继续请显式加 -Force。"
    }
    Write-Log "运行中任务数：$active"

    # ---------- 2) 备份 ----------
    Write-Log "备份数据库（pg_dump -Fc）..."
    & docker compose exec -T db sh -c 'mkdir -p /tmp; pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/lp_upgrade_dump.dump'
    if ($LASTEXITCODE -ne 0) { Fail "pg_dump 执行失败。" }
    $dbDump = Join-Path $backupDir ("db_" + $stamp + ".dump")
    & docker compose cp 'db:/tmp/lp_upgrade_dump.dump' $dbDump
    if ($LASTEXITCODE -ne 0) { Fail "数据库备份复制失败。" }
    & docker compose exec -T db rm -f /tmp/lp_upgrade_dump.dump | Out-Null
    if (-not (Test-Path $dbDump) -or (Get-Item $dbDump).Length -eq 0) { Fail "数据库备份为空，中止升级。" }

    Write-Log "备份 data/app、data/minio 与配置 ..."
    # 用容器内 Linux tar 打包 data 目录：Windows 自带 tar.exe(bsdtar) 遇到 ATP 运行时
    # 生成的非常规文件名（如 data/app/wine/ATP/ATP）会报 "Cannot stat: Invalid argument"。
    # 容器通过 Docker Desktop 的文件共享读取同一目录，不受 Windows 路径规则限制。
    $backupImage = $null
    foreach ($candImg in @('fquiz-api:latest', 'fquiz-worker:latest')) {
        & docker image inspect $candImg 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $backupImage = $candImg; break }
    }
    $backupRel = "backup/upgrade_" + $stamp
    foreach ($rel in @('data/app', 'data/minio')) {
        if (Test-Path (Join-Path $DeployDir $rel)) {
            $name = if ($rel -eq 'data/app') { 'data_app' } else { 'data_minio' }
            $outName = $name + '_' + $stamp + '.tar.gz'
            $outHost = Join-Path $backupDir $outName
            if ($null -eq $backupImage) {
                Write-Warn2 "未找到可用于备份的镜像（fquiz-api:latest / fquiz-worker:latest），跳过 $rel 备份（请先手工备份）。"
                continue
            }
            & docker run --rm --entrypoint /bin/sh -v "${DeployDir}:/work" $backupImage -c "tar czf /work/$backupRel/$outName -C /work $rel"
            if ($LASTEXITCODE -ne 0) { Fail "备份 $rel 失败。" }
            if (-not (Test-Path $outHost) -or (Get-Item $outHost).Length -eq 0) { Fail "备份 $rel 输出为空。" }
        }
    }
    $cfgFiles = @('compose.yml', '.env', '.env.prod', 'nginx.conf') | Where-Object { Test-Path (Join-Path $DeployDir $_) }
    if ($cfgFiles.Count -gt 0) {
        $tarCmd = Get-Command tar -ErrorAction SilentlyContinue
        if ($null -ne $tarCmd) {
            & tar -czf (Join-Path $backupDir ('config_' + $stamp + '.tar.gz')) -C $DeployDir @cfgFiles
            if ($LASTEXITCODE -ne 0) { Write-Warn2 "部分配置文件备份失败（不影响数据备份）。" }
        } else {
            foreach ($cf in $cfgFiles) { Copy-Item (Join-Path $DeployDir $cf) $backupDir -Force }
        }
    }

    # ---------- 3) 停应用服务（保留 db/redis/minio/web/proxy，迁移需要 DB 在线）----------
    $allServices = & docker compose @script:ComposeArgs config --services
    if ($LASTEXITCODE -ne 0) { Fail "读取 compose 服务列表失败。" }
    $stopList = @($allServices | Where-Object { $_ -notin @('db', 'redis', 'minio', 'minio-init', 'web', 'proxy') })
    if ($stopList.Count -gt 0) {
        Write-Log ("停止应用服务：" + ($stopList -join ' '))
        Invoke-Compose -CArgs (@('stop') + $stopList)
    }

    # ---------- 4) 导入镜像 ----------
    foreach ($t in @('api', 'web', 'worker')) {
        Write-Log "导入镜像 fquiz-$t:latest ..."
        & docker load -i (Join-Path $ImgDir ("fquiz-" + $t + "_latest.tar"))
        if ($LASTEXITCODE -ne 0) { Fail "镜像 fquiz-$t:latest 导入失败。" }
        & docker image inspect ("fquiz-" + $t + ":latest") 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { Fail "镜像 fquiz-$t:latest 校验失败。" }
    }

    # ---------- 5) 数据库迁移（复用 migrate.ps1，备份已在上面完成）----------
    Write-Log "执行数据库增量迁移 ..."
    & (Join-Path $ScriptDir 'migrate.ps1') -DeployDir $DeployDir -SkipDbBackup
    if (-not $?) { Fail "migrate.ps1 执行失败。" }

    # ---------- 6) 重建服务 ----------
    Write-Log "重建服务：api web wine-worker celery-beat flower ..."
    Invoke-Compose -CArgs @('up', '-d', '--force-recreate', 'api', 'web', 'wine-worker', 'celery-beat', 'flower')

    # ---------- 7) 健康检查（最长约 3 分钟）----------
    Write-Log "健康检查（最长约 3 分钟）..."
    function Test-Url {
        param([string]$Name, [string]$Url)
        for ($i = 0; $i -lt 60; $i++) {
            try {
                $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri $Url -ErrorAction Stop
                if ($resp.StatusCode -eq 200) { Write-Host ("  {0,-16} OK" -f $Name); return }
            } catch { }
            Start-Sleep -Seconds 3
        }
        Fail "$Name 健康检查失败：$Url（请用 'docker compose logs api web' 查看日志）"
    }
    Test-Url "/health"      ("http://127.0.0.1:" + $script:APIPORT + "/health")
    Test-Url "/api/v1/ping" ("http://127.0.0.1:" + $script:APIPORT + "/api/v1/ping")
    Test-Url "登录页"       ("http://127.0.0.1:" + $script:WEBPORT + "/login")

    Invoke-Compose -CArgs @('ps')
    Write-Log "升级完成。升级前备份位于：$backupDir"
    Write-Log "如启用 LP-253 并发后异常，去掉 -EnableLP253 重新执行本脚本即可回到串行模式。"
} finally {
    Pop-Location
}
