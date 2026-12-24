"""ATPDraw 模型形态识别 + 上传包预检 + 7.3 参数段规范化。

## 为什么需要这个模块

老版 ATPDraw（6.x / 7.0 / 7.1）产物用 DBM 形态，几何通过 `.lib` 间接引用：

    $INCLUDE, D:\\ATP\\110\\ganzi\\fanji\\M123\\long.lib, X0245A, X0245B, X0245C $$

节点名写在 work.atp 里，`.lib` 内部是占位名 `IN___A`，LP 每轮
`dat → LCC → pch → pch_to_lib → lib` 重算几何，链路完整。

新版 ATPDraw（7.2+）产物用 `$INSERT` 形态，几何通过序号 pch 直接引用：

    $INSERT, D:\\ATP\\work\\results\\long3.pch

没有参数位、不排序，**节点名的唯一载体是 pch 脚卡**（前 24 列）。pch 由
ATPDraw 内置 LCC 生成，LP 无法命令行复现，因此几何只能随包上传、不能重算。

## 依据（2026-11-02 实测）

- `D:\\ATP` 全量 1101 个模型：618 个 `$INCLUDE + .lib`，483 个 `$INSERT + 序号 pch`
- 483 个里有 204 个跑不起来（pch 缺失 / 参数段残缺 / pch 被其他工程覆盖）
- 7.3 的 `$PARAMETER` 段有三处引擎不兼容：行尾 `$$`、整数无小数点、
  中间变量引用数超 `List31=10`；三处规范化后 `rc=0`、`pl4` 有波形
- **`$INSERT` 引用的 pch 缺失时引擎仍返回 rc=0、pl4=0 字节**，只在 `.lis` 里留
  `Failure to connect disk file in CIMAGE. Halt.` —— 所以 pch 完整性必须在上传口校验

## 模块职责边界

本模块只做「识别 + 检查 + 文本变换」，**不读数据库、不碰存储、不调引擎**。
调用方拿到 `PackageInspection` 后自行决定拒收（`has_error`）还是落库展示。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Iterable

# ── 形态常量 ────────────────────────────────────────────────────────────
FORMAT_LEGACY = "legacy"      # 6.x/7.0/7.1：$INCLUDE + .lib（DBM），几何可重算
FORMAT_INSERT = "insert"      # 7.2+：$INSERT + 序号 .pch，几何随包
FORMAT_EMBED = "embed"        # 7.2+ Enbed：几何直接内嵌进 work.atp，节点名烧死
FORMAT_PLAIN = "plain"        # 无 LCC 的纯 RLC 工程 / 手写文件

FORMAT_LABELS: dict[str, str] = {
    FORMAT_LEGACY: "旧版（$INCLUDE + .lib）",
    FORMAT_INSERT: "新版（$INSERT + .pch）",
    FORMAT_EMBED: "新版内嵌（几何烧死）",
    FORMAT_PLAIN: "无线路模型",
}

# 引擎代差说明：LP 用的 tpbig/mytpbig 均为 2003-09-19 源码，不认 ATPDraw 7.2+
# 引入的 `$$` 行尾注释语法，也不认 $PARAMETER 段里的整数写法。这三类形态现在
# 由导入预处理（strip_parameter_substitution）和运行期规范化各管一段，不再出预检提示。

# ── 正则 ────────────────────────────────────────────────────────────────
# $INSERT 卡：`$INSERT, D:\ATP\work\results\long3.pch`（逗号可有可无）
_INSERT_RE = re.compile(r"(?mi)^[ \t]*\$INSERT[ \t]*[,]?[ \t]*([^\s,]*)")

# $INCLUDE 卡引用 .lib（DBM 形态）
_INCLUDE_LIB_RE = re.compile(r"(?mi)^[ \t]*\$INCLUDE[ \t]*[,]?[^\n]*?\.lib\b")

# pch 分支头脚卡：`-1X0133AXXSS2A`（7.3 真实名）/ `-1IN___AOUT__A`（老式占位名）
# 编号 ≥10 时无负号（`10IN___JOUT__J`），故负号可选。
# 尾部要求至少 4 个 [A-Z0-9_]，避免把 `2E5` 这类数值行误判成脚卡。
_PCH_HEAD_RE = re.compile(r"^-?\d+[A-Z][A-Z0-9_]{3,}")

# $PARAMETER 段一行：`NAME =VALUE $$` / `NAME =NAME_I` / `NAME=VALUE`
_PARAM_LINE_RE = re.compile(
    r"^[ \t]*([A-Za-z][A-Za-z0-9_]*)[ \t]*=[ \t]*([^\s$]*)[ \t]*(?:\$\$.*)?$"
)
# 数值：必须接受尾点写法（老模型实测有 `RER001=5.` / `RELE10=7.`），
# 否则会被当成「别名引用标识符」而误报 E013。
_NUMERIC_RE = re.compile(r"^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")

# 四个标准几何源（LP 的 dat 命名约定）
STANDARD_DAT_NAMES: tuple[str, ...] = ("long", "short", "dahao", "xiaohao")
ENTRY_ATP_NAME = "work.atp"

# 中间变量命名：7.3 用 `NAMEI`（如 `U2I` / `REIAMPI` / `PHAGAI`），
# 别名则用下划线填充到固定宽度（如 `PHAGA_____` / `REHG______`）。
# 因此判据是「以 I 结尾且不以 _ 结尾」，不能简单用 `_I` 后缀（实测对不上）。
# 兜底再加一条「带行尾 $$」——7.3 的中间变量全部带 $$，别名全不带。
def _is_intermediate_name(name: str, line: str) -> bool:
    if "$$" in line:
        return True
    upper = name.upper()
    return upper.endswith("I") and not upper.endswith("_")


# ── 数据结构 ────────────────────────────────────────────────────────────
@dataclass(slots=True)
class Issue:
    """一条校验结论。level=error 拒收；level=warning 放行但列入待办。"""

    code: str
    level: str          # "error" | "warning"
    message: str        # 一句话说清"哪里不对"
    fix_hint: str       # 人工怎么改（必须可执行，不能是"请检查模型"）
    file: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "level": self.level,
            "message": self.message,
            "fix_hint": self.fix_hint,
            "file": self.file,
        }


@dataclass(slots=True)
class ParamSection:
    """$PARAMETER 段解析结果。"""

    intermediates: dict[str, str] = field(default_factory=dict)   # NAME_I → 原始值
    aliases: dict[str, str] = field(default_factory=dict)         # NAME → 值或中间变量名
    unresolved: list[tuple[str, str]] = field(default_factory=list)  # (别名, 引用名)
    dollar_lines: int = 0        # 带行尾 $$ 的行数
    bare_int_values: int = 0     # 无小数点的整数值条数

    @property
    def count(self) -> int:
        return len(self.intermediates) + len(self.aliases)


@dataclass(slots=True)
class PackageInspection:
    """上传包预检结果（可直接序列化进 atp_asset.format_check_json）。"""

    model_format: str
    entry_path: str | None = None
    insert_refs: list[str] = field(default_factory=list)
    include_refs: list[str] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    stats: dict[str, Any] = field(default_factory=dict)

    @property
    def has_error(self) -> bool:
        return any(issue.level == "error" for issue in self.issues)

    @property
    def errors(self) -> list[Issue]:
        return [i for i in self.issues if i.level == "error"]

    @property
    def warnings(self) -> list[Issue]:
        return [i for i in self.issues if i.level == "warning"]

    def add(self, code: str, level: str, message: str, fix_hint: str, file: str | None = None) -> None:
        self.issues.append(Issue(code=code, level=level, message=message, fix_hint=fix_hint, file=file))

    def as_dict(self) -> dict[str, Any]:
        return {
            "model_format": self.model_format,
            "format_label": FORMAT_LABELS.get(self.model_format, self.model_format),
            "entry_path": self.entry_path,
            "insert_refs": list(self.insert_refs),
            "include_refs": list(self.include_refs),
            "error_count": len(self.errors),
            "warning_count": len(self.warnings),
            "issues": [i.as_dict() for i in self.issues],
            "stats": dict(self.stats),
        }

    def error_summary(self, limit: int = 6) -> str:
        """给 HTTPException.detail 用的一句话摘要（含修复提示）。"""
        errs = self.errors
        head = "；".join(f"[{i.code}] {i.message} → {i.fix_hint}" for i in errs[:limit])
        tail = f"（另有 {len(errs) - limit} 条）" if len(errs) > limit else ""
        return head + tail


# ── 形态识别 ────────────────────────────────────────────────────────────
def _decode_with_encoding(content: bytes) -> tuple[str, str]:
    """解码并回传命中的编码（写回时必须用同一个，否则中文注释变问号）。"""
    for encoding in ("utf-8", "gbk"):
        try:
            return content.decode(encoding, errors="strict"), encoding
        except (UnicodeDecodeError, LookupError):
            continue
    return content.decode("gbk", errors="replace"), "gbk"


def _decode(content: bytes) -> str:
    """work.atp 含 GBK 中文注释，按 UTF-8 → GBK 依次尝试。"""
    return _decode_with_encoding(content)[0]


def insert_pch_refs(text: str) -> list[str]:
    """抽出 $INSERT 引用的 pch 文件名（只取 basename，去重保序）。

    只取文件名是刻意的：ATPDraw 把 pch 写到全局共享目录
    `ATPDraw.ini [Directories] ATP=C:\\ATP\\work\\results\\`，所有工程共用同 8 个
    文件名，最后写入者赢。LP 物化时按文件名在同级目录查找，不看原始路径。
    """
    names: list[str] = []
    for match in _INSERT_RE.finditer(text):
        raw = (match.group(1) or "").strip().strip('"')
        if not raw:
            continue
        name = raw.replace("\\", "/").rsplit("/", 1)[-1]
        if name.lower().endswith(".pch") and name not in names:
            names.append(name)
    return names


def include_lib_refs(text: str) -> list[str]:
    names: list[str] = []
    for match in _INCLUDE_LIB_RE.finditer(text):
        line = match.group(0)
        name = line.replace("\\", "/").rsplit("/", 1)[-1].strip()
        name = re.sub(r"(?i)[^a-z0-9_.\-].*$", "", name)
        if name and name not in names:
            names.append(name)
    return names


def detect_model_format(text: str) -> str:
    """判定 work.atp 的几何引用形态。

    判据按**引用形态**而非版本指纹大小写 —— 版本指纹的大小写对应的是 ATPDraw
    6.x/7.x 两代输出模板，而 DBM 被移除发生在 7.2：7.1 会写出混合大小写指纹
    但仍是 `$INCLUDE + .lib` 形态。
    """
    has_insert = bool(_INSERT_RE.search(text))
    has_include_lib = bool(_INCLUDE_LIB_RE.search(text))
    if has_insert and has_include_lib:
        return FORMAT_INSERT  # 混合形态，由 inspect 侧报 E012
    if has_insert:
        return FORMAT_INSERT
    if has_include_lib:
        return FORMAT_LEGACY
    # 两者都没有：7.x 指纹 → Enbed 形态（几何烧死）；否则视为无 LCC 工程
    head = "\n".join(text.splitlines()[:10])
    if "Generated by ATPDraw" in head:
        return FORMAT_EMBED
    return FORMAT_PLAIN


# ── $PARAMETER 段解析 ───────────────────────────────────────────────────
def parse_parameter_section(text: str) -> ParamSection:
    """解析 $PARAMETER 段。

    7.3 的段由两类行组成：55 条中间变量（`U2I =500 $$`）+ 29 条别名
    （`PHAGA_____=PHAGAI`）。**必须按此顺序理解**：别名引用中间变量，若先解别名
    拿到的是 `REIAMPI` 这样的名字，再当数值用会产出 `REAA1I.` 这类坏值。
    老模型则是单层 `RER001=5.`（右侧直接是数值，无中间变量）。
    """
    section = ParamSection()
    in_params = False
    for raw in text.splitlines():
        line = raw.rstrip("\r")
        stripped = line.strip()
        if stripped.upper() == "$PARAMETER":
            in_params = True
            continue
        if not in_params:
            continue
        if stripped.upper().startswith("BLANK $PARAMETER") or stripped.upper() in ("$ENDBR", "BLANK"):
            break
        if not stripped:
            continue
        if "$$" in stripped:
            section.dollar_lines += 1
        match = _PARAM_LINE_RE.match(line)
        if not match:
            continue
        name, value = match.group(1), match.group(2)
        if not value:
            continue
        if _NUMERIC_RE.match(value) and "." not in value and "e" not in value.lower():
            section.bare_int_values += 1
        if _is_intermediate_name(name, stripped):
            section.intermediates[name] = value
        else:
            section.aliases[name] = value
    # 解析别名引用：右侧不是数字 → 视为对中间变量的引用
    for name, value in list(section.aliases.items()):
        if _NUMERIC_RE.match(value):
            continue
        if value in section.intermediates:
            continue
        section.unresolved.append((name, value))
    return section


def resolve_param_values(section: ParamSection) -> dict[str, str]:
    """把别名解成最终数值。未解析的引用保留原值（由校验层报 E013）。"""
    out: dict[str, str] = {}
    for name, value in section.aliases.items():
        if _NUMERIC_RE.match(value):
            out[name] = value
            continue
        resolved = section.intermediates.get(value)
        if resolved is not None and _NUMERIC_RE.match(resolved):
            out[name] = resolved
    return out


# ── 参数段规范化（7.3 → 引擎可解析形态）────────────────────────────────
def _format_number(value: str) -> str:
    """规范化数值：整数补小数点、整值浮点去掉多余零。

    `1000` → `1000.`（不补点会被按整数格式解析，报 `KONST = N`）。
    """
    text = value.strip()
    if not text:
        return text
    if not _NUMERIC_RE.match(text):
        return text
    if "." in text or "e" in text.lower():
        return text
    return text + "."


def _carry_forward_defaults(text: str, section: ParamSection) -> list[tuple[str, str, str]]:
    """给悬空参数引用找缺省值：沿用段内上一个已解析参数的数值（文件顺序）。

    依据（2026-11-08 实测，220/sihuita/fanji/M123 本机 mingw tpbig 运行）：
    `REHE28=REHE28I` 等 4 条右值未定义，lis 中 Parameter 30~33 全部 = 49.34，
    恰为上一个参数 `REHG______=49.34` 的值 —— tpbig 的替换器对未定义引用
    不报错、沿用前值继续算。此函数复刻该行为。

    返回 [(别名, 引用名, 沿用值)]；无前值可沿用的不入列（由调用方报错）。
    """
    unresolved_names = {name for name, _ in section.unresolved}
    out: list[tuple[str, str, str]] = []
    last_val: str | None = None
    in_params = False
    for raw in text.splitlines():
        stripped = raw.strip()
        if stripped.upper() == "$PARAMETER":
            in_params = True
            continue
        if not in_params:
            continue
        if stripped.upper().startswith("BLANK $PARAMETER") or stripped.upper() in ("$ENDBR", "BLANK"):
            break
        match = _PARAM_LINE_RE.match(raw.rstrip("\r"))
        if not match:
            continue
        name, value = match.group(1), match.group(2)
        if not value:
            continue
        if name in unresolved_names:
            if last_val is not None:
                out.append((name, value, last_val))
            continue  # 无前值 → 留在 unresolved，调用方报错
        if _NUMERIC_RE.match(value):
            last_val = value
        elif value in section.intermediates and _NUMERIC_RE.match(section.intermediates[value]):
            last_val = section.intermediates[value]
    return out


def normalize_parameter_section(
    text: str, *, undefined_policy: str = "error"
) -> tuple[str, dict[str, Any]]:
    """把 $PARAMETER 段重写成引擎可解析形态，其余段落逐字节保留。

    三步（顺序不可换）：
      ① 解析 55 条中间变量 → 值表
      ② 把 29 条别名的右值内联成 ① 的数值
      ③ 整体重写为 `NAME=值`，值带小数点、无 `$$`

    为什么必须内联：引用型变量数超过 `List31=10` 会触发 CIDEAL 报错；
    实测 84 行 → 29 行后通过。

    undefined_policy：
      - "error"（默认）：`unresolved` 非空时原样返回，由调用方中止（上传质检口径）。
      - "carry_forward"：悬空引用按 C# 侧 mingw tpbig 的缺省规则处理 —— 沿用
        段内上一个已解析参数的数值（实测 REHE25~28 沿用 REHG=49.34）。能定值的
        引用移入诊断 `defaulted`，其余仍留在 `unresolved`。计算链路用此口径，
        与 C# 引擎行为对齐而不是把 C# 能算的模型拦在门外。

    返回 (新文本, 诊断)。`unresolved` 非空表示模板残缺且无法缺省，
    调用方应中止而不是硬跑（否则 TACS 会报 `XXX` 找不到）。
    """
    lines = text.splitlines(keepends=True)
    section = parse_parameter_section(text)
    values = resolve_param_values(section)

    defaulted: list[dict[str, str]] = []
    if section.unresolved and undefined_policy == "carry_forward":
        for name, ref, val in _carry_forward_defaults(text, section):
            values[name] = val
            defaulted.append({"name": name, "ref": ref, "value": val})
        done_names = {item["name"] for item in defaulted}
        section.unresolved = [
            (n, r) for (n, r) in section.unresolved if n not in done_names
        ]

    diagnostics: dict[str, Any] = {
        "intermediates": len(section.intermediates),
        "aliases": len(section.aliases),
        "resolved": len(values),
        "unresolved": [{"name": n, "ref": r} for n, r in section.unresolved],
        "defaulted": defaulted,
        "dollar_lines": section.dollar_lines,
        "bare_int_values": section.bare_int_values,
        "rewritten": False,
    }
    if not section.intermediates:
        if defaulted:
            # 老式模型 + 已定缺省值：必须重写内联（LP 引擎不会自己做"沿用前值"，
            # 原样放行会在 TACS 报「变量找不到」）；无悬空引用时维持原样返回，
            # 保持与 C# 产物的逐字节一致性。
            pass
        else:
            # 没有中间变量 → 老式 `NAME=值` 模板，原样返回。
            # 重写只会改变行尾/空行，对引擎无收益，反而破坏与 C# 产物的逐字节一致性。
            return text, diagnostics
    if section.unresolved:
        # 残缺模板：不产出半成品（半成品会让 TACS 在更靠后的位置失败，更难定位）
        return text, diagnostics

    out: list[str] = []
    inserted = False
    in_params = False
    for raw in lines:
        line = raw.rstrip("\r\n")
        ending = raw[len(line):]
        stripped = line.strip()
        if stripped.upper() == "$PARAMETER":
            in_params = True
            out.append(raw)
            continue
        if in_params and (stripped.upper().startswith("BLANK $PARAMETER")
                          or stripped.upper() in ("$ENDBR", "BLANK")):
            if not inserted:
                # 段落末尾统一写出（保持原段落位置，不打乱后续段）
                out.extend(f"{name}={_format_number(value)}\n" for name, value in values.items())
                inserted = True
            in_params = False
            out.append(raw)
            continue
        if in_params:
            if not stripped:
                continue  # 段内空行丢弃（重写后不需要）
            continue      # 段内旧行一律丢弃，由块尾统一写出
        out.append(raw)

    if in_params and not inserted:  # 段尾没有 BLANK 标记的容错分支
        out.extend(f"{name}={_format_number(value)}\n" for name, value in values.items())
        inserted = True

    diagnostics["rewritten"] = inserted
    return "".join(out), diagnostics


# ── 旧版模型导入预处理（对齐 C# 桌面版 `1 delete_others.py`）──────────────
# 115/230 那批 C# 迁移模型沿用桌面模板：`$PARAMETER` 下先是 53 行
# `NAME_I =值 $$` 中间变量，再接 `NAME=NAME_I` 别名块。C# 侧每轮跑之前由
# `1 delete_others.py` 把这一段整段删掉，随后 Update_work_atp3 把真实值写进别名行。
# LP 侧原本只在运行期做等价动作（normalize_parameter_section），存库文件里那几千行
# `$$` 一直留着，于是预检常年报「行尾 $$ / 整数无小数点 / 中间变量超 List31」——
# 三条都是「平台会自己修」的噪音。现在把删段提到导入：入库的文件本身就是
# C# 跑之前的形态，运行期照旧渲染 + 覆写，行为不变。
PARAM_MARKER = "$PARAMETER"
PARAM_ANCHOR = "RER001=RER001I"
# 旧版 sihuita（noM v2/v3）没有 RER001 别名，参数段以 BLANK $PARAMETER 收尾，
# 段内同样有几十行 `$$` 中间变量 + 4 行非 `$$` 别名（ZRE01_/ZRE02_/ZRE03_/VRE___）。
PARAM_BLANK_ANCHOR = "BLANK $PARAMETER"
_PARAM_STRICT_LINE_RE = re.compile(r"^\s*([A-Za-z0-9_]+)\s*=\s*(\S*)\s*$")


def strip_parameter_substitution(text: str) -> tuple[str, dict[str, Any]]:
    """按 C# `1 delete_others.py` 删掉 `$PARAMETER` 与其段尾之间的变量替换段。

    首选段尾锚点 `RER001=RER001I`（C# 原脚本就三行：
        pos_start = content.find("$PARAMETER") + 10
        pos_end   = content.find("RER001=RER001I")
        content   = content[:pos_start] + "\\n" + content[pos_end:]
    ）；若它不存在或不在 `$PARAMETER` 之后，则退回第二锚点 `BLANK $PARAMETER`
    （旧版 sihuita noM v2/v3 的参数段收尾）。

    本函数逐字照做，只多一条护栏：区间内**不带 `$$`** 的参数行不是变量替换装饰，
    而是被卡片引用的真实参数（实测 115/maotou/raoji1 的 ZRE01_/ZRE02_/ZRE03_/VRE___，
    段外被引用 45~144 次），硬删会让引擎报未定义变量，故保留并按原定义烘成数值。
    纯 `$$` 行一个不留，与脚本一致。

    返回 (新文本, 诊断)。`changed=False` 表示无需处理（无锚点 / 区间内已无 `$$`），
    调用方可据此原样写盘。
    """
    marker_at = text.find(PARAM_MARKER)
    start = marker_at + len(PARAM_MARKER) if marker_at >= 0 else -1
    anchor_at = -1
    anchor_kind = ""
    if start >= 0:
        anchor_at = text.find(PARAM_ANCHOR, start)
        if anchor_at >= 0:
            anchor_kind = "rer001"
        else:
            anchor_at = text.find(PARAM_BLANK_ANCHOR, start)
            if anchor_at >= 0:
                anchor_kind = "blank"
    if marker_at < 0 or anchor_at < 0:
        return text, {
            "changed": False, "reason": "no_anchor",
            "removed_dollar_lines": 0, "kept_lines": 0, "kept_names": [],
        }
    region = text[start:anchor_at]
    if "$$" not in region:
        return text, {
            "changed": False, "reason": "already_clean",
            "anchor": anchor_kind,
            "removed_dollar_lines": 0, "kept_lines": 0, "kept_names": [],
        }

    section = parse_parameter_section(text)
    values = resolve_param_values(section)
    intermediates = section.intermediates

    keep: list[str] = []
    kept_names: list[str] = []
    removed = 0
    for raw_line in region.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        if "$$" in stripped:
            removed += 1
            continue
        match = _PARAM_STRICT_LINE_RE.match(stripped)
        if not match:
            keep.append(stripped)
            continue
        name, value = match.group(1), match.group(2)
        resolved = values.get(value) or intermediates.get(value)
        if resolved is not None and _NUMERIC_RE.match(resolved):
            keep.append(f"{name}={_format_number(resolved)}")
            kept_names.append(name)
        else:
            keep.append(stripped)

    # C# 是 Windows 文本模式写回，插入的 `\n` 会被翻译成文件本身的 CRLF；
    # 这里显式用文件主行尾，保证结果与脚本输出逐字节一致（否则段首会多一个孤立 LF）。
    newline = "\r\n" if "\r\n" in text else "\n"
    kept_block = "".join(f"{line}{newline}" for line in keep)
    return text[:start] + newline + kept_block + text[anchor_at:], {
        "changed": True,
        "reason": "stripped",
        "anchor": anchor_kind,
        "removed_dollar_lines": removed,
        "kept_lines": len(keep),
        "kept_names": kept_names,
    }


def clean_parameter_section_bytes(content: bytes) -> tuple[bytes, dict[str, Any]]:
    """对 `.atp` 字节做参数段清理（导入/导出共用同一实现，避免两处漂移）。

    `_decode_with_encoding` 解码 → `strip_parameter_substitution` 清理 → 按原编码写回。
    解码/编码不能无损往返（二进制或未知编码）时原样返回，不冒险改写。
    返回 (字节, 诊断)；`changed=False` 时返回原始字节对象（幂等）。
    """
    text, encoding = _decode_with_encoding(content)
    try:
        lossless = text.encode(encoding) == content
    except UnicodeEncodeError:
        lossless = False
    if not lossless:
        return content, {
            "changed": False, "reason": "decode_failed",
            "removed_dollar_lines": 0, "kept_lines": 0, "kept_names": [],
        }
    new_text, info = strip_parameter_substitution(text)
    if not info.get("changed"):
        return content, info
    return new_text.encode(encoding), info


def preprocess_legacy_entry(content: bytes) -> tuple[bytes, dict[str, Any]]:
    """导入预处理：旧版形态（`$INCLUDE + .lib`）先把变量替换段删掉。

    只对 legacy 生效。`$INSERT` 新模型的几何随 pch 走、参数段是 7.3 原生形态，
    锚点与 C# 模板不同，套用同一套规则可能切错区间，故一律原样放行。

    返回 (可直接写盘的字节, 诊断)。改写时按原编码写回，中文注释不会变问号。
    """
    text, _encoding = _decode_with_encoding(content)
    model_format = detect_model_format(text)
    if model_format != FORMAT_LEGACY:
        return content, {"changed": False, "reason": "not_legacy", "model_format": model_format}
    new_content, info = clean_parameter_section_bytes(content)
    info["model_format"] = model_format
    return new_content, info


# ── 行级去向追踪（2026-11-03）───────────────────────────────────────────
# 槽位名允许数字开头（实测 11K0 / 14XXSS），但必须含字母或下划线（排除纯数字行）
_WRITE_LINE_RE = re.compile(r"^[ \t]*([A-Za-z0-9_]+)[ \t]*=[ \t]*(\S.*)$")


def _looks_like_slot_name(name: str) -> bool:
    return any(ch.isalpha() or ch == "_" for ch in name)


def trace_parameter_writes(text: str) -> dict[str, dict[str, Any]]:
    """扫描渲染后的 work.atp，记录 $PARAMETER 段每个槽位的实际写入位置。

    参数「去向」追踪：渲染 + 运行期槽位覆盖 + 规范化全部做完之后调用，
    回答「这个参数最终写进了 work.atp 的第几行、写入值是多少」。
    与来源侧（``atp_param_resolver.ResolvedParams.sources`` 的规则标签）合并后
    构成完整的 来源 → 去向 链路，供 compare.json 的 ``params_trace`` 使用。

    返回 ``{slot: {"line_no": 1-based 行号, "written": 写入值字符串}}``。
    只认 `$PARAMETER` 段内 `NAME=值` 形态的行；段外同名卡（如 SOURCE 里的
    `14XXSS2A`）不属于参数写入，不收。
    """
    trace: dict[str, dict[str, Any]] = {}
    in_params = False
    for line_no, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.strip()
        upper = stripped.upper()
        if upper == "$PARAMETER":
            in_params = True
            continue
        if not in_params:
            continue
        if upper.startswith("BLANK $PARAMETER") or upper in ("$ENDBR", "BLANK"):
            break
        if not stripped or stripped.startswith(("C ", "$")):
            continue
        match = _WRITE_LINE_RE.match(raw.rstrip("\r\n"))
        if not match or not _looks_like_slot_name(match.group(1)):
            continue
        trace[match.group(1)] = {"line_no": line_no, "written": match.group(2).strip()}
    return trace


# ── 上传包预检 ──────────────────────────────────────────────────────────
def _basename(path: str) -> str:
    return path.replace("\\", "/").rsplit("/", 1)[-1]


def _lower_index(names: Iterable[str]) -> dict[str, str]:
    return {name.lower(): name for name in names}


def inspect_package(
    members: dict[str, bytes],
    *,
    entry_name: str = ENTRY_ATP_NAME,
) -> PackageInspection:
    """校验一个上传包（已在内存里的 相对路径 → 内容）。

    members 的 key 用相对路径、value 用原始字节。函数只读，不写盘。

    错误级（拒收，人工改完再传）：
      E001 缺入口 work.atp
      E010 `$INSERT` 引用的 pch 不在包内
      E011 pch 是残包（无分支头脚卡）
      E012 混合形态（$INSERT + $INCLUDE .lib 同时存在）
      E014 Enbed 形态（几何烧死，无法按塔重算）
      E002 legacy 形态缺标准 .dat

    警告级（放行，但会展示给人工）：
      W011 work.atp 引用的 pch 路径目录与包内不一致（LP 按文件名物化）

    参数段的「行尾 `$$` / 整数无小数点 / 中间变量超 List31 / 别名引用」四项
    **不再出提示**：前三项在导入阶段就由 preprocess_legacy_entry 删掉变量替换段
    （对齐 C# 的 `1 delete_others.py`），入库文件不可能再带；别名引用（原 E013 →
    W012）是 ATPDraw 7.x 导出的常态，C# 与 LP 都在运行前按公式把真实值写进参数段，
    恒为噪音，2026-11-10 起不再生成。真正的兜底仍在仿真前：
    物化阶段会在渲染 + 槽位覆盖 + 规范化之后复查 unresolved，
    仍有残留才拦截并报出具体参数名。
    """
    lower_map = _lower_index(members.keys())
    entry_key = lower_map.get(entry_name.lower())
    if entry_key is None:
        atps = [p for p in members if p.lower().endswith(".atp")]
        if len(atps) == 1:
            entry_key = atps[0]
        else:
            result = PackageInspection(model_format=FORMAT_PLAIN)
            result.add(
                "E001", "error",
                f"包内没有 {entry_name}，且 .atp 文件数为 {len(atps)}（必须恰好一个）",
                f"把仿真入口重命名为 {entry_name} 后重新打包",
            )
            return result

    text = _decode(members[entry_key])
    model_format = detect_model_format(text)
    insert_refs = insert_pch_refs(text)
    include_refs = include_lib_refs(text)

    result = PackageInspection(
        model_format=model_format,
        entry_path=entry_key,
        insert_refs=insert_refs,
        include_refs=include_refs,
    )

    pch_members = {_basename(p).lower(): p for p in members if p.lower().endswith(".pch")}
    dat_members = {_basename(p).lower(): p for p in members if p.lower().endswith(".dat")}
    section = parse_parameter_section(text)

    result.stats.update({
        "atp_bytes": len(members[entry_key]),
        "atp_lines": len(text.splitlines()),
        "param_intermediates": len(section.intermediates),
        "param_aliases": len(section.aliases),
        "param_dollar_lines": section.dollar_lines,
        "param_bare_int_values": section.bare_int_values,
        "pch_files": len(pch_members),
        "dat_files": len(dat_members),
    })

    # ── E012 混合形态 ──
    if insert_refs and include_refs:
        result.add(
            "E012", "error",
            f"同时存在 $INSERT（{len(insert_refs)} 条）与 $INCLUDE .lib（{len(include_refs)} 条）",
            "同一个工程里两种几何引用只能留一种：删掉多余的 $INSERT 段或 $INCLUDE 段后重新导出",
            entry_key,
        )

    # ── E014 Enbed 形态 ──
    if model_format == FORMAT_EMBED:
        result.add(
            "E014", "error",
            "work.atp 由 ATPDraw 7.x 生成，但既无 $INSERT 也无 $INCLUDE .lib（几何已内嵌烧死）",
            "用 ATPDraw 以 DBM/INCLUDE 方式重新导出为旧版形态（6.x/7.0/7.1）；"
            "平台上传入口已不再接收 7.2+ 的 $INSERT 新版模型",
            entry_key,
        )

    # ── E010 / E011 $INSERT 引用的 pch 校验 ──
    if insert_refs:
        missing = [name for name in insert_refs if name.lower() not in pch_members]
        if missing:
            result.add(
                "E010", "error",
                f"$INSERT 引用的 {len(missing)} 个 pch 未随包上传：{', '.join(missing[:8])}",
                "（仅存量新版资产复检会走到这里；上传入口已不再接收 $INSERT 新版模型）"
                "ATPDraw 把 pch 写到全局共享目录（ATPDraw.ini 的 [Directories] ATP=），"
                "缺 pch 时引擎返回 rc=0 但不出波形，"
                "只在 .lis 里留 'Failure to connect disk file in CIMAGE'",
                entry_key,
            )
        for name in insert_refs:
            member = pch_members.get(name.lower())
            if member is None:
                continue
            body = _decode(members[member])
            heads = [ln for ln in body.splitlines() if _PCH_HEAD_RE.match(ln)]
            if not heads:
                result.add(
                    "E011", "error",
                    f"{name} 里没有任何分支头脚卡（0 行），是半截文件",
                    "该 pch 没有写完就打包了。重新在 ATPDraw 里执行一次 RunATP 生成 pch 后再打包",
                    member,
                )
                continue
            result.stats.setdefault("pch_heads", {})[name] = len(heads)
        # W011：引用路径目录与包内结构不一致（只提示，不影响物化）
        dirs = set()
        for match in _INSERT_RE.finditer(text):
            raw = (match.group(1) or "").strip().strip('"')
            if raw and "\\" in raw:
                dirs.add(raw.replace("\\", "/").rsplit("/", 1)[0])
        if len(dirs) > 1:
            result.add(
                "W011", "warning",
                f"$INSERT 的 pch 来自 {len(dirs)} 个不同目录：{', '.join(sorted(dirs)[:3])}",
                "不同目录的 pch 可能是别的工程留下的。LP 只按文件名物化，"
                "请确认这些 pch 确实属于本工程（对比导体数和坐标）",
                entry_key,
            )

    # ── E002 legacy 形态缺标准 .dat ──
    if model_format == FORMAT_LEGACY:
        missing_dat = [n for n in STANDARD_DAT_NAMES if f"{n}.dat" not in dat_members]
        if missing_dat:
            result.add(
                "E002", "error",
                "旧版模型缺少几何源：" + ", ".join(f"{n}.dat" for n in missing_dat),
                "旧版模型每轮要从 .dat 重算几何，四个 .dat 必须齐全（long/short/dahao/xiaohao）",
                entry_key,
            )

    # ── 参数段别名：不再出提示（2026-11-10 下线 W012）──
    # `NAME=NAME_I` 且缺 `NAME_I=值` 不是模型残缺，而是 ATPDraw 7.x 导出的常态：
    # C# 与 LP 都在运行前按公式把真实值整行写进 work.atp，别名在引擎读到之前
    # 就已消失。生成这条提示只会让每个新版模型详情都挂一条恒假警告。
    # 真正的兜底仍在仿真前的 stage_materialize：渲染 + 槽位覆盖 + 规范化之后
    # 复查 unresolved，仍有残留才拦截并报出具体参数名。
    # section 仍被上方 stats 使用，这里不再读取 unresolved。

    return result


# ── 仿真前依赖检查 ──────────────────────────────────────────────────────
def missing_dependencies(
    entry_text: str,
    available_pch: Iterable[str],
) -> list[str]:
    """物化之后、调引擎之前，检查 $INSERT 引用的 pch 是否都落到了运行目录。

    ⚠️ 这一步不能省：pch 缺失时引擎返回 rc=0、pl4 为 0 字节，只在 .lis 里
    留一行 `Failure to connect disk file in CIMAGE. Halt.`。只看返回码必漏判。
    """
    available = {_basename(n).lower() for n in available_pch}
    return [name for name in insert_pch_refs(entry_text) if name.lower() not in available]
