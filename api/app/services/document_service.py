from __future__ import annotations

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..models.document import Document, DocumentChapter, DocumentLink
from ..schemas.document import (
    DocumentChapterCreateRequest,
    DocumentChapterListResponse,
    DocumentChapterPublic,
    DocumentChapterTreeItem,
    DocumentChapterUpdateRequest,
    DocumentCreateRequest,
    DocumentLinkPublic,
    DocumentListResponse,
    DocumentPublic,
    DocumentTitleItem,
    DocumentTitleListResponse,
    DocumentUpdateRequest,
)
from .document_link_service import (
    refresh_incoming_links_for_document,
    sync_document_links,
    validate_unique_title,
)

LinkMaps = tuple[
    dict[int, list[DocumentLinkPublic]],
    dict[int, list[DocumentLinkPublic]],
]


def serialize_document_chapter(chapter: DocumentChapter) -> DocumentChapterPublic:
    return DocumentChapterPublic(
        id=chapter.id,
        name=chapter.name,
        description=chapter.description,
        parent_id=chapter.parent_id,
        sort_order=chapter.sort_order,
        created_at=chapter.created_at,
        updated_at=chapter.updated_at,
    )


def load_document_link_maps(db: Session, doc_ids: list[int]) -> LinkMaps:
    """一次批量查询出多个文档的 outlinks 与 backlinks，避免 N+1。"""
    outgoing: dict[int, list[DocumentLinkPublic]] = {doc_id: [] for doc_id in doc_ids}
    backlinks: dict[int, list[DocumentLinkPublic]] = {doc_id: [] for doc_id in doc_ids}
    if not doc_ids:
        return outgoing, backlinks

    out_rows = db.execute(
        select(DocumentLink, Document.title)
        .join(Document, Document.id == DocumentLink.target_doc_id)
        .where(DocumentLink.source_doc_id.in_(doc_ids))
        .order_by(DocumentLink.created_at, DocumentLink.target_doc_id)
    ).all()
    for link, target_title in out_rows:
        outgoing[link.source_doc_id].append(
            DocumentLinkPublic(
                source_doc_id=link.source_doc_id,
                target_doc_id=link.target_doc_id,
                link_text=link.link_text,
                source_title="",
                target_title=target_title,
                created_at=link.created_at,
            )
        )

    in_rows = db.execute(
        select(DocumentLink, Document.title)
        .join(Document, Document.id == DocumentLink.source_doc_id)
        .where(DocumentLink.target_doc_id.in_(doc_ids))
        .order_by(DocumentLink.created_at, DocumentLink.source_doc_id)
    ).all()
    for link, source_title in in_rows:
        backlinks[link.target_doc_id].append(
            DocumentLinkPublic(
                source_doc_id=link.source_doc_id,
                target_doc_id=link.target_doc_id,
                link_text=link.link_text,
                source_title=source_title,
                target_title="",
                created_at=link.created_at,
            )
        )

    return outgoing, backlinks


def serialize_document(
    document: Document,
    *,
    link_maps: LinkMaps | None = None,
) -> DocumentPublic:
    outgoing = link_maps[0].get(document.id, []) if link_maps else []
    backlinks = link_maps[1].get(document.id, []) if link_maps else []
    return DocumentPublic(
        id=document.id,
        title=document.title,
        content=document.content,
        chapter_id=document.chapter_id,
        sort_order=document.sort_order,
        status=document.status,
        created_at=document.created_at,
        updated_at=document.updated_at,
        outgoing_links=outgoing,
        backlinks=backlinks,
    )


def serialize_document_with_links(db: Session, document: Document) -> DocumentPublic:
    outgoing, backlinks = load_document_link_maps(db, [document.id])
    return serialize_document(document, link_maps=(outgoing, backlinks))


def build_chapter_tree(
    chapters: list[DocumentChapter],
    *,
    link_maps: LinkMaps | None = None,
) -> list[DocumentChapterTreeItem]:
    tree = []

    for chapter in chapters:
        if chapter.parent_id is None:
            tree_item = DocumentChapterTreeItem(
                id=chapter.id,
                name=chapter.name,
                description=chapter.description,
                parent_id=chapter.parent_id,
                sort_order=chapter.sort_order,
                created_at=chapter.created_at,
                updated_at=chapter.updated_at,
                children=[],
                documents=[serialize_document(d, link_maps=link_maps) for d in chapter.documents],
            )
            tree.append(tree_item)

    def add_children(node: DocumentChapterTreeItem):
        for chapter in chapters:
            if chapter.parent_id == node.id:
                child_item = DocumentChapterTreeItem(
                    id=chapter.id,
                    name=chapter.name,
                    description=chapter.description,
                    parent_id=chapter.parent_id,
                    sort_order=chapter.sort_order,
                    created_at=chapter.created_at,
                    updated_at=chapter.updated_at,
                    children=[],
                    documents=[serialize_document(d, link_maps=link_maps) for d in chapter.documents],
                )
                node.children.append(child_item)
                add_children(child_item)

    for item in tree:
        add_children(item)

    return tree


def list_document_chapters(
    db: Session,
    *,
    limit: int,
    offset: int,
    keyword: str | None = None,
) -> DocumentChapterListResponse:
    stmt = select(DocumentChapter)
    if keyword:
        stmt = stmt.where(DocumentChapter.name.ilike(f"%{keyword}%"))
    stmt = stmt.order_by(DocumentChapter.sort_order, DocumentChapter.id)
    stmt = stmt.limit(limit).offset(offset)

    total_stmt = select(func.count()).select_from(DocumentChapter)
    if keyword:
        total_stmt = total_stmt.where(DocumentChapter.name.ilike(f"%{keyword}%"))

    total = db.scalar(total_stmt) or 0
    chapters = list(db.scalars(stmt).all())

    return DocumentChapterListResponse(
        items=[serialize_document_chapter(c) for c in chapters],
        total=total,
    )


