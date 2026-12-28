from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import ForeignKey, Integer, String, Text, DateTime, Index, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.sql import func

from ..core.database import Base

if TYPE_CHECKING:
    pass


class DocumentChapter(Base):
    __tablename__ = "document_chapters"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(128), index=True)
    description: Mapped[str | None] = mapped_column(String(512))
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("document_chapters.id", ondelete="CASCADE"),
        index=True,
    )
    sort_order: Mapped[int] = mapped_column(Integer, default=0, index=True)
    created_at: Mapped[DateTime] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[DateTime] = mapped_column(
        DateTime, server_default=func.now(), onupdate=func.now()
    )

    parent: Mapped[DocumentChapter | None] = relationship(
        "DocumentChapter",
        remote_side=lambda: [DocumentChapter.id],
        back_populates="children",
        lazy="selectin",
    )
    children: Mapped[list[DocumentChapter]] = relationship(
        "DocumentChapter",
        back_populates="parent",
        lazy="selectin",
        order_by="DocumentChapter.sort_order",
        cascade="all, delete-orphan",
    )
    documents: Mapped[list[Document]] = relationship(
        "Document",
        back_populates="chapter",
        lazy="selectin",
        order_by="Document.sort_order",
        cascade="all, delete-orphan",
    )


class Document(Base):
    __tablename__ = "documents"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    title: Mapped[str] = mapped_column(String(256), index=True)
    content: Mapped[str] = mapped_column(Text)
    chapter_id: Mapped[int | None] = mapped_column(
        ForeignKey("document_chapters.id", ondelete="CASCADE"),
        index=True,
    )
    sort_order: Mapped[int] = mapped_column(Integer, default=0, index=True)
    status: Mapped[str] = mapped_column(
        String(16), default="draft", index=True
    )
    created_at: Mapped[DateTime] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[DateTime] = mapped_column(
        DateTime, server_default=func.now(), onupdate=func.now()
    )

    chapter: Mapped[DocumentChapter | None] = relationship(
        "DocumentChapter",
        back_populates="documents",
        lazy="selectin",
    )
    outgoing_links: Mapped[list["DocumentLink"]] = relationship(
        "DocumentLink",
        foreign_keys="DocumentLink.source_doc_id",
        back_populates="source",
        cascade="all, delete-orphan",
    )
    incoming_links: Mapped[list["DocumentLink"]] = relationship(
        "DocumentLink",
        foreign_keys="DocumentLink.target_doc_id",
        back_populates="target",
        cascade="all, delete-orphan",
    )


class DocumentLink(Base):
    """Obsidian 风格双链：source 正文中的 ``[[target]]`` 指向 target。

    反向链接不冗余落库，查询时按 ``target_doc_id`` 反向检索本表。
    """

    __tablename__ = "document_links"
    __table_args__ = (
        UniqueConstraint("source_doc_id", "target_doc_id", name="uq_document_links_pair"),
        Index("ix_document_links_target_doc_id", "target_doc_id"),
    )

    source_doc_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True
    )
    target_doc_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True
    )
    link_text: Mapped[str] = mapped_column(String(512), default="", server_default="")
    created_at: Mapped[DateTime] = mapped_column(DateTime, server_default=func.now())

    source: Mapped[Document] = relationship(
        "Document",
        foreign_keys=[source_doc_id],
        back_populates="outgoing_links",
    )
    target: Mapped[Document] = relationship(
        "Document",
        foreign_keys=[target_doc_id],
        back_populates="incoming_links",
    )
