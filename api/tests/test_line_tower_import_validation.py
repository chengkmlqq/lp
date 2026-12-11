from __future__ import annotations

import csv
import io
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, func, select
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


def _circuit_row(ck: str, *, count: int = 6) -> dict[str, str]:
    values = ["6", "5", "4", "30", "28", "26"][:count]
    fields = []
    for pos in ("上相", "中相", "下相"):
        fields.append(f"{ck}回{pos}中距m")
    for pos in ("上相", "中相", "下相"):
        fields.append(f"{ck}回{pos}高度m")
    return {field: value for field, value in zip(fields, values)}


_CIRCUIT_FIELDS = [
    f"{ck}回{pos}{kind}m"
    for ck in ("I", "II", "III", "IV")
    for pos in ("上相", "中相", "下相")
    for kind in ("中距", "高度")
]
_CSV_HEADERS = ["序号", "塔号", "杆塔模型", "塔形", "直线或耐张杆塔"] + _CIRCUIT_FIELDS


def _upload(rows: list[dict[str, str]], *, filename: str = "line.csv") -> SimpleNamespace:
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(_CSV_HEADERS)
    for row in rows:
        writer.writerow([row.get(header, "") for header in _CSV_HEADERS])
    return SimpleNamespace(file=io.BytesIO(buffer.getvalue().encode("utf-8")), filename=filename)


def _import(session: Session, line: Line, rows: list[dict[str, str]]) -> object:
    return line_service.import_line_towers_from_csv(
        session,
        line=line,
        file=_upload(rows),
        actor_user_id="tester",
    )


def _line(session: Session, code: str = "PL-VALID-001") -> Line:
    line = Line(code=code, name="强校验线路", voltage_kv=35, status="enabled")
    session.add(line)
    session.flush()
    return line


def _tower_count(session: Session, line: Line) -> int:
    return int(session.scalar(select(func.count()).select_from(LineTower).where(LineTower.line_id == line.id)) or 0)


def _detail(exc: HTTPException) -> str:
    return exc.detail if isinstance(exc.detail, str) else str(exc.detail)


def test_import_rejects_guxing_with_four_circuits_without_writes() -> None:
    session = _build_session()
    try:
        line = _line(session)
        row = {"序号": "1", "塔号": "N42", "塔形": "s35guxing"}
        for ck in ("I", "II", "III", "IV"):
            row.update(_circuit_row(ck))

        with pytest.raises(HTTPException) as exc_info:
            _import(session, line, [row])

        assert exc_info.value.status_code == 400
        detail = _detail(exc_info.value)
        assert "第 2 行" in detail and "N42" in detail
        assert "期望 2 回" in detail and "实际导入 4 回" in detail
        assert "sihuita" in detail
        assert _tower_count(session, line) == 0
    finally:
        session.close()


def test_import_accepts_matching_tower_types_and_circuits() -> None:
    session = _build_session()
    try:
        line = _line(session)
        rows = []
        for seq, (tower_no, tower_type, circuit_count) in enumerate(
            [("N1", "s35guxing", 2), ("N2", "s35sihuita", 4), ("N3", "s35ganzi", 1)], start=1
        ):
            row = {"序号": str(seq), "塔号": tower_no, "塔形": tower_type}
            for ck in ("I", "II", "III", "IV")[:circuit_count]:
                row.update(_circuit_row(ck))
            rows.append(row)

        result = _import(session, line, rows)

        assert result.imported_count == 3
        assert result.updated_count == 0
        assert _tower_count(session, line) == 3
        circuits = session.execute(select(func.count()).select_from(TowerCircuit)).scalar_one()
        assert circuits == 7
    finally:
        session.close()


def test_import_rejects_unrecognizable_tower_type() -> None:
    session = _build_session()
    try:
        line = _line(session)
        # 旧模板：塔形为空、直线或耐张杆塔仅填「直线」、模型无塔型 → 拦截
        row = {"序号": "1", "塔号": "N42", "直线或耐张杆塔": "直线"}
        row.update(_circuit_row("I"))

        with pytest.raises(HTTPException) as exc_info:
            _import(session, line, [row])

        assert exc_info.value.status_code == 400
        detail = _detail(exc_info.value)
        assert "第 2 行" in detail and "N42" in detail
        assert "无法识别塔型" in detail and "s35guxing" in detail
        assert "杆塔模型" in detail
        assert _tower_count(session, line) == 0
    finally:
        session.close()


