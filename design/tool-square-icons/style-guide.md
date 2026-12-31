# LP 平台 · 工具广场图标风格规范

> 版本 v1.2 · 2026-12-31 · 维护：图标设计（高象素）· v1.2 扩至 63 枚并对齐主题 1.5 新中性色阶
> 适用范围：LP 平台工具广场、侧边导航及各功能入口、模块标签、市场广场卡片的图标资产。
> 配套资产：`svg/*.svg`（14 枚生产级可编辑图标）、`lp-tool-icons.tsx`（React 组件封装）、`preview.html`（可视化预览）。

---

## 1. 风格定位

| 维度 | 定调 |
| --- | --- |
| 风格关键词 | 轻商务 · 科技感 · 线性（Outlined） |
| 视觉基调 | 单一线性描边 + **至多一处**品牌色强调元素 |
| 情感诉求 | 专业、可靠、克制；电力行业语义优先，装饰性其次 |
| 禁止项 | 渐变、阴影、描边宽度混用、多色填充（品牌蓝以外）、文字嵌入图标 |

一致性优先于个性：单枚图标再精美，若破坏整套统一观感，必须回炉调整。

## 2. 网格与安全区

- **网格基准**：`viewBox="0 0 24 24"`，禁止使用其他基准。
- **安全区**：主体内容落在 3~21 的 18×18 区域内（出血元素如基线可到 2.5~21.5）。
- **Keyline**：
  - 圆形基准：圆心 (12,12)，r = 9；
  - 方形基准：4~20；
  - 竖向矩形：宽 16（x 4~20）；横向矩形：高 16。
- **视觉重心**：几何中心 (12,12)；非对称构图（如风机、山体）以视觉重量配平。

## 3. 线条与圆角

| 项目 | 规范值 |
| --- | --- |
| 描边宽度 | **1.75**（24 网格下唯一线宽；不得混用 1 / 2） |
| 端点 | `stroke-linecap="round"` |
| 拐角 | `stroke-linejoin="round"` |
| 圆角矩形半径 | r = 2（小元素）~ 3（大容器） |
| 最小细节 | 任何开口/间隙 ≥ 1.5；最小圆 r ≥ 0.9 |
| 锚点 | 无冗余锚点；路径闭合处不重叠双描 |

### 3.5 精修工艺规则（v1.1 增补，审校必查）

1. **基线统一**：凡带地面线/底边支点的图标，底边统一落在 **y = 20.5**（tower / power-lines / wind / elevation 等），禁止 19.5 / 21 / 21.5 混用；唯一例外是独立悬空对象（如齿轮、磁贴）。
2. **波形对称**：正弦/脉冲类曲线的上峰与下谷振幅必须相等（控制点对称），禁止上大下小的歪波。
3. **弧段合法**：圆弧的弦长不得大于直径（SVG 会静默缩放半径导致形状偏离设计）。缩放绘制时用 `transform + stroke-width 反向补偿`（如 scale(0.85) 时 stroke-width = 1.75 / 0.85 ≈ 2.06）。
4. **间隙一致**：同一图标内的平行间隙使用同一数值（如风机三叶与轮毂间隙统一 0.5）；元素与元素之间的功能性间隙统一 1.5~2。
5. **无断头笔画**：开放曲线的末端必须有归宿（接元素、贴边缘或成为有意义的收尾），禁止悬空断头。
6. **笔画密度上限**：单枚图标笔画（path/基本形）数 ≤ 14；超出时优先删细节而非缩细节。

## 4. 填充与层次

- 默认**无填充**（stroke-only）。
- 允许的小面积填充仅限：实心点（热力点、轮毂、瞳孔）、强调形状（AI 星芒），面积 ≤ 网格 5%。
- 强调色按「一图一组强调」控制：**强调色元素组 ≤ 1 组**（组内允许同一形状拆分为多段笔画，如箭头杆+箭头头、锁孔圆+锁孔柄、三枚同语义滑块），不得出现两组语义无关的强调元素。

