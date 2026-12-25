"""地闪密度 banjin1/2/3 电压档口径测试（LP-288：115kV 归入 banjin1）。"""
from __future__ import annotations

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.lightning_distribution import LightningDistribution
from app.schemas.lightning import LightningDensityPreparationRequest
from app.services import lightning_service
from app.tasks.lightning_tasks import _resolve_params_for_voltage


@pytest.mark.parametrize(
    "voltage_kv, expected",
    [
        (35, (2, 1.0, 2)),
        (66, (2, 1.0, 2)),
        (110, (2, 1.0, 2)),
        (115, (2, 1.0, 2)),  # 110 kV 系统设备额定电压 → banjin1
        (220, (3, 2.0, 3)),
        (330, (3, 2.0, 3)),
        (500, (5, 3.0, 5)),
        (750, (5, 3.0, 5)),
        (800, (5, 3.0, 5)),
        (1000, (5, 3.0, 5)),
        (None, (2, 1.0, 2)),
    ],
)
def test_voltage_mapping_consistent_across_entrypoints(voltage_kv, expected):
    assert lightning_service.resolve_banjin_params(voltage_kv) == expected
    assert _resolve_params_for_voltage(voltage_kv) == expected
    assert lightning_service.recommend_radius_km(voltage_kv) == expected[1]


@pytest.mark.parametrize("voltage_kv", [230, 400])
def test_unconfirmed_voltage_keeps_conservative_recommended_radius(voltage_kv):
    # 230kV 待业务确认：绘图分组沿用区间兜底，回填半径推荐保持保守 1.0km
    assert lightning_service.recommend_radius_km(voltage_kv) == 1.0


def test_115kv_backfill_uses_banjin1_group_size_and_radius(monkeypatch):
    """115kV 回填：radius_km=1.0、group_size=2，每 2 基塔共享一个密度值。"""
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)()

    line = Line(id="l-115", code="DG-115", name="115kV测试线", voltage_kv=115)
    session.add(line)
    dist = LightningDistribution(
        id="d-115",
        line_id=line.id,
        source_file_name="dist.csv",
        source_object_key="lightning/dist/d-115.csv",
        status="completed",
        data_years=1.0,
    )
    session.add(dist)
    towers = [
        LineTower(
            id=f"t-{i}",
            line_id=line.id,
            tower_no=f"N{i}",
            seq_no=i,
            latitude=28.0 + i * 0.002,
            longitude=113.0 + i * 0.002,
        )
        for i in range(4)
    ]
    session.add_all(towers)
    session.commit()

    strike_text = "\n".join(
        f"{28.0 + i * 0.0005:.6f} {113.0 + i * 0.0005:.6f} 20.0"
        for i in range(10)
    )
    from app.services import minio_storage

    monkeypatch.setattr(minio_storage, "get_object", lambda _key: strike_text.encode())
    monkeypatch.setattr(minio_storage, "put_object", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(lightning_service, "_publish_line_change", lambda *_args, **_kwargs: None)

    resp = lightning_service._execute_line_lightning_density_backfill(
        session,
        LightningDensityPreparationRequest(line_id=line.id, distribution_id=dist.id),
        backfill_task_id=None,
        actor_user_id="tester",
    )

    assert resp.radius_km == 1.0
    assert resp.updated_tower_count == 4
    saved_towers = session.scalars(
        select(LineTower).where(LineTower.line_id == line.id).order_by(LineTower.seq_no.asc())
    ).all()
    meta = [t.raw_extra_json["lightning_density"] for t in saved_towers]
    assert [m["group_size"] for m in meta] == [2, 2, 2, 2]
    assert [m["group_id"] for m in meta] == [0, 0, 1, 1]
    assert [m["radius_km"] for m in meta] == [1.0, 1.0, 1.0, 1.0]
    assert saved_towers[0].lightning_density == saved_towers[1].lightning_density
    assert saved_towers[2].lightning_density == saved_towers[3].lightning_density
    session.close()
    engine.dispose()
