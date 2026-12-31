# -*- coding: utf-8 -*-
"""组装工具广场图标预览页：读取 svg/*.svg 内联进 preview.html"""
import glob, io, os, re

BASE = os.path.dirname(os.path.abspath(__file__))
SVG_DIR = os.path.join(BASE, "svg")

META = [
    # ── 广场与业务计算 ──
    ("square", "工具广场", "lp-tool-square"),
    ("lightning-calc", "防雷计算", "lp-tool-lightning-calc"),
    ("atp-simulation", "ATP 电磁暂态仿真", "lp-tool-atp-simulation"),
    ("waveform-analysis", "波形分析", "lp-tool-waveform-analysis"),
    ("fault-replay", "故障复现", "lp-tool-fault-replay"),
    ("fault-analysis", "故障分析", "lp-tool-fault-analysis"),
    ("lightning-density", "地闪密度·线路", "lp-tool-lightning-density"),
    ("wind-lightning-density", "地闪密度·风电", "lp-tool-wind-lightning-density"),
    ("lightning-currents", "雷电流回填", "lp-tool-lightning-currents"),
    ("lightning-retrofit", "防雷改造", "lp-tool-lightning-retrofit"),
    ("lightning-tower", "杆塔雷击", "lp-tool-lightning-tower"),
    ("traveling-wave", "行波", "lp-tool-traveling-wave"),
    ("elevation", "高程数据", "lp-tool-elevation"),
    ("elevation-records", "高程记录", "lp-tool-elevation-records"),
    ("wind-turbine", "风机计算", "lp-tool-wind-turbine"),
    ("wind-farm-calc", "风电场计算", "lp-tool-wind-farm-calc"),
    ("wind-data-prep", "风数据预处理", "lp-tool-wind-data-prep"),
    ("report", "报告中心", "lp-tool-report"),
    # ── ATP / 计算引擎 ──
    ("matlab-engine", "MATLAB 引擎", "lp-tool-matlab-engine"),
    ("atp-params", "ATP 参数", "lp-tool-atp-params"),
    ("atp-param-templates", "ATP 参数模板", "lp-tool-atp-param-templates"),
    ("atp-test-sets", "ATP 测试集", "lp-tool-atp-test-sets"),
    ("atp-test-lines", "ATP 测试线路", "lp-tool-atp-test-lines"),
    # ── 基础数据 ──
    ("power-lines", "线路管理", "lp-tool-power-lines"),
    ("tower-models", "杆塔模型", "lp-tool-tower-models"),
    ("platform-data", "平台数据", "lp-tool-platform-data"),
    ("dimensions", "维度管理", "lp-tool-dimensions"),
    ("data-import", "数据导入", "lp-tool-data-import"),
    ("data-export", "数据导出", "lp-tool-data-export"),
    ("files", "文件管理", "lp-tool-files"),
    ("documents", "文档管理", "lp-tool-documents"),
    ("docs-view", "文档查看", "lp-tool-docs-view"),
    # ── AI ──
    ("ai-assistant", "AI 助手", "lp-tool-ai-assistant"),
    ("ai-models", "AI 模型管理", "lp-tool-ai-models"),
    # ── 系统管理 ──
    ("overview", "系统总览", "lp-tool-overview"),
    ("users", "用户管理", "lp-tool-users"),
    ("roles", "权限管理", "lp-tool-roles"),
    ("menus", "菜单管理", "lp-tool-menus"),
    ("system-params", "系统参数", "lp-tool-system-params"),
    ("system-messages", "消息通知", "lp-tool-system-messages"),
    ("syslog", "审计日志", "lp-tool-syslog"),
    ("task-schedule", "任务调度", "lp-tool-task-schedule"),
    ("scheduled-tasks", "定时任务", "lp-tool-scheduled-tasks"),
    ("task-monitor", "任务监控", "lp-tool-task-monitor"),
    ("workers", "计算节点", "lp-tool-workers"),
    ("icon-library", "图标库", "lp-tool-icon-library"),
    ("settings", "系统配置", "lp-tool-settings"),
    # ── 界面与状态语义（v1.2 现场 UI 调研补充）──
    ("voltage-level", "电压等级", "lp-tool-voltage-level"),
    ("fault-phase", "故障相", "lp-tool-fault-phase"),
    ("reclosing", "重合闸", "lp-tool-reclosing"),
    ("location-tag", "地点标签", "lp-tool-location-tag"),
    ("sample-points", "有效点数", "lp-tool-sample-points"),
    ("ng-value", "整体Ng", "lp-tool-ng-value"),
    ("line-length", "估算长度", "lp-tool-line-length"),
    ("version-tag", "版本标签", "lp-tool-version-tag"),
    ("tag", "标签", "lp-tool-tag"),
    ("card-view", "卡片视图", "lp-tool-card-view"),
    ("list-view", "列表视图", "lp-tool-list-view"),
    ("status-processing", "处理中", "lp-tool-status-processing"),
    ("status-success", "已完成", "lp-tool-status-success"),
    ("status-failed", "失败", "lp-tool-status-failed"),
    ("refresh", "刷新", "lp-tool-refresh"),
    ("logout", "退出登录", "lp-tool-logout"),
    # ── 字段与操作语义（v1.3 字段行统一补充）──
    ("sample-count", "采样点数", "lp-tool-sample-count"),
    ("peak-value", "峰值（kA）", "lp-tool-peak-value"),
    ("polarity", "极性", "lp-tool-polarity"),
    ("return-lines", "回游线路数", "lp-tool-return-lines"),
    ("result-count", "结果数", "lp-tool-result-count"),
    ("history-record", "历史记录", "lp-tool-history-record"),
    ("search", "搜索", "lp-tool-search"),
    ("plus", "新建", "lp-tool-plus"),
    ("eye", "查看", "lp-tool-eye"),
    ("edit", "编辑", "lp-tool-edit"),
    ("more", "更多", "lp-tool-more"),
    ("delete", "删除", "lp-tool-delete"),
    ("send", "发送", "lp-tool-send"),
    ("question", "帮助", "lp-tool-question"),
    ("link", "链接", "lp-tool-link"),
    ("stop", "终止", "lp-tool-stop"),
    ("copy", "复制", "lp-tool-copy"),
    ("key", "密钥", "lp-tool-key"),
]

