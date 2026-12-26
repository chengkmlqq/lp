"""问答附件文档解析（迁移自 kb-compilation 的 ingest.parse_document 精简版）。

把上传的文档解析为纯文本/markdown，供问答时注入 system 上下文。
支持：txt/md/csv/json/log/xml/yaml/yml/html/pdf/docx/xlsx/pptx。
"""
from __future__ import annotations

import io
import logging
import re
import zipfile
from pathlib import Path

logger = logging.getLogger(__name__)

TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".csv", ".json", ".log", ".xml", ".yaml", ".yml",
    ".ini", ".conf", ".py", ".js", ".ts", ".sql", ".html", ".htm",
}


def _decode_text(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _parse_pdf(data: bytes) -> str:
    import fitz  # pymupdf

    parts: list[str] = []
    with fitz.open(stream=data, filetype="pdf") as doc:
        for page in doc:
            parts.append(page.get_text("text") or "")
    return "\n\n".join(p.strip() for p in parts if p.strip())


def _parse_docx(data: bytes) -> str:
    from docx import Document

    doc = Document(io.BytesIO(data))
    parts: list[str] = []
    for para in doc.paragraphs:
        if para.text.strip():
            parts.append(para.text)
    for table in doc.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells]
            if any(cells):
                parts.append(" | ".join(cells))
    return "\n".join(parts)


def _parse_xlsx(data: bytes) -> str:
    from openpyxl import load_workbook

    wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    parts: list[str] = []
    for ws in wb.worksheets:
        parts.append(f"## 工作表: {ws.title}")
        for row in ws.iter_rows(values_only=True):
            cells = ["" if v is None else str(v) for v in row]
            if any(c.strip() for c in cells):
                parts.append(" | ".join(cells))
    wb.close()
    return "\n".join(parts)


def _parse_pptx(data: bytes) -> str:
    """轻量 pptx 文本提取：直接读 zip 内 slide XML 的 <a:t> 文本。"""
    parts: list[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        slide_names = sorted(
            (n for n in zf.namelist() if re.match(r"ppt/slides/slide\d+\.xml$", n)),
            key=lambda n: int(re.search(r"slide(\d+)", n).group(1)),
        )
        for name in slide_names:
            xml = zf.read(name).decode("utf-8", errors="replace")
            texts = re.findall(r"<a:t>(.*?)</a:t>", xml, flags=re.S)
            if texts:
                parts.append("\n".join(t.strip() for t in texts if t.strip()))
    return "\n\n".join(p for p in parts if p.strip())


def _parse_html(data: bytes) -> str:
    text = _decode_text(data)
    text = re.sub(r"<script.*?</script>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n\n", text)
    return text.strip()


def parse_document(file_name: str, ext: str, data: bytes) -> str:
    """解析文档为文本；不支持的格式抛 ValueError。"""
    ext = (ext or Path(file_name).suffix).lower()
    if ext in TEXT_EXTS:
        if ext in (".html", ".htm"):
            return _parse_html(data)
        return _decode_text(data)
    if ext == ".pdf":
        return _parse_pdf(data)
    if ext == ".docx":
        return _parse_docx(data)
    if ext == ".xlsx":
        return _parse_xlsx(data)
    if ext == ".pptx":
        return _parse_pptx(data)
    raise ValueError(f"暂不支持的附件格式: {ext or '未知'}")


__all__ = ["parse_document"]