## 5. 色彩语义

| 用途 | 色值 | 说明 |
| --- | --- | --- |
| 主描边 | `currentColor` | 继承上下文文本色，默认呈现 `#1A2536`（主题 1.5 墨色正文） |
| 品牌强调 | `#3261CE` | 平台主色（主题 1.5 未变更），用于单一强调元素（箭头、波形、星芒等） |
| 成功 | `#52C41A` | 仅状态类场景 |
| 警告 | `#FAAD14` | 仅状态类场景 |
| 错误/危险 | `#FF4D4F` | 仅状态类场景 |
| 禁用 | 继承 + `opacity: .35` | 不换灰色值，统一用透明度 |
| 浅底衬 | `#3261CE` @ 8% | 选中态卡片底衬，不做进 SVG |

**主题联动规则（2026-12-31 主题 1.5「高级感配色」校准）**

- 主描边**必须**用 `currentColor`，SVG 内禁止写死正文色值——主题中性色阶调整时图标零成本跟随。
- 强调色与 `--ant-color-primary` 对齐；若未来主色变更，仅需全局替换强调色一处（SVG/TSX/规范三处同步）。
- 主题 1.5 变更对照：正文 `#1A2536→#1A2536`、次级 `#5B6B82→#5B6B82`、页面底 `#EFF4F9→#F5F7FA`、填充 `#EFF4F9→#F1F5FA`、边框 `#E3E9EF→#E7ECF3`、组件圆角 `6→8`、阴影转 hairline。图标内部圆角（r=2~3）为图标自身形状语言，不随组件圆角联动。
- 本次校验结论：主色未变 → 全部 63 枚 SVG **无需改动**，仅规范与演示页引用的默认呈现色更新为 `#1A2536`。

## 6. 状态规范

| 状态 | 表现 | 实现方式 |
| --- | --- | --- |
| 默认 | `currentColor`（#1A2536） | 无 |
| 悬停 | `color: #3261CE` | CSS `:hover` 改 color |
| 选中 | `color: #3261CE` + 8% 品牌蓝底衬 | CSS + 卡片背景 |
| 禁用 | `opacity: .35` | CSS |
| 加载 | 外圈旋转 600ms linear | 外层容器动画，不动 SVG |

因主描边为 `currentColor`，全部状态切换只靠 `color`/`opacity` 驱动，无需多套资源。

## 7. 尺寸档位

| 档位 | 场景 |
| --- | --- |
| 16 | 菜单项、面包屑、行内操作 |
| 20 | 按钮、标签页 |
| **24** | 标准（工具广场默认、列表入口） |
| 32 | 广场卡片、模块标签 |
| 48 | 空状态、引导页、落地页 |

1.75 线宽在 16px 渲染约 1.17px，仍保持清晰；若在低分屏出现发虚，允许该档位统一加 `stroke-width: 2`（通过 CSS 覆盖，不改源文件）。

## 8. 命名与交付约定

- **文件名**：`lp-tool-{slug}.svg`，slug 全小写 kebab-case（如 `lp-tool-lightning-calc.svg`）。
- **分组 id**：`lp-tool/{slug}`（便于 Figma/设计工具中定位）。
- **组件名**：`LpToolIcon{PascalCase}`（如 `LpToolIconLightningCalc`），统一从 `lp-tool-icons.tsx` 导出。
- **可访问性**：`role="img"` + `aria-label`（中文名称）。
- **改图规则**：SVG 源文件与 tsx 路径定义两处同步修改；以 SVG 为准，tsx 由 SVG 转译。

## 9. 落地接入

1. 将 `lp-tool-icons.tsx` 复制到 `web/src/lib/`（或按团队目录约定放置）。
2. 工具广场卡片渲染：
   ```tsx
   <LpToolIcon name="lightning-calc" size={32} style={{ color: "#1A2536" }} />
   ```