def load(slug):
    path = os.path.join(SVG_DIR, "lp-tool-%s.svg" % slug)
    with io.open(path, "r", encoding="utf-8") as f:
        return f.read()

def inner(svg_text):
    """取 <svg>…</svg> 的内部内容（去掉 title/comment）"""
    m = re.search(r"<svg[^>]*>([\s\S]*)</svg>", svg_text)
    body = m.group(1)
    body = re.sub(r"<!--[\s\S]*?-->", "", body)
    body = re.sub(r"<title>[\s\S]*?</title>", "", body).strip()
    return body

cards, states = [], []
for slug, name, fid in META:
    body = inner(load(slug))
    cards.append(
        '<div class="card"><div class="icon" style="color:#1A2536"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" role="img" aria-label="%s">%s</svg></div>'
        '<div class="cname">%s</div><div class="cfile">lp-tool-%s.svg</div></div>' % (name, body, name, slug)
    )
    states.append(
        '<div class="state-item"><span class="st st-default"><svg viewBox="0 0 24 24" width="28" height="28" fill="none">%s</svg>默认</span>'
        '<span class="st st-hover"><svg viewBox="0 0 24 24" width="28" height="28" fill="none">%s</svg>悬停</span>'
        '<span class="st st-active"><svg viewBox="0 0 24 24" width="28" height="28" fill="none">%s</svg>选中</span>'
        '<span class="st st-disabled"><svg viewBox="0 0 24 24" width="28" height="28" fill="none">%s</svg>禁用</span></div>'
        % (body, body, body, body)
    )

size_html = "".join(
    '<div class="size-item"><svg viewBox="0 0 24 24" width="%d" height="%d" fill="none" style="color:#1A2536">%s</svg><span>%dpx</span></div>' % (n, n, inner(load("lightning-calc")), n)
    for n in (16, 20, 24, 32, 48)
)
state_html = "".join(states)

