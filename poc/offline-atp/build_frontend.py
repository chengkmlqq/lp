"""构建离线单机版前端：Next.js 静态导出到 poc/offline-atp/web-dist。

做法：桌面版只需要 ATP 模型管理相关路由，构建期间把其余页面、middleware、
动态路由临时移出，构建完成后原样恢复（try/finally 保证恢复）。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

POC_DIR = Path(__file__).resolve().parent
REPO = POC_DIR.parent.parent
WEB = REPO / "web"
APP = WEB / "src" / "app"
STASH = REPO / "tmp" / "desktop-build-stash"
OUT = POC_DIR / "web-dist"


def _move(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))


def main() -> int:
    if STASH.exists():
        shutil.rmtree(STASH)
    STASH.mkdir(parents=True)

    moved: list[tuple[Path, Path]] = []
    try:
        # 1) middleware 与静态导出不兼容
        middleware = WEB / "src" / "middleware.ts"
        if middleware.exists():
            dst = STASH / "middleware.ts"
            _move(middleware, dst)
            moved.append((dst, middleware))

        # 2) 只保留 admin/atp-models，其余后台页面移出
        admin_dir = APP / "admin"
        for child in sorted(admin_dir.iterdir()):
            if child.is_dir() and child.name != "atp-models":
                dst = STASH / "admin" / child.name
                _move(child, dst)
                moved.append((dst, child))

        # 3) 动态路由 [id] 静态导出无法生成，移出（主页面用页内 Tab 打开详情）
        detail_dir = admin_dir / "atp-models" / "[id]"
        if detail_dir.exists():
            dst = STASH / "atp-models-id"
            _move(detail_dir, dst)
            moved.append((dst, detail_dir))

        # 4) 注册页不需要
        register_dir = APP / "register"
        if register_dir.exists():
            dst = STASH / "register"
            _move(register_dir, dst)
            moved.append((dst, register_dir))

        env = os.environ.copy()
        env["DESKTOP_BUILD"] = "1"
        env["NEXT_PUBLIC_DESKTOP_MODE"] = "1"
        env.pop("NEXT_PUBLIC_API_BASE_URL", None)
        env.pop("NEXT_PUBLIC_APP_BASE_PATH", None)

        npm = shutil.which("npm") or "npm"
        print(f"[build] npm={npm}")
        result = subprocess.run(
            [npm, "--workspace", "web", "run", "build"],
            cwd=str(REPO),
            env=env,
        )
        if result.returncode != 0:
            print(f"[build] next build failed: {result.returncode}", file=sys.stderr)
            return result.returncode

        out_dir = WEB / "out"
        if not out_dir.is_dir():
            print("[build] web/out not found", file=sys.stderr)
            return 1
        if OUT.exists():
            shutil.rmtree(OUT)
        # cesium 静态资源与 ATP 模型管理无关，跳过以减小安装包体积
        shutil.copytree(out_dir, OUT, ignore=shutil.ignore_patterns("cesium"))
        print(f"[build] frontend exported -> {OUT}")
        return 0
    finally:
        for src, dst in reversed(moved):
            if src.exists():
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(src), str(dst))
        shutil.rmtree(STASH, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