def get_document_chapter_tree(db: Session) -> list[DocumentChapterTreeItem]:
    stmt = select(DocumentChapter).order_by(DocumentChapter.sort_order, DocumentChapter.id)
    chapters = list(db.scalars(stmt).all())
    doc_ids = [d.id for c in chapters for d in c.documents]
    return build_chapter_tree(chapters, link_maps=load_document_link_maps(db, doc_ids))


def get_document_chapter_by_id(db: Session, chapter_id: int) -> DocumentChapter | None:
    return db.get(DocumentChapter, chapter_id)


def create_document_chapter(
    db: Session, payload: DocumentChapterCreateRequest
) -> DocumentChapter:
    chapter = DocumentChapter(
        name=payload.name,
        description=payload.description,
        parent_id=payload.parent_id,
        sort_order=payload.sort_order,
    )
    db.add(chapter)
    db.commit()
    db.refresh(chapter)
    return chapter


def update_document_chapter(
    db: Session, chapter_id: int, payload: DocumentChapterUpdateRequest
) -> DocumentChapter | None:
    chapter = db.get(DocumentChapter, chapter_id)
    if not chapter:
        return None

    if payload.name is not None:
        chapter.name = payload.name
    if payload.description is not None:
        chapter.description = payload.description
    if payload.parent_id is not None:
        chapter.parent_id = payload.parent_id
    if payload.sort_order is not None:
        chapter.sort_order = payload.sort_order

    db.commit()
    db.refresh(chapter)
    return chapter


def delete_document_chapter(db: Session, chapter_id: int) -> bool:
    chapter = db.get(DocumentChapter, chapter_id)
    if not chapter:
        return False
    db.delete(chapter)
    db.commit()
    return True


def list_documents(
    db: Session,
    *,
    limit: int,
    offset: int,
    keyword: str | None = None,
    chapter_id: int | None = None,
    status: str | None = None,
) -> DocumentListResponse:
    keyword_filter = (
        or_(
            Document.title.ilike(f"%{keyword}%"),
            Document.content.ilike(f"%{keyword}%"),
        )
        if keyword
        else None
    )
    stmt = select(Document)
    if keyword_filter is not None:
        stmt = stmt.where(keyword_filter)
    if chapter_id is not None:
        stmt = stmt.where(Document.chapter_id == chapter_id)
    if status:
        stmt = stmt.where(Document.status == status)
    stmt = stmt.order_by(Document.sort_order, Document.id)
    stmt = stmt.limit(limit).offset(offset)

    total_stmt = select(func.count()).select_from(Document)
    if keyword_filter is not None:
        total_stmt = total_stmt.where(keyword_filter)
    if chapter_id is not None:
        total_stmt = total_stmt.where(Document.chapter_id == chapter_id)
    if status:
        total_stmt = total_stmt.where(Document.status == status)

    total = db.scalar(total_stmt) or 0
    documents = list(db.scalars(stmt).all())
    link_maps = load_document_link_maps(db, [d.id for d in documents])

    return DocumentListResponse(
        items=[serialize_document(d, link_maps=link_maps) for d in documents],
        total=total,
    )


def list_document_titles(db: Session) -> DocumentTitleListResponse:
    rows = db.execute(
        select(Document.id, Document.title, Document.status).order_by(Document.id)
    ).all()
    return DocumentTitleListResponse(
        items=[
            DocumentTitleItem(id=int(doc_id), title=title, status=status)
            for doc_id, title, status in rows
        ]
    )


def get_document_by_id(db: Session, document_id: int) -> Document | None:
    return db.get(Document, document_id)


def create_document(db: Session, payload: DocumentCreateRequest) -> Document:
    validate_unique_title(db, payload.title)
    document = Document(
        title=payload.title,
        content=payload.content,
        chapter_id=payload.chapter_id,
        sort_order=payload.sort_order,
        status=payload.status,
    )
    db.add(document)
    db.flush()
    sync_document_links(db, document)
    # 其它文档中原本「待创建」的 [[本标题]] 在新建后自动连上关联关系
    refresh_incoming_links_for_document(db, document)
    db.commit()
    db.refresh(document)
    return document


def update_document(
    db: Session, document_id: int, payload: DocumentUpdateRequest
) -> Document | None:
    document = db.get(Document, document_id)
    if not document:
        return None

    title_changed = payload.title is not None and payload.title.strip() != document.title.strip()
    if title_changed and payload.title is not None:
        validate_unique_title(db, payload.title, exclude_doc_id=document_id)

    if payload.title is not None:
        document.title = payload.title
    if payload.content is not None:
        document.content = payload.content
    if payload.chapter_id is not None:
        document.chapter_id = payload.chapter_id
    if payload.sort_order is not None:
        document.sort_order = payload.sort_order
    if payload.status is not None:
        document.status = payload.status

    sync_document_links(db, document)
    if title_changed:
        refresh_incoming_links_for_document(db, document)
    db.commit()
    db.refresh(document)
    return document


def delete_document(db: Session, document_id: int) -> bool:
    document = db.get(Document, document_id)
    if not document:
        return False
    db.delete(document)
    db.commit()
    return True