PROMPT = """在 24×24 网格上设计一枚线性 UI 图标「{名称}」，输出生产级可编辑 SVG：
- 风格：轻商务+科技感，纯线性描边（stroke），默认无填充
- 线宽 1.75，linecap/linejoin 均为 round；圆角矩形半径 2~3
- 主体内容置于 3~21 安全区，视觉重心 (12,12)
- 主形状描边用 currentColor；仅一个强调元素使用 #3261CE
- 禁止：渐变、阴影、第二线宽、文字、位图效果、冗余锚点
- SVG：viewBox="0 0 24 24"，&lt;g id="lp-tool/{slug}"&gt; 包裹，role="img" aria-label="{中文名}"
- 同组参考：lp-tool-lightning-calc、lp-tool-waveform-analysis"""

html = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LP 工具广场 · 图标风格规范预览</title>
<style>
  :root {
    --brand: #3261CE; --ink: #1A2536; --ink-2: #5B6B82;
    --bg: #EFF4F9; --panel: #FFFFFF; --border: #E3E9EF;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; background: var(--bg); color: var(--ink); padding: 40px 48px 80px; }
  .hero { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 32px 36px; margin-bottom: 24px; }
  .hero h1 { font-size: 22px; margin-bottom: 8px; }
  .hero .sub { color: var(--ink-2); font-size: 13px; }
  .tags { margin-top: 16px; display: flex; gap: 8px; flex-wrap: wrap; }
  .tag { font-size: 12px; color: var(--brand); background: rgba(50,97,206,.08); border: 1px solid rgba(50,97,206,.25); padding: 4px 12px; border-radius: 999px; }
  section { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 28px 32px; margin-bottom: 24px; }
  section h2 { font-size: 16px; margin-bottom: 4px; }
  section .desc { color: var(--ink-2); font-size: 13px; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; }
  .card { border: 1px solid var(--border); border-radius: 10px; padding: 18px 10px 14px; text-align: center; transition: all .15s; background: var(--panel); }
  .card:hover { border-color: var(--brand); box-shadow: 0 4px 14px rgba(50,97,206,.12); transform: translateY(-2px); }
  .card:hover .icon { color: var(--brand) !important; }
  .icon { display: flex; justify-content: center; margin-bottom: 10px; }
  .cname { font-size: 13px; font-weight: 600; }
  .cfile { font-size: 11px; color: var(--ink-2); margin-top: 3px; font-family: Consolas, monospace; }
  .sizes { display: flex; align-items: flex-end; gap: 36px; flex-wrap: wrap; }
  .size-item { display: flex; flex-direction: column; align-items: center; gap: 10px; }
  .size-item span { font-size: 12px; color: var(--ink-2); }
  .state-item { display: flex; gap: 40px; align-items: center; padding: 14px 0; border-bottom: 1px dashed var(--border); flex-wrap: wrap; }
  .state-item:last-child { border-bottom: none; }
  .st { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; }
  .st-hover { color: var(--brand); }
  .st-active { color: var(--brand); background: rgba(50,97,206,.08); padding: 6px 12px; border-radius: 8px; }
  .st-disabled { opacity: .35; }
  .swatches { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
  .sw { display: flex; align-items: center; gap: 10px; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px; }
  .dot { width: 26px; height: 26px; border-radius: 6px; flex-shrink: 0; }
  pre { background: #F6F8FB; border: 1px solid var(--border); border-radius: 8px; padding: 16px 18px; font-size: 12px; line-height: 1.7; font-family: Consolas, monospace; white-space: pre-wrap; color: var(--ink); }
  .rules { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; font-size: 13px; }
  .rules div { padding: 8px 0; border-bottom: 1px dashed var(--border); display: flex; justify-content: space-between; }
  .rules b { font-weight: 600; color: var(--ink); }
  .rules span { color: var(--ink-2); font-family: Consolas, monospace; }
  @media (max-width: 800px) { body { padding: 20px 16px 60px; } .rules { grid-template-columns: 1fr; } }
</style>
</head>
<body>

<div class="hero">
  <h1>LP 工具广场 · 图标风格规范 v1.0</h1>
  <div class="sub">24×24 网格 · 1.75 线宽 · round 端点 · 主描边 currentColor + 单一品牌色强调 · 81 枚生产级可编辑 SVG</div>
  <div class="tags">
    <span class="tag">轻商务</span><span class="tag">科技感</span><span class="tag">线性 Outlined</span>
    <span class="tag">一图一强调</span><span class="tag">currentColor 状态驱动</span>
  </div>
</div>

<section>
  <h2>一、图标资产总览（81 枚 · 覆盖系统全部功能域）</h2>
  <div class="desc">悬停查看 hover 态（品牌蓝）。命名：lp-tool-{slug}.svg，组件：LpToolIcon{PascalCase}。</div>
  <div class="grid">%CARDS%</div>
</section>

<section>
  <h2>二、网格与核心参数</h2>
  <div class="desc">所有图标共用同一套锚点参数，保证并排时视觉重量一致。</div>
  <div class="rules">
    <div><b>网格基准</b><span>viewBox 0 0 24 24</span></div>
    <div><b>安全区</b><span>3 ~ 21（出血可至 2.5~21.5）</span></div>
    <div><b>描边宽度</b><span>1.75（唯一线宽）</span></div>
    <div><b>端点 / 拐角</b><span>round / round</span></div>
    <div><b>圆角矩形</b><span>r = 2 ~ 3</span></div>
    <div><b>最小间隙</b><span>≥ 1.5</span></div>
    <div><b>主描边</b><span>currentColor（#1A2536）</span></div>
    <div><b>品牌强调</b><span>#3261CE（一图一处）</span></div>
  </div>
</section>

<section>
  <h2>三、尺寸档位</h2>
  <div class="desc">16 菜单/行内 · 20 按钮 · 24 标准 · 32 广场卡片 · 48 空状态/引导。以「防雷计算」为例：</div>
  <div class="sizes">%SIZES%</div>
</section>

<section>
  <h2>四、状态规范</h2>
  <div class="desc">状态切换仅靠 CSS 的 color / opacity 驱动（主描边为 currentColor），无需多套资源。</div>
  %STATES%
</section>

<section>
  <h2>五、色彩语义</h2>
  <div class="desc">语义色仅用于状态类场景；图标本体不引入多色填充。</div>
  <div class="swatches">
    <div class="sw"><span class="dot" style="background:#1A2536"></span>主文本 / 默认描边 #1A2536</div>
    <div class="sw"><span class="dot" style="background:#3261CE"></span>品牌强调 #3261CE</div>
    <div class="sw"><span class="dot" style="background:rgba(50,97,206,.08);border:1px solid rgba(50,97,206,.25)"></span>选中底衬 #3261CE @ 8%</div>
    <div class="sw"><span class="dot" style="background:#52C41A"></span>成功 #52C41A</div>
    <div class="sw"><span class="dot" style="background:#FAAD14"></span>警告 #FAAD14</div>
    <div class="sw"><span class="dot" style="background:#FF4D4F"></span>错误 #FF4D4F</div>
    <div class="sw"><span class="dot" style="background:#5B6B82"></span>次要文本 #5B6B82</div>
    <div class="sw"><span class="dot" style="background:#E3E9EF"></span>边框 / 分隔 #E3E9EF</div>
  </div>
</section>

<section>
  <h2>六、AI 提示词模板（新增图标复用）</h2>
  <div class="desc">替换「{名称} / {slug} / {中文名}」即可批量产出同风格图标；产出后按 Checklist 审校。</div>
  <pre>%PROMPT%</pre>
</section>

</body>
</html>
"""

html = html.replace("%CARDS%", "".join(cards))
html = html.replace("%SIZES%", size_html)
html = html.replace("%STATES%", state_html)
html = html.replace("%PROMPT%", PROMPT)

out = os.path.join(BASE, "preview.html")
with io.open(out, "w", encoding="utf-8") as f:
    f.write(html)
print("OK ->", out)
