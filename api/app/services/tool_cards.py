"""工具结果卡片化（迁移自 kb-compilation 的 tool_cards）。

把「工具调用 + 结果文本」提炼成结构化卡片，随 SSE `tool` 事件的 `cards` 字段下发，
前端据此渲染表格/列表/命令输出等，而不是一坨纯文本。

卡片 kind：
- diff    : 写/改文件
- command : 执行命令
- table   : 表格结果（`a | b` 文本、markdown 表格、JSON columns/rows）
- file    : 读文件
- list    : 目录/搜索

`build_card()` 永不抛异常：任何解析失败都返回 None，前端退回纯文本展示。
"""
from __future__ import annotations

import difflib
import json
import re
from typing import Any

MAX_DIFF_LINES = 200
MAX_CMD_OUTPUT_CHARS = 4000
MAX_TABLE_ROWS = 50
MAX_FILE_LINES = 200
MAX_LIST_ITEMS = 100

_MCP_PREFIX = re.compile(r"^mcp__[^_]+?__")
_DIFF_TOOLS = {
    "write", "write_file", "edit", "edit_file", "apply_patch", "multi_edit",
    "create_file", "str_replace", "str_replace_editor", "replace_in_file",
}
_COMMAND_TOOLS = {
    "bash", "sh", "shell", "exec", "execute", "run", "run_command",
    "execute_command", "terminal", "pwsh",
}
_TABLE_TOOLS = {"database_query", "sql", "query_db", "execute_sql", "data_analysis"}
_FILE_TOOLS = {"read", "read_file", "view", "view_file"}
_LIST_TOOLS = {"glob", "grep", "list_files", "find_files", "search_files", "ls"}

_ENVELOPE_RE = re.compile(
    r"<path>(?P<path>.*?)</path>\s*(?:<type>(?P<type>.*?)</type>\s*)?"
    r"<content>\n?(?P<content>.*?)\n?</content>",
    re.S,
)
_TOTAL_LINES_RE = re.compile(r"\(End of file - total (\d+) lines\)")
_ROW_COUNT_RE = re.compile(r"[（(]\s*(\d+)\s*行结果")


def _norm_tool(name: str) -> str:
    n = (name or "").strip().lower()
    return _MCP_PREFIX.sub("", n)


def _parse_args(arguments: Any) -> dict:
    if isinstance(arguments, dict):
        return arguments
    if not isinstance(arguments, str) or not arguments.strip():
        return {}
    try:
        data = json.loads(arguments)
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) else {}


def _envelope(result: str) -> tuple[str, str, str]:
    text = (result or "").strip()
    m = _ENVELOPE_RE.search(text)
    if not m:
        return "", "", text
    return (m.group("path") or "").strip(), (m.group("type") or "").strip(), m.group("content") or ""


def _as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, indent=2)


def _diff_card(tool: str, args: dict, result: str) -> dict | None:
    path = str(args.get("file_path") or args.get("path") or "").strip()
    old = args.get("old_string", args.get("old_str", args.get("old_text")))
    new = args.get("new_string", args.get("new_str", args.get("new_text")))
    content = args.get("content")
    patch = args.get("patch") or args.get("diff")
    lines: list[dict] = []
    added = removed = 0
    if isinstance(patch, str) and patch.strip():
        for raw in patch.splitlines():
            if raw.startswith(("+++", "---", "@@")):
                continue
            ch = raw[:1]
            if ch == "+":
                added += 1
                lines.append({"t": "+", "text": raw[1:]})
            elif ch == "-":
                removed += 1
                lines.append({"t": "-", "text": raw[1:]})
            elif ch == " ":
                lines.append({"t": " ", "text": raw[1:]})
        op = "patch"
    elif isinstance(old, str) and isinstance(new, str):
        diff = difflib.unified_diff(old.splitlines(), new.splitlines(), lineterm="", n=3)
        for raw in diff:
            if raw.startswith(("---", "+++", "@@")):
                continue
            ch = raw[:1]
            if ch == "+":
                added += 1
                lines.append({"t": "+", "text": raw[1:]})
            elif ch == "-":
                removed += 1
                lines.append({"t": "-", "text": raw[1:]})
            elif ch.startswith(" "):
                lines.append({"t": " ", "text": raw[1:]})
            else:
                lines.append({"t": " ", "text": raw})
        op = "edit"
    elif isinstance(content, str):
        for line in content.splitlines():
            added += 1
            lines.append({"t": "+", "text": line})
        op = "write"
    else:
        return None
    if not path:
        env_path, _, _ = _envelope(result)
        path = env_path
    truncated = len(lines) > MAX_DIFF_LINES
    if truncated:
        lines = lines[:MAX_DIFF_LINES]
    return {
        "kind": "diff", "path": path, "op": op, "tool": tool,
        "lines": lines, "added": added, "removed": removed, "truncated": truncated,
    }


