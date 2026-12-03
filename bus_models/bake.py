"""Renders the 3D bus models (models.js) into the sprite sheets the map uses: web/buses/<model>.webp + web/buses/buses.json.

Only needed after changing models.js. Uses your installed Google Chrome, and loads three.js from unpkg:
    uv run --no-project --with playwright bus_models/bake.py            (add --show preview.png for a big picture of every model)
"""
import base64
import json
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).parent
OUT = HERE.parent / "web" / "buses"


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(HERE)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{srv.server_port}/bake.html"

with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", args=["--use-angle=metal"] if sys.platform == "darwin" else [])
    page = browser.new_page()
    page.on("console", lambda m: print("console:", m.text) if m.type in ("error", "warning") else None)
    page.on("pageerror", lambda e: print("page error:", e))
    if "--show" in sys.argv:
        page.goto(url + "?show")
        page.wait_for_function("window.ready", timeout=60000)
        data = page.evaluate("document.querySelector('canvas').toDataURL('image/png')")
        Path(sys.argv[sys.argv.index("--show") + 1]).write_bytes(base64.b64decode(data.split(",", 1)[1]))
    else:
        page.goto(url)
        page.wait_for_function("window.ready", timeout=60000)
        OUT.mkdir(parents=True, exist_ok=True)
        meta = {}
        for mid in page.evaluate("window.modelIds"):
            r = page.evaluate("id => window.bake(id)", mid)
            raw = base64.b64decode(r["url"].split(",", 1)[1])
            (OUT / f"{mid}.webp").write_bytes(raw)
            meta[mid] = r["meta"]
            print(f"{mid:15} {len(raw) // 1024:5} KB")
        (OUT / "buses.json").write_text(json.dumps(meta, indent=1) + "\n")
    browser.close()