3. 需要登记到菜单图标选择器（`icon-registry.ts` / IconPicker）时，以 `LpToolIcon*` 组件作为独立分组「LP 工具广场」追加，不与 AntD 图标混排在同一分组。
4. 语义冲突处理：若同一语义 AntD 图标已被菜单大量使用，工具广场侧仍使用本套专属图标，二者允许短暂并存。

## 10. AI 提示词模板（批量产出用）

新增图标时使用以下模板保证风格不漂移（适用 ImageGen/SVG 生成模型）：

```
在 24×24 网格上设计一枚线性 UI 图标「{名称，如：绝缘子监测}」，输出生产级可编辑 SVG：
- 风格：轻商务+科技感，纯线性描边（stroke），默认无填充
- 线宽 1.75，linecap/linejoin 均为 round；圆角矩形半径 2~3
- 主体内容置于 3~21 安全区，视觉重心 (12,12)，描边总长与参考图标相近
- 主形状描边用 currentColor；仅允许一个强调元素使用 #3261CE
  （描边或面积 ≤5% 的小填充，如箭头/波形/星芒）
- 不得出现：渐变、阴影、第二线宽、文字、位图效果、冗余锚点
- SVG 要求：viewBox="0 0 24 24"，<g id="lp-tool/{slug}"> 包裹，
  role="img" aria-label="{中文名}"
- 同组参考图标：lp-tool-lightning-calc、lp-tool-waveform-analysis（保持视觉重量一致）
```

负向提示词（negative）：`gradient, shadow, filled body, text, photo, double stroke width, complex details`。

## 11. 新增/审校清单（Checklist）

- [ ] viewBox 是否为 `0 0 24 24`，主体是否在安全区内
- [ ] 线宽是否唯一（1.75），端点/拐角是否 round
- [ ] 是否「一图一强调」，强调色是否仅 #3261CE
- [ ] 路径是否闭合、有无重叠双描或冗余锚点
- [ ] 16/24/48 三档缩放渲染是否清晰（重点查最小细节）
- [ ] 与同组图标并排时视觉重量是否均衡
- [ ] 文件名、分组 id、aria-label 是否符合第 8 节约定
- [ ] 商标/版权风险：不得使用真实电力品牌 Logo、认证标志图形

## 12. 资产清单（71 枚 · 全功能域 + 界面状态 + 字段与操作语义）

### 广场与业务计算（18 枚）

| 文件 | 语义 | 对应系统功能 |
| --- | --- | --- |
| lp-tool-square.svg | 工具广场入口 | 工具广场 |
| lp-tool-lightning-calc.svg | 防雷计算 | 防雷分析 /fl-analysis |
| lp-tool-atp-simulation.svg | ATP 电磁暂态仿真 | ATP 模型 /atp-models |
| lp-tool-waveform-analysis.svg | 波形分析 | 波形分析 |
| lp-tool-fault-replay.svg | 故障复现 | 故障复现 /fault-recurrence |
| lp-tool-fault-analysis.svg | 故障分析 | 故障分析 /fault-analysis |
| lp-tool-lightning-density.svg | 地闪密度·线路 | 地闪密度统计（线路）/lightning-distribution |
| lp-tool-wind-lightning-density.svg | 地闪密度·风电 | 地闪密度统计（风电）/wind-lightning-density |
| lp-tool-lightning-currents.svg | 雷电流回填 | 雷电流 /lightning-currents |
| lp-tool-lightning-retrofit.svg | 防雷改造 | 防雷改造 /lightning-retrofit |
| lp-tool-lightning-tower.svg | 杆塔雷击 | 杆塔雷电视图 /lightning-tower |
| lp-tool-traveling-wave.svg | 行波 | 行波 /traveling-wave |
| lp-tool-elevation.svg | 高程数据 | 高程数据 /elevation |
| lp-tool-elevation-records.svg | 高程记录 | 高程记录 /elevation-records |
| lp-tool-wind-turbine.svg | 风机计算 | 风机计算 /wind-turbine-calc |
| lp-tool-wind-farm-calc.svg | 风电场计算 | 风电场计算 /wind-farm-calc |
| lp-tool-wind-data-prep.svg | 风数据预处理 | 风数据预处理 /wind-data-prep |
| lp-tool-report.svg | 报告中心 | 计算报告导出 |

