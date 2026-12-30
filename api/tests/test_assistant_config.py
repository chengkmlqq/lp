"""全局智能助手开关与页面上下文测试。"""
from __future__ import annotations

import os
import unittest

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models  # noqa: F401
from app.core.database import Base
from app.models.system_param import SystemParam
from app.services.ai_chat_service import build_messages
from app.services.assistant_config_service import (
    ASSISTANT_ENABLED_KEY,
    is_global_assistant_enabled,
    set_global_assistant_enabled,
)


class AssistantConfigTest(unittest.TestCase):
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

    def test_default_enabled_when_param_missing(self) -> None:
        self.assertTrue(is_global_assistant_enabled(self.db))

    def test_toggle_persists_and_updates_param(self) -> None:
        set_global_assistant_enabled(self.db, False, actor_user_id="admin")
        self.assertFalse(is_global_assistant_enabled(self.db))

        param = self.db.scalar(
            select(SystemParam).where(SystemParam.param_key == ASSISTANT_ENABLED_KEY)
        )
        self.assertIsNotNone(param)
        self.assertEqual(param.param_value, "false")

        set_global_assistant_enabled(self.db, True, actor_user_id="admin")
        self.assertTrue(is_global_assistant_enabled(self.db))
        self.db.expire_all()
        param = self.db.scalar(
            select(SystemParam).where(SystemParam.param_key == ASSISTANT_ENABLED_KEY)
        )
        self.assertEqual(param.param_value, "true")

    def test_disabled_param_status_means_off(self) -> None:
        set_global_assistant_enabled(self.db, True, actor_user_id="admin")
        param = self.db.scalar(
            select(SystemParam).where(SystemParam.param_key == ASSISTANT_ENABLED_KEY)
        )
        param.status = "disabled"
        self.db.commit()
        self.assertFalse(is_global_assistant_enabled(self.db))

    def test_build_messages_injects_page_context(self) -> None:
        messages = build_messages(
            "这个数据怎么算",
            page_context="页面：防雷计算\n页面数据：{\"risk_level\": \"high\"}",
        )
        self.assertEqual(messages[0].role, "system")
        self.assertIn("当前页面上下文", messages[0].content)
        self.assertIn("防雷计算", messages[0].content)


if __name__ == "__main__":
    unittest.main()
