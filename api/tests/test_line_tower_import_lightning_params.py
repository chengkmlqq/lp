from __future__ import annotations

import csv
import io
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.database import Base
from app.models.line import Line
from app.models.line_tower import LineTower
from app.models.tower_analysis import TowerAnalysis
from app.models.tower_circuit import TowerCircuit
from app.models.tower_lightning_result import TowerLightningResult
from app.models.tower_model import TowerModel
from app.models.tower_profile import TowerProfile
from app.services import line_service
from app.services.line_preparation_service import summarize_line_preparation


def _build_session() -> Session:
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(
        bind=engine,
        tables=[
            Line.__table__,
            LineTower.__table__,
            TowerProfile.__table__,
            TowerCircuit.__table__,
            TowerLightningResult.__table__,
            TowerAnalysis.__table__,
            TowerModel.__table__,
        ],
    )
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)
    return factory()


_CIRCUIT_FIELDS = [
    f"{ck}回{pos}{kind}m"
    for ck in ("I", "II")
    for pos in ("上相", "中相", "下相")
    for kind in ("中距", "高度")
]
_HEADERS = [
    "序号",
    "塔号",
    "塔形",
    "杆塔模型",
    "线路名称",
    "电压等级",
    "电角度",
    "雷电流幅值a",
    "雷电流幅值b",
    "地闪密度",
    "地面倾角1",
    "地面倾角2",
] + _CIRCUIT_FIELDS


def _geometry(ck: str) -> dict[str, str]:
    values = ["6", "5", "4", "30", "28", "26"]
    fields = []
    for pos in ("上相", "中相", "下相"):
        fields.append(f"{ck}回{pos}中距m")
    for pos in ("上相", "中相", "下相"):
        fields.append(f"{ck}回{pos}高度m")
    return {field: value for field, value in zip(fields, values)}


def _upload(rows: list[dict[str, str]], *, filename: str = "towers.csv") -> SimpleNamespace:
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(_HEADERS)
    for row in rows:
        writer.writerow([row.get(header, "") for header in _HEADERS])
    return SimpleNamespace(file=io.BytesIO(buffer.getvalue().encode("utf-8")), filename=filename)


def _row(seq: str, tower_no: str, **extra: str) -> dict[str, str]:
    row = {"序号": seq, "塔号": tower_no, "塔形": "s35guxing"}
    row.update(_geometry("I"))
    row.update(_geometry("II"))
    row.update(extra)
    return row


def _line(session: Session, code: str = "PL-LIGHTNING-001", **kwargs: object) -> Line:
    line = Line(code=code, name="初始线路", voltage_kv=35, status="enabled", **kwargs)
    session.add(line)
    session.flush()
    return line


def _import(session: Session, line: Line, rows: list[dict[str, str]]) -> object:
    return line_service.import_line_towers_from_csv(
        session,
        line=line,
        file=_upload(rows),
        actor_user_id="tester",
    )


def test_import_placeholder_first_row_uses_valid_tower_rows_for_line_params() -> None:
    session = _build_session()
    try:
        line = _line(session)
        # 首行说明/占位行（无有效序号/塔号，雷电流为空），真实杆塔行才有默认值。
        rows = [
            {"线路名称": "说明行", "电角度": "abc"},
            _row("1", "N1", 线路名称="承福乙线", 电压等级="500", 电角度="10", 雷电流幅值a="19.224", 雷电流幅值b="3.296"),
            _row("2", "N2", 雷电流幅值a="19.224", 雷电流幅值b="3.296"),
        ]

        result = _import(session, line, rows)

        assert result.imported_count == 2
        assert result.skipped_count == 1
        line = session.get(Line, line.id)
        assert line.name == "承福乙线"
        assert line.voltage_kv == 500
        assert line.lightning_param_json["电角度"] == 10.0
        assert line.lightning_param_json["雷电流幅值a"] == 19.224
        assert line.lightning_param_json["雷电流幅值b"] == 3.296
        preparation = summarize_line_preparation(session, line)
        assert preparation["lightning_current"]["ready"] is True
        assert "雷电流幅值" not in preparation["missing_items"]
    finally:
        session.close()


