from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class DocumentChapterPublic(BaseModel):
    id: int
    name: str
    description: str | None = None
    parent_id: int | None = None
    sort_order: int
    created_at: datetime
    updated_at: datetime


class DocumentChapterTreeItem(DocumentChapterPublic):
    children: list["DocumentChapterTreeItem"] = Field(default_factory=list)
    documents: list["DocumentPublic"] = Field(default_factory=list)


class DocumentChapterListResponse(BaseModel):
    items: list[DocumentChapterPublic]
    total: int


class DocumentChapterCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=512)
    parent_id: int | None = None
    sort_order: int = 0


class DocumentChapterUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=512)
    parent_id: int | None = None
    sort_order: int | None = None


class DocumentLinkPublic(BaseModel):
    source_doc_id: int
    target_doc_id: int
    link_text: str
    source_title: str
    target_title: str
    created_at: datetime


class DocumentTitleItem(BaseModel):
    id: int
    title: str
    status: str


class DocumentTitleListResponse(BaseModel):
    items: list[DocumentTitleItem]


class DocumentPublic(BaseModel):
    id: int
    title: str
    content: str
    chapter_id: int | None = None
    sort_order: int
    status: str
    created_at: datetime
    updated_at: datetime
    outgoing_links: list[DocumentLinkPublic] = Field(default_factory=list)
    backlinks: list[DocumentLinkPublic] = Field(default_factory=list)


class DocumentGraphNode(BaseModel):
    id: int
    title: str
    status: str
    distance: int
    relation: Literal["center", "outgoing", "backlink", "both"] = "center"
    via: list[str] = Field(default_factory=list)


class DocumentGraphEdge(BaseModel):
    source_doc_id: int
    target_doc_id: int
    source_title: str
    target_title: str
    link_text: str
    distance: int


class DocumentGraphResponse(BaseModel):
    center: DocumentGraphNode
    nodes: list[DocumentGraphNode]
    edges: list[DocumentGraphEdge]


class DocumentListResponse(BaseModel):
    items: list[DocumentPublic]
    total: int


class DocumentCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=256)
    content: str
    chapter_id: int | None = None
    sort_order: int = 0
    status: Literal["draft", "published"] = "draft"


class DocumentUpdateRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=256)
    content: str | None = None
    chapter_id: int | None = None
    sort_order: int | None = None
    status: Literal["draft", "published"] | None = None