### ATP 与计算引擎（5 枚）

| 文件 | 语义 | 对应系统功能 |
| --- | --- | --- |
| lp-tool-matlab-engine.svg | MATLAB 引擎 | MATLAB 引擎 /matlab-engine |
| lp-tool-atp-params.svg | ATP 参数 | ATP 参数 /atp-params |
| lp-tool-atp-param-templates.svg | ATP 参数模板 | 参数模板 /atp-param-templates |
| lp-tool-atp-test-sets.svg | ATP 测试集 | 测试集 /atp-test-sets |
| lp-tool-atp-test-lines.svg | ATP 测试线路 | 测试线路 /atp-test-lines |

### 基础数据与文件（9 枚）

| 文件 | 语义 | 对应系统功能 |
| --- | --- | --- |
| lp-tool-power-lines.svg | 线路管理 | 线路 /power-lines |
| lp-tool-tower-models.svg | 杆塔模型 | 杆塔模型 /tower-models |
| lp-tool-platform-data.svg | 平台数据 | 平台数据 /platform-data |
| lp-tool-dimensions.svg | 维度管理 | 维度 /dimensions |
| lp-tool-data-import.svg | 数据导入 | 平台数据·导入 |
| lp-tool-data-export.svg | 数据导出 | 平台数据·导出 |
| lp-tool-files.svg | 文件管理 | 文件 /files |
| lp-tool-documents.svg | 文档管理 | 文档 /documents |
| lp-tool-docs-view.svg | 文档查看 | 文档查看 /docs-view |

### AI（2 枚）

| 文件 | 语义 | 对应系统功能 |
| --- | --- | --- |
| lp-tool-ai-assistant.svg | AI 助手 | AI 对话/智能助手 /ai-chat |
| lp-tool-ai-models.svg | AI 模型管理 | AI 模型 /ai-models |

### 系统管理（13 枚）

| 文件 | 语义 | 对应系统功能 |
| --- | --- | --- |
| lp-tool-overview.svg | 系统总览 | 总览 /overview |
| lp-tool-users.svg | 用户管理 | 用户 /users |
| lp-tool-roles.svg | 权限管理 | 角色 /roles |
| lp-tool-menus.svg | 菜单管理 | 菜单 /menus |
| lp-tool-system-params.svg | 系统参数 | 系统参数 /system-params |
| lp-tool-system-messages.svg | 消息通知 | 系统消息 /system-messages |
| lp-tool-syslog.svg | 审计日志 | 审计日志 /syslog |
| lp-tool-task-schedule.svg | 任务调度 | 任务调度（通用时钟） |
| lp-tool-scheduled-tasks.svg | 定时任务 | 定时任务 /scheduled-tasks |
| lp-tool-task-monitor.svg | 任务监控 | 任务监控 /task-monitor |
| lp-tool-workers.svg | 计算节点 | 计算节点 /workers |
| lp-tool-icon-library.svg | 图标库 | 图标管理 /icons |
| lp-tool-settings.svg | 系统配置 | 系统配置（通用） |

### 界面与状态语义（16 枚 · v1.2 现场 UI 调研补充）

依据 2026-12-31 对线上系统（111.170.33.2:3032）总览、列表、AI 问答、用户/菜单管理等页面的实地调研补充，覆盖列表页筛选字段、任务状态与通用操作语义。

