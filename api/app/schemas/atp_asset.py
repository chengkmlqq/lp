from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

AtpAssetStatus = Literal["draft", "enabled", "disabled", "archived"]
AtpAssetEngineMode = Literal["wine", "native"]
# ATPDraw 产物形态（2026-11-02）：决定仿真走 dat→lib 还是 pch 随包链路
#   legacy: $INCLUDE + .lib（6.x/7.0/7.1）
#   insert: $INSERT + 序号 .pch（7.2+）
#   embed : 7.2+ 内嵌（几何烧死，上传口拒收）
#   plain : 无 LCC 的纯 RLC 工程
AtpAssetModelFormat = Literal["legacy", "insert", "embed", "plain"]
# 异步分析（形态识别 + 槽位扫描）状态（2026-11-03）
#   pending: 已入队待执行；running: 执行中；success/failed: 终态
#   None: 从未分析过（改造前入库、或新建未传文件）
AtpAssetAnalysisStatus = Literal["pending", "running", "success", "failed"]
# 测试结论（2026-11-07）：实跑仿真后的判定，与 analysis_status（解析期）无关
#   passed 通过 / failed 未通过 / suspect 可疑；None = 未测试
AtpAssetTestStatus = Literal["passed", "failed", "suspect"]
# 发布生命周期（2026-11-10）：四态
#   new       新建：从未发布
#   published 已发布：文件即发布内容，参与仿真定位
#   changed   变更：已发布模型文件被更新后派生的新版本，待重新发布
#   offline   下线：人工下线，保留数据但不参与仿真
AtpAssetPublishState = Literal["new", "changed", "published", "offline"]
# 标签（2026-11-10）：自由文本，单个 ≤ 32 字、每条资产 ≤ 8 个。
# 上限是为了卡片左下角那一行放得下——标签是扫读用的，堆太多就失去意义。
MAX_TAGS = 8
MAX_TAG_LENGTH = 32


class AtpAssetSummary(BaseModel):
    id: str
    code: str
    name: str
    description: str
    status: AtpAssetStatus
    voltage_level: str | None = None
    voltage_level_label: str | None = None
    tower_type: str | None = None
    tower_type_label: str | None = None
    scene_type: str | None = None
    scene_type_label: str | None = None
    arrester_config: str | None = None
    arrester_config_label: str | None = None
    version: str = "v1"
    is_active: bool = False
    # 版本发布状态（2026-11-05）：发布后参与仿真定位；下线保留数据但不可被仿真选用
    is_published: bool = True
    published_date: datetime | None = None
    # 发布生命周期（2026-11-10）：new 新建 / changed 变更 / published 已发布 / offline 下线
    publish_state: AtpAssetPublishState = "new"
    # 版本描述（2026-11-10）：发布时弹窗填写，说明本版本改动
    release_notes: str | None = None
    # 标签（2026-11-10）：发布时给版本打的自由标签（如「现场实测」「基准」），
    # 支持多个，展示在模型卡片左下角；PATCH 也可单独维护。
    tags: list[str] = Field(default_factory=list)
    shield_wire: str = "with"
    # ATPDraw 产物形态（上传时判定，2026-11-02）
    model_format: AtpAssetModelFormat = "legacy"
    model_format_label: str | None = None
    # 上传预检报告（warning 清单 + 统计）；error 级问题在上传口已 400，不会落库
    format_check: dict[str, Any] | None = None
    # 异步分析（形态识别 + 槽位扫描）状态：上传后自动触发，前端据此显示「检测中」
    analysis_status: AtpAssetAnalysisStatus | None = None
    analysis_error: str | None = None
    analysis_started_at: datetime | None = None
    analysis_finished_at: datetime | None = None
    # 测试结论（2026-11-07）：实跑仿真后的三档判定；None = 从未测过
    test_status: AtpAssetTestStatus | None = None
    test_message: str | None = None
    test_date: datetime | None = None
    storage_mount_code: str | None = None
    storage_root_path: str | None = None
    create_date: datetime
    create_user: str | None = None
    update_date: datetime
    update_user: str | None = None


class AtpAssetListResponse(BaseModel):
    items: list[AtpAssetSummary]
    total: int


