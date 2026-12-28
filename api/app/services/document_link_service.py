"""Obsidian 风格双链解析与 document_links 关系维护。

约定：
- ``[[文档标题]]`` / ``[[文档标题|显示别名]]`` / ``[[文档ID|显示别名]]`` 均支持；
- 标题为主标识，ID 兜底解决重名；若历史数据出现同名歧义则报错提示改用 ``[[ID|别名]]``；
- 指向不存在文档的断链不落库，由前端标为「待创建」；
- outgoing 边按正文幂等重建，backlinks 由 ``target_doc_id`` 反向查询，不冗余存储。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..models.document import Document, DocumentLink

WIKI_LINK_RE = re.compile(r"\[\[([^\[\]\n|]+?)(?:\|([^\[\]\n]+?))?\]\]")
MAX_LINK_TEXT_LENGTH = 512


class DocumentLinkAmbiguityError(ValueError):
    """双链目标命中多篇同名文档，需要改用 ``[[ID|别名]]``。"""


@dataclass(frozen=True)
class WikiLink:
    target: str
    alias: str


def normalize_doc_title(title: str) -> str:
    return title.strip().casefold()


def parse_wiki_links(content: str | None) -> list[WikiLink]:
    """提取正文中的全部 ``[[...]]`` 双链（保留出现顺序，不去重）。"""
    if not content:
        return []
    links: list[WikiLink] = []
    for match in WIKI_LINK_RE.finditer(content):
        target = match.group(1).strip()
        if not target:
            continue
        alias = (match.group(2) or "").strip() or target
        links.append(WikiLink(target=target, alias=alias))
    return links


def build_document_indexes(
    db: Session,
) -> tuple[dict[int, Document], dict[str, list[Document]]]:
    documents = list(db.scalars(select(Document)).all())
    by_id = {doc.id: doc for doc in documents}
    by_title: dict[str, list[Document]] = {}
    for doc in documents:
        by_title.setdefault(normalize_doc_title(doc.title), []).append(doc)
    return by_id, by_title


def resolve_wiki_link(
    link: WikiLink | str,
    by_id: dict[int, Document],
    by_title: dict[str, list[Document]],
    *,
    exclude_doc_id: int | None = None,
) -> tuple[Document | None, str | None]:
    """把双链目标解析成文档；返回 ``(document, ambiguity_error)``。

    断链返回 ``(None, None)``；同名歧义返回 ``(None, 提示文案)``。
    """
    raw = link.target.strip() if isinstance(link, WikiLink) else link.strip()
    if not raw:
        return None, None

    if raw.isdigit() and int(raw) in by_id:
        doc = by_id[int(raw)]
        return (None, None) if doc.id == exclude_doc_id else (doc, None)

    matches = by_title.get(normalize_doc_title(raw), [])
    if len(matches) == 1:
        doc = matches[0]
        return (None, None) if doc.id == exclude_doc_id else (doc, None)
    if len(matches) > 1:
        ids = "、".join(str(doc.id) for doc in matches)
        return None, (
            f"双链目标「{raw}」匹配到多篇同名文档（ID: {ids}），"
            "请改用 [[文档ID|别名]] 形式明确指向"
        )
    return None, None


def validate_unique_title(
    db: Session,
    title: str,
    *,
    exclude_doc_id: int | None = None,
) -> None:
    """双链以标题为主标识，创建/更新时校验全库标题不重名。"""
    normalized = normalize_doc_title(title)
    stmt = select(Document).where(Document.title.is_not(None))
    if exclude_doc_id is not None:
        stmt = stmt.where(Document.id != exclude_doc_id)
    existing = [
        doc
        for doc in db.scalars(stmt).all()
        if normalize_doc_title(doc.title) == normalized
    ]
    if existing:
        first = existing[0]
        raise DocumentLinkAmbiguityError(
            f"文档标题「{title.strip()}」已存在（ID: {first.id}），"
            "双链要求标题唯一，请修改标题或使用 "
            f"[[{first.id}|{first.title}]] 引用已有文档"
        )


def sync_document_links(
    db: Session,
    document: Document,
    *,
    by_id: dict[int, Document] | None = None,
    by_title: dict[str, list[Document]] | None = None,
    commit: bool = False,
) -> int:
    """按正文幂等重建该文档的 outgoing 边，返回新建边数。"""
    if by_id is None or by_title is None:
        by_id, by_title = build_document_indexes(db)

    errors: list[str] = []
    targets: dict[int, str] = {}
    for link in parse_wiki_links(document.content):
        target_doc, error = resolve_wiki_link(
            link, by_id, by_title, exclude_doc_id=document.id
        )
        if error:
            errors.append(error)
        elif target_doc is not None:
            targets.setdefault(target_doc.id, link.target[:MAX_LINK_TEXT_LENGTH])
    if errors:
        raise DocumentLinkAmbiguityError("\n".join(dict.fromkeys(errors)))

    db.execute(
        delete(DocumentLink).where(DocumentLink.source_doc_id == document.id)
    )
    for target_id, link_text in targets.items():
        db.add(
            DocumentLink(
                source_doc_id=document.id,
                target_doc_id=target_id,
                link_text=link_text,
            )
        )
    db.flush()
    if commit:
        db.commit()
    return len(targets)


def refresh_incoming_links_for_document(
    db: Session,
    document: Document,
    *,
    commit: bool = False,
) -> int:
    """新建或重命名文档后，补齐其它文档中指向该文档的断链（幂等）。"""
    by_id, by_title = build_document_indexes(db)
    incoming: dict[int, str] = {}
    for source in by_id.values():
        if source.id == document.id:
            continue
        for link in parse_wiki_links(source.content):
            target_doc, _ = resolve_wiki_link(link, by_id, by_title)
            if target_doc is not None and target_doc.id == document.id:
                incoming.setdefault(source.id, link.target[:MAX_LINK_TEXT_LENGTH])

    if not incoming:
        return 0

    existing = set(
        db.scalars(
            select(DocumentLink.source_doc_id).where(
                DocumentLink.target_doc_id == document.id
            )
        ).all()
    )
    created = 0
    for source_id, link_text in incoming.items():
        if source_id in existing:
            continue
        db.add(
            DocumentLink(
                source_doc_id=source_id,
                target_doc_id=document.id,
                link_text=link_text,
            )
        )
        created += 1
    db.flush()
    if commit:
        db.commit()
    return created


def backfill_document_links(db: Session, *, commit: bool = True) -> dict[str, int]:
    """扫描存量 documents.content 并回填 document_links（幂等，供启动/迁移调用）。

    历史同名歧义文档逐篇跳过，不阻断其余文档建边。
    """
    documents = list(db.scalars(select(Document).order_by(Document.id)).all())
    by_id = {doc.id: doc for doc in documents}
    by_title: dict[str, list[Document]] = {}
    for doc in documents:
        by_title.setdefault(normalize_doc_title(doc.title), []).append(doc)

    total_links = 0
    skipped = 0
    for doc in documents:
        try:
            total_links += sync_document_links(
                db, doc, by_id=by_id, by_title=by_title, commit=False
            )
        except DocumentLinkAmbiguityError:
            # 歧义在写库前即抛出，跳过该篇且不影响已经重建的其它文档
            skipped += 1
    if commit:
        db.commit()
    return {"documents": len(documents), "links": total_links, "skipped": skipped}
