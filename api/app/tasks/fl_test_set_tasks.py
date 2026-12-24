"""防雷测试集后台派发任务（LP-282）。

POST /fl-test-sets/{id}/runs 只创建 run/run_case 快照后立即返回，
逐用例创建并启动 fl_analysis_job 由本任务在通用 worker 上异步完成
（任务本体仍派发到 wine 队列）。这样接口耗时与用例数解耦。
"""

from __future__ import annotations

import logging

from ..core.celery_app import celery_app
from ..core.database import SessionLocal
from ..models.fl_test_set import FL_TEST_RUN_ACTIVE_STATUSES, FlTestSetRun
from ..services.fl_test_set_service import dispatch_run_cases

logger = logging.getLogger(__name__)


@celery_app.task(name="app.tasks.fl_test_set_tasks.dispatch_fl_test_set_run", queue="celery")
def dispatch_fl_test_set_run(run_id: str, actor_user_id: str | None = None) -> dict[str, object]:
    db = SessionLocal()
    try:
        return dispatch_run_cases(db, run_id=run_id, actor_user_id=actor_user_id)
    except Exception as exc:  # noqa: BLE001 — 兜底把 run 置为 failed，避免永久阻塞再次发起
        logger.exception("测试集后台派发失败：run=%s", run_id)
        try:
            db.rollback()
            run = db.get(FlTestSetRun, run_id)
            if run and run.status in FL_TEST_RUN_ACTIVE_STATUSES:
                from ..models.base import utcnow

                run.status = "failed"
                run.finished_at = utcnow()
                run.error_message = f"后台创建任务失败：{str(exc)[:500]}"
                db.commit()
        except Exception:  # noqa: BLE001 — 兜底写状态失败不应掩盖原始异常
            db.rollback()
        raise
    finally:
        db.close()
