# LP 防雷计算系统升级说明（11-22 桌面包 → 当前 dev）

- **目标版本**：dev HEAD `82e01fb`（2026-12-17），相对 `a921721`（2026-11-22）交付全部增量（含上一版 20261216 包之后的 LP-258~261 等改动）。
- **适用对象**：已在另一台机器用 `防雷计算系统发布包`（桌面版，Docker Desktop）部署，当前 `.env` 中应用镜像为 `fquiz-api:latest` / `fquiz-web:latest` / `fquiz-worker:latest` 的用户。也适用于**已升级过 20261216 升级包**的环境（直接执行即可补齐新迁移与镜像）。
- **升级方式**：离线镜像替换 + 增量数据库迁移 + 服务重建。**不清空 `data/`，不重跑 `init.sh` 播种逻辑，不覆盖你的 `.env` / `.env.prod`。**

---

## 一、更新包内容

```
LP-升级包-20261217/
├── README-升级说明.md         本文件
├── upgrade.sh                 一键升级脚本（Git Bash / WSL2）
├── upgrade.ps1                一键升级脚本（Windows PowerShell 原生，功能与 upgrade.sh 相同）
├── migrate.sh                 数据库升级脚本（Git Bash / WSL2）
├── migrate.ps1                数据库升级脚本（Windows PowerShell 原生）
├── compose.lp253.yml          可选：启用 LP-253 并发的 compose 覆盖（默认不使用）
├── images/
│   ├── fquiz-api_latest.tar   当前 dev 构建的 fquiz-api:latest
│   ├── fquiz-web_latest.tar   当前 dev 构建的 fquiz-web:latest
│   └── fquiz-worker_latest.tar 当前 dev 构建的 fquiz-worker:latest
├── migrations/                9 个增量迁移 SQL（按序，已核对幂等性与顺序）
└── CHECKSUMS.sha256           镜像 tar 的 SHA-256 校验值
```

### 关于基础镜像

`pgvector:pg16` / `redis:7-alpine` / `minio` / `minio/mc` / `nginx:1.27-alpine` **无变更**，沿用原包的基础镜像，无需替换、无需重新导入。本包只交付 3 个业务镜像。

### 本次变更要点（相对 11-22 包）

| 部分 | 主要变化 |
| --- | --- |
| web（前端 109+ 文件） | 登录页分栏、ATP 模型/参数页、线路/杆塔、防雷/雷电统计、风电（点位导入、单风机/风电场计算、3D 预览）、系统消息卡片化、任务监控、i18n 补全；采样城市自由输入、风电数据准备/地闪密度界面更新等 |
| api（后端 81+ 文件） | 风电型号映射与导入、FL 任务僵死对账、ATP 发布/生效语义、模型 shield_wire 维度调整、接口/校验、seed 菜单调整；雷电流幅值回填拟合、GB/T 40621 地闪密度口径与自动起点、风险基准 S 默认值 2.5 |
| worker | 共享 api 代码；`Dockerfile.worker` 固化 `TZ=CST-8`；LP-253 引擎并发限流/竞态修复；LP-261 资产目录/模板读取瞬态错误重试、并发收敛、跳过未变更引擎文件落盘 |

---

## 二、升级前必读（Windows / Docker Desktop）

1. **在 Git Bash 或 WSL2 里执行**，不要双击 `.sh`，也不要用 Windows 原生 CMD/PowerShell 直接跑。`compose` 命令、文件权限、路径分隔符都按 Linux 语义处理。
2. **把本包放在 WSL2 的 Linux 文件系统内**（例如 `~/lp-upgrade/`），不要放在 `/mnt/c/...` 或 Windows 桌面路径下。否则 `data/app` 的 IO 会非常慢，`tar` / `docker load` 也可能因权限和换行符出问题。
3. Docker Desktop 需切到 **Linux 容器**模式，并处于运行状态。
4. 脚本**不会修改** `.env` / `.env.prod` / `compose.yml` / `nginx.conf` 中的任何凭据和既有定制项（如 `APP_LANGUAGE=en`、`API_WORKERS=1`、菜单精简口径）。新变量只会提示，不会自动写入。
5. 升级过程会**自动备份**（数据库 `pg_dump -Fc`、`data/app`、`data/minio`、配置文件）到部署目录下的 `backup/` 子目录。请确认磁盘剩余空间足够（至少为当前 `data/` 体积的 2 倍）。
6. 升级前请确认**没有正在执行/排队的防雷计算任务**；脚本会主动检查，发现则中止（确需继续须显式 `FORCE=1`）。
7. **已升级过 20261216 包的机器**可以继续执行本包：脚本幂等，已应用的迁移会自动跳过，仅补齐新迁移与镜像。