def _command_card(tool: str, args: dict, result: str) -> dict | None:
    command = args.get("command") or args.get("cmd") or args.get("script")
    if isinstance(command, list):
        command = " ".join(str(c) for c in command)
    if not isinstance(command, str) or not command.strip():
        return None
    _, _, body = _envelope(result)
    exit_code: int | None = None
    m = re.search(r"<exit_code>\s*(-?\d+)\s*</exit_code>", body)
    if m:
        exit_code = int(m.group(1))
        body = _ENVELOPE_RE.sub("", body)
    output = body.strip()
    return {
        "kind": "command", "command": command.strip(),
        "output": output[:MAX_CMD_OUTPUT_CHARS], "exit_code": exit_code,
        "truncated": len(output) > MAX_CMD_OUTPUT_CHARS,
    }


def _pipe_table(text: str) -> dict | None:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if len(lines) < 2:
        return None
    cols = [c.strip() for c in lines[0].split("|")]
    if len(cols) < 2:
        return None
    rows: list[list[str]] = []
    total = None
    for ln in lines[1:]:
        m = _ROW_COUNT_RE.search(ln)
        if m:
            total = int(m.group(1))
            continue
        rows.append([c.strip() for c in ln.split("|")])
    if not rows:
        return None
    return {"columns": cols, "rows": rows, "row_count": total or len(rows)}


def _markdown_table(text: str) -> dict | None:
    block = [ln.strip() for ln in text.splitlines() if ln.strip().startswith("|")]
    if len(block) < 3:
        return None
    if not re.match(r"^\|[\s:\-|]+\|?$", block[1]):
        return None

    def cells(line: str) -> list[str]:
        body = line.strip().strip("|")
        return [c.strip() for c in body.split("|")]

    cols = cells(block[0])
    rows = [cells(ln) for ln in block[2:] if not re.match(r"^\|[\s:\-|]+\|?$", ln)]
    if not cols or not rows:
        return None
    return {"columns": cols, "rows": rows, "row_count": len(rows)}


def _table_card(tool: str, args: dict, result: str) -> dict | None:
    text = result or ""
    parsed: dict | None = None
    stripped = text.strip()
    if stripped.startswith(("{", "[")):
        try:
            data = json.loads(stripped)
        except (ValueError, TypeError):
            data = None
        if isinstance(data, dict) and isinstance(data.get("columns"), list) and isinstance(data.get("rows"), list):
            parsed = {
                "columns": [str(c) for c in data["columns"]],
                "rows": [[_as_text(v) for v in row] for row in data["rows"] if isinstance(row, list)],
                "row_count": int(data.get("row_count") or len(data["rows"])),
            }
        elif isinstance(data, list) and data and isinstance(data[0], dict):
            cols = list({k: None for item in data for k in item})
            parsed = {
                "columns": cols,
                "rows": [[_as_text(item.get(c, "")) for c in cols] for item in data],
                "row_count": len(data),
            }
    if parsed is None:
        _, _, body = _envelope(text)
        parsed = _markdown_table(body) or _pipe_table(body)
    if parsed is None:
        return None
    rows = parsed["rows"]
    return {
        "kind": "table", "columns": parsed["columns"], "rows": rows[:MAX_TABLE_ROWS],
        "row_count": parsed["row_count"], "truncated": len(rows) > MAX_TABLE_ROWS,
    }


def _file_card(tool: str, args: dict, result: str) -> dict | None:
    env_path, _, body = _envelope(result)
    path = str(args.get("file_path") or args.get("path") or env_path or "").strip()
    if not body:
        return {"kind": "file", "path": path, "lines": [], "total_lines": 0, "truncated": False}
    total = None
    m = _TOTAL_LINES_RE.search(body)
    if m:
        total = int(m.group(1))
        body = _TOTAL_LINES_RE.sub("", body)
    out: list[str] = []
    for raw in body.splitlines():
        out.append(re.sub(r"^\s*\d+[:|]\s?", "", raw))
    while out and not out[-1].strip():
        out.pop()
    return {
        "kind": "file", "path": path, "lines": out[:MAX_FILE_LINES],
        "total_lines": total if total is not None else len(out),
        "truncated": len(out) > MAX_FILE_LINES,
    }


def _list_card(tool: str, args: dict, result: str) -> dict | None:
    _, _, body = _envelope(result)
    entries = [ln.strip() for ln in body.splitlines() if ln.strip() and ".dsh-home" not in ln.strip()]
    if not entries:
        return None
    pattern = str(args.get("pattern") or args.get("query") or args.get("path") or args.get("dir") or "").strip()
    return {
        "kind": "list", "pattern": pattern, "entries": entries[:MAX_LIST_ITEMS],
        "total": len(entries), "truncated": len(entries) > MAX_LIST_ITEMS,
    }


def build_card(name: str, arguments: Any, result: Any) -> dict | None:
    try:
        tool = _norm_tool(name)
        args = _parse_args(arguments)
        text = result if isinstance(result, str) else _as_text(result)
        if tool in _DIFF_TOOLS:
            return _diff_card(tool, args, text)
        if tool in _COMMAND_TOOLS:
            return _command_card(tool, args, text)
        if tool in _TABLE_TOOLS:
            return _table_card(tool, args, text)
        if tool in _FILE_TOOLS:
            return _file_card(tool, args, text)
        if tool in _LIST_TOOLS:
            return _list_card(tool, args, text)
        return None
    except Exception:  # noqa: BLE001
        return None


__all__ = ["build_card"]
