"""系统知识文档初始化与智能问答消费测试。"""
from __future__ import annotations

import os
import unittest

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models  # noqa: F401
from app.core.database import Base
from app.models.document import Document, DocumentChapter
from app.services.ai_chat_service import build_messages
from app.services.ai_chat_tools import execute_tool, get_tool_definitions
from app.services.document_graph_service import build_knowledge_context
from app.services.knowledge_seed import (
    KNOWLEDGE_CHAPTERS,
    KNOWLEDGE_ROOT_NAME,
    seed_knowledge_documents,
)


class KnowledgeDocumentsTest(unittest.TestCase):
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

    def tearDown(self) -> None:
        self.db.close()
        Base.metadata.drop_all(bind=self.engine)
        self.engine.dispose()

    def test_seed_creates_chapters_and_documents_idempotently(self) -> None:
        created, updated, unchanged = seed_knowledge_documents(self.db)
        self.db.commit()

        expected_docs = sum(len(c["documents"]) for c in KNOWLEDGE_CHAPTERS)
        self.assertEqual(created, 1 + len(KNOWLEDGE_CHAPTERS) + expected_docs)
        self.assertEqual(updated, 0)
        self.assertEqual(unchanged, 0)

        root = self.db.scalar(
            select(DocumentChapter).where(
                DocumentChapter.name == KNOWLEDGE_ROOT_NAME,
                DocumentChapter.parent_id.is_(None),
            )
        )
        self.assertIsNotNone(root)
        docs = list(self.db.scalars(select(Document)).all())
        self.assertEqual(len(docs), expected_docs)
        self.assertTrue(all(doc.status == "published" for doc in docs))

        created2, updated2, unchanged2 = seed_knowledge_documents(self.db)
        self.db.commit()
        self.assertEqual(created2, 0)
        self.assertEqual(updated2, 0)
        self.assertEqual(unchanged2, 1 + len(KNOWLEDGE_CHAPTERS) + expected_docs)

    def test_seed_force_overwrites_manual_edits(self) -> None:
        seed_knowledge_documents(self.db)
        self.db.commit()

        doc = self.db.scalar(select(Document).where(Document.title == "防雷计算口径"))
        self.assertIsNotNone(doc)
        doc.content = "人工修改内容"
        doc.status = "draft"
        self.db.commit()

        created, updated, _ = seed_knowledge_documents(self.db, force=True)
        self.db.commit()
        self.assertEqual(created, 0)
        self.assertGreater(updated, 0)

        self.db.expire_all()
        refreshed = self.db.scalar(select(Document).where(Document.title == "防雷计算口径"))
        self.assertIsNotNone(refreshed)
        self.assertNotEqual(refreshed.content, "人工修改内容")
        self.assertEqual(refreshed.status, "published")

    def test_knowledge_context_retrieves_seeded_documents(self) -> None:
        seed_knowledge_documents(self.db)
        self.db.commit()

        context = build_knowledge_context(self.db, "地闪密度怎么算")
        self.assertFalse(context.is_empty)
        self.assertTrue(
            any("地闪密度" in str(item["title"]) for item in context.documents),
            context.documents,
        )

        context2 = build_knowledge_context(self.db, "防雷计算的风险等级怎么划分")
        self.assertFalse(context2.is_empty)
        self.assertTrue(
            any("防雷计算" in str(item["title"]) for item in context2.documents),
            context2.documents,
        )

    def test_search_knowledge_tool_is_registered_and_executable(self) -> None:
        seed_knowledge_documents(self.db)
        self.db.commit()

        names = {
            item["function"]["name"]
            for item in get_tool_definitions()
        }
        self.assertIn("search_knowledge_docs", names)

        output = execute_tool(
            self.db,
            "search_knowledge_docs",
            {"keyword": "耐雷水平", "limit": 2},
        )
        self.assertIn("命中知识文档", output)
        self.assertIn("耐雷水平", output)

    def test_build_messages_injects_knowledge_context(self) -> None:
        messages = build_messages(
            "地闪密度是什么",
            knowledge_context="## LP 平台知识文档上下文\n### 《雷电统计与风电术语》",
        )
        self.assertEqual(messages[0].role, "system")
        self.assertIn("LP 平台知识文档上下文", messages[0].content)
        self.assertIn("地闪密度是什么", messages[-1].content)


if __name__ == "__main__":
    unittest.main()
