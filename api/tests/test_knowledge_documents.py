"""智能问答知识文档检索工具与上下文注入测试。

LP-353：知识文档改为完全人工维护，自动播种（knowledge_seed）已移除；
检索/注入能力本身保留，文档数据由人工在文档管理中创建
（建文档场景见 test_document_wiki_graph.py）。
"""
from __future__ import annotations

import os
import unittest

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from app.services.ai_chat_service import build_messages
from app.services.ai_chat_tools import get_tool_definitions


class KnowledgeToolsTest(unittest.TestCase):
    def test_search_knowledge_tool_is_registered(self) -> None:
        names = {
            item["function"]["name"]
            for item in get_tool_definitions()
        }
        self.assertIn("search_knowledge_docs", names)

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
