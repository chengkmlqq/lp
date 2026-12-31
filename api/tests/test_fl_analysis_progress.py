"""LP-299: 防雷计算进度口径统一（tower_done 事件与列表查询一致、单调不回退）。"""

from __future__ import annotations

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.fl_analysis import (
    FlAnalysisJob,
    FlAnalysisRun,
    FlAnalysisTowerResult,
    FlAnalysisTowerSnapshot,
)
from app.models.line import Line
from app.models.line_tower import LineTower
from app.services import fl_analysis_service as service


def _build_session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(
        bind=engine,
        tables=[
            Line.__table__,
            LineTower.__table__,
            FlAnalysisJob.__table__,
            FlAnalysisRun.__table__,
            FlAnalysisTowerSnapshot.__table__,
            FlAnalysisTowerResult.__table__,
        ],
    )
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)
    return factory()


def _seed_running_job(db: Session, *, total: int = 3) -> tuple[FlAnalysisJob, FlAnalysisRun, list[FlAnalysisTowerSnapshot]]:
    line = Line(code="LP-299", name="进度测试线路", voltage_kv=220)
    db.add(line)
    db.flush()
    job = FlAnalysisJob(
        line_id=line.id,
        job_name="LP-299 进度测试",
        job_type="normal",
        status="running",
        total_tower_count=total,
        snapshotted_tower_count=total,
        result_tower_count=0,
        fractional_progress=0.0,
        execution_options_json={},
        result_summary_json={},
    )
    db.add(job)
    db.flush()
    run = FlAnalysisRun(job_id=job.id, status="running", runner_kind="placeholder")
    db.add(run)
    db.flush()
    job.latest_run_id = run.id
    snapshots: list[FlAnalysisTowerSnapshot] = []
    for i in range(1, total + 1):
        snap = FlAnalysisTowerSnapshot(
            job_id=job.id,
            run_id=run.id,
            tower_id=f"tower-{i}",
            seq_no=i,
            tower_no=f"T{i:03d}",
            base_tower_json={},
            profile_json={},
        )
        db.add(snap)
        snapshots.append(snap)
    db.commit()
    return job, run, snapshots


def _add_result(db: Session, job: FlAnalysisJob, run: FlAnalysisRun, snap: FlAnalysisTowerSnapshot) -> None:
    db.add(
        FlAnalysisTowerResult(
            job_id=job.id,
            run_id=run.id,
            snapshot_id=snap.id,
            status="success",
            risk_level="low",
            summary_text="ok",
            result_json={},
        )
    )
    db.commit()


def _effective_percent(serialized) -> float:
    if not serialized.total_tower_count:
        return 0.0
    return (serialized.result_tower_count + (serialized.fractional_progress or 0.0)) / serialized.total_tower_count


def test_tower_done_payload_uses_real_completed_count_not_seq_index() -> None:
    # 并行乱序完成：tower idx=3 最先完成，真实已完成数应为 1，而不是 idx=3。
    payload = service.build_tower_done_event_payload(
        job_id="job-1",
        run_id="run-1",
        tower_id="tower-3",
        tower_no="T003",
        seq_no=3,
        completed=1,
        total=3,
        fractional_progress=0.0,
        risk_level="low",
    )
    assert payload["processed"] == 1
    assert payload["total"] == 3
    assert payload["fractional_progress"] == 0.0

    # 整塔完成事件不允许残留塔内比例，避免 completed + fractional 重复计入。
    payload_done = service.build_tower_done_event_payload(
        job_id="job-1",
        run_id="run-1",
        tower_id="tower-3",
        tower_no="T003",
        seq_no=3,
        completed=3,
        total=3,
        fractional_progress=0.7,
    )
    assert payload_done["processed"] == 3
    assert payload_done["fractional_progress"] == 0.0


def test_parallel_out_of_order_completion_event_matches_list_progress() -> None:
    db = _build_session()
    try:
        job, run, snapshots = _seed_running_job(db, total=3)
        # 乱序完成：第 3 基 -> 第 1 基 -> 第 2 基
        order = [snapshots[2], snapshots[0], snapshots[1]]
        previous_effective = 0.0
        expected_completed = []
        for snap in order:
            _add_result(db, job, run, snap)
            completed = service.count_job_result_towers(db, job.id)
            expected_completed.append(completed)
            payload = service.build_tower_done_event_payload(
                job_id=job.id,
                run_id=run.id,
                tower_id=snap.tower_id,
                tower_no=snap.tower_no,
                seq_no=snap.seq_no,
                completed=completed,
                total=3,
                fractional_progress=0.0,
            )
            db.expire_all()
            refreshed_job = db.get(FlAnalysisJob, job.id)
            live = service.job_live_counts(db, [job.id])
            serialized = service.serialize_job(refreshed_job, live_counts=live)
            assert serialized.result_tower_count == payload["processed"]
            assert serialized.result_tower_count == completed
            assert serialized.fractional_progress == 0.0
            event_effective = (payload["processed"] + payload["fractional_progress"]) / payload["total"]
            list_effective = _effective_percent(serialized)
            assert event_effective == list_effective
            assert list_effective >= previous_effective
            previous_effective = list_effective
        assert expected_completed == [1, 2, 3]
    finally:
        db.close()


def test_serial_completion_resets_fractional_no_double_count() -> None:
    db = _build_session()
    try:
        job, run, snapshots = _seed_running_job(db, total=3)
        # 串行路径：塔内计算时 job.fractional_progress 推进到 0.8
        job.fractional_progress = 0.8
        db.flush()
        # 整塔完成：沿用旧逻辑写 1.0 会与已落库结果重复计入；新逻辑必须归 0
        service.reset_job_fractional_on_tower_done(job, tower_no=snapshots[0].tower_no, update_job=True)
        assert job.fractional_progress == 0.0
        _add_result(db, job, run, snapshots[0])
        live = service.job_live_counts(db, [job.id])
        serialized = service.serialize_job(job, live_counts=live)
        assert serialized.result_tower_count == 1
        assert serialized.fractional_progress == 0.0
        assert _effective_percent(serialized) == 1 / 3
    finally:
        db.close()


def test_parallel_completion_does_not_write_shared_job_fractional() -> None:
    db = _build_session()
    try:
        job, _run, _snapshots = _seed_running_job(db, total=3)
        job.fractional_progress = 0.25
        service.reset_job_fractional_on_tower_done(job, tower_no="T001", update_job=False)
        # 并行塔 worker 不写共享 job 行
        assert job.fractional_progress == 0.25
    finally:
        db.close()


def test_requery_does_not_regress_progress() -> None:
    db = _build_session()
    try:
        job, run, snapshots = _seed_running_job(db, total=4)
        percents = []
        for snap in snapshots[:3]:
            _add_result(db, job, run, snap)
            db.expire_all()
            refreshed = db.get(FlAnalysisJob, job.id)
            live = service.job_live_counts(db, [job.id])
            serialized = service.serialize_job(refreshed, live_counts=live)
            percents.append(_effective_percent(serialized))
        # 连续重新查询（点击查询/刷新）只前进不回退
        assert percents == sorted(percents)
        assert percents == [0.25, 0.5, 0.75]
    finally:
        db.close()
