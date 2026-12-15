from functools import lru_cache
import logging
from pathlib import Path
import re
from typing import Any, Literal
from urllib.parse import quote_plus

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)

VALID_LANGS: tuple[str, ...] = ("zh", "en")
DEFAULT_APP_LANGUAGE = "zh"

# 常见语言写法 → 规范值（LP-34：APP_LANGUAGE 与 X-Lang 共用同一套别名）。
_LANG_ALIASES: dict[str, str] = {
    "zh-cn": "zh",
    "zh_cn": "zh",
    "zh-hans": "zh",
    "cn": "zh",
    "chinese": "zh",
    "en-us": "en",
    "en_us": "en",
    "en-gb": "en",
    "english": "en",
}


def normalize_lang(value: Any) -> str | None:
    """把任意输入规整成 ``zh`` / ``en``；无法识别返回 None。"""
    if not isinstance(value, str):
        return None
    normalized = value.strip().lower()
    if normalized in VALID_LANGS:
        return normalized
    return _LANG_ALIASES.get(normalized)


class Settings(BaseSettings):
    api_name: str = "fquiz-api"
    api_version: str = "0.1.0"
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    api_cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    api_cors_origin_regex: str | None = None
    # 系统语言（LP-34）：决定后端产物（任务日志 / WS 阶段文案 / Word 报告）与
    # 前端首次访问的默认界面语言。进程启动时读取一次，改配置需重启 api 与 worker。
    app_language: Literal["zh", "en"] = DEFAULT_APP_LANGUAGE

    database_url: str | None = None
    db_dialect: Literal["postgresql", "mysql"] = "postgresql"
    db_host: str = "127.0.0.1"
    db_port: int = 5434
    db_name: str = "postgres"
    db_schema: str = "public"
    db_username: str = "fquiz"
    db_password: str = "fquiz"
    user_username_column: Literal["username", "user_name"] = "username"
    user_password_column: Literal["password", "password_hash"] = "password_hash"
    user_status_column: Literal["status", "state"] = "status"
    file_vfs_root: str = "./data/vfs"
    # 栅格（DEM/IMG）本地缓存目录：高程文件动辄 GB 级，预检与回填都需要反复打开，
    # 缓存一份到本地磁盘可避免每次从对象存储全量下载（线上 1.27GB DEM 单次下载约 140s）。
    raster_cache_dir: str = "./data/raster_cache"
    raster_cache_enabled: bool = True
    # 栅格缓存目录总大小上限（GB）：定时清理在按 mtime 过期删除之外，还会超过该上限时
    # 从最旧缓存开始做 LRU 淘汰，避免高频访问导致缓存无限增长。0=不做容量淘汰。
    raster_cache_max_size_gb: float = 5.0
    # 文件上传大小上限（MB），供统一上传校验 validate_upload 使用（模块级可覆盖）
    upload_max_file_size_mb: int = 50
    # 两段式上传的临时区目录（本机磁盘）。留空则用 <file_vfs_root 同级>/tmp/uploads。
    # 2026-11-07：从对象存储临时区改到本地盘——OSS 账号 line-protection 报 UserDisable
    # （PutObject/DeleteObject 全被拒），导致所有 upload-temp 上传必然失败；
    # 落本地盘还能让 GB 级 DEM 边收边写，不占内存。
    upload_temp_dir: str = ""
    # 业务对象存储（minio_storage 模块）后端选择：
    # - "local"（默认）：本机磁盘目录，根目录由 object_storage_root 决定。
    #   2026-11-08：OSS 账号 line-protection 除 GET 外全被 UserDisable 拒
    #   （Put/Delete/List/分片均不可用），业务对象存储整体切到数据盘本地目录。
    # - "s3"：S3 兼容对象存储（如阿里云 OSS），走 MINIO_* 配置；保留作为回滚开关。
    object_storage_backend: Literal["local", "s3"] = "local"
    # 本地对象存储根目录。留空则用 <file_vfs_root 同级>/objects。
    object_storage_root: str = ""
    # ⚠️ 以下 MINIO_* 是历史遗留：曾用于阿里云 OSS（line-protection bucket），
    # 账号被 UserDisable 后仅作 files 模块 files.s3.default 的种子配置保留。
    # 业务对象存储（minio_storage 模块）请改用下面的 OBJECT_STORE_*，别再动这组。
    minio_enabled: bool = True
    minio_endpoint: str = "http://minio:9000"
    minio_access_key: str = "minioadmin"
    minio_secret_key: str = "minioadmin"
    minio_bucket: str = "fquiz-files"
    minio_region: str = "us-east-1"

    # 业务对象存储 S3 后端（minio_storage 模块：雷电图、任务日志、故障分析归档、
    # MATLAB 引擎包）。2026-11-11：从本地磁盘（object_storage_backend=local）切到
    # 33.2 本机 MinIO 容器 lp-minio（bucket lp-files）。留空则回退上面的 MINIO_*。
    object_store_enabled: bool = True
    object_store_endpoint: str = ""
    object_store_access_key: str = ""
    object_store_secret_key: str = ""
    object_store_bucket: str = ""
    object_store_region: str = "us-east-1"
    # MinIO 用 path 风格（virtual 需 DNS 通配）；阿里云 OSS 必须 virtual。
    object_store_addressing_style: Literal["path", "virtual"] = "path"

    jwt_secret_key: str = "change-this-in-production"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 480
    refresh_token_expire_days: int = 30

    # 系统参数加密密钥（AES-256-GCM，LP-310）。生产环境必须配置独立强密钥；
    # 仅在未配置时回退到内置占位值用于本地开发，切勿在生产使用默认值。
    system_param_encryption_key: str = "change-this-in-production-system-param-encryption-key"

    refresh_cookie_name: str = "refresh_token"
    refresh_cookie_secure: bool = False
    refresh_cookie_samesite: Literal["lax", "strict", "none"] = "lax"

    celery_broker_url: str | None = None
    celery_result_backend: str | None = None
    celery_timezone: str = "Asia/Shanghai"
    scheduler_expire_interval_seconds: int = 60
    flower_api_base_url: str = "http://flower:5555"
    flower_api_timeout_seconds: int = 10
    flower_basic_auth: str = ""
    worker_registry_ttl_seconds: int = 90

    # --- 任务实时执行日志（SSE 流式） ---
    task_log_flush_interval_seconds: float = 3.0      # worker 增量 flush 周期
    task_log_redis_db: int = 0                        # 复用 broker 库(0)
    task_log_redis_ttl_seconds: int = 86400           # Redis Stream 数据 TTL（1 天）
    task_log_max_buffer_lines: int = 100_000          # 单任务内存缓冲上限（超限丢最旧行并计数）
    task_log_redis_key_prefix: str = "task_log"       # key 前缀（task_log:{task_id}）
    task_log_sse_heartbeat_seconds: int = 15          # SSE 心跳间隔（配置项，XREAD BLOCK 用之）
    task_log_capture_level: str = "INFO"              # 日志捕获最低级别（root handler setLevel，默认 INFO 及以上）
    task_log_noisy_logger_prefixes: str = (           # 噪音 logger 前缀（逗号分隔），其级别被提升到 WARNING 不入任务日志
        "botocore,urllib3,s3transfer,boto3,celery.worker.strategy"
    )
    # 任务日志 MinIO 保留天数（默认 30 天，0=永久保留，不清理）
    task_log_retain_days: int = 30
    # 闪电导入临时文件保留小时数（默认 24 小时，0=永久保留，不清理）
    lightning_temp_file_ttl_hours: int = 24
    # 审计日志保留天数（默认 90 天，0=永久保留，不清理）
    audit_log_retain_days: int = 90

    wine_binary_path: str = "wine"
    wine_allowed_root: str = "./data/wine"
    wine_default_timeout_seconds: int = 300
    wine_max_timeout_seconds: int = 1800

    # LP-35 风电场计算：exe 作为受管静态引擎放在 wine_allowed_root 下，
    # 与 wine_binary_path 共用进程配置。超时三层互不替代（详见 issue LP-35 §4.2）：
    # exe 软 6h / 硬 12h，Celery 软 7h / 硬 13h，Redis visibility_timeout 24h。
    wind_farm_calc_executable: str = "wind_farm/FengLiFangLei-10.exe"
    wind_farm_calc_queue: str = "wind_farm_calc"
    wind_farm_calc_exe_soft_timeout_seconds: int = 6 * 3600
    wind_farm_calc_exe_hard_timeout_seconds: int = 12 * 3600
    wind_farm_calc_celery_soft_time_limit: int = 7 * 3600
    wind_farm_calc_celery_time_limit: int = 13 * 3600

    # LP-36 单风机计算：独立 MATLAB Runtime 编译产物（main_angle），部署在 matlab-wind
    # worker 的 /app/matlab-wind，禁止复用故障判别 worker（Runtime 版本不同）。
    # 超时与风电场计算同款：exe 软 6h / 硬 12h，Celery 软 7h / 硬 13h。
    wind_turbine_calc_compiled_dir: str = "/app/matlab-wind"
    wind_turbine_calc_exe: str = "main_angle"
    wind_turbine_calc_launch_script: str = "run_main_angle.sh"
    wind_turbine_calc_queue: str = "matlab-wind"
    wind_turbine_calc_runtime_version: str = ""
    wind_turbine_calc_work_root: str = "./data/wind-turbine-calc"
    # 单风机角度并行分片数：把 angle_list 拆成 N 份起 N 个引擎进程并行计算后合并 CSV。
    # 1=原单进程行为（默认，向后兼容/可回退）；>1 时实际分片数 = min(该值, 角度数)。
    # 引擎每个角度计算互相独立、只读 ./params.json 只写 ./results/，故可按子目录并行。
    wind_turbine_calc_shard_count: int = 1
    wind_turbine_calc_exe_soft_timeout_seconds: int = 6 * 3600
    wind_turbine_calc_exe_hard_timeout_seconds: int = 12 * 3600
    wind_turbine_calc_celery_soft_time_limit: int = 7 * 3600
    wind_turbine_calc_celery_time_limit: int = 13 * 3600

    atp_engine_mode: Literal["wine", "native"] = "wine"
    # EGM 绕击跳闸率引擎：native=原生 numpy 直译（rjtzl_egm*.exe 的 C 源码），
    # wine=沿用 rjtzl_egm*.exe。native 只覆盖已用黄金样本对拍验证的（电压,塔型程序）组合，
    # 未覆盖组合会明确抛错（不会静默降级）。
    egm_engine_mode: Literal["native", "wine"] = "native"
    atp_engine_executable: str = "ATP/mytpbig.exe"
    atp_storage_root: str = "./data/wine/atp-models"
    atp_engine_workdir: str = "runs"
    atp_engine_default_timeout_seconds: int = 1800
    atp_engine_max_timeout_seconds: int = 3600
    # 外部引擎（tpbig / LCC / rjtzl_egm*.exe）单次调用的进度心跳间隔（秒）。
    # 这些调用单次可达数分钟且 capture_output 期间无输出，心跳日志让前端能看出"仍在计算"。
    atp_run_heartbeat_seconds: float = 20.0
    atp_legacy_root: str = "./data/wine/ATP"
    atp_tpbig_executable: str = "ATP/mytpbig.exe"
    atp_rjtzl_executable: str = "ATP/rjtzl.exe"
    atp_template_root: str = "./data/wine/ATP/templates"
    atp_run_root: str = "./data/wine/atp-runs"
    atp_egm_subdir: str = "EGM"

    # 防雷分析僵尸任务回收阈值（秒）：任务处于 pending/queued/running/blocked
    # 且超过该时长未更新（update_date），由 beat 对账任务自动写成 failed。
    # 默认 24h，大于实测最长防雷任务（159 塔约 10.2h）与 Redis visibility_timeout，
    # 不会误伤仍在正常执行的任务；0/负数表示禁用按龄回收（仅按 Celery 终态回收）。
    fl_analysis_stall_timeout_seconds: int = 24 * 3600

    initial_admin_email: str | None = None
    initial_admin_user_id: str = "admin"
    initial_admin_username: str = "管理员"
    initial_admin_password: str | None = None

    # --- 判别系统集成（LP-316） ---
    # 未随故障记录上传台账 CSV 时，可选提供一份默认线路台账（CSV）路径供判别使用。
    fault_diag_ledger_csv: str = ""
    # 可选：MATLAB 行波增强编译产物目录。判别系统产物为 Windows mcc 编译的
    # waveform_engine_v2.exe（R2026a，含模型 CTF），由 fquiz-matlab-worker 镜像经 Wine
    # 调用（镜像内装有 Windows MATLAB Runtime）。为空/目录不存在时自动降级到 Python 特征规则。
    fault_diag_matlab_compiled_dir: str = ""

    debug_mode: bool = True

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    @field_validator("app_language", mode="before")
    @classmethod
    def normalize_app_language(cls, value: Any) -> str:
        """别名归一化（zh-CN/cn → zh，en-US/english → en）；非法值回落 zh 并告警。

        不抛异常：语言配置写错不应阻断服务启动。
        """
        normalized = normalize_lang(value)
        if normalized is None:
            logger.warning(
                "invalid APP_LANGUAGE=%r; falling back to %s",
                value,
                DEFAULT_APP_LANGUAGE,
            )
            return DEFAULT_APP_LANGUAGE
        return normalized

    @field_validator(
        "access_token_expire_minutes",
        "refresh_token_expire_days",
        "db_port",
        "scheduler_expire_interval_seconds",
        "flower_api_timeout_seconds",
        "worker_registry_ttl_seconds",
        "wine_default_timeout_seconds",
        "wine_max_timeout_seconds",
        "wind_farm_calc_exe_soft_timeout_seconds",
        "wind_farm_calc_exe_hard_timeout_seconds",
        "wind_farm_calc_celery_soft_time_limit",
        "wind_farm_calc_celery_time_limit",
        "wind_turbine_calc_shard_count",
        "wind_turbine_calc_exe_soft_timeout_seconds",
        "wind_turbine_calc_exe_hard_timeout_seconds",
        "wind_turbine_calc_celery_soft_time_limit",
        "wind_turbine_calc_celery_time_limit",
        "atp_engine_default_timeout_seconds",
        "atp_engine_max_timeout_seconds",
        "task_log_redis_ttl_seconds",
        "task_log_max_buffer_lines",
        "upload_max_file_size_mb",
        "task_log_sse_heartbeat_seconds",
    )
    @classmethod
    def validate_positive_numbers(cls, value: int) -> int:
        if value <= 0:
            msg = "Value must be greater than 0"
            raise ValueError(msg)
        return value

    @field_validator("task_log_retain_days", "audit_log_retain_days", "lightning_temp_file_ttl_hours")
    @classmethod
    def validate_retain_days(cls, value: int) -> int:
        # 0=永久保留（不清理），负数为非法配置
        if value < 0:
            msg = "Value must be greater than or equal to 0 (0=keep forever)"
            raise ValueError(msg)
        return value

    @property
    def cors_origins(self) -> list[str]:
        origins: list[str] = []
        for origin in self.api_cors_origins.split(","):
            normalized = origin.strip()
            if not normalized:
                continue
            if normalized == "*" or "*" in normalized:
                continue
            origins.append(normalized)
        return origins

    @property
    def cors_origin_regex(self) -> str | None:
        regex_parts: list[str] = []
        for origin in self.api_cors_origins.split(","):
            normalized = origin.strip()
            if not normalized:
                continue
            if normalized == "*":
                regex_parts.append(".*")
                continue
            if "*" in normalized:
                wildcard_regex = re.escape(normalized).replace(r"\*", ".*")
                regex_parts.append(f"^{wildcard_regex}$")

        if self.api_cors_origin_regex:
            normalized = self.api_cors_origin_regex.strip()
            if normalized:
                regex_parts.append(normalized)

        if not regex_parts:
            return None
        return "|".join(f"(?:{part})" for part in regex_parts)

    @property
    def resolved_database_url(self) -> str:
        explicit_database_url = (self.database_url or "").strip()
        if explicit_database_url:
            return explicit_database_url

        username = quote_plus(self.db_username.strip())
        password = quote_plus(self.db_password.strip())
        host = self.db_host.strip()
        database = self.db_name.strip()
        if self.db_dialect == "mysql":
            return f"mysql+pymysql://{username}:{password}@{host}:{self.db_port}/{database}?charset=utf8mb4"
        return f"postgresql+psycopg://{username}:{password}@{host}:{self.db_port}/{database}"

    @property
    def resolved_db_schema(self) -> str | None:
        schema = self.db_schema.strip()
        if not schema:
            return None
        return schema

    @property
    def resolved_celery_broker_url(self) -> str:
        return (self.celery_broker_url or "redis://redis:6379/0").strip()

    @property
    def resolved_celery_result_backend(self) -> str:
        return (self.celery_result_backend or "redis://redis:6379/1").strip()

    @property
    def resolved_object_storage_root(self) -> str:
        """本地对象存储根目录：显式配置优先，否则落在 file_vfs_root 同级 objects 目录。"""
        root = (self.object_storage_root or "").strip()
        if root:
            return root
        return str(Path(self.file_vfs_root).expanduser().resolve().parent / "objects")

    @property
    def resolved_flower_api_base_url(self) -> str:
        value = (self.flower_api_base_url or "").strip().rstrip("/")
        if not value:
            return "http://flower:5555"
        return value

    @property
    def resolved_flower_basic_auth(self) -> str:
        return (self.flower_basic_auth or "").strip()


@lru_cache
def get_settings() -> Settings:
    return Settings()