def test_import_uses_tower_model_default_type() -> None:
    session = _build_session()
    try:
        model = TowerModel(code="s35guxing", name="鼓型塔", tower_type="s35guxing", is_enabled=True)
        session.add(model)
        line = _line(session)
        row = {"序号": "1", "塔号": "N1", "杆塔模型": "s35guxing"}
        row.update(_circuit_row("I"))
        row.update(_circuit_row("II"))

        # 模型默认值提供塔型，2 回几何 → 正常导入
        result = _import(session, line, [row])
        assert result.imported_count == 1

        # 模型默认值提供塔型，4 回几何 → 拦截
        line2 = _line(session, "PL-VALID-MODEL-2")
        bad = {"序号": "1", "塔号": "N2", "杆塔模型": "s35guxing"}
        for ck in ("I", "II", "III", "IV"):
            bad.update(_circuit_row(ck))
        with pytest.raises(HTTPException) as exc_info:
            _import(session, line2, [bad])
        assert exc_info.value.status_code == 400
        assert "s35guxing" in _detail(exc_info.value)
        assert _tower_count(session, line2) == 0
    finally:
        session.close()


def test_update_judges_final_circuits_from_db_union_file() -> None:
    session = _build_session()
    try:
        line = _line(session)
        tower = LineTower(line_id=line.id, seq_no=1, tower_no="N42", tower_type="s35sihuita")
        session.add(tower)
        session.flush()
        for idx, ck in enumerate(("I", "II", "III", "IV"), start=1):
            values = _circuit_row(ck)
            session.add(
                TowerCircuit(
                    tower_id=tower.id,
                    circuit_no=idx,
                    spacing_upper_m=float(values[f"{ck}回上相中距m"]),
                    spacing_middle_m=float(values[f"{ck}回中相中距m"]),
                    spacing_lower_m=float(values[f"{ck}回下相中距m"]),
                    height_upper_m=float(values[f"{ck}回上相高度m"]),
                    height_middle_m=float(values[f"{ck}回中相高度m"]),
                    height_lower_m=float(values[f"{ck}回下相高度m"]),
                )
            )
        session.commit()

        # 文件只改塔型为 guxing，未清空旧回路 → 最终仍是 4 回 → 拦截
        with pytest.raises(HTTPException) as exc_info:
            _import(session, line, [{"序号": "1", "塔号": "N42", "塔形": "s35guxing"}])

        assert exc_info.value.status_code == 400
        assert "期望 2 回" in _detail(exc_info.value)
        session.expire_all()
        saved = session.execute(select(LineTower).where(LineTower.tower_no == "N42")).scalar_one()
        assert saved.tower_type == "s35sihuita"
        assert session.execute(select(func.count()).select_from(TowerCircuit).where(TowerCircuit.tower_id == saved.id)).scalar_one() == 4

        # 同样 4 回几何 + sihuita 更新则放行
        row = {"序号": "1", "塔号": "N42", "塔形": "s35sihuita"}
        row.update(_circuit_row("I"))
        result = _import(session, line, [row])
        assert result.updated_count == 1
    finally:
        session.close()


def test_import_rejects_partial_circuit_geometry() -> None:
    session = _build_session()
    try:
        line = _line(session)
        row = {"序号": "1", "塔号": "N42", "塔形": "s35guxing"}
        row.update(_circuit_row("I"))
        row.update(_circuit_row("II", count=2))

        with pytest.raises(HTTPException) as exc_info:
            _import(session, line, [row])

        assert exc_info.value.status_code == 400
        detail = _detail(exc_info.value)
        assert "第 2 行" in detail and "N42" in detail
        assert "II 回几何不完整" in detail and "3+3" in detail
        assert _tower_count(session, line) == 0
    finally:
        session.close()


def test_import_error_detail_caps_at_ten_with_total_count() -> None:
    session = _build_session()
    try:
        line = _line(session)
        rows = []
        for seq in range(1, 13):
            row = {"序号": str(seq), "塔号": f"N{seq}", "塔形": "s35guxing"}
            for ck in ("I", "II", "III", "IV"):
                row.update(_circuit_row(ck))
            rows.append(row)

        with pytest.raises(HTTPException) as exc_info:
            _import(session, line, rows)

        detail = _detail(exc_info.value)
        assert "共 12 处错误" in detail
        assert "前 10 条" in detail
        assert "10." in detail
        assert "11." not in detail
        assert _tower_count(session, line) == 0
    finally:
        session.close()


def test_dc_tower_type_skips_circuit_count_check() -> None:
    session = _build_session()
    try:
        line = _line(session)
        row = {"序号": "1", "塔号": "N1", "塔形": "ky"}
        for ck in ("I", "II", "III"):
            row.update(_circuit_row(ck))

        result = _import(session, line, [row])

        assert result.imported_count == 1
        assert _tower_count(session, line) == 1
    finally:
        session.close()
