"""Takes the README pictures and animations, always at the same places, window size and picture size.

    uv run live_server.py 8799                                                                (first, in another window)
    uv run --no-project --with playwright --with pillow readme_shots.py glide                 (one or more names, or: all)
    ... --out DIR   save somewhere else than docs/media, to look at first

city, dark, route, 3d   pictures          glide   animation; only a stretch where no bus jumps
hero                    picture; the server must run with --demo-warning when there is no real warning
follow, bus, camera     a real bus passing a clear camera (waits for one; daytime only)
drill                   animation: click from the network to a bus as it passes a clear camera (waits for one; daytime only)
Needs Google Chrome and ffmpeg. fleet.gif is not made here: it stays the one-row 1350x150 strip.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from PIL import Image
from playwright.sync_api import Error as PlaywrightError, sync_playwright

# ============================== the places (change these only on purpose) ==============================
URL = "http://127.0.0.1:8799/index.html"
WINDOW, SCALE = {"width": 1152, "height": 720}, 1.5625      # -> every picture 1800x1125
GIF = (900, 563)                                            # every animation
PLACES = {                                                  # center: [lon, lat]; pitch/bearing only in 3D
    "city":  {"center": [106.795, -6.205], "zoom": 11.9},
    "dark":  {"center": [106.795, -6.205], "zoom": 11.9},
    "hero":  {"center": [106.812, -6.200], "zoom": 12.1},
    "3d":    {"center": [106.8236, -6.1948], "zoom": 16.2, "pitch": 58, "bearing": 20},       # Bundaran HI
    "glide": {"center": [106.8212, -6.2030], "zoom": 15.6, "pitch": 58, "bearing": -25},      # Sudirman, Dukuh Atas to Bundaran HI
}
ROUTE = "1"
# Cameras that see the bus lane with nothing in front: the spot's name, the view (0 = View 1), the routes and destination
# that use that lane, and where to look while waiting for a bus (the server only refreshes the area on screen often)
BERMIS = {"spot": "JPO Bermis", "view": 0, "routes": ["2"], "to": "Monumen|Monas", "at": [106.9035, -6.1830]}
JATI = {"spot": "JPO Jati Padang 2", "view": 1, "routes": ["6", "6A", "6B", "6H"], "to": "Ragunan|Lebak Bulus", "at": [106.8290, -6.2830]}
PASSES = {"follow": [BERMIS], "bus": [JATI], "camera": [JATI], "drill": [JATI, BERMIS]}
GLIDE_S, GLIDE_LOOK_S, FPS = 16, 290, 8                     # seconds of animation, seconds recorded to find them in, frames a second
FADE = 10                                                   # frames over which the glide's end dissolves into its start, so no bus snaps back when it loops
JUMP_M, FAST = 8, 30                                        # a bus jumped if it moved more than 8 m beyond what 30 m/s covers between two frames
# =======================================================================================================

ROOT = Path(__file__).parent
args = sys.argv[1:]
OUT = ROOT / "docs" / "media"
if "--out" in args:
    i = args.index("--out"); OUT = Path(args[i + 1]); del args[i:i + 2]; OUT.mkdir(parents=True, exist_ok=True)
NAMES = ["city", "dark", "route", "3d", "glide", "follow", "bus", "camera", "drill"]
todo = NAMES if args == ["all"] else args
if not todo or set(todo) - set(NAMES) - {"hero"}:
    sys.exit(__doc__)
TMP = Path(tempfile.mkdtemp(prefix="readme_shots_"))


def make_gif(name, frames, fade=0):
    """frames: [[file, seconds]...]. fade: dissolve this many last frames into the first ones, for a loop without a snap. One palette for all frames and only the changed part stored: true colours, small file."""
    d = TMP / ("gif_" + name); d.mkdir()
    t, k, pick = frames[0][1], 0, []
    while t <= frames[-1][1]:
        while k + 1 < len(frames) and abs(frames[k + 1][1] - t) <= abs(frames[k][1] - t):
            k += 1
        pick.append(frames[k][0]); t += 1 / FPS
    n = len(pick) - fade                                                # it starts at frame `fade`; its last frames turn into the ones just before that
    for i, f in enumerate(pick[fade:]):
        if i < n - fade:
            os.symlink(f, d / f"{i:04d}.jpg")
        else:
            j = i - (n - fade)
            Image.blend(Image.open(f), Image.open(pick[j]), (j + 1) / (fade + 1)).save(d / f"{i:04d}.jpg", quality=95)
    vf = (f"scale={GIF[0]}:{GIF[1]}:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];"
          "[b][p]paletteuse=dither=none:diff_mode=rectangle")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", str(FPS), "-i", str(d / "%04d.jpg"), "-vf", vf, "-loop", "0",
                    str(OUT / f"{name}.gif")], check=True)
    print(f"{name}.gif: {n} frames, {(OUT / f'{name}.gif').stat().st_size // 1024} KB", flush=True)


# Where each bus on the open part of the map is: {id: [x, y on screen, x, y in metres]}
WHERE = """()=>{const v=tj.viewNow(),now=performance.now(),o={},M=40075016.7*Math.cos(6.2*Math.PI/180);
 tj.fleet.forEach((e,id)=>{const s=tj.screenOf(e,v,now);if(s[0]>400&&s[0]<1152&&s[1]>0&&s[1]<720){const p=tj.posAt(e,now);o[id]=[s[0],s[1],p[0]*M,p[1]*M]}});return o}"""
# The next bus about to pass one of the clear cameras: 330 to 700 m before it (the video runs ~100 m ahead of the map's bus)
NEXT = """P=>{let r=null;tj.fleet.forEach(e=>{const b=e.b;if(!b||!e.speed||e.speed.kmh<10)return;const c=tj.camsAhead(e),n=c&&c.find(p=>p.d>-15);if(!n)return;
 const q=P.find(q=>q.spot===n.spot.n&&q.routes.includes(b.route)&&new RegExp(q.to).test(b.head||''));
 if(q&&n.d>(q.spot==='JPO Bermis'?200:330)&&n.d<700&&(!r||n.d<r.d))r={id:b.id,route:b.route,spot:q.spot,view:q.view,d:n.d}});return r}"""
DIST = """spot=>{const e=tj.fleet.get(tj.state.bus),c=e&&tj.camsAhead(e);if(!c)return null;const d=c.filter(p=>p.spot.n===spot).map(p=>p.d);
 return d.length?d.reduce((a,b)=>Math.abs(b)<Math.abs(a)?b:a):null}"""


def overlaps(w):
    """Pairs of buses drawn into each other where they are big: the lower two thirds of the screen, less than a bus length apart."""
    near = [v for v in w.values() if v[1] > 230]
    return sum(((a[2] - b[2]) ** 2 + (a[3] - b[3]) ** 2) ** .5 < 12 for k, a in enumerate(near) for b in near[:k])


def jumps(p, q):
    a, b, far = p[2], q[2], JUMP_M + FAST * (q[1] - p[1])
    return [i for i in a if i in b and ((a[i][2] - b[i][2]) ** 2 + (a[i][3] - b[i][3]) ** 2) ** .5 > far]


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", args=["--use-angle=metal", "--autoplay-policy=no-user-gesture-required"])
    page = browser.new_page(viewport=WINDOW, device_scale_factor=SCALE)
    page.on("pageerror", lambda e: print("page error:", e, flush=True))
    page.goto(URL)
    page.wait_for_function("window.tj&&tj.fleet.size>1000&&!document.body.innerText.includes('Still finding')", timeout=180000)

    def settle(ms=1500):
        page.wait_for_timeout(400); page.wait_for_function("tj.map.loaded()&&!tj.map.isMoving()", timeout=30000); page.wait_for_timeout(ms)

    def go(name):
        page.evaluate("k=>tj.map.jumpTo(k)", PLACES[name]); settle()

    def shot(name):
        page.mouse.move(200, 26); page.wait_for_timeout(200)            # off the map, so nothing is hovered
        page.screenshot(path=str(OUT / f"{name}.jpg"), type="jpeg", quality=90); print(f"{name}.jpg", flush=True)

    def frame(tag, n):
        f = str(TMP / f"{tag}_{n:05d}.jpg"); page.screenshot(path=f, type="jpeg", quality=92); return f

    def home():                                                         # back up to the network view, however deep we are
        while page.evaluate("()=>{const s=tj.state;return !!(s.bus||s.route||s.service||s.camOpen!=null)}"):
            page.keyboard.press("Escape"); page.wait_for_timeout(500)

    def theme(v):
        page.click("#c-opts"); page.click(f'#theme [data-v="{v}"]'); page.click("#c-opts"); settle()

    settle()
    for name in ("hero", "city"):
        if name in todo:
            go(name); shot(name)
    if "dark" in todo:
        theme("dark"); go("dark"); shot("dark"); theme("light")
    if "route" in todo:
        page.evaluate("r=>tj.openRoute(r,true)", ROUTE); settle(2500); page.evaluate("document.querySelector('#line').scrollTop=0"); settle(); shot("route")
        home(); settle()
    if {"3d", "glide"} & set(todo):
        page.click("#c-3d"); settle()
        if "3d" in todo:
            go("3d"); page.wait_for_timeout(9000); shot("3d")
        if "glide" in todo:
            go("glide"); page.mouse.move(200, 26)
            km = page.evaluate("()=>tj.map.getCenter().distanceTo(tj.map.getBounds().getNorthEast())/1000")
            print(f"view radius the page reports: {km:.1f} km", flush=True)
            rec, start = [], time.time()                                # rec: [file, seconds, where every bus is]
            while time.time() - start < GLIDE_LOOK_S:
                t = time.time() - start
                rec.append([frame("glide", len(rec)), t, page.evaluate(WHERE)])
                page.wait_for_timeout(max(0, 80 - 1000 * (time.time() - start - t)))
            bad = [0] + [k for k in range(1, len(rec)) if jumps(rec[k - 1], rec[k])] + [len(rec)]
            over = [overlaps(q[2]) for q in rec]
            print(f"glide: {len(rec)} frames, a bus jumped {len(bad) - 2} times", flush=True)
            best = (None, None, None, 0)                                # the stretch of GLIDE_S without a jump, with the fewest overlaps, then the most movement
            for lo, hi in zip(bad, bad[1:]):
                j = lo
                for i in range(lo, hi):
                    while j < hi and rec[j][1] - rec[i][1] < GLIDE_S:
                        j += 1
                    if j >= hi:
                        break
                    x, y = rec[i][2], rec[j][2]
                    px = [((x[n][0] - y[n][0]) ** 2 + (x[n][1] - y[n][1]) ** 2) ** .5 for n in x if n in y]
                    score = (-sum(over[i:j + 1:6]), sum(min(d, 150) for d in px))
                    if best[0] is None or score > best[0]:
                        best = (score, i, j, sum(d > 10 for d in px))
            if best[1] is None:
                print("glide: no stretch without a jump; run it again", flush=True)
            else:
                print(f"  picked {rec[best[1]][1]:.1f} to {rec[best[2]][1]:.1f} s: {best[3]} buses clearly moving, overlap score {-best[0][0]}", flush=True)
                make_gif("glide", [r[:2] for r in rec[best[1]:best[2] + 1]], FADE)
        page.click("#c-3d"); settle()

    def wait_bus(cams, secs=900):
        t = time.time()
        page.evaluate("c=>tj.map.jumpTo({center:c,zoom:14.5})", cams[0]["at"]); settle()
        while time.time() - t < secs:
            b = page.evaluate(NEXT, cams)
            if b:
                print("  bus", b, flush=True); return b
            page.wait_for_timeout(700)
        print("  no bus came by", flush=True)

    def video(b, follow):
        page.wait_for_selector(".camcard .playbtn", timeout=8000)
        if b["view"]:
            page.click(f'.camcard [data-view="{b["view"]}"]', timeout=4000)
        page.click('[data-act="camplay"]', timeout=4000)
        if follow:
            still = "new Promise(ok=>{let n=0;const f=()=>{n=tj.map.isEasing()?0:n+1;n>5?ok(1):requestAnimationFrame(f)};f()})"
            page.evaluate(still); page.click('[data-act="follow"]', timeout=4000)
            page.wait_for_timeout(100); page.evaluate(still)            # let Follow finish zooming in, or 3D stops it half way
            if page.inner_text("#c-3d") == "3D":
                page.click("#c-3d")

    def record(name, b):
        """The frames of one bus driving up to its camera and past it: [{f, t, tag, d: metres to the camera}]."""
        log, t0, at = [], time.time(), None

        def rec(secs, tag):
            nonlocal at
            end = time.time() + secs
            while time.time() < end:
                if tag == "watch" and len(log) % 5 == 0:
                    at = page.evaluate(DIST, b["spot"])
                    if at is None or at < -20:
                        break
                log.append({"f": frame(name, len(log)), "t": round(time.time() - t0, 2), "tag": tag, "d": at})
        if name == "drill":
            page.click("#c-home"); page.wait_for_timeout(900); rec(1, "home")
            page.evaluate("[...document.querySelectorAll('#side .row')].find(x=>/^\\s*BRT/.test(x.textContent)).click()"); rec(1.6, "service")
            page.evaluate("r=>document.querySelector(`#side [data-route='${r}']`).click()", b["route"]); rec(2.2, "route")
        page.evaluate("id=>tj.openBus(id)", b["id"])
        if name == "drill":
            rec(1.4, "bus")
        video(b, name != "drill"); rec(90, "watch")
        return log

    for name in ("follow", "bus", "camera", "drill"):                   # the frames around the bus are yours to pick: the script can't see the bus in the video
        if name not in todo:
            continue
        for attempt in range(6):                                        # a bus can stop, turn off or go quiet before the camera: then take the next one
            b = wait_bus(PASSES[name])
            if not b:
                break
            try:
                log = record(name, b)
            except PlaywrightError as e:
                print("  gave up on this bus:", str(e).splitlines()[0], flush=True); log = []
            home(); page.evaluate("()=>{if(document.getElementById('c-3d').textContent==='2D')document.getElementById('c-3d').click()}"); settle()
            if any(r["d"] is not None and r["d"] < 40 for r in log):
                keep = OUT / f"{name}_frames"; shutil.rmtree(keep, ignore_errors=True); keep.mkdir()
                for r in log:
                    shutil.move(r["f"], keep / Path(r["f"]).name); r["f"] = Path(r["f"]).name
                (keep / "log.json").write_text(json.dumps({"bus": b, "frames": log}))
                print(f"{name}: {len(log)} frames in {keep}", flush=True)
                break
            print("  it didn't reach the camera in time; trying the next bus", flush=True)
            for r in log:
                os.unlink(r["f"])
    browser.close()
shutil.rmtree(TMP, ignore_errors=True)
