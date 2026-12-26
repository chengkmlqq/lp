"""智能问答（迁移自 kb-compilation）后端服务测试。

覆盖：模型注册表 CRUD/加密/默认解析、会话/消息/附件 CRUD、工具循环问答、
流式事件缓冲。不依赖真实 LLM 与外部服务。
"""
from __future__ import annotations

import json
import os
import unittest
from typing import Any
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("SYSTEM_PARAM_ENCRYPTION_KEY", "test-key-32-bytes-0123456789abcd")

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models  # noqa: F401
from app.core.database import Base
from app.models.user import User
from app.services import ai_chat_service as cs
from app.services import ai_model_service as ms
from app.services import qa_stream_store as store
from app.services.ai_chat_tools import execute_tool, get_tool_definitions


class AiChatServiceTest(unittest.TestCase):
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

    # ---- 模型注册表 ----

    def test_model_registry_crud_and_secret_masking(self) -> None:
        created = ms.create_model(
            self.db,
            caller_user_id="user-1",
            is_sys_admin=False,
            payload={
                "scope": "personal",
                "name": "fake-chat",
                "display_name": "Fake Chat",
                "type": "chat",
                "base_url": "http://127.0.0.1:9/v1",
                "api_key": "sk-test-1234567890",
                "is_default": True,
            },
        )
        self.assertIn("****", created["api_key_masked"])
        self.assertTrue(created["api_key_configured"])
        self.assertNotIn("sk-test-1234567890", json.dumps(created))

        resolved = ms.resolve_model_config(self.db, "chat", caller_user_id="user-1")
        self.assertIsNotNone(resolved)
        self.assertEqual(resolved["api_key"], "sk-test-1234567890")

        # 掩码回传保持原密钥
        updated = ms.update_model(
            self.db,
            created["id"],
            caller_user_id="user-1",
            is_sys_admin=False,
            payload={"api_key": created["api_key_masked"], "display_name": "Fake Chat 2"},
        )
        self.assertEqual(updated["display_name"], "Fake Chat 2")
        self.assertEqual(
            ms.decrypt_secret(ms.get_model(self.db, created["id"]).api_key),
            "sk-test-1234567890",
        )

        copied = ms.copy_model(
            self.db, created["id"], caller_user_id="user-1", is_sys_admin=False
        )
        self.assertTrue(copied["display_name"].startswith("Fake Chat 2-copy"))
        ms.delete_model(self.db, copied["id"], caller_user_id="user-1", is_sys_admin=False)
        self.assertIsNone(ms.get_model(self.db, copied["id"]))

    def test_personal_model_not_visible_to_other_user(self) -> None:
        ms.create_model(
            self.db,
            caller_user_id="user-1",
            is_sys_admin=False,
            payload={"scope": "personal", "name": "m1", "type": "chat", "base_url": "http://x/v1"},
        )
        self.assertEqual(len(ms.list_visible_models(self.db, "user-1", False)), 1)
        self.assertEqual(len(ms.list_visible_models(self.db, "user-2", False)), 0)

    # ---- 会话 / 消息 / 附件 ----

    def test_session_message_attachment_lifecycle(self) -> None:
        s = cs.create_session(self.db, "user-1", "测试会话")
        sid = s["id"]
        self.assertEqual(cs.list_sessions(self.db, "user-1")["total"], 1)

        u = cs.append_message(self.db, "user-1", sid, "user", "你好")
        a = cs.append_message(self.db, "user-1", sid, "assistant", "你好呀", thinking="思考")
        msgs = cs.load_messages(self.db, "user-1", sid)
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant"])
        self.assertEqual(msgs[1]["thinking"], "思考")

        fb = cs.set_message_feedback(self.db, "user-1", sid, a["id"], "like")
        self.assertEqual(fb["feedback"], "like")
        self.assertGreaterEqual(len(cs.search_messages(self.db, "user-1", "你好")), 1)

        fork = cs.fork_session(self.db, "user-1", sid, a["id"])
        self.assertEqual(fork["message_count"], 2)
        rw = cs.rewind_session(self.db, "user-1", sid, u["id"])
        self.assertEqual(rw["removed"], 1)

        att = cs.create_attachment(self.db, "user-1", sid, "a.txt", ".txt", 5, "hello")
        self.assertEqual(cs.list_attachments(self.db, "user-1", sid)[0]["id"], att["id"])
        self.assertEqual(cs.get_attachment_content(self.db, "user-1", sid, att["id"])["content"], "hello")
        cs.delete_attachment(self.db, "user-1", sid, att["id"])

        cs.delete_session(self.db, "user-1", sid)
        cs.delete_session(self.db, "user-1", fork["id"])
        self.assertEqual(cs.list_sessions(self.db, "user-1")["total"], 0)

    # ---- 工具循环问答 ----

    def test_answer_question_runs_tool_loop(self) -> None:
        cfg = cs.ChatConfig(base_url="http://127.0.0.1:9/v1", api_key="k", model="fake")

        def fake_stream_events(self, messages, **kwargs):
            has_tool = any(m.role == "tool" for m in messages)
            if not has_tool and kwargs.get("tools"):
                yield {"type": "tool_call", "id": "call_1", "name": "query_system_params", "arguments": "{}"}
                yield {"type": "done"}
            else:
                yield {"type": "thinking", "text": "思考中"}
                yield {"type": "delta", "text": "你好，"}
                yield {"type": "delta", "text": "这是回答。"}
                yield {"type": "done"}

        with patch.object(cs.ChatClient, "stream_events", fake_stream_events):
            events = list(
                cs.answer_question(
                    self.db,
                    "系统里有哪些参数？",
                    chat_cfg=cfg,
                    tools=get_tool_definitions(),
                    tool_executor=lambda tc: execute_tool(
                        self.db, tc["name"], json.loads(tc["arguments"] or "{}")
                    ),
                )
            )
        types = [e["type"] for e in events]
        self.assertIn("tool_call", types)
        self.assertIn("tool", types)
        self.assertIn("delta", types)
        text = "".join(e.get("text", "") for e in events if e["type"] == "delta")
        self.assertEqual(text, "你好，这是回答。")
        thinking = "".join(e.get("text", "") for e in events if e["type"] == "thinking")
        self.assertEqual(thinking, "思考中")

    # ---- 流式事件缓冲 ----

    def test_stream_store_roundtrip(self) -> None:
        sid = store.new_stream_id()
        store.start_stream(sid, {"user_id": "user-1"})
        store.append_event(sid, {"type": "delta", "text": "a"})
        store.append_event(sid, {"type": "done"})
        store.mark_done(sid)
        self.assertTrue(store.is_done(sid))
        self.assertEqual(len(store.read_events(sid, after=0)), 2)
        self.assertEqual(store.read_events(sid, after=1)[0]["type"], "done")
        self.assertEqual(store.get_meta(sid)["user_id"], "user-1")


if __name__ == "__main__":
    unittest.main()