class AtpModelSummary(AtpAssetSummary):
    """决策 1：列表/卡片按「模型」展示（一模型一行/一卡）。

    继承 ``AtpAssetSummary`` 的全部字段（取自该模型的**展示版本**，见 §6.2），
    因此前端卡片/列表组件可在几乎不改代码的情况下从 ``/assets`` 切到 ``/models``：
    卡片数由 1429（版本）降为 781（模型），而卡片上的发布/下线/激活/删除等操作
    仍作用于 ``id``（= 展示版本 id，符合 §10-3「操作作用于展示版本」默认口径）。

    额外补充模型级字段，供详情页按模型聚合、版本切换等 P3 交互使用。
    """

    # 模型主表 id（新 atp_model.id）；过渡期尚未回填 model_id 的存量行回落为展示版本派生键
    model_id: str
    # 模型编码：旧 code 去掉 -vN 段（如 ATP66-shangzi-raoji2-M123）
    model_code: str
    # 该模型下的版本总数
    version_count: int = 1
    # 展示版本 id（与继承的 id 相同，显式给出便于前端语义化使用）
    active_version_id: str
    display_version_id: str
    # 展示版本原样保留的旧 code（含 -vN），供导出/日志/报告等外部引用
    version_code: str | None = None


class AtpModelListResponse(BaseModel):
    items: list[AtpModelSummary]
    total: int


class AtpTagOptionsResponse(BaseModel):
    """标签候选（2026-11-16）：从现有版本的 ``tags_json`` 去重聚合而来。

    没有独立的标签字典/管理表，候选即「已被打过的全部标签」；字典里没有、
    或曾打过但已全部清掉的标签都不会出现。供主列表「标签」多选下拉使用。
    """

    items: list[str] = Field(default_factory=list)
    total: int = 0


class AtpAssetTreeChild(BaseModel):
    """维度树懒加载节点：一层维度下的一个去重值（电压/塔型/场景/避雷器组合）。"""

    key: str  # 完整路径 key，如 "vl:110|tw:鼓型塔"（点击展开时回传）
    code: str  # 该层维度值（原始 code，如 "guxing"）
    label: str  # 展示名（维度项中文名，缺失回落 code）
    count: int  # 该路径下资产数
    has_children: bool  # 是否还有下一层（非最后一维且有更深维度资产）
    children: list["AtpAssetTreeChild"] = Field(default_factory=list)  # 搜索模式嵌套树（懒加载模式为空）


class AtpAssetTreeChildrenResponse(BaseModel):
    items: list[AtpAssetTreeChild]


class AtpAssetDetail(AtpAssetSummary):
    pass


class AtpAssetCreateRequest(BaseModel):
    code: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=255)
    description: str = Field(min_length=1, max_length=8000)  # 多版本改造: 上传必填
    status: AtpAssetStatus = "enabled"
    voltage_level: str | None = Field(default=None, max_length=16)
    tower_type: str | None = Field(default=None, max_length=64)
    scene_type: str | None = Field(default=None, max_length=32)
    arrester_config: str | None = Field(default=None, max_length=64)
    # 2026-11-03：版本号从新建表单移除，未传则服务端按同维度组合递增生成（v1/v2/...）
    version: str | None = Field(default=None, max_length=32)
    is_active: bool = False
    # 新建默认未发布，需在模型管理页显式「发布」后才参与仿真定位
    is_published: bool = False
    shield_wire: str = Field(default="with", max_length=16)
    storage_mount_code: str | None = Field(default=None, max_length=64)
    storage_root_path: str | None = Field(default=None, max_length=2048)
    # 标签（2026-11-10）：新建时即可配置，最多 8 个；发布接口不再接收标签
    tags: list[str] | None = Field(default=None, max_length=MAX_TAGS)


class AtpAssetPublishRequest(BaseModel):
    """发布请求（2026-11-10）：发布时可填写版本描述与标签（均选填）。"""

    release_notes: str | None = Field(default=None, max_length=1000)
    # 发布时打标签：整组覆盖（不是追加）。不传 = 保留原标签，传 [] = 清空。
    tags: list[str] | None = Field(default=None, max_length=MAX_TAGS)
    # 发布后是否把该版本设为「生效版本」（同维度组内唯一）：
    #   None = 不改动（保留现状，兼容旧调用）；True = 切换生效；False = 明确不改。
    # 发布「变更」版本时前端默认勾选，保证发布即生效、旧版本自动失效。
    set_active: bool | None = None


