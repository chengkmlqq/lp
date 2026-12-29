"""系统知识文档初始化数据。

把系统页面、专有名词、计算口径、功能逻辑与使用方法整理为文档管理中的
章节与文档，作为智能问答的知识上下文。内容基于当前代码实现梳理，
后续以人工维护为主；种子逻辑幂等，默认只补齐缺失项，force=True 才覆盖。
"""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models.document import Document, DocumentChapter

KNOWLEDGE_ROOT_NAME = "系统知识"
KNOWLEDGE_ROOT_DESCRIPTION = "系统初始化知识文档，供智能问答作为知识上下文使用"

KNOWLEDGE_CHAPTERS: list[dict[str, object]] = [
    {
        "name": "系统总览",
        "description": "系统定位、总体架构、业务模块与数据流转、角色权限与菜单结构",
        "sort_order": 10,
        "documents": [
            {
                "title": "系统定位与总体架构",
                "sort_order": 10,
                "content": """# 系统定位与总体架构

## 系统定位
本系统是面向输电线路防雷业务的综合管理平台，覆盖「基础数据 → 雷电统计 → 防雷计算 → 防雷改造 → 故障分析/复现 → 风电雷击评估」的完整业务链路。系统内置「线路防雷智能助手」，可基于业务数据与系统知识文档进行智能问答。

## 总体架构
- **前端**：Next.js 应用（`web/`），管理端页面位于 `/admin/*`，采用 Ant Design 组件与动态 Tab 交互。
- **后端**：FastAPI 应用（`api/app`），按 `api/v1` 路由、`services` 业务服务、`models` 数据模型、`schemas` 请求响应模型分层。
- **异步任务**：Celery + Worker 执行耗时计算与导入导出任务，Flower 提供队列与任务监控。
- **存储**：业务数据使用关系数据库（PostgreSQL/MySQL）；文件与产物使用 MinIO（S3）或本地 VFS 存储。
- **外部计算引擎**：ATP（原生或 Wine 方式）用于电磁暂态仿真与耐雷水平二分求解；MATLAB Runtime 用于单风机计算与波形增强；EGM 电气几何模型用于绕击跳闸率计算。

## 功能模块划分
1. **线路与基础数据**：线路管理、杆塔与线路地图、杆塔型号、高程数据管理、基础数据包导入导出、文件管理。
2. **防雷核心业务**：防雷计算、防雷改造、雷电幅值统计、地闪密度统计、故障分析、故障复现、FL 分析。
3. **风电业务**：数据准备（数据导入）、风电场机组雷击风险评估、单机叶片雷击防护失效概率评估、风电场地闪密度统计。
4. **ATP 与模型**：ATP 模型资产与版本、ATP 参数定义、ATP 参数模板、防雷测试集、MATLAB 引擎、Worker 管理。
5. **系统管理**：用户、角色、菜单、系统参数、维度管理、模型配置、定时任务、任务监控、系统消息、系统日志、总览。
6. **知识与问答**：智能问答、文档管理、文档查看。

## 智能问答能力
智能问答支持多会话、流式输出、附件与图片输入、工具调用、推荐问题、追问建议、点赞/点踩、跨会话搜索、断点续传。问答时会注入会话附件内容与系统知识文档检索结果，并可调用业务查询工具获取真实数据。
""",
            },
            {
                "title": "业务模块与数据流转",
                "sort_order": 20,
                "content": """# 业务模块与数据流转

## 基础数据准备
1. **线路管理**：录入线路（编码前缀 `PL`、名称、电压等级、相序、避雷器安装、雷电流参数等）及杆塔（塔号、塔型、经纬度、海拔、地形、接地电阻、档距、倾角、绝缘子串长、避雷线高、保护角等）。
2. **杆塔型号**：维护杆塔型号及默认参数（海拔、地形、接地电阻、地闪密度、档距、倾角、风险等级）与图片。
3. **高程数据**：导入栅格 tif，解析 bbox、分辨率与地形瓦片，按经纬度采样海拔与坡度回填杆塔。
4. **雷电幅值统计**：导入雷电流波形数据，提取波形特征，并可将拟合得到的雷电流幅值参数 a/b 回填到线路与杆塔。
5. **地闪密度统计**：导入落雷数据（纬度、经度、电流），计算地闪密度并回填到杆塔。

## 防雷计算
基于线路杆塔参数、地闪密度 Ng、雷电流幅值参数 a/b，计算反击/绕击耐雷水平与跳闸率，输出风险等级、原因分析与最不利点。任务类型包括：
- `normal` 普通计算：规程法基线 + ATP 二分求耐雷水平 + EGM 绕击跳闸率。
- `tongtiao` 同跳计算：多相同时闪络跳闸（1~6 相）。
- `risk` 风险评估：规程法公式计算（新建入口已隐藏）。
- `mitigation` 措施推荐：按状态机推荐改造措施。
- `scenario` 加装避雷器复算：复用前置计算口径，将三相避雷器覆写为“是”。
- `report` 报告：生成 HTML 兼容 `.doc` 报告。

## 防雷改造
选择前置防雷计算任务（normal/tongtiao/risk 且成功）与中高风险杆塔，按状态机逐轮推荐改造措施（加长绝缘子串、降低接地电阻、优化保护角、补装避雷器），输出当前/预期风险等级与得分、措施建议与优化过程。

## 故障分析
上传录波、雷电定位、台账、行波、光学等资料，完成接地故障判别、过渡电阻计算、三源定位融合、耐雷水平分析、原因融合与综合报告生成。故障复现为独立工具，根据波头/波尾时间与耐雷水平匹配雷电流波形并计算概率密度。

## 风电业务
1. **数据准备**：输入风机文件、雷电 CSV、地形参数，生成五文件（file_1~file_4、P0.abc）。
2. **风电场计算**：基于五文件调用 Wine 引擎，输出每台风机风险等级（I~IV）与停运建议。
3. **单风机计算**：调用 MATLAB 引擎，输出屏蔽失效率随叶片旋转角的变化曲线。
4. **风电场地闪密度统计**：按网格统计落雷密度，支持 GB/T 40621-2021 与 legacy 两种口径。

## ATP 资产
ATP 模型按「电压等级 + 塔型 + 场景类型 + 避雷器配置」四维唯一确定，支持多版本与发布/生效管理；ATP 参数定义、参数模板、场景解析与测试集为防雷计算提供模型与参数支撑。
""",
            },
            {
                "title": "角色权限与菜单结构",
                "sort_order": 30,
                "content": """# 角色权限与菜单结构

## 角色
- **admin（管理员）**：拥有全部权限与菜单，可管理用户、角色、菜单、系统参数、模型配置等。
- **user（普通用户）**：默认仅拥有 `user.read` 权限，菜单为空，需管理员按需授权。

## 权限模型
- 权限以权限码表示（如 `line.read`、`line.manage`、`fl.manage`、`ai_chat.read`、`file.read`、`file.manage`、`platform_data.manage` 等），权限码绑定到角色。
- 菜单带有 `permission_code`，并按角色绑定菜单（`ROLE_MENU_BINDINGS`）。
- 后端通过 `require_enabled_menu_route` 校验菜单是否启用；前端通过 `hasPermission` 控制按钮与入口显示。
- 无权限或菜单禁用时，页面显示 403 提示。

## 菜单结构
一级菜单包括：线路管理、防雷计算、防雷改造、雷电幅值统计、地闪密度统计、高程数据管理、任务监控、模型配置、系统管理（目录）。
「系统管理」目录下包括：用户管理、角色管理、菜单管理、基础数据包导入等。
菜单由 `/api/v1/admin/me/menus` 按当前用户角色下发，前端管理端布局采用双列导航（一级分组 + 二级子菜单）。

## 初始化种子
系统初始化（`seed_defaults`）会幂等补齐权限、角色、菜单、角色菜单绑定、文件存储后端、初始管理员、ATP 参数定义、维度、参数分类、MATLAB 引擎模块、定时任务与系统知识文档。默认只补齐缺失项，`force=true` 时覆盖已有默认值。
""",
            },
        ],
    },
    {
        "name": "专有名词解释",
        "description": "防雷计算、雷电统计、风电、故障分析、ATP 与平台相关专有名词",
        "sort_order": 20,
        "documents": [
            {
                "title": "防雷计算核心术语",
                "sort_order": 10,
                "content": """# 防雷计算核心术语

- **绕击**：雷电绕过避雷线直接击中导线。对应字段 `shielding_*`。
- **反击**：雷电击中避雷线或塔顶后，雷电流经杆塔入地，塔顶电位升高导致绝缘子闪络并反击导线。对应字段 `counterstrike_*`。
- **耐雷水平**：杆塔可承受而不发生闪络的雷电流幅值，单位 kA；分为绕击耐雷水平与反击耐雷水平（`*_withstand_ka`）。
- **保护角 α**：避雷线与导线相对位置形成的夹角，影响绕击概率；代码按一回三相最大值计算。
- **击距**：EGM 电气几何模型中先导与地面/导线/避雷线发生击穿的临界距离，由外部 EGM 引擎处理。
- **EGM**：电气几何模型（Electro-Geometric Model），用于计算绕击跳闸率。
- **ATP**：电磁暂态仿真程序，系统通过 Wine 或原生方式调用，用二分法求耐雷水平。
- **规程法**：系统内置的公式近似计算方法（`grade_snapshot_payload`）。
- **同跳**：多相同时闪络跳闸（`tongtiao`），支持 1~6 相。
- **非建线**：规划阶段口径，允许调整保护角并重算避雷线中距。
- **风险等级**：I~IV 级，映射为 `low`（低）、`medium`（中）、`high`（高）。
- **地闪密度 Ng**：单位面积单位时间地闪次数，单位次/(km²·a)。
- **雷电流幅值参数 a/b**：跳闸率公式中的雷电流分布参数，默认 a=31、b=2.6，可由线路雷电流参数覆盖。
- **建弧率**：冲击闪络转为工频电弧的概率，按电压等级取值：35/66kV=0.8、110kV=0.85、220kV=0.918、330kV=0.95、其余 1.0。
- **耦合系数 k**：避雷线与导线间电磁耦合系数，按电压等级取 `coupling_factor`（1.15/1.2/1.25/1.28，直流 1.28）。
- **档距因子**：跳闸率公式中与档距、避雷线高度相关的因子。
- **五档分级**：绝缘子串长、接地电阻、高度、地面倾角、保护角按 1~5 档评分，1 档风险最高。
- **雷区等级**：按地闪密度划分 A、B1、B2、C1、C2、D1、D2。
""",
            },
            {
                "title": "雷电统计与风电术语",
                "sort_order": 20,
                "content": """# 雷电统计与风电术语

## 雷电统计
- **地闪密度 Ng**：落雷数/(面积×观测年数)，单位次/(km²·年)。
- **雷电流幅值**：波形采样电流绝对值峰值 `peak_abs_current_ka`（kA）。
- **峰值超越概率**：幅值 ≥ 阈值的样本占比，P=count(≥阈值)/total。
- **观测年数**：统计所用数据覆盖的年数；GB/T 40621 要求至少 10 个完整年。
- **网格**：地闪密度统计的空间划分单元，线路导入默认 1km，风电默认 0.01°。
- **极性**：按正/负峰值绝对值判定为 positive、negative、mixed、unknown。
- **标准波形**：匹配 10/350、8/20、1.2/50 等标准雷电流波形。
- **多回击**：一次雷电过程中多次回击，代码通过 `_detect_multiple_strokes` 识别。

## 风电业务
- **屏蔽失效率**：单风机计算输出的 `FailureRate`（0~1），按叶片旋转角给出，`FailureRate_pct` 为百分比。
- **旋转角**：风机叶片旋转角度（度），默认 0~110° 每 10°。
- **接闪器径向位置 `receptor_radii`**：叶片上接闪器距轮毂的径向距离（m），须严格递增且不超过叶片长度。
- **风险基准 S**：风电场计算 file_1 第 2 行参数，用于风险分级阈值。
- **Nl**：风机所在网格落雷次数/6（次/(格·年)），写入 file_4。
- **动静状态/回路号**：数据准备 file_2 第 10/11 列，回路号范围 1~100。
- **停运建议**：风电场计算输出 1 无、2 停运、3 停运(集电线)、4 停运(风电场)。
- **grid_id**：网格编号，`grid_id = j*nx + i + 1`。
""",
            },
            {
                "title": "故障分析与 ATP 术语",
                "sort_order": 30,
                "content": """# 故障分析与 ATP 术语

## 故障分析
- **接地故障**：故障相编码含 N/G/接地，或零序/故障相电流比 ≥0.10（或绝对 ≥100A）。
- **过渡电阻 Rf**：故障点过渡电阻，`Zm=Uφ/(Iφ+K·3I0)`，`Rf=Zm·cosφ−Z+/L`；<3Ω 金属性、<500Ω 低阻、≥500Ω 高阻。
- **行波测距**：利用故障行波到达时间差定位故障点。
- **光学监测**：通过光学图片/视频辅助判断故障原因（不解析内容，仅作证据）。
- **录波**：故障录波文件，可提取 13 个电气字段。
- **判别台账**：线路/杆塔基础参数与历史结果组成的判别依据表，未上传时系统自动组装 16 列。
- **三源定位融合**：雷电定位、录波测距、行波测距三源投票，≥2 源共识为 `located`，否则 `needs_review`。
- **原因融合优先级**：光学 > 行波 > 台账，冲突标记 `needs_review`。
- **故障复现**：根据波头/波尾时间与耐雷水平匹配雷电流波形并计算概率密度；波形曲线支持 Heidler、双斜角、双指数。

## ATP 与模型
- **槽位 slot**：ATP 参数模板中的占位符（大写），支持 expr/value/param/default/fmt。
- **四维模型**：ATP 模型按电压等级、塔型、场景类型、避雷器配置组合唯一确定。
- **发布状态**：`new`/`changed`/`published`/`offline`；每模型至多一个生效版本 `is_active`。
- **测试集**：防雷计算/改造用例集合，可批量发起任务并生成测试报告。
- **ZV 参数**：杆塔波速与主材/横材/斜材波阻抗。
- **场景解析**：解析 `.atp` 文件为 `lp.atp.scene/1` 结构（节点、支路、开关、电源、参数、包含文件）。
""",
            },
            {
                "title": "平台与系统管理术语",
                "sort_order": 40,
                "content": """# 平台与系统管理术语

- **VFS**：虚拟文件存储（本地目录驱动）；S3/MinIO 为对象存储。
- **Celery/Flower**：异步任务队列与监控；Worker 为执行节点。
- **SSE**：服务端推送事件，智能问答流式输出使用。
- **Trace**：问答过程追踪记录。
- **维度**：下拉枚举配置（如电压等级、塔型、场景、避雷器组合、计算方法等）。
- **基础数据包**：维度 + 系统参数 + ATP 模型的导出/导入包。
- **章节/文档**：文档管理采用章节树 + Markdown 文档，状态 `draft`（草稿）/`published`（已发布）。
- **模型配置**：系统级/个人级模型，类型 `chat`/`embedding`/`rerank`/`vllm`/`asr`，API Key 加密存储。
- **系统参数**：键值配置，支持分类、加密与启停。
- **定时任务**：5 段 cron 表达式，支持时区、保留天数、启停与立即执行。
- **任务监控**：记录 Celery 任务历史与状态（PENDING/RECEIVED/STARTED/SCHEDULED/RETRY/SUCCESS/FAILURE/REVOKED）。
""",
            },
        ],
    },
    {
        "name": "计算口径解释",
        "description": "防雷计算、防雷改造、雷电统计、风电与故障分析的计算口径与阈值",
        "sort_order": 30,
        "documents": [
            {
                "title": "防雷计算口径",
                "sort_order": 10,
                "content": """# 防雷计算口径

## 任务类型
- `normal` 普通计算：规程法基线 + ATP 二分反击耐雷 + 绕击 A/B/C 三相二分 + EGM 绕击跳闸率。
- `tongtiao` 同跳计算：多相同时闪络（1~6 相），强制耐雷水平=ATP、反击跳闸率=规程、绕击跳闸率=EGM；顶层反击/绕击耐雷与反击跳闸率置 0，风险等级用 EGM 绕击跳闸率重算。
- `risk` 风险评估：规程法公式计算（新建入口已隐藏）。
- `mitigation` 措施推荐：状态机逐轮推荐改造措施。
- `scenario` 加装避雷器复算：复用 `base_job`（normal/tongtiao）口径，将 `arrester_a/b/c` 覆写为“是”。
- `report` 报告：生成 HTML 兼容 `.doc`。

## 外部适配器
`external_adapter` 可选：`placeholder` 规则近似/规程法、`atp` 原生 ATP、`wine` Wine/ATP、`legacy_atp` 旧模板、`custom` 预留；normal/tongtiao 仅允许前四者。

## 核心公式
- **绕击耐雷水平**：`I = 绝缘子串长(m) × (400 + 710/10^0.75) / 100`，限幅 0~1000 kA。
- **反击耐雷水平**：`I = |L × base / 分母|`，分母含耦合系数 k、接地电阻、避雷线高 H、ha、y1/y3，限幅 0~2000 kA；再乘显示倍率（反击仅 35kV 鼓型 0.7，其余 1.0；绕击 110/220/500kV 特定塔型及四回塔 35/110/220 取 1.1）。
- **耦合系数**：`k = coupling_factor × k0`，k0 由左右避雷线与导线几何距离对数比计算；`coupling_factor` 按电压 1.15/1.2/1.25/1.28（直流 1.28）。
- **反击跳闸率**：`0.1×Ng×档距因子×建弧率/分母/(1+(int(I)/a)^b)`，分母缓坡 6、否则 4；档距因子 `2|右避雷线中距|+4H`；a=31、b=2.6（可由 `line_lightning_param_json` 覆盖）。
- **绕击跳闸率**：`0.1×Ng×档距因子×建弧率×10^(α√H/86 − shift)/(1+(I/a)^b)`，shift 缓坡 3.9、否则 3.35；保护角 α 取一回三相最大值。
- **风险指数**：`risk_index = 总跳闸率 × 2.78 / Ng`；≤S 为 1 级、≤1.5S 为 2 级、≤3S 为 3 级、>3S 为 4 级；1→low、2→medium、3/4→high。
- **基准 S**：交流 35kV=0.8、66=0.65、110=0.525、220=0.315、330=0.2、500=0.14、750/1000=0.1；直流 400/500=0.15、660/800=0.1。
- **地闪密度雷区**：A ≤0.78、B1 0.78~2.0、B2 2.0~2.78、C1 2.78~5.0、C2 5.0~7.98、D1 7.98~11.0、D2 >11.0。

## 五档分级（1 档风险最高）
- 绝缘子串长：≤S=1、≤1.1S=2、≤1.2S=3、≤1.3S=4、>1.3S=5。
- 接地电阻：>20=1、>15=2、>10=3、>5=4、≤5=5。
- 高度：>1.3S=1、>1.2S=2、>1.1S=3、>S=4、≤S=5。
- 地面倾角：>15=1、>10=2、>5=3、>0=4、≤0=5。
- 保护角：>5=1、>0=2、>-5=3、>-10=4、≤-10=5。
""",
            },
            {
                "title": "防雷改造口径",
                "sort_order": 20,
                "content": """# 防雷改造口径

## 前置任务与目标塔
- 前置任务 `source_job` 必须为 `normal`/`tongtiao`/`risk` 且执行成功；前端仅列出 `normal`/`tongtiao` 成功任务，无中高风险塔时置灰。
- 目标塔默认勾选 `risk_level ∈ {high, 3, 4}`，后端要求至少选择一座。

## 措施类型
- `insulator_upgrade`：提高绝缘子串长度。
- `grounding_upgrade`：降低接地电阻。
- `shielding_geometry`：优化保护角（仅非建线口径）。
- `arrester_install`：补装避雷器（`phases` 为缺失相）。

## 状态机
- 普通版：加长绝缘子串 → 降接地电阻 → 终态判避雷器。
- 非建线版：多一步调整保护角并重算避雷线中距（目标角 -10°/-18°）。
- 每轮重算，`risk_grade ≤ 2` 时停止。
- 绝缘子加长：110/500kV 固定 +97.33/194.67/292mm，其余按 1.1/1.2/1.3×标准值。

## 评估口径
- 当前风险 `current_risk_level/current_score` → 预期风险 `expected_risk_level/expected_score`。
- `recommendation_result` 取值：达标低风险 / 需要安装避雷器 / 不需要安装避雷器。
- `mitigation_process` 记录逐轮优化过程。

## 加装避雷器复算与报告
- `scenario` 要求前驱 `mitigation` 成功、`base_job` 为 `normal`/`tongtiao` 成功，仅中高风险塔可选。
- `report` 来源为 `risk` 或 `mitigation` 成功，自动关联最新 `mitigation`/`scenario`。
""",
            },
            {
                "title": "雷电幅值统计口径",
                "sort_order": 30,
                "content": """# 雷电幅值统计口径

## 数据导入
- 一次导入对应一条记录，状态为 `pending`/`processing`/`completed`/`failed`；源文件存 MinIO，采样明细不入库。
- 导入时抽样前 5000 行校验，有效比例 <10% 拒绝。
- 文件格式：每行 1 个电流值，或「时间 电流」两列。

## 波形特征
- 极性：按正/负峰值绝对值判定为 `positive`/`negative`/`mixed`/`unknown`。
- 波形形态：匹配标准波形 10/350、8/20、1.2/50。
- 同时计算最大陡度、作用积分、多回击。

## 峰值超越概率
- 聚合 `completed` 记录的 `peak_abs_current_ka`，`P = count(≥阈值) / total`。
- 默认 12 档，`step = max(1, max_peak/12)`。
- 可按区域、极性、波形、是否合成数据过滤。

## 线路回填
- 取 `completed` 且源文件非空的幅值记录，下载源文件解析全部采样点取绝对值合并。
- 拟合 a、b：阈值从 `peak_max` 每 0.1 递减，`P=count(≥阈值)/total`；a 为 P=0.5 处线性插值，`b=mean(ln(1/P−1)/ln(阈值/a))`，默认 b=2.6。
- 写入 `TowerProfile.current_a/b`、`line.lightning_param_json`、回填任务快照与 `LineAmplitudeBackfill`（幂等 upsert）。
""",
            },
            {
                "title": "地闪密度统计口径",
                "sort_order": 40,
                "content": """# 地闪密度统计口径

## 输入格式
- 每行「纬度 经度 电流」；电流 >0 正极性、<0 负极性、=0 为 unknown；坐标越界跳过；最多 2,000,000 行。

## 网格与统计
- `grid_size_km` 导入时固定 1.0。
- 按 bbox 面积计算（1°≈111.32km，经度按中心纬度 cos 修正），`overall_ng = total / (area_km2 × years)`。
- `data_years` 优先取入参，否则按时间跨度/365.25，否则 1.0；可从文件年份推断观测年数。

## 分级（GB/T 40621-2021 第 4 章）
A <0.8、B1 0.8–2、B2 2–2.8、C1 2.8–5、C2 5–8、D1 8–11、D2 11–15.5、E ≥15.5。
网格充分性条件：`Ng × A_cell × T ≥ 80`。

## 线路回填
- 半径取 `payload.radius_km` 或 `recommend_radius_km(voltage_kv)`：35/66/110/115kV→1km，220/330kV→2km，500~1000kV→3km。
- 分组参数 `(group_size, radius, num4)`：2→(2,1,2)、3→(3,2,3)、5→(5,3,5)。
- 每 `group_size` 座相邻塔一组取组中心，生成互斥分区，落雷 point-in-polygon 计数，`Ng = strike_count / (area_km2 × years)`，组内塔共享。
- 写入 `tower.lightning_density` 与回填历史。
""",
            },
            {
                "title": "风电计算口径",
                "sort_order": 50,
                "content": """# 风电计算口径

## 数据准备
- 输入：风机文件（txt/csv/xlsx，DMS 或十进制）、雷电 CSV（需经纬度列，不筛 CG）、参数 `start_lon/start_lat`（0.01° 对齐）、`nx/ny ≤ 100`、`risk_base_s > 0`、`terrain_mode=zero|tif`。
- 型号映射：取轮毂高度与叶片长度，文件数值优先，型号未配置时阻断。
- 输出五文件：file_1（N/S/起点/nx/ny）、file_2（11 列 DMS+高程+高度+叶片+动静+回路）、file_3（grid_id + 0 0.2 0.2 0.2 0.2 0.1 0.1）、file_4（Nl=格内落雷数/6，DATA_YEARS=6）、P0.abc（6×uint16 大端头 + uint16 高程，北→南）。
- `grid_id = j*nx + i + 1`。

## 风电场计算
- 输入数据准备批次五文件；preflight 校验 N 1–100、S>0、nx/ny 1–100、file_2/3/4 行数≥N、grid_id 1..nx*ny、回路号 1–100、P0.abc 字节数。
- Wine 运行 `FengLiFangLei-10.exe`；输出 `file_out.txt`（GBK）6 列：序号/经度/纬度/V/风险等级/停运建议。
- 风险分级：V≤0.5S→I、≤S→II、≤1.5S→III、>1.5S→IV。
- 停运建议：1 无、2 停运、3 停运(集电线)、4 停运(风电场)。

## 单风机计算
- 参数：`hub_height`（默认 105.5）、`receptor_radii`（默认 [53.6,63.6,73.6,78.6,82.6]）、`blade_length`、`start_current`（默认 1.0）、`angle_list`（默认 0..110 每 10°，≤36）。
- 校验：r 严格递增、r≤R、h>0、Ic>0。
- 调用 MATLAB `main_angle.exe`；输出 `results/failure_rate_by_theta.csv`（Theta_deg,FailureRate,FailureRate_pct）；统计 mean/min/max 及对应角度。

## 风电场地闪密度
- 口径 `density_standard` 默认 `gb2021`：只统计 `CG_IC=="CG"`、观测年数=有记录自然年数、球面面积、GB 八级着色；`legacy`：不筛 CG、固定 6 年或跨度、1°=100km 近似。
- bbox=风机 min/max 外扩 `margin_deg`（默认 0.01）；`grid_step_deg` 默认 0.01，单边≤500。
- `histogram2d` 计数，`density = count / (years × area)`；`years_source=auto|fixed|manual`。
- 输出 cells、turbines、stats 及 `core_grid/core_density`。
""",
            },
            {
                "title": "故障分析口径",
                "sort_order": 60,
                "content": """# 故障分析口径

## 输入
- 表单标量 + 5 类上传文件：录波（pdf/txt/csv/json/xlsx）、雷电定位（xlsx/csv）、台账（csv）、行波（txt/json，多文件）、光学（图片/视频，不解析）。
- 录波文件可提取 13 个电气字段；台账未上传时系统自动组装 16 列；线路无杆塔时报 400。

## 流程
`create_analysis` → Celery `run_fault_diagnosis_task` → 收集输入 → 可选 MATLAB 波形增强 → `build_diagnosis` → `map_result_to_record` → `result.json` 存 MinIO。

## 判别口径
- **接地判别**：故障相编码含 N/G/接地，或零序/故障相电流比 ≥0.10（或绝对 ≥100A）。
- **过渡电阻**：`Zm=Uφ/(Iφ+K·3I0)`，`Rf=Zm·cosφ−Z+/L`；<3Ω 金属性、<500Ω 低阻、≥500Ω 高阻。
- **定位融合**：雷电定位/录波测距/行波测距三源投票，≥2 源共识为 `located`，否则 `needs_review`。
- **原因融合**：优先级 光学 > 行波 > 台账，冲突标 `needs_review`，不输出概率置信度。
- **风险等级**：接地不确定或线路/时刻冲突→high，有复核项→medium，台账雷击风险高→high；`confidence` = 接地判别置信度×100。

## 输出与报告
- `result_json` 含 `diagnosis`、`sections`（报告总览、接地故障及过渡电阻、故障定位、耐雷水平与雷击原因、行波、原因融合、总体状态与后续意见、附表）与 `view_model`。
- 报告基于 `templates/综合判别报告模板.docx` 生成；API 提供 `/report`、`/export-matlab`、`/artifacts/{key}`、`/extract-wave`、`/upload-temp`。

## 故障复现
- 输入 csv/txt（波头/波尾时间 μs、反击/绕击耐雷水平 kA；支持表头或位置列 60/61/63/65）。
- 参数：`curve_no`（1=Heidler/2=双斜角/3=双指数）、`stroke_mode`（counterstroke/shielding）、`withstand_level_ka`。
- 找基准点（波头 2.6μs/波尾 50μs，否则首条）；若耐雷水平>基准值返回 `no_need`；否则按波头分组线性插值找最接近候选，用核密度算 `probability_density`。
""",
            },
        ],
    },
    {
        "name": "页面使用方法",
        "description": "各业务页面与系统管理页面的功能与操作说明",
        "sort_order": 40,
        "documents": [
            {
                "title": "线路管理与基础数据页面",
                "sort_order": 10,
                "content": """# 线路管理与基础数据页面

## 线路管理 `/admin/power-lines`
- 列表/卡片视图，支持新建线路（编码前缀 `PL`、名称、电压等级、相序、避雷器安装、雷电流参数等）。
- 进入线路可查看杆塔列表（`/admin/power-lines/{lineId}/towers`）与线路地图（`/admin/power-lines/{lineId}/map`，最多展示 500 座杆塔）。
- 支持杆塔 CSV/XLSX 导入导出。

## 杆塔型号 `/admin/tower-models`
- 维护杆塔型号及默认参数（海拔、地形、接地电阻、地闪密度、档距、倾角、风险等级）与图片。

## 高程数据管理 `/admin/elevation`
- 导入栅格 tif，解析 bbox、分辨率与地形瓦片。
- 创建回填任务，按经纬度采样海拔与坡度回填杆塔（最近匹配距离 2000m），查看回填记录。

## 基础数据包 `/admin/platform-data/import`、`/admin/platform-data/export`
- 导入/导出维度、系统参数、ATP 模型；导出为异步任务，历史任务可下载；权限 `platform_data.manage`。
""",
            },
            {
                "title": "防雷计算与防雷改造页面",
                "sort_order": 20,
                "content": """# 防雷计算与防雷改造页面

## 防雷计算 `/admin/fl-analysis`
- 列表仅展示 `normal`/`tongtiao`/`risk` 任务；支持按电压、塔形、状态、关键字筛选，卡片/列表视图切换。
- 新建任务弹窗为单页表单：任务名、线路、任务类型、杆塔勾选、计算方法（反击/绕击耐雷水平 规程|ATP、反击跳闸率 无|规程、绕击跳闸率 无|规程|EGM）、高级参数（海拔修正、感应电压公式、雷电流波形、闪络判据、波头/波尾时间范围）；创建后自动启动。
- 详情动态 Tab：顶部面板（Calculation/Mitigation/Scenario/Report）+ 结果表（序号、杆塔号、塔型、ATP 模型、避雷器、风险等级、原因分析、最不利点、反击/绕击耐雷与跳闸率、主导相组、闪络相、同跳跳闸率、改造结论、当前得分、详情）；支持导出 CSV 与杆塔详情抽屉。

## 防雷改造 `/admin/lightning-retrofit`
- 列表仅展示 `mitigation`/`scenario`/`report` 任务。
- 点击“改造”打开弹窗：选择前置防雷计算任务 → 勾选高风险杆塔 → 创建并启动措施任务。
- 详情 Tab 展示塔号、当前风险、预期风险、预期得分、措施建议、结论、优化过程；支持导出 CSV。

## 报告
- `report` 任务生成 `.doc` 报告，经 `/jobs/{id}/report/download` 下载。
""",
            },
            {
                "title": "雷电统计页面",
                "sort_order": 30,
                "content": """# 雷电统计页面

## 雷电幅值统计 `/admin/lightning-currents`
- 列表支持关键词、状态、区域筛选。
- 导入弹窗：填写城市、地点、采样间隔、采样时间并上传文件。
- 详情展示波形特征（极性、波形形态、陡度、作用积分、多回击等）。
- 回填线路：选择线路后执行 `prepare-current`，在回填记录动态 Tab 查看逐行进度；删除回填记录仅删除记录，不回滚杆塔值。

## 地闪密度统计 `/admin/lightning-distribution`
- 列表/导入：填写地点、数据年份、观测年数（留空自动推断）并上传文件。
- 详情展示统计结果与关联线路。
- 回填：选择线路后执行 `prepare-density`；回填记录 Tab 展示进度、杆塔 Ng 明细与沿线圆图；支持 `draw-lp` 分区图。
""",
            },
            {
                "title": "风电业务页面",
                "sort_order": 40,
                "content": """# 风电业务页面

## 数据导入（数据准备）
- 新建批次：上传风机文件、雷电 CSV、地形文件，系统自动计算起点。
- 列表与详情：查看批次状态，下载五文件或 zip 包，支持重算。

## 风电场机组雷击风险评估（风电场计算）
- 选择已完成的数据准备批次 → 新建计算。
- 查看风险分布（I/II/III/IV）、结果表、地图、日志，支持导出。

## 单机叶片雷击防护失效概率评估（单风机计算）
- 支持型号模式（选择机组/叶片型号自动带出轮毂高度与叶片长度）或手动填写参数。
- 配置角度列表后计算，查看结果表与失效率-旋转角曲线，支持导出。

## 风电场地闪密度统计
- 新建：选择数据准备批次或直接上传，设置网格步长、外扩边距、年限来源与口径（gb2021/legacy）。
- 列表与详情：查看网格表、风机表与分布图，支持导出 Excel/CSV/打包。
""",
            },
            {
                "title": "故障分析与故障复现页面",
                "sort_order": 50,
                "content": """# 故障分析与故障复现页面

## 故障分析 `/admin/fault-analysis`
- 卡片/列表视图，支持关键词搜索。
- 新建分析：填写表单并上传 5 类文件（录波、雷电定位、台账、行波、光学）；录波文件会调用 `/extract-wave` 自动提取字段。
- 详情三视图：报告、计算过程、产物；支持按 `task_id` 查看任务日志与删除分析记录。

## 故障复现 `/admin/fault-recurrence`
- 上传 csv/txt 数据，选择波形曲线（Heidler/双斜角/双指数）、雷击模式（反击/绕击）与耐雷水平。
- 分析后查看概率密度结果；若耐雷水平高于基准值会返回无需复现。
""",
            },
            {
                "title": "ATP 模型与参数页面",
                "sort_order": 60,
                "content": """# ATP 模型与参数页面

## ATP 模型 `/admin/atp-models`
- 管理模型、版本、发布状态、场景、槽位、覆盖度，支持导出 zip。
- 每个模型至多一个生效版本；将某版本设为生效后，同维度组合内其他版本自动失效，防雷计算会改用该版本文件。

## ATP 参数 `/admin/atp-params`
- 参数注册表 CRUD 与试算（字段目录、脚本测试、按杆塔预览解析结果）。

## ATP 参数模板 `/admin/atp-param-templates`
- 模板树、槽位编辑、试算预览与派生模板。

## 防雷测试 `/admin/atp-test-sets`
- 测试集为防雷计算/改造用例集合，可批量发起 `fl_analysis` 任务（以 `test_run_case_id` 标记隔离，不出现在防雷计算页面），并生成在线测试报告。
""",
            },
            {
                "title": "智能问答页面",
                "sort_order": 70,
                "content": """# 智能问答页面

## 页面入口 `/admin/ai-chat`
- 会话列表：新建、置顶、重命名、删除、跨会话搜索。
- 输入区：模型下拉、深度思考开关、附件/图片上传（支持拖拽）、推荐问题。
- 消息区：流式输出、停止、重新生成、复制、点赞/点踩、删除单条消息、附件预览。
- 断点续传：本地记录 `qa-resume:` 键，5 分钟内可恢复未完成的流式回答。

## 问答能力
- 问答会注入会话附件内容与系统知识文档检索结果，并可调用业务查询工具：杆塔型号、线路、用户、系统参数、ATP 模型、系统知识文档。
- 回答支持 ECharts 图表代码块（bar/line/pie），数据必须来自工具结果或用户输入。

## 模型解析
- 显式 `model_id` 优先；否则取可见默认 `chat` 模型，无则取首个；未配置时提示在「模型配置」中添加对话模型并设为默认。
- 模型解析链：个人默认 > 系统默认 > 环境变量兜底。
""",
            },
            {
                "title": "文档管理与文档查看页面",
                "sort_order": 80,
                "content": """# 文档管理与文档查看页面

## 文档管理 `/admin/documents`
- 左侧章节树（可拖拽调整宽度），右侧表格/卡片视图。
- 支持搜索、状态筛选（草稿/已发布）、新建章节、新建文档、编辑与删除。
- 文档内容为 Markdown 格式；状态 `draft` 为草稿，`published` 为已发布。
- 权限：`file.read` / `file.manage`。

## 文档查看 `/admin/docs-view`
- 仅展示状态为 `published` 的文档。
- 提供章节菜单、搜索高亮、Markdown 渲染（代码高亮、锚点、代码复制）。

## 系统知识文档
- 系统初始化会在「系统知识」章节下写入知识文档（默认已发布），涵盖系统总览、专有名词、计算口径、页面使用方法与数据配置说明。
- 可在文档管理页人工编辑；重新执行 `seed-defaults` 可补齐缺失文档（默认不覆盖人工修改，`force=true` 才覆盖）。
""",
            },
            {
                "title": "系统管理页面",
                "sort_order": 90,
                "content": """# 系统管理页面

- **用户管理 `/admin/users`**：用户 CRUD、角色分配。
- **角色管理 `/admin/roles`**：角色与权限分配。
- **菜单管理 `/admin/menus`**：菜单树、图标、路径、权限码、排序、可见性。
- **系统参数 `/admin/system-params`**：分类树 + 参数 CRUD，加密参数掩码显示。
- **维度管理 `/admin/dimensions`**：维度类型与维度项 CRUD、启停、排序。
- **模型配置 `/admin/ai-models`**：模型 CRUD、scope（系统/个人）、类型、设默认、复制、测试连接。
- **定时任务 `/admin/scheduled-tasks`**：4 类任务（syslog_cleanup、fl_run_cleanup、atp_runs_cleanup、raster_cache_cleanup），5 段 cron + 中文描述预览、时区、retain_days、启停、立即执行。
- **任务监控 `/admin/task-monitor`**：任务历史与状态（PENDING/RECEIVED/STARTED/SCHEDULED/RETRY/SUCCESS/FAILURE/REVOKED），展示任务中文名。
- **系统消息 `/admin/system-messages`**：类型如 `task_done`，支持全员广播或指定用户，已读/未读。
- **系统日志 `/admin/syslog`**：审计日志（action/detail/output）。
- **Worker 管理 `/admin/workers`**：队列、并发、运行中、预留、定时与任务明细。
- **文件管理 `/admin/files`**：VFS 目录、重命名、移动、删除。
- **总览 `/admin/overview`**：可配置仪表盘（asset_stats/task_summary），支持布局保存与恢复默认。
""",
            },
        ],
    },
    {
        "name": "数据与配置说明",
        "description": "系统参数、维度、定时任务、基础数据包与模型配置说明",
        "sort_order": 50,
        "documents": [
            {
                "title": "系统参数与维度管理",
                "sort_order": 10,
                "content": """# 系统参数与维度管理

## 系统参数
- 字段：`param_key`、`param_name`、`param_value`、`description`、`status`、分类。
- 支持加密参数（`is_encrypted`），界面以掩码显示。
- 参数分类由 `param_category_seed` 播种（4 个分类，按参数前缀归类）。

## 维度管理
- 维度用于 ATP/FL 下拉枚举，种子包含 13 个类型、52 个值，例如：电压等级、塔型、场景、避雷器组合、杆塔拓扑类型、防雷计算任务类型、雷电流波形、闪络判据、海拔修正、反击/绕击耐雷水平与跳闸率方法等。
- 支持维度类型与维度项的 CRUD、启停与排序。

## 种子机制
- `seed_defaults(force=False)` 幂等补齐缺失项；`force=True` 覆盖已有默认值。
- 服务启动时 `_auto_seed_baseline` 自动播种维度、参数分类与系统知识文档，不阻断启动。
""",
            },
            {
                "title": "定时任务与任务监控",
                "sort_order": 20,
                "content": """# 定时任务与任务监控

## 定时任务
- 使用 5 段 cron 表达式，支持时区、保留天数（`retain_days`）、启停与立即执行。
- 默认任务：系统日志清理、防雷计算产物清理、ATP 运行产物清理、栅格缓存清理。

## 任务监控
- 记录 Celery 任务历史与状态：PENDING、RECEIVED、STARTED、SCHEDULED、RETRY、SUCCESS、FAILURE、REVOKED。
- 支持主任务/全部任务视图、筛选与日志查看。

## Worker 管理
- Worker 注册、心跳与离线巡检；Flower 提供队列、并发、运行中、预留、定时与任务明细。
""",
            },
            {
                "title": "基础数据包导入导出",
                "sort_order": 30,
                "content": """# 基础数据包导入导出

- **导出**：将维度、系统参数、ATP 模型打包为异步任务，历史任务可下载。
- **导入**：上传基础数据包，异步导入并查看结果；权限 `platform_data.manage`。
- **适用场景**：新环境初始化、跨环境迁移基础配置。
""",
            },
            {
                "title": "模型配置与问答模型解析",
                "sort_order": 40,
                "content": """# 模型配置与问答模型解析

## 模型配置
- 模型类型：`chat`、`embedding`、`rerank`、`vllm`、`asr`。
- 作用域：`personal`（个人级，仅自己可见）、`system`（系统级，管理员维护）。
- API Key 使用 AES-256-GCM 加密存储，列表仅返回掩码。
- 支持设为默认、复制、测试连接。

## 问答模型解析
- 解析链：个人默认 > 系统默认 > 环境变量兜底（`OPENAI_BASE_URL`/`OPENAI_API_KEY`/`OPENAI_MODEL` 等）。
- 问答时显式 `model_id` 优先；否则取可见默认 `chat` 模型，无则取首个。
- 未配置时抛出 `AiChatNotConfiguredError`，提示在「模型配置」中添加对话模型并设为默认。

## 图片输入
- 模型支持 vision 时直接传图；否则调用视觉模型生成描述（describe）；都不支持则拒绝。
""",
            },
        ],
    },
]


