"""LP-290：Obsidian 双链 Wiki 与关联知识上下文单测。"""
from __future__ import annotations

import json
import os
import unittest
from typing import Any
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models  # noqa: F401
from app.core.database import Base
from app.models.document import Document, DocumentLink
from app.models.user import User
from app.schemas.document import DocumentCreateRequest, DocumentUpdateRequest
from app.services import ai_chat_service as cs
from app.services.ai_chat_tools import execute_tool, get_tool_definitions
from app.services.document_graph_service import (
    KnowledgeBudget,
    build_knowledge_context,
    get_document_graph,
)
from app.services.document_link_service import (
    DocumentLinkAmbiguityError,
    backfill_document_links,
    parse_wiki_links,
    sync_document_links,
)
from app.services.document_service import create_document, list_documents, update_document
from app.services.seed_service import DEFAULT_MENUS


class DocumentWikiGraphTest(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = create_engine(
            "sqlite+pysqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        self.SessionLocal = sessionmaker(
            bind=self.engine,
            autocommit=False,
            autoflush=False,
            expire_on_commit=False,
        )
        Base.metadata.create_all(bind=self.engine)
        self.db = self.SessionLocal()
        self.db.add(
            User(
                id="user-1",
                email="user@example.com",
                username="tester",
                password_hash="hash",
                status="active",
            )
        )
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()
        Base.metadata.drop_all(bind=self.engine)
        self.engine.dispose()

    def add_doc(self, title: str, content: str = "", *, status: str = "published") -> Document:
        doc = Document(title=title, content=content, status=status)
        self.db.add(doc)
        self.db.flush()
        # 全量幂等回填，使先创建文档中的前向双链也能在目标建成后连上
        backfill_document_links(self.db)
        self.db.commit()
        self.db.refresh(doc)
        return doc

    def test_parse_wiki_links_supports_alias_id_and_broken(self) -> None:
        links = parse_wiki_links(
            "参见 [[防雷计算|防雷]]、[[1001]]、[[不存在文档]] 与 [[标题|显示别名]]。\n"
            "代码块中的 `[[不是双链]]` 也会被解析为纯文本扫描输入，由调用方自行忽略。"
        )
        self.assertEqual(
            [(link.target, link.alias) for link in links],
            [
                ("防雷计算", "防雷"),
                ("1001", "1001"),
                ("不存在文档", "不存在文档"),
                ("标题", "显示别名"),
                ("不是双链", "不是双链"),
            ],
        )

    def test_outgoing_edges_rebuild_idempotently_and_backlinks_are_reverse_queries(self) -> None:
        a = self.add_doc("A文档", "引用 [[B文档|乙]]、[[B文档]]、[[C文档]] 与 [[不存在]]")
        b = self.add_doc("B文档", "B 正文")
        c = self.add_doc("C文档", "C 正文")

        a_links = list(
            self.db.scalars(select(DocumentLink).where(DocumentLink.source_doc_id == a.id))
        )
        self.assertEqual({link.target_doc_id for link in a_links}, {b.id, c.id})
        self.assertEqual(len(a_links), 2)
        self.assertIn(link_text_of(a_links, b.id), {"B文档", "B文档|乙"})

        # 幂等：重复同步不会新增重复边
        self.assertEqual(sync_document_links(self.db, a), 2)
        self.assertEqual(
            self.db.query(DocumentLink).filter(DocumentLink.source_doc_id == a.id).count(), 2
        )

        # 更新正文后旧的 C 边被清除，B 仍被引用；B 的反向链接来自反向查询
        update_document(self.db, a.id, DocumentUpdateRequest(content="只引用 [[B文档]]"))
        self.assertEqual(
            [
                link.target_doc_id
                for link in self.db.scalars(
                    select(DocumentLink).where(DocumentLink.source_doc_id == a.id)
                )
            ],
            [b.id],
        )
        backlinks = list(
            self.db.scalars(select(DocumentLink).where(DocumentLink.target_doc_id == b.id))
        )
        self.assertEqual([link.source_doc_id for link in backlinks], [a.id])

    def test_title_uniqueness_and_ambiguous_link_error(self) -> None:
        create_document(self.db, DocumentCreateRequest(title="同名知识", content="内容"))
        with self.assertRaises(DocumentLinkAmbiguityError) as ctx:
            create_document(self.db, DocumentCreateRequest(title="同名知识", content="另一篇"))
        self.assertIn("已存在", str(ctx.exception))
        self.assertIn("[[", str(ctx.exception))

        # 绕过校验构造历史同名数据，解析时提示改用 [[ID|别名]]
        first = self.db.scalar(select(Document).where(Document.title == "同名知识"))
        assert first is not None
        self.db.add(Document(title="同名知识", content="历史重复", status="published"))
        self.db.commit()
        other = self.add_doc("引用者", "")
        with self.assertRaises(DocumentLinkAmbiguityError) as amb_ctx:
            update_document(self.db, other.id, DocumentUpdateRequest(content="仍引用 [[同名知识]]"))
        self.assertIn("[[文档ID|别名]]", str(amb_ctx.exception))

        # 用 [[ID|别名]] 可明确指向
        update_document(
            self.db, other.id, DocumentUpdateRequest(content=f"参见 [[{first.id}|别名]]")
        )
        targets = list(
            self.db.scalars(select(DocumentLink.target_doc_id).where(DocumentLink.source_doc_id == other.id))
        )
        self.assertEqual(targets, [first.id])

    def test_broken_link_connects_automatically_when_target_created(self) -> None:
        a = self.add_doc("A文档", "详见 [[待创建知识]]")
        self.assertEqual(
            self.db.query(DocumentLink).filter(DocumentLink.source_doc_id == a.id).count(), 0
        )

        created = create_document(
            self.db, DocumentCreateRequest(title="待创建知识", content="# 待创建知识", status="published")
        )
        links = list(
            self.db.scalars(select(DocumentLink).where(DocumentLink.target_doc_id == created.id))
        )
        self.assertEqual([link.source_doc_id for link in links], [a.id])
        self.assertEqual(links[0].link_text, "待创建知识")

    def test_backfill_populates_legacy_content_links(self) -> None:
        a = self.add_doc("老文档A", "参见 [[老文档B|别名]]")
        b = Document(title="老文档B", content="无双链", status="published")
        self.db.add(b)
        self.db.commit()

        stats = backfill_document_links(self.db)
        self.assertEqual(stats["documents"], 2)
        self.assertEqual(stats["links"], 1)
        self.assertEqual(
            [link.target_doc_id for link in self.db.scalars(select(DocumentLink))], [b.id]
        )
        self.assertEqual(backfill_document_links(self.db)["links"], 1)
        self.assertEqual(self.db.query(DocumentLink).count(), 1)
        self.assertEqual(a.title, "老文档A")

    def test_graph_1_to_2_hops_and_published_only(self) -> None:
        a = self.add_doc("起点文档", "指向 [[一跳文档]]")
        b = self.add_doc("一跳文档", "指向 [[二跳文档]] 与 [[草稿文档]]")
        c = self.add_doc("二跳文档", "二跳正文")
        draft = self.add_doc("草稿文档", "草稿正文", status="draft")

        graph1 = get_document_graph(self.db, a.id, hops=1)
        assert graph1 is not None
        self.assertEqual({node.id for node in graph1.nodes[1:]}, {b.id})

        graph2 = get_document_graph(self.db, a.id, hops=2)
        assert graph2 is not None
        self.assertEqual({node.id for node in graph2.nodes[1:]}, {b.id, c.id, draft.id})
        self.assertIn(c.id, {edge.target_doc_id for edge in graph2.edges})

        graph_published = get_document_graph(self.db, a.id, hops=2, published_only=True)
        assert graph_published is not None
        self.assertEqual({node.id for node in graph_published.nodes[1:]}, {b.id, c.id})

        back_graph = get_document_graph(self.db, b.id, hops=1)
        assert back_graph is not None
        self.assertEqual(back_graph.nodes[1].id, a.id)
        self.assertEqual(back_graph.nodes[1].relation, "backlink")

    def test_knowledge_context_filters_drafts_and_respects_budget(self) -> None:
        a = self.add_doc("地闪密度计算", "地闪密度 Ng 用于反击跳闸率乘数。" * 4)
        b = self.add_doc("反击跳闸率说明", "反击跳闸率公式乘以地闪密度 Ng。" * 4)
        c = self.add_doc("风险等级划分", "风险等级 S 等于跳闸率乘 2.78 除以地闪密度。" * 4)
        self.add_doc("未发布草稿", "地闪密度草稿绝密内容", status="draft")
        update_document(self.db, a.id, DocumentUpdateRequest(content="地闪密度 Ng 用于反击跳闸率乘数。并引用 [[反击跳闸率说明]]"))
        update_document(self.db, b.id, DocumentUpdateRequest(content="反击跳闸率公式乘以地闪密度 Ng。并引用 [[风险等级划分]]"))

        context = build_knowledge_context(
            self.db,
            "地闪密度怎么参与反击跳闸率计算？",
            budget=KnowledgeBudget(max_docs=3, max_hops=2, max_chars_per_doc=120, max_context_chars=1200),
        )
        titles = set(context.cited_titles)
        self.assertIn("地闪密度计算", titles)
        self.assertIn("反击跳闸率说明", titles)
        self.assertIn("风险等级划分", titles)  # 2 跳扩展
        self.assertNotIn("未发布草稿", context.text)
        self.assertNotIn("绝密内容", context.text)
        self.assertTrue(context.relations)
        self.assertLessEqual(len(context.text), 1200)
        for item in context.documents:
            self.assertLessEqual(len(item["excerpt"]), 120)
        self.assertEqual(c.title, "风险等级划分")

        tight = build_knowledge_context(
            self.db,
            "地闪密度",
            budget=KnowledgeBudget(max_docs=1, max_hops=1, max_chars_per_doc=80, max_context_chars=300),
        )
        self.assertLessEqual(len(tight.documents), 1)
        self.assertLessEqual(len(tight.text), 300)

        empty = build_knowledge_context(self.db, "香蕉种植与烘焙技巧")
        self.assertTrue(empty.is_empty)
        self.assertEqual(empty.text, "")

    def test_keyword_search_matches_title_and_content(self) -> None:
        self.add_doc("线路防雷", "正文提到绝缘子串参数")
        self.add_doc("绝缘子串说明", "正文无关")
        result = list_documents(self.db, limit=50, offset=0, keyword="绝缘子串")
        self.assertEqual(result.total, 2)
        self.assertEqual({item.title for item in result.items}, {"线路防雷", "绝缘子串说明"})

    def test_ai_chat_injects_knowledge_context_and_supports_knowledge_tools(self) -> None:
        a = self.add_doc("地闪密度计算与使用说明", "地闪密度 Ng 是跳闸率计算的直接乘数，默认值 2.8。")
        self.add_doc("反击跳闸率公式", "反击跳闸率 = 0.1 × Ng × 建弧率 / ...")
        update_document(
            self.db,
            a.id,
            DocumentUpdateRequest(content="地闪密度 Ng 是跳闸率计算的直接乘数。详见 [[反击跳闸率公式]]"),
        )
        self.add_doc("草稿地闪密度", "草稿内容不应进入模型上下文", status="draft")

        tool_names = {tool["function"]["name"] for tool in get_tool_definitions()}
        self.assertIn("search_knowledge_docs", tool_names)
        self.assertIn("get_related_docs", tool_names)
        tool_result = execute_tool(self.db, "search_knowledge_docs", {"keyword": "地闪密度"})
        self.assertIn("地闪密度计算与使用说明", tool_result)
        self.assertIn("反击跳闸率公式", tool_result)
        self.assertNotIn("草稿地闪密度", tool_result)
        related = execute_tool(self.db, "get_related_docs", {"document_id": a.id, "hops": 1})
        self.assertIn("反击跳闸率公式", related)

        # answer_question 同时承载 /qa/stream 与 /qa/answer（流式/非流式）两条链路
        cfg = cs.ChatConfig(base_url="http://127.0.0.1:9/v1", api_key="k", model="fake")
        captured_messages: list[list[cs.ChatMessage]] = []

        def fake_stream_events(self: Any, messages: list[cs.ChatMessage], **kwargs: Any):
            captured_messages.append(list(messages))
            has_tool_result = any(m.role == "tool" for m in messages)
            if not has_tool_result and kwargs.get("tools"):
                yield {
                    "type": "tool_call",
                    "id": "call_1",
                    "name": "search_knowledge_docs",
                    "arguments": json.dumps({"keyword": "地闪密度"}, ensure_ascii=False),
                }
                yield {"type": "done"}
            else:
                yield {"type": "delta", "text": "依据《反击跳闸率公式》回答。"}
                yield {"type": "done"}

        with patch.object(cs.ChatClient, "stream_events", fake_stream_events):
            events = list(
                cs.answer_question(
                    self.db,
                    "地闪密度怎么参与反击跳闸率计算？",
                    chat_cfg=cfg,
                    tools=get_tool_definitions(),
                    tool_executor=lambda tc: execute_tool(
                        self.db, tc["name"], json.loads(tc["arguments"] or "{}")
                    ),
                )
            )
        event_types = {event["type"] for event in events}
        self.assertIn("tool", event_types)
        self.assertIn("delta", event_types)
        system_content = captured_messages[0][0].content or ""
        self.assertEqual(captured_messages[0][0].role, "system")
        self.assertIn("LP 平台知识文档上下文", system_content)
        self.assertIn("地闪密度计算与使用说明", system_content)
        self.assertIn("反击跳闸率公式", system_content)
        self.assertIn("文档间双链关系", system_content)
        self.assertNotIn("草稿地闪密度", system_content)
        tool_contents = [m.content or "" for m in captured_messages[-1] if m.role == "tool"]
        self.assertTrue(any("反击跳闸率公式" in content for content in tool_contents))
        self.assertFalse(any("草稿地闪密度" in content for content in tool_contents))

    def test_ai_chat_degrades_without_knowledge(self) -> None:
        cfg = cs.ChatConfig(base_url="http://127.0.0.1:9/v1", api_key="k", model="fake")
        captured: list[list[cs.ChatMessage]] = []

        def fake_stream_events(self: Any, messages: list[cs.ChatMessage], **kwargs: Any):
            captured.append(list(messages))
            yield {"type": "delta", "text": "正常回答"}
            yield {"type": "done"}

        with patch.object(cs.ChatClient, "stream_events", fake_stream_events):
            events = list(cs.answer_question(self.db, "香蕉种植与烘焙技巧", chat_cfg=cfg))
        self.assertEqual("".join(e.get("text", "") for e in events if e["type"] == "delta"), "正常回答")
        self.assertNotIn("LP 平台知识文档上下文", captured[-1][0].content or "")
        self.assertEqual(
            execute_tool(self.db, "search_knowledge_docs", {"keyword": "香蕉种植"}),
            "未找到匹配的已发布知识文档。",
        )

    def test_default_menus_expose_document_routes_with_existing_permissions(self) -> None:
        by_path = {str(menu["path"]): menu for menu in DEFAULT_MENUS}
        for path in ("/admin/documents", "/admin/docs-view"):
            self.assertIn(path, by_path)
            self.assertEqual(by_path[path]["permission_code"], "file.read")
            self.assertEqual(by_path[path]["status"], "enabled")


class DocumentWikiEndpointTest(unittest.TestCase):
    """HTTP 契约：详情含正/反链、关联图接口、标题检索与重名 400。"""

    def setUp(self) -> None:
        self.engine = create_engine(
            "sqlite+pysqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        self.SessionLocal = sessionmaker(
            bind=self.engine,
            autocommit=False,
            autoflush=False,
            expire_on_commit=False,
        )
        Base.metadata.create_all(bind=self.engine)
        from fastapi import FastAPI

        from app.api.v1.documents import router as documents_router
        from app.core.database import get_db
        from app.core.dependencies import CurrentUser, get_current_user
        from app.models.user import User

        self.app = FastAPI()
        self.app.include_router(documents_router, prefix="/api/v1")
        self.app.dependency_overrides[get_db] = self._override_get_db
        self.app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            user=User(id="u", email="u@example.com", username="u", password_hash="x", status="active"),
            role_codes={"admin"},
            permission_codes={"file.read", "file.manage"},
        )
        from fastapi.testclient import TestClient

        self.client = TestClient(self.app)

    def _override_get_db(self):
        db = self.SessionLocal()
        try:
            yield db
        finally:
            db.close()

    def tearDown(self) -> None:
        self.client.close()
        self.app.dependency_overrides.clear()
        Base.metadata.drop_all(bind=self.engine)
        self.engine.dispose()

    def test_document_detail_graph_titles_and_duplicate_title_400(self) -> None:
        a = self.client.post(
            "/api/v1/documents",
            json={"title": "知识A", "content": "参考 [[知识B]]", "status": "published"},
        )
        self.assertEqual(a.status_code, 200, a.text)
        a_id = a.json()["id"]
        b = self.client.post(
            "/api/v1/documents",
            json={"title": "知识B", "content": "知识B 正文", "status": "published"},
        )
        self.assertEqual(b.status_code, 200, b.text)
        b_id = b.json()["id"]

        detail_a = self.client.get(f"/api/v1/documents/{a_id}")
        self.assertEqual(detail_a.status_code, 200)
        self.assertEqual([link["target_doc_id"] for link in detail_a.json()["outgoing_links"]], [b_id])

        detail_b = self.client.get(f"/api/v1/documents/{b_id}")
        self.assertEqual([link["source_doc_id"] for link in detail_b.json()["backlinks"]], [a_id])

        graph = self.client.get(f"/api/v1/documents/{a_id}/graph?hops=2")
        self.assertEqual(graph.status_code, 200)
        self.assertEqual(graph.json()["center"]["id"], a_id)
        self.assertEqual([node["id"] for node in graph.json()["nodes"][1:]], [b_id])

        titles = self.client.get("/api/v1/documents/titles")
        self.assertEqual(titles.status_code, 200)
        self.assertEqual({item["title"] for item in titles.json()["items"]}, {"知识A", "知识B"})

        search = self.client.get("/api/v1/documents?keyword=知识B%20正文")
        self.assertEqual(search.status_code, 200)
        self.assertEqual([item["id"] for item in search.json()["items"]], [b_id])

        duplicate = self.client.post(
            "/api/v1/documents",
            json={"title": "知识A", "content": "重名"},
        )
        self.assertEqual(duplicate.status_code, 400)
        self.assertIn("已存在", duplicate.json()["detail"])


def link_text_of(links: list[DocumentLink], target_id: int) -> str:
    return next(link.link_text for link in links if link.target_doc_id == target_id)


if __name__ == "__main__":
    unittest.main()