| 文件 | 语义 | 对应系统场景 |
| --- | --- | --- |
| lp-tool-voltage-level.svg | 电压等级 | 列表筛选「电压等级」/线路卡片字段 |
| lp-tool-fault-phase.svg | 故障相 | 故障分析卡片「故障项 A/B/C」 |
| lp-tool-reclosing.svg | 重合闸 | 故障分析卡片「重合闸：成功/失败」 |
| lp-tool-location-tag.svg | 地点标签 | 地闪密度记录「地点标示」 |
| lp-tool-sample-points.svg | 有效点数 | 地闪密度记录「有效点数」 |
| lp-tool-ng-value.svg | 整体Ng | 地闪密度记录「整体 Ng 密度值」 |
| lp-tool-line-length.svg | 估算长度 | 线路卡片「估算长度 km」 |
| lp-tool-version-tag.svg | 版本标签 | ATP 模型卡片「版本 V1」 |
| lp-tool-tag.svg | 标签 | ATP 模型/数据文件「标签」筛选 |
| lp-tool-card-view.svg | 卡片视图 | 全系统列表页「卡片视图/列表视图」切换 |
| lp-tool-list-view.svg | 列表视图 | 全系统列表页视图切换 |
| lp-tool-status-processing.svg | 处理中 | 任务卡片「处理中」+ 进度条 |
| lp-tool-status-success.svg | 已完成 | 任务/分析「已完成」状态 |
| lp-tool-status-failed.svg | 失败 | 任务失败态 |
| lp-tool-refresh.svg | 刷新 | 列表页查询/刷新操作 |
| lp-tool-logout.svg | 退出登录 | 顶部栏用户菜单 |

### 字段与操作语义（8 枚 · v1.3 字段行统一补充）

依据卡片字段行（采样点数/峰值/极性/回游线路数等）仍混用 AntD 图标的问题补充，替换 NumberOutlined/ThunderboltOutlined/SwapOutlined/NodeIndexOutlined/HistoryOutlined/SearchOutlined/PlusOutlined。复用规则：导入时间→`task-schedule`（时钟）、杆塔总数→`tower-models`、电压等级→`voltage-level`、估算长度→`line-length`、标签→`tag`。

| 文件 | 语义 | 替换的 AntD 图标 |
| --- | --- | --- |
| lp-tool-sample-count.svg | 采样点数/数量 | NumberOutlined |
| lp-tool-peak-value.svg | 峰值（kA） | ThunderboltOutlined |
| lp-tool-polarity.svg | 极性（正/负） | SwapOutlined |
| lp-tool-return-lines.svg | 回游线路数 | NodeIndexOutlined |
| lp-tool-result-count.svg | 结果数/统计 | BarChartOutlined 类 |
| lp-tool-history-record.svg | 历史记录/版本沿革 | HistoryOutlined |
| lp-tool-search.svg | 搜索/查询 | SearchOutlined |
| lp-tool-plus.svg | 新建 | PlusOutlined |

### 操作按钮语义（10 枚 · v1.4 按钮图标统一补充）

覆盖全系统操作按钮/下拉菜单/输入框前缀中的 AntD 通用图标。复用规则：搜索→`search`、新建→`plus`、完成→`status-success`、详情/附件→`documents`、下载/导入→`data-import`（下行）、上传/导出→`data-export`（上行）、重载/同步→`refresh`、卡片视图→`card-view`、用户前缀→`users`、注销/关机→`logout`。保留项：`LoadingOutlined`（AntD spin 动画）不替换。

| 文件 | 语义 | 替换的 AntD 图标 |
| --- | --- | --- |
| lp-tool-eye.svg | 查看 | EyeOutlined |
| lp-tool-edit.svg | 编辑 | EditOutlined |
| lp-tool-more.svg | 更多操作 | MoreOutlined |
| lp-tool-delete.svg | 删除 | DeleteOutlined |
| lp-tool-send.svg | 发送/提交/执行 | SendOutlined |
| lp-tool-question.svg | 帮助/说明 | QuestionCircleOutlined |
| lp-tool-link.svg | 外链/关联 | LinkOutlined |
| lp-tool-stop.svg | 终止/停止 | StopOutlined |
| lp-tool-copy.svg | 复制 | CopyOutlined |
| lp-tool-key.svg | 密钥/密码 | KeyOutlined |
