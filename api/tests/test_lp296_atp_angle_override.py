"""LP-296：相角只保留后置覆盖逻辑，参数模板不再写 14XXSS 相角。"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base
from app.models.atp_param_definition import AtpParamDefinition
from app.models.atp_param_template import AtpParamGlobal, AtpParamTemplate
from app.services.atp_degradation import collect_degradations, reset_degradations
from app.services.atp_param_definition_seed import (
    build_seed_definitions,
    purge_legacy_electric_angle_config,
)
from app.services.atp_param_resolver import (
    MappingRules,
    Rule,
    _validate_slots,
    build_context,
    resolve_params,
)
from app.services.atp_param_template_service import TemplateError, validate_slots
from app.services.fl_analysis_external import (
    apply_electric_angle_slot,
    override_numeric_current_params,
    render_csharp_equality_template,
)


@pytest.fixture(autouse=True)
def _clean_degradations():
    reset_degradations()
    yield
    reset_degradations()


def _rules_with(slots: dict) -> MappingRules:
    return MappingRules(
        rules={"ganzi": Rule(name="ganzi", dimensions={"tower_type": "ganzi"}, slots=slots)},
        globals={},
        exact_canonical=["ganzi"],
        marker_order=["ganzi"],
        default_marker="ganzi",
        voltage_rules=[],
    )


def _context() -> dict:
    return build_context(
        base_tower={"tower_type": "ganzi", "line_voltage_kv": 220, "ground_resistance_ohm": 10.0},
        profile={
            "tower_kind": "ganzi",
            "shield_wire_height_m": 50.0,
            "insulator_length_m": 3000.0,
            "angle_deg": 15.0,
            "geometry_layers_json": {
                "I": {
                    "phase_height_m": {"upper": 40.0, "middle": 35.0, "lower": 30.0},
                    "phase_spacing_m": {"upper": 10.0, "middle": 10.0, "lower": 8.0},
                },
                "lightning_wire": {
                    "left_mid_distance_m": 8.0,
                    "right_mid_distance_m": 8.0,
                },
            },
        },
        execution_options={"tower_kind": "ganzi", "binary_search_current_ka": 100.0},
    )


def test_seed_definition_no_longer_contains_electric_angle() -> None:
    codes = {item["code"] for item in build_seed_definitions()}
    assert "electric_angle" not in codes
    assert "angle_deg" in codes


def test_resolve_params_skips_14xxss_and_electric_angle_slots() -> None:
    rules = _rules_with(
        {
            "RELE01": {"expr": "h_u", "fmt": 2},
            "14XXSS2A": {"expr": "h_u - 90", "fmt": 1},
            "BAD_ANGLE": {"expr": "electric_angle + 1", "fmt": 1},
        }
    )
    result = resolve_params(_context(), rules)

    assert "RELE01" in result.values
    assert "14XXSS2A" not in result.values
    assert "BAD_ANGLE" not in result.values
    degradations = collect_degradations()
    assert any("angle_template_slot_ignored:14XXSS2A" in item for item in degradations)
    assert any("angle_template_slot_ignored:BAD_ANGLE" in item for item in degradations)


def test_validate_slots_rejects_14xxss_slot() -> None:
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    try:
        with SessionLocal() as db:
            with pytest.raises(TemplateError, match="14XXSS"):
                validate_slots(db, {"14XXSS2A": {"expr": "h_u", "fmt": 1}})
            with pytest.raises(TemplateError, match="electric_angle"):
                validate_slots(db, {"RELE01": {"param": "electric_angle", "fmt": 1}})
    finally:
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def test_purge_legacy_electric_angle_config_cleans_db() -> None:
    engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    now = datetime.now(timezone.utc)
    try:
        with SessionLocal() as db:
            db.add(
                AtpParamDefinition(
                    id="electric_angle",
                    code="electric_angle",
                    name="电源电角度（−90）",
                    source_type="script",
                    script_code="result = angle_deg - 90.0",
                    deps_json=["angle_deg"],
                    created_at=now,
                    updated_at=now,
                )
            )
            db.add(
                AtpParamTemplate(
                    id="tpl-legacy",
                    name="legacy",
                    marker="ganzi",
                    tower_type="ganzi",
                    priority=100,
                    mode="merge",
                    enabled=True,
                    fallback_enabled=False,
                    slots_json={
                        "RELE01": {"expr": "h_u", "fmt": 2},
                        "14XXSS2A": {"expr": "angle_deg - 90", "fmt": 1},
                        "BAD": {"expr": "electric_angle + 1", "fmt": 1},
                    },
                    defaults_json={"electric_angle": 0.0, "h_u": 40.0},
                    created_at=now,
                    updated_at=now,
                )
            )
            db.add(
                AtpParamGlobal(
                    slot="14XXSS2A",
                    expr="angle_deg - 90",
                    fmt=1,
                    enabled=True,
                    updated_at=now,
                )
            )
            db.commit()

            stats = purge_legacy_electric_angle_config(db)
            db.commit()

            assert stats == {
                "definitions_deleted": 1,
                "templates_cleaned": 1,
                "slots_removed": 2,
                "globals_deleted": 1,
            }
            db.expire_all()
            assert db.get(AtpParamDefinition, "electric_angle") is None
            tpl = db.get(AtpParamTemplate, "tpl-legacy")
            assert list(tpl.slots_json) == ["RELE01"]
            assert tpl.defaults_json == {"h_u": 40.0}
            assert db.get(AtpParamGlobal, "14XXSS2A") is None
    finally:
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def test_render_csharp_equality_template_skips_14xxss_assignments() -> None:
    template = "BEGIN NEW DATA CASE\n$PARAMETER\n14XXSS2A=PHAGA_____\nRELE01=RELE01I\nBLANK\n"
    rendered = render_csharp_equality_template(
        template,
        base_tower={},
        profile={},
        execution_options={},
        params_override={"14XXSS2A": "-75.", "RELE01": "12.3"},
    )
    assert "14XXSS2A=PHAGA_____" in rendered
    assert "14XXSS2A=-75." not in rendered
    assert "RELE01=12.3" in rendered
    assert any("angle_template_slot_ignored:14XXSS2A" in item for item in collect_degradations())


def test_override_numeric_current_params_skips_14xxss_line() -> None:
    template = "BEGIN NEW DATA CASE\n$PARAMETER\n14XXSS2A=-90.\nRER001=1000.\nBLANK\n"
    rendered, notes = override_numeric_current_params(
        template,
        base_tower={"tower_type": "ganzi", "line_voltage_kv": 220, "ground_resistance_ohm": 10.0},
        profile={"tower_kind": "ganzi", "angle_deg": 15.0, "current_a": 100.0},
        execution_options={"tower_kind": "ganzi", "binary_search_current_ka": 100.0},
        include_geometry=False,
    )
    assert "14XXSS2A=-90." in rendered
    assert any("angle_template_slot_ignored:14XXSS2A" in item for item in collect_degradations())
    assert any("ATP降级" in note for note in notes)


def test_apply_electric_angle_slot_still_overwrites_legacy_slots() -> None:
    text = (
        "BEGIN NEW DATA CASE\n"
        "/SOURCE\n"
        "14XXSS2A  89814.6239       50.      -90.                           -1.      100.\n"
        "14XXSS2B  89814.6239       50.     -210.                           -1.      100.\n"
        "14XXSS2C  89814.6239       50.     -330.                           -1.      100.\n"
        "BLANK SOURCE\n"
    )
    new_text, changed = apply_electric_angle_slot(text, 15.0, asset_code="legacy")
    assert changed is True
    values = []
    for line in new_text.splitlines():
        if line[:8].startswith("14XXSS"):
            values.append(line[32:40].strip())
    assert values == ["-75.", "-195.", "-315."]
    assert not collect_degradations()


def test_apply_electric_angle_slot_defaults_zero_and_records_missing_slot() -> None:
    text = "BEGIN NEW DATA CASE\n$SOURCE\nSWU1 A1 -90. 100.\n"
    new_text, changed = apply_electric_angle_slot(text, None, asset_code="noM-new")
    assert changed is False
    assert new_text == text
    degradations = collect_degradations()
    assert any(
        "angle_slot_not_found" in item and "noM-new" in item and "0.0" in item
        for item in degradations
    )
