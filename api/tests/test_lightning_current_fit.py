from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base
from app.models.lightning_amplitude import LightningAmplitude
from app.models.lightning_current_backfill import LightningCurrentBackfillTask, LightningCurrentBackfillTower
from app.models.line import Line
from app.models.line_amplitude_backfill import LineAmplitudeBackfill
from app.models.line_tower import LineTower
from app.models.tower_analysis import TowerAnalysis
from app.models.tower_circuit import TowerCircuit
from app.models.tower_lightning_result import TowerLightningResult
from app.models.tower_profile import TowerProfile
from app.schemas.lightning import LightningCurrentPreparationRequest
from app.services import lightning_service, minio_storage

# 雷电流file_1.txt 的全部 827,044 个采样点都落在 0.1 kA 网格上（3046 个不同幅值），
# 这里用「幅值,出现次数」直方图无损保存，避免把一个 5MB 原始文件放进仓库。
_HISTOGRAM_PATH = Path(__file__).parent / "fixtures" / "lightning_current_file_1_histogram.csv"


def _load_histogram() -> list[tuple[float, int]]:
    rows: list[tuple[float, int]] = []
    for row in _HISTOGRAM_PATH.read_text(encoding="utf-8").splitlines()[1:]:
        value, count = row.split(",")
        rows.append((float(value), int(count)))
    return rows


def _expand(rows: list[tuple[float, int]]) -> list[float]:
    samples: list[float] = []
    for value, count in rows:
        samples.extend([value] * count)
    return samples


def _encode(rows: list[tuple[float, int]]) -> bytes:
    return "\n".join(str(value) for value, count in rows for _ in range(count)).encode("utf-8")


def _build_session() -> Session:
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(
        bind=engine,
        tables=[
            Line.__table__,
            LineTower.__table__,
            TowerProfile.__table__,
            TowerCircuit.__table__,
            TowerLightningResult.__table__,
            TowerAnalysis.__table__,
            LightningAmplitude.__table__,
            LineAmplitudeBackfill.__table__,
            LightningCurrentBackfillTask.__table__,
            LightningCurrentBackfillTower.__table__,
        ],
    )
    return sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)()


def test_fit_matches_csharp_reference_on_full_sample_set() -> None:
    """验收标准 1：与 C# FormCurrent.Compute_A_and_B 完全一致，且无回退告警。"""
    samples = _expand(_load_histogram())
    assert len(samples) == 827044

    a, b, peak_max, peak_min, warnings = lightning_service._fit_line_current_parameters(samples)

    assert a == 11.738
    assert b == 2.461
    assert peak_max == 600.0
    assert peak_min == 1.6
    assert warnings == []