class AtpAssetVersionSummary(BaseModel):
    """同维度组合内的一个版本（版本历史/对比用）。"""

    id: str
    version: str
    is_active: bool = False
    is_published: bool = False
    publish_state: AtpAssetPublishState = "new"
    published_date: datetime | None = None
    release_notes: str | None = None
    # 标签（2026-11-10）：版本历史里逐版展示，便于区分「同一维度组合的不同迭代」
    tags: list[str] = Field(default_factory=list)
    test_status: AtpAssetTestStatus | None = None
    test_message: str | None = None
    model_format: str = "legacy"
    file_count: int | None = None
    total_size: int | None = None
    create_date: datetime
    create_user: str | None = None
    update_date: datetime
    update_user: str | None = None


class AtpAssetVersionListResponse(BaseModel):
    asset_id: str
    items: list[AtpAssetVersionSummary]
    total: int


class AtpAssetVersionFileDiffEntry(BaseModel):
    relative_path: str
    # same=同路径同大小 / changed=同路径大小不同 / added=仅 B 有 / removed=仅 A 有
    status: str
    size_a: int | None = None
    size_b: int | None = None


class AtpAssetVersionCompareResponse(BaseModel):
    asset_a: AtpAssetVersionSummary
    asset_b: AtpAssetVersionSummary
    files: list[AtpAssetVersionFileDiffEntry]
    # 汇总：same / changed / added / removed 各多少个
    summary: dict[str, int]


class AtpAssetUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=8000)
    status: AtpAssetStatus | None = None
    voltage_level: str | None = Field(default=None, max_length=16)
    tower_type: str | None = Field(default=None, max_length=64)
    scene_type: str | None = Field(default=None, max_length=32)
    arrester_config: str | None = Field(default=None, max_length=64)
    version: str | None = Field(default=None, max_length=32)
    is_active: bool | None = None
    shield_wire: str | None = Field(default=None, max_length=16)
    # 版本描述（2026-11-10）：不发布也可编辑
    release_notes: str | None = Field(default=None, max_length=1000)
    # 标签（2026-11-10）：整组覆盖；不传 = 不动，传 [] = 清空
    tags: list[str] | None = Field(default=None, max_length=MAX_TAGS)
    storage_mount_code: str | None = Field(default=None, max_length=64)
    storage_root_path: str | None = Field(default=None, max_length=2048)


class AtpAssetFileEntry(BaseModel):
    relative_path: str
    name: str
    is_dir: bool
    size: int = 0
    mime_type: str | None = None
    file_role: str | None = None
    modified_at: str | None = None


class AtpAssetFileListResponse(BaseModel):
    asset_id: str
    storage_mount_code: str
    storage_root_path: str
    items: list[AtpAssetFileEntry]
    total: int


class AtpAssetFileContentResponse(BaseModel):
    asset_id: str
    relative_path: str
    name: str
    size: int
    mime_type: str | None = None
    content_type: str  # "text" | "binary" | "not-found"
    content: str = ""  # text 时为请求行范围内的内容(UTF-8);binary 时为空
    preview_lines: list[str] = []  # text 前 N 行,供前端快速渲染
    # 懒加载分页：offset/limit 请求的行切片 + 总行数，前端滚动追加读取全文
    offset: int = 0
    limit: int = 0
    total_lines: int = 0
    has_more: bool = False


class AtpAssetFileUploadResponse(BaseModel):
    asset_id: str
    storage_mount_code: str
    storage_root_path: str
    uploaded_count: int
    success: bool = True


class AtpEngineStatusResponse(BaseModel):
    mode: AtpAssetEngineMode
    available: bool
    executable_path: str
    resolved_executable: str | None = None
    storage_root: str
    workdir: str
    default_timeout_seconds: int
    max_timeout_seconds: int
    checks: dict[str, dict[str, Any]] = Field(default_factory=dict)
    error: str | None = None

