"""单风机计算（LP-36）：参数校验 / golden case / CSV 解析 / 引擎多队列路由。"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from app.services import wind_turbine_calc as calc
from app.services import wind_turbine_calc_service as service


# ---------------------------------------------------------------------------
# golden case（issue LP-36 §二，逐项误差 ≤1e-9，均值 0.006840169911441951）
# ---------------------------------------------------------------------------
def test_golden_csv_parses_all_twelve_angles() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes())
    assert len(parsed.rows) == 12
    assert [r.theta_deg for r in parsed.rows] == calc.GOLDEN_ANGLES
    for row, expected in zip(parsed.rows, calc.GOLDEN_FAILURE_RATES):
        assert abs(row.failure_rate - expected) <= 1e-9


def test_golden_mean_matches_reference() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes())
    assert abs(parsed.mean_failure_rate - calc.GOLDEN_MEAN) <= 1e-9


def test_golden_min_max_and_theta() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes())
    assert abs(parsed.min_failure_rate - min(calc.GOLDEN_FAILURE_RATES)) <= 1e-9
    assert abs(parsed.max_failure_rate - max(calc.GOLDEN_FAILURE_RATES)) <= 1e-9
    assert parsed.min_failure_rate_theta == calc.GOLDEN_ANGLES[calc.GOLDEN_FAILURE_RATES.index(parsed.min_failure_rate)]
    assert parsed.max_failure_rate_theta == calc.GOLDEN_ANGLES[calc.GOLDEN_FAILURE_RATES.index(parsed.max_failure_rate)]


def test_parse_csv_restricts_single_angle_to_requested_rows() -> None:
    """单角度任务：历史引擎会返回整条 0–110° 曲线，统计口径只能取请求角度。"""
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=[0])
    assert [r.theta_deg for r in parsed.rows] == [0.0]
    assert parsed.max_failure_rate_theta == 0.0
    assert parsed.min_failure_rate_theta == 0.0
    assert abs(parsed.max_failure_rate - calc.GOLDEN_FAILURE_RATES[0]) <= 1e-12
    assert abs(parsed.mean_failure_rate - calc.GOLDEN_FAILURE_RATES[0]) <= 1e-12
    assert len(parsed.all_rows) == 12
    assert parsed.has_unrequested_rows is True


def test_parse_csv_restricts_multi_angles_to_requested_rows() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=[0, 30, 60, 90])
    assert [r.theta_deg for r in parsed.rows] == [0.0, 30.0, 60.0, 90.0]
    assert parsed.max_failure_rate_theta == 60.0
    assert abs(parsed.mean_failure_rate - sum(calc.GOLDEN_FAILURE_RATES[i] for i in (0, 3, 6, 9)) / 4) <= 1e-12
    assert parsed.has_unrequested_rows is True


def test_parse_csv_dedupes_repeated_requested_angles() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=[0, 0])
    assert [r.theta_deg for r in parsed.rows] == [0.0]


def test_parse_csv_keeps_all_rows_when_angles_match_request() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=list(calc.GOLDEN_ANGLES))
    assert len(parsed.rows) == 12
    assert parsed.has_unrequested_rows is False
    assert abs(parsed.mean_failure_rate - calc.GOLDEN_MEAN) <= 1e-9


def test_parse_csv_rejects_missing_requested_angle() -> None:
    """引擎返回的角度不含请求角度时不能猜值，直接报错暴露契约不符。"""
    with pytest.raises(calc.WindTurbineCalcError) as excinfo:
        calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=[0, 15])
    assert "15" in str(excinfo.value)


def test_single_angle_chart_renders() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes(), angle_list=[0])
    png = calc.render_chart_png(parsed)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    assert len(png) > 1000


def test_parse_csv_with_bom_and_whitespace() -> None:
    raw = (
        "\ufeff Theta_deg , FailureRate , FailureRate_pct \n"
        " 0 , 0.00622877556642743 , 0.622877556642743 \n"
        "10 , 0.00630627791810152 , 0.630627791810152 \n"
    ).encode("utf-8")
    parsed = calc.parse_failure_rate_csv(raw)
    assert len(parsed.rows) == 2
    assert parsed.rows[0].theta_deg == 0.0
    assert abs(parsed.rows[0].failure_rate - calc.GOLDEN_FAILURE_RATES[0]) <= 1e-12


def test_parse_csv_rejects_empty_and_bad_numbers() -> None:
    with pytest.raises(calc.WindTurbineCalcError):
        calc.parse_failure_rate_csv(b"Theta_deg,FailureRate,FailureRate_pct\n")
    with pytest.raises(calc.WindTurbineCalcError):
        calc.parse_failure_rate_csv(b"0,not-a-number,1\n")


# ---------------------------------------------------------------------------
# 参数校验（issue LP-36 §四 / §七.4）
# ---------------------------------------------------------------------------
def _valid_kwargs(**overrides: object) -> dict:
    kwargs = dict(
        hub_height=105.5,
        receptor_radii=[53.6, 63.6, 73.6, 78.6, 82.6],
        blade_length=None,
        start_current=1.0,
        angle_list=list(calc.DEFAULT_ANGLE_LIST),
    )
    kwargs.update(overrides)
    return kwargs


def test_validate_defaults_ok() -> None:
    result = calc.validate_params(**_valid_kwargs())
    assert result.ok is True, result.errors
    assert result.params is not None
    assert result.params["blade_length"] == 82.6  # 默认 max(r_list)
    assert result.params["angle_list"] == calc.DEFAULT_ANGLE_LIST


@pytest.mark.parametrize(
    "override",
    [
        {"receptor_radii": []},
        {"receptor_radii": [10.0, 5.0]},           # 非递增
        {"receptor_radii": [10.0, 90.0], "blade_length": 82.6},  # r > R
        {"hub_height": 0.0},
        {"hub_height": -1.0},
        {"start_current": 0.0},
        {"start_current": -5.0},
        {"angle_list": []},
        {"angle_list": list(range(37))},
    ],
)
def test_validate_rejects_invalid_params(override: dict) -> None:
    result = calc.validate_params(**_valid_kwargs(**override))
    assert result.ok is False
    assert result.errors


def test_build_params_json_contract() -> None:
    params = calc.validate_params(**_valid_kwargs()).params
    assert params is not None
    payload = json.loads(calc.build_params_json(params).decode("utf-8"))
    assert set(payload) == {
        "hub_height", "receptor_radii", "blade_length", "start_current", "angle_list"
    }
    assert payload["receptor_radii"] == [53.6, 63.6, 73.6, 78.6, 82.6]


def test_render_chart_returns_png() -> None:
    parsed = calc.parse_failure_rate_csv(calc.golden_csv_bytes())
    png = calc.render_chart_png(parsed)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    assert len(png) > 1000


# ---------------------------------------------------------------------------
# 引擎管理多队列（P1）：worker_queue 字段 + 动态路由
# ---------------------------------------------------------------------------
def test_create_module_sets_worker_queue(monkeypatch) -> None:
    from app.services import fault_matlab_engine_service as engine

    saved: dict = {}
    monkeypatch.setattr(engine, "_load_modules", lambda db: [])
    monkeypatch.setattr(engine, "_save_modules", lambda db, modules, **kw: saved.update(modules=modules))
    monkeypatch.setattr(engine, "_publish_event", lambda *a, **kw: None)

    module = engine.create_module(
        object(),
        {"name": "单风机计算", "slug": "wind_turbine_calc", "worker_queue": "matlab-wind"},
        actor_user_id="u1",
    )
    assert module["worker_queue"] == "matlab-wind"
    assert saved["modules"][0]["worker_queue"] == "matlab-wind"


def test_legacy_module_defaults_to_diagnostics_queue(monkeypatch) -> None:
    from app.services import fault_matlab_engine_service as engine

    saved: dict = {}
    monkeypatch.setattr(engine, "_load_modules", lambda db: [])
    monkeypatch.setattr(engine, "_save_modules", lambda db, modules, **kw: saved.update(modules=modules))
    monkeypatch.setattr(engine, "_publish_event", lambda *a, **kw: None)

    module = engine.create_module(object(), {"name": "判别"}, actor_user_id="u1")
    assert module["worker_queue"] == "matlab-diagnostics"


def test_trigger_sync_routes_by_module_queue(monkeypatch) -> None:
    from app.services import fault_matlab_engine_service as engine

    captured: dict = {}

    class FakeResult:
        id = "task-123"

    class FakeTask:
        @staticmethod
        def apply_async(args=None, queue=None):
            captured["queue"] = queue
            captured["args"] = args
            return FakeResult()

    monkeypatch.setattr(engine, "get_module", lambda db, slug: {"slug": slug, "worker_queue": "matlab-wind", "worker_deploy_path": "/app/matlab-wind"})
    monkeypatch.setattr(
        engine,
        "_load_versions",
        lambda db, slug: {"releases": [{"version_hash": "abc", "worker_deploy_path": "/app/matlab-wind"}]},
    )
    import sys

    # 必须强制覆盖（之前的测试可能已导入真实任务模块，setdefault 不会生效）
    monkeypatch.setitem(sys.modules, "app.tasks.sync_matlab_engine_task", SimpleNamespace(sync_matlab_engine_module=FakeTask))

    task_id = engine.trigger_sync_for_module(object(), "wind_turbine_calc", actor_user_id="u1")
    assert task_id == "task-123"
    assert captured["queue"] == "matlab-wind"
    assert captured["args"][1] == "abc"


def test_queue_routing_uses_diagnostics_for_legacy(monkeypatch) -> None:
    from app.services import fault_matlab_engine_service as engine

    captured: dict = {}

    class FakeResult:
        id = "task-456"

    class FakeTask:
        @staticmethod
        def apply_async(args=None, queue=None):
            captured["queue"] = queue
            return FakeResult()

    monkeypatch.setattr(engine, "get_module", lambda db, slug: {"slug": slug, "worker_queue": "matlab-diagnostics"})
    monkeypatch.setattr(
        engine,
        "_load_versions",
        lambda db, slug: {"releases": [{"version_hash": "def"}]},
    )
    import sys

    monkeypatch.setitem(sys.modules, "app.tasks.sync_matlab_engine_task", SimpleNamespace(sync_matlab_engine_module=FakeTask))

    engine.trigger_sync_for_version(object(), "waveform_diagnosis", "def", actor_user_id="u1")
    assert captured["queue"] == "matlab-diagnostics"


def test_export_type_all_uses_zip(monkeypatch) -> None:
    job = SimpleNamespace(
        id="j1",
        name="test",
        mean_failure_rate=calc.GOLDEN_MEAN,
        chart_object_key=None,
    )
    monkeypatch.setattr(service, "_get_job_or_404", lambda db, job_id: job)

    class FakeResult:
        def scalars(self):
            return self

        def all(self):
            return []

    class FakeDb:
        def execute(self, *args, **kwargs):
            return FakeResult()

    content, media, filename = service.export_results(FakeDb(), "j1", export_type="all")
    assert media == "application/zip"
    assert filename.endswith(".zip")
    assert content[:2] == b"PK"  # ZIP magic


# ---------------------------------------------------------------------------
# 运行日志实时过程输出（LP-172）
# ---------------------------------------------------------------------------
def test_service_run_job_streams_throttled_stdout_logs(tmp_path, monkeypatch) -> None:
    """stdout 抽样入任务日志流、角度进度可见，原始 stdout 完整落盘并上传 MinIO。"""
    import io
    import subprocess
    from pathlib import Path

    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.core.database import Base
    from app.models.wind_turbine_calc import WindTurbineCalcJob

    angles = [0.0, 10.0, 20.0]

    class FakePopen:
        """假核心程序：打印 601 行（含 300 个 I= 档位标记），并写出 CSV。"""

        def __init__(self, command, cwd, stdout, stderr, env, start_new_session):  # type: ignore[no-untyped-def]
            self.pid = 424244
            self.returncode = None
            chunks = []
            for i in range(1, 301):
                chunks.append(f"I = {i}.000000\n".encode())
                chunks.append(f"pro_I = 0.000100; sum_pro = 0.{i:06d}\n".encode())
            chunks.append(b"FengJi_DEM[0] = 0.000000\n")
            self.stdout = io.BytesIO(b"".join(chunks))
            results = Path(cwd) / "results"
            results.mkdir(parents=True, exist_ok=True)
            (results / "failure_rate_by_theta.csv").write_text(
                "Theta_deg,FailureRate,FailureRate_pct\n"
                + "\n".join(f"{angle:g},0.006,0.6" for angle in angles)
                + "\n",
                encoding="utf-8",
            )
            self._polled = False

        def poll(self):  # type: ignore[no-untyped-def]
            if not self._polled:
                self._polled = True
                return None
            self.returncode = 0
            return self.returncode

        def wait(self, timeout=None):  # type: ignore[no-untyped-def]
            self._polled = True
            self.returncode = 0
            return self.returncode

    compiled_dir = tmp_path / "matlab-wind"
    compiled_dir.mkdir()
    (compiled_dir / "main_angle").write_bytes(b"ELF")
    work_root = tmp_path / "work"
    work_root.mkdir()
    fake_settings = SimpleNamespace(
        wind_turbine_calc_compiled_dir=str(compiled_dir),
        wind_turbine_calc_launch_script="",
        wind_turbine_calc_exe="main_angle",
        wind_turbine_calc_exe_soft_timeout_seconds=60,
        wind_turbine_calc_exe_hard_timeout_seconds=120,
        wind_turbine_calc_work_root=str(work_root),
    )
    store: dict[str, bytes] = {}
    monkeypatch.setattr(service, "get_settings", lambda: fake_settings)
    monkeypatch.setattr(service.minio_storage, "put_object", lambda key, data, **kw: store.__setitem__(key, data))
    monkeypatch.setattr(subprocess, "Popen", FakePopen)

    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    job_id = "job-log"
    db.add(WindTurbineCalcJob(
        id=job_id, name="测试计算", receptor_radii=[53.6], angle_list=angles,
        angle_count=len(angles), status="pending", stage="preparing", progress=0,
    ))
    db.commit()

    params = {
        "hub_height": 105.5,
        "receptor_radii": [53.6],
        "blade_length": 53.6,
        "start_current": 1.0,
        "angle_list": angles,
    }
    logs: list[str] = []
    result = service.run_job(
        db, job_id, params, task_id="fake-task",
        on_progress=lambda *_: None, on_log=logs.append,
    )
    assert result["status"] == "completed"

    process_lines = [line for line in logs if line.startswith("[过程]")]
    assert process_lines, "运行中应能看到 stdout 抽样过程日志"
    assert len(process_lines) <= 10, "601 行 stdout 只应抽样出少数几条日志"
    assert any("stdout 第 1 行" in line for line in process_lines)
    assert any("雷电流档位 101" in line for line in process_lines)
    assert any("stdout 尾部" in line for line in process_lines)
    assert any("[过程] 角度进度 3/3（theta=20°）" in line for line in process_lines)
    # 原有状态行不受影响
    assert any(line.startswith("启动单风机计算") for line in logs)
    assert any(line.startswith("计算完成：3 个角度") for line in logs)
    # 原始 stdout 完整落盘 + 上传 MinIO
    raw = (work_root / "wind-turbine-calc" / job_id / "stdout.log").read_bytes()
    assert sum(1 for line in raw.splitlines() if line.startswith(b"I = ")) == 300
    assert store[f"wind-turbine-calc/{job_id}/stdout.log"] == raw


def test_task_on_log_routes_to_task_id(monkeypatch) -> None:
    """LP-172：on_log 经 _capture 写入对应 task_id 的日志缓冲，SSE 才能按任务读取。"""
    from app.core.task_log_capture import TaskLogCapture
    from app.tasks import wind_turbine_calc_tasks as tasks

    captured: list[tuple[str, str]] = []

    class FakeBuffer:
        def write(self, text: str) -> None:
            captured.append(("fake-task", text))

    monkeypatch.setattr(
        TaskLogCapture,
        "get",
        lambda task_id: FakeBuffer() if task_id == "fake-task" else None,
    )
    tasks._capture("fake-task", "[过程] 测试路由\n")
    assert captured == [("fake-task", "[过程] 测试路由\n")]
