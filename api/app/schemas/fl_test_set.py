"""防雷测试集（fl test set）schemas。

集合级分类（category）决定用例形态：
- fl_calc  防雷计算用例：calc_kind(normal/tongtiao) + 表单快照 params_json
           （tower = 编辑杆塔表单字段，execution_options_json = 防雷计算表单字段）
           + 评估标准(expected_json.metrics)；line_id/tower_id 不再由前端提交，
           由后端按快照托管计算载体
- retrofit 防雷改造用例：mode(jianxian/feijianxian) + 前置任务(source_job_id)
           + 参考评估方案(expected_json.plan)
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

FlTestSetCategory = Literal["fl_calc", "retrofit"]
FlTestCalcKind = Literal["normal", "tongtiao"]
FlTestRetrofitMode = Literal["jianxian", "feijianxian"]
FlTestSetStatus = Literal["enabled", "disabled"]
FlTestRunStatus = Literal["pending", "running", "success", "partial", "failed", "cancelled"]
FlTestRunCaseStatus = Literal["pending", "running", "success", "failed", "skipped", "cancelled"]
FlTestVerdict = Literal["auto_pass", "auto_fail", "pending_manual", "manual_pass", "manual_fail"]


# ─────────────────────────── 测试集 ───────────────────────────


class FlTestSetSummary(BaseModel):
    id: str
    category: FlTestSetCategory = "fl_calc"
    name: str
    description: str = ""
    status: FlTestSetStatus = "enabled"
    tags_json: list[str] = Field(default_factory=list)
    case_count: int = 0
    enabled_case_count: int = 0
    last_run: dict[str, Any] | None = None
    create_date: datetime
    create_user: str | None = None
    update_date: datetime
    update_user: str | None = None


class FlTestSetListResponse(BaseModel):
    items: list[FlTestSetSummary]
    total: int


class FlTestSetCreateRequest(BaseModel):
    category: FlTestSetCategory = "fl_calc"
    name: str = Field(min_length=1, max_length=255)
    description: str = Field(default="", max_length=8000)
    status: FlTestSetStatus = "enabled"
    tags_json: list[str] = Field(default_factory=list)


class FlTestSetUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=8000)
    status: FlTestSetStatus | None = None
    tags_json: list[str] | None = None


# ─────────────────────────── 测试用例 ───────────────────────────


class FlTestCaseSummary(BaseModel):
    id: str
    set_id: str
    name: str = ""
    description: str = ""
    # fl_calc：计算方式 + 系统托管计算载体（FLTC- 线路 + 1 基杆塔）
    calc_kind: FlTestCalcKind | None = None
    line_id: str | None = None
    line_code: str | None = None
    line_name: str | None = None
    tower_id: str | None = None
    tower_no: str | None = None
    params_json: dict[str, Any] = Field(default_factory=dict)
    # retrofit：改造口径 + 前置任务
    mode: FlTestRetrofitMode | None = None
    non_construction: bool = False
    source_job_id: str | None = None
    source_job_name: str | None = None
    source_job_status: str | None = None
    selected_tower_ids: list[str] = Field(default_factory=list)
    # 共用
    expected_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True
    sort_order: int = 0
    create_date: datetime
    update_date: datetime


class FlTestCaseListResponse(BaseModel):
    items: list[FlTestCaseSummary]
    total: int


class FlTestCaseCreateRequest(BaseModel):
    name: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=8000)
    # fl_calc：LP-268 起不再接受 line_id/tower_id（计算载体由表单快照托管）
    calc_kind: FlTestCalcKind | None = None
    params_json: dict[str, Any] = Field(default_factory=dict)
    # retrofit
    mode: FlTestRetrofitMode | None = None
    source_job_id: str | None = Field(default=None, max_length=32)
    selected_tower_ids: list[str] = Field(default_factory=list)
    # 共用
    expected_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


class FlTestCaseUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=255)
    description: str | None = Field(default=None, max_length=8000)
    calc_kind: FlTestCalcKind | None = None
    params_json: dict[str, Any] | None = None
    mode: FlTestRetrofitMode | None = None
    source_job_id: str | None = Field(default=None, max_length=32)
    selected_tower_ids: list[str] | None = None
    expected_json: dict[str, Any] | None = None
    enabled: bool | None = None


# ─────────────────────────── 执行（run） ───────────────────────────


class FlTestRunCreateRequest(BaseModel):
    """批量发起：case_ids 缺省 = 全部 enabled 用例。"""

    case_ids: list[str] | None = None


FlTestBatchRunItemStatus = Literal["success", "skipped", "failed"]


class FlTestBatchRunSetItem(BaseModel):
    """跨测试集批量执行：单个测试集的选择（case_ids 缺省 = 全部 enabled 用例）。"""

    set_id: str = Field(min_length=1)
    case_ids: list[str] | None = None


class FlTestBatchRunCreateRequest(BaseModel):
    """跨测试集批量执行请求：一次提交多个测试集，逐个生成独立 run。"""

    sets: list[FlTestBatchRunSetItem] = Field(default_factory=list)


class FlTestRunCaseSummary(BaseModel):
    id: str
    run_id: str
    case_id: str
    case_name: str = ""
    job_id: str | None = None
    job_name: str | None = None
    job_type: str | None = None
    job_status: str | None = None
    status: FlTestRunCaseStatus = "pending"
    verdict: FlTestVerdict | None = None
    eval_json: dict[str, Any] = Field(default_factory=dict)
    error_message: str | None = None
    create_date: datetime
    update_date: datetime


class FlTestRunSummary(BaseModel):
    id: str
    set_id: str
    status: FlTestRunStatus = "running"
    total_cases: int = 0
    finished_cases: int = 0
    passed_cases: int = 0
    failed_cases: int = 0
    pending_manual_cases: int = 0
    started_at: datetime | None = None
    finished_at: datetime | None = None
    duration_ms: int | None = None
    error_message: str | None = None
    result_summary_json: dict[str, Any] = Field(default_factory=dict)
    create_date: datetime
    create_user: str | None = None
    cases: list[FlTestRunCaseSummary] = Field(default_factory=list)


class FlTestRunListResponse(BaseModel):
    items: list[FlTestRunSummary]
    total: int


class FlTestBatchRunItem(BaseModel):
    """单个测试集的批量执行结果：成功返回 run 摘要，跳过/失败给出原因。"""

    set_id: str
    set_name: str = ""
    status: FlTestBatchRunItemStatus
    run_id: str | None = None
    error_message: str | None = None
    run: FlTestRunSummary | None = None


class FlTestBatchRunResponse(BaseModel):
    items: list[FlTestBatchRunItem] = Field(default_factory=list)
    total: int = 0
    succeeded: int = 0
    skipped: int = 0
    failed: int = 0


class FlTestVerdictRequest(BaseModel):
    """人工改判：仅接受 manual_pass / manual_fail。"""

    verdict: Literal["manual_pass", "manual_fail"]
    comment: str | None = Field(default=None, max_length=2000)


# ─────────────────────────── 测试报告（HTML / 在线查看） ───────────────────────────


class FlTestReportOverview(BaseModel):
    """一次执行的概览统计。"""

    total: int = 0
    passed: int = 0
    failed: int = 0
    pending_manual: int = 0
    pass_rate: float = 0.0  # 0-100，保留 1 位小数


class FlTestReportMeta(BaseModel):
    """报告元信息：测试集 / 电压塔型 / 执行方式 / 场景 / 耗时。"""

    set_id: str
    set_name: str = ""
    category: str = "fl_calc"
    calc_kind: str | None = None
    voltage_kv: int | None = None
    tower_type: str | None = None
    scenarios: list[str] = Field(default_factory=list)
    started_at: datetime | None = None
    finished_at: datetime | None = None
    duration_ms: int | None = None
    generated_at: datetime
    note: str | None = None


class FlTestReportCase(BaseModel):
    """报告明细：单条用例执行结果。"""

    index: int
    case_id: str
    run_case_id: str
    case_name: str = ""
    job_id: str | None = None
    arrester_config: str = ""
    version: str = ""
    # fanji/raoji1/raoji2/raoji3 → 展示用版本串（版本组为 vN，自动选模为 vN(active)）
    scene_asset_versions: dict[str, str] = Field(default_factory=dict)
    # A/B/C 相绕击耐雷水平 (kA)
    withstand_ka: dict[str, float | None] = Field(default_factory=dict)
    trip_rate: float | None = None
    verdict: str | None = None
    status: str = "pending"
    error_message: str | None = None
    failure_reason: str | None = None


class FlTestReportFailure(BaseModel):
    """失败 / 待人工项说明（可跳转日志或详情）。"""

    run_case_id: str
    case_name: str = ""
    kind: str  # failed / pending_manual
    reason: str = ""
    job_id: str | None = None


class FlTestRunReportResponse(BaseModel):
    """测试报告统一数据：概览 + 元信息 + 用例明细 + 失败项。"""

    run_id: str
    report_id: str
    status: str
    overview: FlTestReportOverview
    meta: FlTestReportMeta
    cases: list[FlTestReportCase] = Field(default_factory=list)
    failures: list[FlTestReportFailure] = Field(default_factory=list)
