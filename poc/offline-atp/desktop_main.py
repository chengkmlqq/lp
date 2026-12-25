"""离线单机版桌面入口：启动本地 FastAPI + 打开原生窗口（pywebview）。

打包后由 PyInstaller 生成的 exe 直接运行本文件。
支持 `--check`：只启动后端并自检 /health 与静态首页，结果写入 check-result.txt 后退出。
"""
from __future__ import annotations

import os
import socket
import sys
import threading
import time
import traceback
import urllib.request
import webbrowser
from pathlib import Path

POC_DIR = Path(__file__).resolve().parent
if str(POC_DIR) not in sys.path:
    sys.path.insert(0, str(POC_DIR))

import poc_app  # noqa: E402


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_health(port: int, timeout: float = 30.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def _webview2_runtime_dir() -> Path | None:
    """内置 WebView2 固定版运行时目录（随 exe 打包），不存在则返回 None。"""
    runtime_dir = poc_app._resource_dir() / "webview2"
    if (runtime_dir / "msedgewebview2.exe").is_file():
        return runtime_dir
    return None


def _log_error(message: str) -> None:
    try:
        log_dir = poc_app.DATA_DIR.parent / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        with (log_dir / "error.log").open("a", encoding="utf-8") as handle:
            handle.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n")
    except Exception:
        pass


def _run_check(port: int) -> int:
    """打包后自检：后端健康 + 静态首页可访问。"""
    result_path = Path(os.environ.get("ATP_DESKTOP_CHECK_FILE", str(POC_DIR / "check-result.txt")))
    lines: list[str] = []
    lines.append(
        f"frontend_dist={poc_app.FRONTEND_DIST} exists={poc_app.FRONTEND_DIST.is_dir()} "
        f"frozen={getattr(sys, 'frozen', False)} meipass={getattr(sys, '_MEIPASS', None)}"
    )
    runtime_dir = _webview2_runtime_dir()
    lines.append(
        f"webview2_runtime={runtime_dir} exists={runtime_dir is not None} "
        f"exe={(runtime_dir / 'msedgewebview2.exe').is_file() if runtime_dir else False}"
    )
    ok = True
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as resp:
            lines.append(f"health={resp.status}")
            ok = ok and resp.status == 200
    except Exception as exc:  # noqa: BLE001
        lines.append(f"health=ERROR:{exc}")
        ok = False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/admin/atp-models/", timeout=5) as resp:
            body = resp.read(200).decode("utf-8", errors="replace")
            lines.append(f"page={resp.status} has_html={'<html' in body.lower()}")
            ok = ok and resp.status == 200 and "<html" in body.lower()
    except Exception as exc:  # noqa: BLE001
        lines.append(f"page=ERROR:{exc}")
        ok = False
    lines.append(f"result={'PASS' if ok else 'FAIL'}")
    result_path.write_text("\n".join(lines), encoding="utf-8")
    return 0 if ok else 1


def main() -> int:
    try:
        # 窗口模式（console=False）下 sys.stdout/stderr 为 None，uvicorn 默认日志配置会报错
        if sys.stdout is None:
            sys.stdout = open(os.devnull, "w", encoding="utf-8")
        if sys.stderr is None:
            sys.stderr = open(os.devnull, "w", encoding="utf-8")

        poc_app.bootstrap()
        app = poc_app.create_app()
        port = _free_port()

        import uvicorn

        config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=port,
            log_level="warning",
            log_config=None,
        )
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()

        if not _wait_health(port):
            _log_error("本地后端启动失败")
            return 1

        if "--check" in sys.argv:
            code = _run_check(port)
            server.should_exit = True
            thread.join(timeout=5)
            return code

        url = f"http://127.0.0.1:{port}/admin/atp-models/"
        try:
            import webview

            runtime_dir = _webview2_runtime_dir()
            if runtime_dir is not None:
                # 使用随应用打包的 WebView2 固定版运行时，不依赖系统安装的 WebView2
                webview.settings["WEBVIEW2_RUNTIME_PATH"] = str(runtime_dir)

            webview.create_window(
                "ATP 模型管理（离线版）",
                url,
                width=1440,
                height=900,
                min_size=(1024, 700),
            )
            webview.start()
        except Exception as exc:  # noqa: BLE001 - 无 WebView2 时退回默认浏览器
            _log_error(f"原生窗口不可用，改用默认浏览器：{exc}")
            webbrowser.open(url)
            try:
                while True:
                    time.sleep(1)
            except KeyboardInterrupt:
                pass

        server.should_exit = True
        thread.join(timeout=5)
        return 0
    except Exception:  # noqa: BLE001
        _log_error(traceback.format_exc())
        raise


if __name__ == "__main__":
    raise SystemExit(main())