---

## 三、操作步骤

下面假设：

- 部署目录记为 `DEPLOY_DIR`（即包含 `compose.yml`、`.env`、`.env.prod`、`data/` 的目录）。
- 更新包解压目录记为 `PKG_DIR`（例如 `~/lp-upgrade/LP-升级包-20261217`）。

### 第 0 步：解压与校验

```bash
# 在 Git Bash / WSL2 中
cd ~
unzip LP-升级包-20261217.zip
cd LP-升级包-20261217

# 校验镜像包完整性（可选但建议）
sha256sum -c CHECKSUMS.sha256
```

### 第 1 步：确认当前部署正常

```bash
cd "$DEPLOY_DIR"
docker compose ps                       # 所有服务应处于 Up 状态
curl -fsS http://127.0.0.1:8000/health  # 期望 {"status":"ok",...}
curl -fsS http://127.0.0.1:8000/api/v1/ping  # 期望 {"message":"pong"}
curl -fsSI http://127.0.0.1:3001/login       # 期望 200
```

### 第 2 步：选择并发模式（默认保持串行，最安全）

桌面包当前 compose 是定制版：**唯一 `wine-worker` 消费全部队列、`--concurrency=1`**，用串行换取 ATP 引擎共享目录的安全。**默认升级保持该模式，无需任何改动。**

如需启用 LP-253 并发（引擎私有目录 + 全局闸门），在 `.env` 末尾**手动追加**两行：

```ini
WINE_WORKER_CONCURRENCY=3
ATP_ENGINE_MAX_CONCURRENCY=3
```

并在第 3 步执行时带上 `ENABLE_LP253=1`（脚本会叠加本包的 `compose.lp253.yml`：把并发由 1 改为 3、`TZ` 改为 `CST-8`、新增引擎全局闸门）。

> 两种取舍：
> - **保持串行（推荐）**：无需改任何变量；升级脚本用原 compose，安全稳定。
> - **启用 LP-253 并发**：需同时具备新 worker 镜像（本包已提供）、上述两个 `.env` 变量、`ENABLE_LP253=1`。如遇算力抢占或任务异常，去掉该参数重跑脚本即可回到串行。

### 第 3 步：执行一键升级

```bash
cd "$PKG_DIR"

# 默认：保持串行
DEPLOY_DIR="$DEPLOY_DIR" ./upgrade.sh

# 或：启用 LP-253 并发
DEPLOY_DIR="$DEPLOY_DIR" ENABLE_LP253=1 ./upgrade.sh
```

脚本会依次完成：

1. 预检 docker / compose / 镜像包 / 部署目录；
2. 检查 `fl_analysis_job` 中无 `pending/running/queued/processing/submitted/not_started` 任务；
3. 备份数据库（`-Fc`）、`data/app`、`data/minio`、配置到 `backup/upgrade_时间戳/`；
4. 停止 `api` / 各 worker / `celery-beat` / `flower`（保留 `db/redis/minio/web/proxy`，迁移需要 DB 在线）；
5. `docker load` 三个镜像 tar，校验 `fquiz-*:latest` 已就位；
6. 调用 `migrate.sh` 按序执行 9 个迁移（复用上一步备份，不重复 dump）；
7. `docker compose up -d --force-recreate api web wine-worker celery-beat flower`；
8. 健康检查：`/health`、`/api/v1/ping`、登录页（最长约 3 分钟），最后打印 `docker compose ps`。