def test_reimport_with_empty_lightning_columns_preserves_backfilled_line_params() -> None:
    session = _build_session()
    try:
        sources = {
            "lightning_current": {
                "component": "lightning_current",
                "label": "雷电流幅值",
                "current_a": 21.5,
                "current_b": 4.5,
            }
        }
        line = _line(
            session,
            lightning_param_json={
                "电角度": 12.0,
                "雷电流幅值a": 21.5,
                "雷电流幅值b": 4.5,
                "preparation_sources": sources,
            },
        )
        # 已回填线路：既有杆塔 profile 已写入幅值，重导的 CSV 雷电流列为空
        for seq, tower_no in ((1, "N1"), (2, "N2")):
            tower = LineTower(line_id=line.id, seq_no=seq, tower_no=tower_no)
            session.add(tower)
            session.flush()
            session.add(TowerProfile(tower_id=tower.id, current_a=21.5, current_b=4.5))
        session.commit()
        rows = [_row("1", "N1"), _row("2", "N2")]

        _import(session, line, rows)

        line = session.get(Line, line.id)
        assert line.lightning_param_json["电角度"] == 12.0
        assert line.lightning_param_json["雷电流幅值a"] == 21.5
        assert line.lightning_param_json["雷电流幅值b"] == 4.5
        assert line.lightning_param_json["preparation_sources"] == sources

        # 已回填线路仍可正常计算：仍保留线路级值，preparation_sources 不被清空
        preparation = summarize_line_preparation(session, line)
        assert preparation["lightning_current"]["ready"] is True
        assert preparation["lightning_current"]["source"]["component"] == "lightning_current"
    finally:
        session.close()


def test_import_merges_partial_lightning_values_without_clearing_existing() -> None:
    session = _build_session()
    try:
        line = _line(session, lightning_param_json={"雷电流幅值b": 4.5, "preparation_sources": {"x": {"component": "x"}}})
        rows = [_row("1", "N1", 雷电流幅值a="19.224")]

        _import(session, line, rows)

        line = session.get(Line, line.id)
        assert line.lightning_param_json["雷电流幅值a"] == 19.224
        assert line.lightning_param_json["雷电流幅值b"] == 4.5
        assert line.lightning_param_json["preparation_sources"] == {"x": {"component": "x"}}
    finally:
        session.close()


def test_missing_all_lightning_values_still_blocks_preparation() -> None:
    session = _build_session()
    try:
        line = _line(session)
        rows = [_row("1", "N1"), _row("2", "N2")]

        _import(session, line, rows)

        line = session.get(Line, line.id)
        preparation = summarize_line_preparation(session, line)
        assert preparation["lightning_current"]["ready"] is False
        assert "雷电流幅值" in preparation["missing_items"]
    finally:
        session.close()


def test_legacy_line_with_all_tower_profiles_ready_is_ready_without_line_defaults() -> None:
    session = _build_session()
    try:
        line = _line(session, lightning_param_json={"电角度": None, "雷电流幅值a": None, "雷电流幅值b": None})
        tower = LineTower(line_id=line.id, seq_no=1, tower_no="N1")
        session.add(tower)
        session.flush()
        session.add(TowerProfile(tower_id=tower.id, current_a=19.224, current_b=3.296))
        session.commit()

        preparation = summarize_line_preparation(session, line)
        assert preparation["lightning_current"]["tower_ready_count"] == 1
        assert preparation["lightning_current"]["ready"] is True
        assert "雷电流幅值" not in preparation["missing_items"]
    finally:
        session.close()


def test_reimport_preserves_existing_density_and_slope_over_model_defaults() -> None:
    session = _build_session()
    try:
        session.add(
            TowerModel(
                code="s35guxing",
                name="鼓型塔",
                tower_type="s35guxing",
                is_enabled=True,
                default_lightning_density=9.9,
                default_slope_1=7.7,
                default_slope_2=8.8,
            )
        )
        session.commit()
        line = _line(session)

        # 首次导入：回填后的杆塔已有实测/回填值，同时带模型默认值
        first = _row("1", "N1", 杆塔模型="s35guxing", 地闪密度="4.2", 地面倾角1="5.0", 地面倾角2="3.0")
        _import(session, line, [first])
        tower = session.execute(select(LineTower).where(LineTower.line_id == line.id)).scalar_one()
        assert (tower.lightning_density, tower.slope_1, tower.slope_2) == (4.2, 5.0, 3.0)

        # 重导空列 CSV：应保留已有回填值，不被写成 NULL 也不被模型默认值覆盖
        second = _row("1", "N1", 杆塔模型="s35guxing")
        _import(session, line, [second])
        tower = session.execute(select(LineTower).where(LineTower.line_id == line.id)).scalar_one()
        assert (tower.lightning_density, tower.slope_1, tower.slope_2) == (4.2, 5.0, 3.0)

        # 文件有有效值时仍以文件为准
        third = _row("1", "N1", 杆塔模型="s35guxing", 地闪密度="6.1", 地面倾角1="8.0", 地面倾角2="9.0")
        _import(session, line, [third])
        tower = session.execute(select(LineTower).where(LineTower.line_id == line.id)).scalar_one()
        assert (tower.lightning_density, tower.slope_1, tower.slope_2) == (6.1, 8.0, 9.0)

        # 原值为空且文件无值时，模型默认值兜底
        line2 = _line(session, "PL-LIGHTNING-002")
        _import(session, line2, [_row("1", "N1", 杆塔模型="s35guxing")])
        tower2 = session.execute(select(LineTower).where(LineTower.line_id == line2.id)).scalar_one()
        assert (tower2.lightning_density, tower2.slope_1, tower2.slope_2) == (9.9, 7.7, 8.8)
    finally:
        session.close()