def test_backfill_merges_all_samples_across_files_and_reports_true_count(monkeypatch: pytest.MonkeyPatch) -> None:
    """验收标准 2/3：多文件按全部采样点合并拟合，sampled_event_count 为真实采样点数。"""
    monkeypatch.setattr(lightning_service, "_publish_line_change", lambda *args, **kwargs: None)

    rows = _load_histogram()
    split = len(rows) // 2
    first_half, second_half = rows[:split], rows[split:]
    expected_samples = _expand(rows)
    source_files: dict[str, bytes] = {
        "lightning/amplitude/source/f1.txt": _encode(first_half),
        "lightning/amplitude/source/f2.txt": _encode(second_half),
    }
    monkeypatch.setattr(minio_storage, "get_object", lambda key: source_files[key])

    session = _build_session()
    try:
        line = Line(code="L-CSHARP", name="对齐C#线路", voltage_kv=220, lightning_param_json={})
        session.add(line)
        session.flush()
        session.add(LineTower(line_id=line.id, seq_no=1, tower_no="N1", longitude=120.0, latitude=30.0))
        session.add_all(
            [
                LightningAmplitude(
                    event_id="LC-A",
                    source_file_name="f1.txt",
                    source_object_key="lightning/amplitude/source/f1.txt",
                    status="completed",
                    region_id="HB",
                ),
                LightningAmplitude(
                    event_id="LC-B",
                    source_file_name="f2.txt",
                    source_object_key="lightning/amplitude/source/f2.txt",
                    status="completed",
                    region_id="HB",
                ),
            ]
        )
        session.commit()

        response = lightning_service._execute_line_lightning_current_backfill(
            session,
            LightningCurrentPreparationRequest(line_id=line.id, region_id="HB"),
            actor_user_id="tester",
        )

        expected_a, expected_b, *_ = lightning_service._fit_line_current_parameters(expected_samples)
        assert response.current_a == expected_a == 11.738
        assert response.current_b == expected_b == 2.461
        assert response.sampled_event_count == len(expected_samples) == 827044
        assert response.warnings == []

        task = session.execute(select(LightningCurrentBackfillTask)).scalar_one()
        assert task.sampled_event_count == 827044
        assert task.warnings == []

        backfill_rows = session.execute(
            select(LineAmplitudeBackfill).where(LineAmplitudeBackfill.line_id == line.id)
        ).scalars().all()
        assert len(backfill_rows) == 2
        assert all(row.sampled_event_count == 827044 for row in backfill_rows)
    finally:
        session.close()


def test_backfill_with_amplitude_id_uses_only_specified_amplitude(monkeypatch: pytest.MonkeyPatch) -> None:
    """LP-277 回归：指定 amplitude_id 回填时只拟合该幅值源文件，不合并全库其他幅值。"""
    monkeypatch.setattr(lightning_service, "_publish_line_change", lambda *args, **kwargs: None)

    rows = _load_histogram()
    split = len(rows) // 2
    first_half, second_half = rows[:split], rows[split:]
    source_files: dict[str, bytes] = {
        "lightning/amplitude/source/f1.txt": _encode(first_half),
        "lightning/amplitude/source/f2.txt": _encode(second_half),
    }
    monkeypatch.setattr(minio_storage, "get_object", lambda key: source_files[key])

    session = _build_session()
    try:
        line = Line(code="L-LP277", name="指定幅值回填线路", voltage_kv=220, lightning_param_json={})
        session.add(line)
        session.flush()
        session.add(LineTower(line_id=line.id, seq_no=1, tower_no="N1", longitude=120.0, latitude=30.0))
        amp_a = LightningAmplitude(
            event_id="LC-TARGET",
            source_file_name="f1.txt",
            source_object_key="lightning/amplitude/source/f1.txt",
            status="completed",
        )
        amp_b = LightningAmplitude(
            event_id="LC-OTHER",
            source_file_name="f2.txt",
            source_object_key="lightning/amplitude/source/f2.txt",
            status="completed",
        )
        session.add_all([amp_a, amp_b])
        session.commit()

        response = lightning_service._execute_line_lightning_current_backfill(
            session,
            LightningCurrentPreparationRequest(line_id=line.id, amplitude_id=amp_a.id),
            actor_user_id="tester",
        )

        expected_samples = _expand(first_half)
        expected_a, expected_b, *_ = lightning_service._fit_line_current_parameters(expected_samples)
        assert response.current_a == expected_a
        assert response.current_b == expected_b
        assert response.sampled_event_count == len(expected_samples)
        assert response.sampled_event_count < len(_expand(rows))

        task = session.execute(select(LightningCurrentBackfillTask)).scalar_one()
        assert task.sampled_event_count == len(expected_samples)
        assert task.source_amplitude_ids == [amp_a.id]

        backfill_rows = session.execute(
            select(LineAmplitudeBackfill).where(LineAmplitudeBackfill.line_id == line.id)
        ).scalars().all()
        assert [row.amplitude_id for row in backfill_rows] == [amp_a.id]
        assert backfill_rows[0].sampled_event_count == len(expected_samples)
    finally:
        session.close()