**失败即停**：任一步失败会打印 `[ERROR]` 并退出，请先看日志与备份，不要盲目重跑。脚本幂等，修正后可重复执行。

### 第 3 步（Windows 原生 PowerShell 方式，可选）

如果不想装 Git Bash/WSL2，可直接在 PowerShell 中运行包内的 `upgrade.ps1`（逻辑与 `upgrade.sh` 完全一致，数据库迁移同样会自动执行）：

```powershell
# 若提示脚本被禁止运行，先在当前进程放开（仅对本次窗口有效）
Set-ExecutionPolicy -Scope Process Bypass

cd "$PKG_DIR"
# 默认：保持串行
.\upgrade.ps1 -DeployDir "$DEPLOY_DIR"

# 启用 LP-253 并发 / 跳过运行中任务检查
.\upgrade.ps1 -DeployDir "$DEPLOY_DIR" -EnableLP253
.\upgrade.ps1 -DeployDir "$DEPLOY_DIR" -Force

# 只升级数据库
.\migrate.ps1 -DeployDir "$DEPLOY_DIR"
```

PowerShell 版使用容器内 Linux `tar` 备份 `data/app` / `data/minio`（Windows 自带 `tar.exe` 遇到 ATP 运行时生成的 `data/app/wine/ATP/ATP` 等非常规路径会报 `Cannot stat: Invalid argument`），数据库备份通过容器临时文件 + `docker compose cp` 导出，避免 PowerShell 管道破坏 `pg_dump` 二进制流；迁移 SQL 以 UTF-8 无 BOM 写入容器后由 `psql -f` 执行，中文内容不会乱码。两个 `.ps1` 均保存为 UTF-8 with BOM，避免 Windows PowerShell 5.1 解析中文出错。

### 第 4 步：验证

```bash
cd "$DEPLOY_DIR"
docker compose ps
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/api/v1/ping
curl -fsSI http://127.0.0.1:3001/login
```

浏览器打开 `http://127.0.0.1:3001/login`，能登录且业务数据（线路、杆塔、任务、ATP 模型）都在，即升级成功。

### 只升级数据库（可选）

如果只想跑迁移（例如镜像已单独替换）：

```bash
cd "$PKG_DIR"
./migrate.sh "$DEPLOY_DIR"
```

`migrate.sh` 会先自动 `pg_dump -Fc` 备份到 `backup/migrate_时间戳/`，再按序执行迁移；可重复执行。

---

## 四、数据库迁移清单与顺序（已核对）

`migrate.sh` 按以下顺序执行，均带幂等处理：

| 顺序 | 文件 | 说明 | 幂等性 |
| --- | --- | --- | --- |
| 1 | `048_add_wind_model_mapping.sql` | 风机型号/叶片映射表 | `CREATE TABLE/INDEX IF NOT EXISTS` |
| 2 | `049_wind_density_reuse_prep_batch.sql` | 菜单顺序 + 密度批次复用字段 | `UPDATE` 按 code、`ADD COLUMN/INDEX IF NOT EXISTS` |
| 3 | `050_rename_zv_impedance_param_names.sql` | 波阻抗参数改名 | 仅命中旧名才更新 |
| 4 | `051_rename_wind_data_prep_menu.sql` | 「风电场数据准备」→「数据导入」 | 仅命中旧名才更新 |
| 5 | `052_remove_atp_model_test_and_test_lines.sql` | 下线 ATP 模型测试（删 3 表 + 菜单） | `DROP ... IF EXISTS` / `DELETE`；**破坏性，务必先备份** |
| 6 | `20261210_lp226_publish_active_semantics.sql` | 发布/生效语义订正 + 唯一索引 | 脚本内备份表改为 `IF NOT EXISTS`；`UPDATE` 幂等 |
| 7 | `20261214_lp246_publish_active_consistency.sql` | 生效分裂态订正 + DB 断言 | 同上；约束加存在性判断 |
| 8 | `053_remove_shield_wire_dimension.sql` | 删除 shield_wire 维度（数据合并 + 删列 + 重建视图/索引） | 自带「已删则跳过」守卫；脚本会按列存在性自动跳过重跑 |
| 9 | `add_wind_density_gb2021.sql` | 地闪密度批次新增 GB/T 40621 口径字段与观测年数 | `ADD COLUMN IF NOT EXISTS` |

