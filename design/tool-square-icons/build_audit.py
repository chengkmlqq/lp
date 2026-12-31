# -*- coding: utf-8 -*-
"""生成大尺寸审校图：每枚图标 96px + 24 网格底纹，便于目检精致度"""
import io, os, re, glob

BASE = os.path.dirname(os.path.abspath(__file__))
SVG_DIR = os.path.join(BASE, "svg")

def inner(path):
    with io.open(path, encoding="utf-8") as f:
        t = f.read()
    m = re.search(r"<svg[^>]*>([\s\S]*)</svg>", t)
    body = re.sub(r"<title>[\s\S]*?</title>", "", m.group(1)).strip()
    return body

cards = []
for p in sorted(glob.glob(os.path.join(SVG_DIR, "*.svg"))):
    name = os.path.basename(p).replace("lp-tool-", "").replace(".svg", "")
    b = inner(p)
    cards.append(
        '<div class="tile"><svg viewBox="-2 -2 28 28" width="96" height="96" fill="none" style="color:#1A2536">%s</svg>'
        '<span>%s</span></div>' % (b, name)
    )

html = """<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
body{background:#fff;margin:24px;font-family:system-ui}
.wrap{display:grid;grid-template-columns:repeat(7,1fr);gap:10px}
.tile{border:1px solid #eee;border-radius:8px;padding:10px 4px;display:flex;flex-direction:column;align-items:center;gap:6px}
.tile span{font-size:11px;color:#5B6B82}
</style></head><body><div class="wrap">%s</div></body></html>""" % "".join(cards)

out = os.path.join(BASE, "audit.html")
io.open(out, "w", encoding="utf-8").write(html)
print("OK ->", out)