def seed_knowledge_documents(
    db: Session, *, force: bool = False
) -> tuple[int, int, int]:
    """幂等写入系统知识章节与文档。

    返回 (created, updated, unchanged)。默认只补齐缺失项；force=True 时
    覆盖已有章节/文档的默认内容与排序。
    """
    created = 0
    updated = 0
    unchanged = 0

    root = db.scalar(
        select(DocumentChapter).where(
            DocumentChapter.name == KNOWLEDGE_ROOT_NAME,
            DocumentChapter.parent_id.is_(None),
        )
    )
    if root is None:
        root = DocumentChapter(
            name=KNOWLEDGE_ROOT_NAME,
            description=KNOWLEDGE_ROOT_DESCRIPTION,
            parent_id=None,
            sort_order=0,
        )
        db.add(root)
        db.flush()
        created += 1
    elif force and (
        root.description != KNOWLEDGE_ROOT_DESCRIPTION or root.sort_order != 0
    ):
        root.description = KNOWLEDGE_ROOT_DESCRIPTION
        root.sort_order = 0
        updated += 1
    else:
        unchanged += 1

    for chapter_def in KNOWLEDGE_CHAPTERS:
        chapter_name = str(chapter_def["name"])
        chapter_description = str(chapter_def.get("description") or "")
        chapter_sort = int(chapter_def.get("sort_order") or 0)
        chapter = db.scalar(
            select(DocumentChapter).where(
                DocumentChapter.name == chapter_name,
                DocumentChapter.parent_id == root.id,
            )
        )
        if chapter is None:
            chapter = DocumentChapter(
                name=chapter_name,
                description=chapter_description,
                parent_id=root.id,
                sort_order=chapter_sort,
            )
            db.add(chapter)
            db.flush()
            created += 1
        elif force and (
            chapter.description != chapter_description
            or chapter.sort_order != chapter_sort
        ):
            chapter.description = chapter_description
            chapter.sort_order = chapter_sort
            updated += 1
        else:
            unchanged += 1

        for doc_def in chapter_def.get("documents") or []:
            title = str(doc_def["title"])
            content = str(doc_def["content"])
            sort_order = int(doc_def.get("sort_order") or 0)
            document = db.scalar(
                select(Document).where(
                    Document.title == title,
                    Document.chapter_id == chapter.id,
                )
            )
            if document is None:
                db.add(
                    Document(
                        title=title,
                        content=content,
                        chapter_id=chapter.id,
                        sort_order=sort_order,
                        status="published",
                    )
                )
                created += 1
            elif force and (
                document.content != content
                or document.sort_order != sort_order
                or document.status != "published"
            ):
                document.content = content
                document.sort_order = sort_order
                document.status = "published"
                updated += 1
            else:
                unchanged += 1

    db.flush()
    return created, updated, unchanged


__all__ = [
    "KNOWLEDGE_CHAPTERS",
    "KNOWLEDGE_ROOT_NAME",
    "seed_knowledge_documents",
]