**为什么 053 排在 226/246 之后**：它会重编版本号，放在 226/246 之后可避免破坏 226 依赖 `version='v3'` 的匹配；此时唯一索引与断言也已就位，053 合并模型时会维护「每模型至多一个生效版本」。`add_wind_density_gb2021.sql` 仅改 `wind_lightning_density_batch` 表，与其它迁移无依赖，放最后。

迁移后脚本会打印三项校验，**期望全为 0**：

- `shield_wire_cols_left`（shield_wire 列残留）
- `multi_active_rows`（同模型多生效版本）
- `split_active_rows`（生效但未发布的分裂态）

> `seed_atp_dimensions.sql` 已废弃，**不要执行**；`048_add_wind_model_mapping_rollback.sql` 是回滚脚本，正常升级不执行。
> `053` 是破坏性变更：执行前请确认已备份，且**不要**在旧后端仍运行时单独执行（旧代码会回写 shield_wire 列）。一键脚本会先停旧服务再迁移，满足该约束。

---

## 五、回滚指引

升级脚本每次都会生成完整备份。回滚分两步：

### 1) 数据与代码一起回滚（推荐）

```bash
cd "$DEPLOY_DIR"
# 用升级前备份的镜像 tar 恢复旧镜像（原发布包 02_离线镜像包/images/）
docker load -i /path/to/旧发布包/images/fquiz-api_latest.tar
docker load -i /path/to/旧发布包/images/fquiz-web_latest.tar
docker load -i /path/to/旧发布包/images/fquiz-worker_latest.tar

# 恢复数据库（自定义格式备份，先停 api/worker）
docker compose stop api wine-worker celery-beat flower
cat backup/upgrade_时间戳/db_时间戳.dump | docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists'

# 恢复 data/app、data/minio（按需）
tar xzf backup/upgrade_时间戳/data_app_时间戳.tar.gz -C .
tar xzf backup/upgrade_时间戳/data_minio_时间戳.tar.gz -C .
tar xzf backup/upgrade_时间戳/config_时间戳.tar.gz -C .   # 仅在需要恢复配置时

docker compose up -d --force-recreate api web wine-worker celery-beat flower
```

> `pg_restore --clean --if-exists` 会先删后建对象；执行前确认没有其他写入。若只回滚部分表，可用 `pg_restore -t <表名>` 逐表恢复。

### 2) 只回退并发模式

去掉 `ENABLE_LP253=1` 重跑 `upgrade.sh`，并删除 `.env` 中新增的 `WINE_WORKER_CONCURRENCY` / `ATP_ENGINE_MAX_CONCURRENCY` 两行（或保持原值），即可回到串行。

---

## 六、Windows 常见问题

- **端口冲突**（如 8000/3001/5413 被占用）：修改 `$DEPLOY_DIR/.env` 中对应端口，然后
  `docker compose -f compose.yml up -d --force-recreate proxy api web`，并用新端口重新验证。
- **`data/app` 很慢**：把整个部署目录移到 WSL2 内部目录（`~/...`），不要留在 `/mnt/c`。
- **脚本无执行权限**：`chmod +x upgrade.sh migrate.sh`；或直接 `bash upgrade.sh ...`。
- **`docker: command not found`**：确认在 Git Bash/WSL2 中，且 Docker Desktop 已启动并集成 WSL2。
- **健康检查超时**：先看 `docker compose logs --tail=200 api web`，核对端口与 `.env` 是否一致。

---

## 七、校验值与技术支持

- `CHECKSUMS.sha256` 给出三个镜像 tar 的 SHA-256，传输后请用 `sha256sum -c` 校验。
- 升级日志会打印备份目录与每一步结果，反馈问题时请附上 `[ERROR]` 行附近的日志。
