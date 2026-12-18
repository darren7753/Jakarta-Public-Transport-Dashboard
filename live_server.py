"""Serves web/ and a live bus feed.

Bus positions come from the TiJe app's REST API (polled in small circles: often where the page is looking, slowly
everywhere else, nothing while no page is open). The MQTT broker the map used before disappeared on 2026-12-17; the MQTT
subscriber still runs in case it returns. The addresses of both are not in the code: they are read from live_feed.json,
a local file that is never committed. Without it everything else works, but no live buses show. The latest report per bus is kept in memory only. The page
polls /api/live, which also carries the stop names the buses report where they differ from the timetable (renamed stops).
Weather from BMKG's open data: /api/weather/warnings (active warnings around Jakarta, with their areas, fetched when
asked) and /api/weather/forecasts (every kelurahan in web/weather.json at the next few time steps, fetched in the background).

Molecool/Bali Tower cameras play directly from Molecool at low latency (~1-2 s), instead of through cctvnusantara's slow proxy.
That needs a one-time Molecool sign-in (run molecool_login.py; it saves cctv_raw/molecool_session.json). With that session a
background thread fetches the per-camera stream tokens (they last ~1 h), and /api/cctv-token hands the page a ready stream url.
No session file -> nothing happens and those cameras just use the old proxy.

Usage: uv run live_server.py [port]      (default 8765, bound to 127.0.0.1 only)
       uv run live_server.py --demo-warning   (adds an example weather warning over central Jakarta, to see how one looks)
"""
import http.cookiejar
import json
import math
import random
import re
import string
import sys
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote
from urllib.request import Request, urlopen

import paho.mqtt.client as mqtt

WEB = Path(__file__).parent / "web"
IMG_DIR = Path(__file__).parent / "route_images"       # route map images, served at /route-images/<file>
IMG_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
PORT = int(ARGS[0]) if ARGS else 8765
DEMO_WARNING = "--demo-warning" in sys.argv                            # add an example weather warning, to see how one looks
buses = {}  # bus_body_no -> slim dict, the latest message per bus (in memory only; the page decides who is "live")
full = {}   # bus_body_no -> every upcoming stop [stop_id, name, eta], sent only for the bus being looked at
# Stop names: the timetable (GTFS, in web/data.json) lags behind renames, the live feed doesn't ("Grogol" became
# "Grogol Grab" in Dec 2026). Every stop id the buses report with a different name goes to the page, which uses it.
TIMETABLE_NAMES = {k: v[0] for k, v in json.loads((WEB / "data.json").read_text(encoding="utf-8"))["stops"].items()}
renamed = {}  # stop_id -> live name, only where it differs from the timetable
lock = threading.Lock()
stats = {"mqtt": False, "rest_at": 0.0, "rest_error": "", "msgs": 0, "last_msg": 0.0, "since": time.time()}


def store(p, from_rest=False):
    """Keep one bus report (the same JSON shape from MQTT and from the REST API). Each bus keeps `recv`, the time of the
    report itself, and `seen`, when this server stored it (what /api/live?since= filters on: a REST sweep can store a
    report some seconds after it was made)."""
    try:
        bid = p["bus_body_no"]
        lat, lon = float(p["latitude"]), float(p["longitude"])
    except Exception:
        return
    now = time.time()
    try:
        gps = int(p.get("timestamp") or 0) / 1000
    except (TypeError, ValueError):
        gps = 0
    if from_rest:
        old = buses.get(bid)
        if old and gps and old["gps"] == gps:                  # nothing new from this bus since we last asked
            return
    nxt = (p.get("next_stops") or "")
    name_of = lambda s: (s or "").split("-", 1)[-1]          # "H00082P-Jatinegara" -> "Jatinegara"
    stops = [s for s in (p.get("stops") or []) if isinstance(s, dict)]
    allups = [[s.get("stop_id"), s.get("name"), s.get("eta")] for s in stops]   # every upcoming stop with its ETA in minutes
    ups = allups[:6]                                          # the first few go to every client; the rest only for the bus being looked at
    eta = p.get("next_gate_eta")
    if eta is None:                                           # REST: the next stop's own ETA, else its estimate (often 0)
        first = stops[0] if stops else {}
        eta = first.get("eta") if first and nxt.startswith(str(first.get("stop_id")) + "-") else p.get("estimated_time_next_stops")
    slim = {
        "cur": name_of(p.get("curr_stops")), "prev": name_of(p.get("prev_stops")), "ups": ups,
        "pax": p.get("passengers_status") or "",
        "id": bid, "route": p.get("route_code"), "trip": p.get("trip_id"), "type": p.get("type"),
        "head": p.get("trip_headsign"), "lat": round(lat, 6), "lon": round(lon, 6),
        "brg": p.get("bearing"), "eta": eta,
        "next": nxt.split("-", 1)[-1] if nxt else "", "dir": p.get("direction"),
        "gps": gps, "recv": min(now, gps) if from_rest and gps else now, "seen": now,
    }
    names = {s[0]: s[1].strip() for s in allups if s[0] in TIMETABLE_NAMES and isinstance(s[1], str) and s[1].strip()}
    for k in ("curr_stops", "prev_stops", "next_stops"):     # "H00082P-Jatinegara"
        sid, _, n = (p.get(k) or "").partition("-")
        if sid in TIMETABLE_NAMES and n.strip():
            names[sid] = n.strip()
    with lock:
        for sid, n in names.items():
            if n != TIMETABLE_NAMES[sid]:
                renamed[sid] = n
            else:
                renamed.pop(sid, None)                          # renamed back
        old = buses.get(bid)
        if old and old["recv"] > slim["recv"]:                  # MQTT and REST both running: keep the newer report
            return
        buses[bid] = slim
        full[bid] = allups
        stats["msgs"] += 1
        stats["last_msg"] = now


# ============================== live feed, primary: the TiJe app's REST API ==============================
# Transjakarta's MQTT broker vanished from DNS on 2026-12-17. The TiJe app's own API still serves live positions: a guest
# login, then one request returns every bus in a circle with its upcoming stops. The addresses come from live_feed.json. The stops make it heavy (~29 MB for the whole city
# at once, slow), so we ask small circles: the bus being looked at and the area on screen often (see BUS_S below), and the
# rest of the network in a slow sweep of TILE_KM circles (one pass ~SWEEP_S s). Nothing is asked while no page
# is open (no /api/live request for IDLE_S s). The API's `speed` field is always 0, so the page works out speeds itself.
FEED_FILE = Path(__file__).parent / "live_feed.json"                    # addresses of the live feed; local only, gitignored


def load_feed():
    """The live feed's addresses: base, login, buses (with {lat}, {lon}, {km}), and optionally mqtt_host, mqtt_port, mqtt_path,
    mqtt_topic. {} if the file is missing or incomplete (then there are no live buses)."""
    try:
        f = json.loads(FEED_FILE.read_text(encoding="utf-8"))
        f["buses"].format(lat=0, lon=0, km=1)
        return f if f["base"] and f["login"] else {}
    except FileNotFoundError:
        print("live feed: no live_feed.json, so no live buses (see the README)", flush=True)
    except Exception as e:
        print("live feed: live_feed.json can't be used, so no live buses:", repr(e), flush=True)
    return {}


FEED = load_feed()
TIJE_UA = "tj-live-map/1.0 (personal, non-commercial)"
SWEEP_S, IDLE_S = 120, 60
# The API has a new position for a bus every ~3 s, already ~4 s old when we fetch it (measured 2026-12-17). The bus being
# looked at is a 1 km circle (~0.1-0.2 MB), so it is asked every BUS_S. The area on screen costs more the wider it is:
# every VIEW_NEAR_S when zoomed in (a circle of 2 km or less), every VIEW_S when wider.
BUS_S, VIEW_NEAR_S, VIEW_S = 3, 5, 10
# The server answers small circles much faster per bus (2 km: ~0.6 s; 3 km: 2-10 s), so: 2 km circles 2.8 km apart (no gaps),
# three requests at a time.
TILE_KM, TILE_STEP_KM, SWEEPERS = 2, 2.8, 3
tije = {"did": "", "token": "", "until": 0.0}
tije_lock = threading.Lock()
want = {"view": None, "bus": "", "asked": 0.0}                         # what the page last asked about (set by /api/live)
sweep = {"k": 0, "first": True}                                        # the sweep's place; first: the first pass since a page opened is still running


def tije_login():
    import uuid
    tije["did"] = tije["did"] or str(uuid.uuid4())
    body = json.dumps({"device_id": tije["did"]}).encode()
    req = Request(FEED["base"] + FEED["login"], data=body, method="POST",
                  headers={"Content-Type": "application/json", "X-Device-ID": tije["did"], "User-Agent": TIJE_UA})
    j = json.load(urlopen(req, timeout=20))
    tije["token"], tije["until"] = j["token"], float(j.get("token_valid_until") or time.time() + 3600)


def tije_buses(lat, lon, km):
    with tije_lock:
        if not tije["token"] or time.time() > tije["until"] - 300:
            tije_login()
    req = Request(FEED["base"] + FEED["buses"].format(lat=f"{lat:.5f}", lon=f"{lon:.5f}", km=km),
                  headers={"Authorization": "Bearer " + tije["token"], "X-Device-ID": tije["did"], "User-Agent": TIJE_UA})
    try:
        j = json.load(urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        if e.code == 401:
            tije["token"] = ""                                         # log in again next time
        raise
    data = j.get("data")
    return data if isinstance(data, list) else []


def sweep_tiles():
    """Circle centres covering every stop in the schedule, row by row."""
    pts = [(v[1], v[2]) for v in json.loads((WEB / "data.json").read_text(encoding="utf-8"))["stops"].values()]
    dlat, dlon = TILE_STEP_KM / 110.9, TILE_STEP_KM / 110.6
    lat0, lon0 = min(p[0] for p in pts), min(p[1] for p in pts)
    cells = {(round((la - lat0) / dlat), round((lo - lon0) / dlon)) for la, lo in pts}
    return [(lat0 + i * dlat, lon0 + j * dlon) for i, j in sorted(cells)]


rest_err = {"at": 0.0}


def rest_ask(lat, lon, km):
    try:
        for b in tije_buses(lat, lon, km):
            store(b, from_rest=True)
        stats["rest_at"], stats["rest_error"] = time.time(), ""
        return True
    except Exception as e:
        stats["rest_error"] = str(e)
        if time.time() - rest_err["at"] > 60:
            print("live feed: REST error:", e, flush=True)
            rest_err["at"] = time.time()
        return False


def sweep_worker(tiles, turn):
    """One of SWEEPERS threads walking the circles in turn. The first pass after the page opens runs straight through;
    later passes are spread over SWEEP_S."""
    while True:
        if time.time() - want["asked"] > IDLE_S:                       # nobody is looking: ask nothing
            turn["first"] = True
            time.sleep(1)
            continue
        with tije_lock:
            k = turn["k"]
            turn["k"] += 1
            if k % len(tiles) == len(tiles) - 1:
                turn["first"] = False                                  # a whole pass done: slow down to SWEEP_S
        t0 = time.time()
        ok = rest_ask(*tiles[k % len(tiles)], TILE_KM)
        pace = 0.2 if turn["first"] else SWEEP_S * SWEEPERS / len(tiles)
        time.sleep(max(0.2 if ok else 5, pace - (time.time() - t0)))


def focus_worker():
    """The bus being looked at every BUS_S, and the area on screen (when zoomed in to 3 km centre-to-corner or less) every
    VIEW_NEAR_S or VIEW_S. Wider than that, the sweep is all there is."""
    last_bus = last_view = 0.0
    while True:
        now = time.time()
        if now - want["asked"] <= IDLE_S:
            b, v = buses.get(want["bus"]), want["view"]
            if b and now - last_bus >= BUS_S:
                rest_ask(b["lat"], b["lon"], 1)
                last_bus = now
            if v and v[2] <= 3:                                        # a 3 km circle covers the whole screen
                km = max(1, math.ceil(v[2]))
                if now - last_view >= (VIEW_NEAR_S if km <= 2 else VIEW_S):
                    rest_ask(v[0], v[1], km)
                    last_view = now
        time.sleep(.5)


def rest_worker():
    if not FEED:
        return
    tiles = sweep_tiles()
    print(f"live feed: TiJe REST, {len(tiles)} circles of {TILE_KM} km ({SWEEPERS} at a time), a pass every ~{SWEEP_S} s "
          "while a page is open; the selected bus every ~3 s, the area on screen every 5-10 s", flush=True)
    turn = sweep
    for _ in range(SWEEPERS):
        threading.Thread(target=sweep_worker, args=(tiles, turn), daemon=True).start()
    focus_worker()


# ============================== live feed, secondary: MQTT (if the broker comes back) ==============================
def on_connect(c, ud, flags, rc, props=None):
    print("mqtt connect:", rc, flush=True)
    stats["mqtt"] = not rc.is_failure
    if not rc.is_failure:
        c.subscribe(FEED["mqtt_topic"], qos=0)


def on_disconnect(c, ud, flags, rc, props=None):
    if stats["mqtt"]:
        print("mqtt disconnect:", rc, "(auto-reconnecting)", flush=True)
    stats["mqtt"] = False


def on_message(c, ud, msg):
    try:
        store(json.loads(msg.payload))
    except Exception:
        pass


def start_mqtt():
    if not all(FEED.get(k) for k in ("mqtt_host", "mqtt_port", "mqtt_path", "mqtt_topic")):
        return
    cid = "mqttjs_" + "".join(random.choices(string.hexdigits.lower(), k=8))
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=cid, transport="websockets")
    c.ws_set_options(path=FEED["mqtt_path"])
    c.tls_set()
    c.on_connect, c.on_disconnect, c.on_message = on_connect, on_disconnect, on_message
    c.reconnect_delay_set(min_delay=2, max_delay=30)
    c.connect_async(FEED["mqtt_host"], FEED["mqtt_port"], keepalive=30)
    c.loop_start()


# ============================== Molecool / Bali Tower camera streams ==============================
# Molecool runs most of our on-route cameras. Logged in (molecool_login.py saves the session), molecool.id/live-cctv?page=N
# lists every camera with a short-lived (~1 h) stream token. We fetch all pages on a timer and keep {stream name: token}; the
# page asks /api/cctv-token?cam=<view id> and gets a ready mpegts url. The camera's stream name is its name with spaces as
# hyphens (our view ids "balitower-m-<N>" carry Molecool's camera number and name, from cctv_raw/cameras.json).
MOL_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
MOL_SESSION = Path(__file__).parent / "cctv_raw" / "molecool_session.json"
MOL_CACHE = Path(__file__).parent / "cctv_raw" / "molecool_tokens.json"
MOL_CAMS = Path(__file__).parent / "cctv_raw" / "cameras.json"
MOL_REFRESH = 50 * 60                                                  # seconds between refreshes (tokens last ~1 h)
MOL_FRESH = 55 * 60                                                    # older than this, the tokens are not handed out
MOL_RETRY = 2 * 60                                                     # after a failed refresh, try again this soon
mol_names = {}                                                         # view id "balitower-m-N" -> Molecool stream name
mol = {"tokens": {}, "at": 0.0, "ok": False, "note": "no Molecool login (run molecool_login.py)"}


def mol_load_names():
    try:
        cams = json.loads(MOL_CAMS.read_text(encoding="utf-8"))
        cams = cams.get("cameras") or cams.get("data") or cams if isinstance(cams, dict) else cams
        for c in cams:
            cid = c.get("id", "")
            if cid.startswith("balitower-m-") and c.get("nama"):
                mol_names[cid] = c["nama"].replace(" ", "-")
    except Exception as e:
        print("molecool: could not read camera names:", e, flush=True)


def mol_opener():
    sess = json.loads(MOL_SESSION.read_text(encoding="utf-8"))
    jar = http.cookiejar.CookieJar()
    for k, v in sess["cookies"].items():
        jar.set_cookie(http.cookiejar.Cookie(0, k, v, None, False, "molecool.id", True, False,
                                              "/", True, True, None, False, None, None, {}))
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


MOL_TOKEN_RE = re.compile(r'cctv\.molecool\.id/([^/"]+)/preview\.jpg\?token=([a-f0-9-]+)')


def mol_harvest():
    """All current {stream name: token} from Molecool. None if the saved session is not logged in (we get only a
    small rotating teaser then, not the full paginated list). Logged in, ?page=N walks the whole list alphabetically;
    we page until a page is empty or repeats. The login markers in the HTML are inconsistent, so we judge by the yield."""
    op = mol_opener()
    def page(n):
        req = Request(f"https://molecool.id/live-cctv?page={n}", headers={"User-Agent": MOL_UA})
        return op.open(req, timeout=25).read().decode("utf-8", "replace")
    toks, seen_pages = {}, set()
    for n in range(1, 160):                                            # the list is ~110 pages; cap well above it
        try:
            found = MOL_TOKEN_RE.findall(page(n))
        except Exception:
            break
        names = frozenset(name for name, _ in found)
        if not names or names in seen_pages:                          # past the last page, or it started repeating
            break
        seen_pages.add(names)
        for name, tok in found:
            toks[name] = tok
        time.sleep(0.25)
    return toks if len(toks) >= 100 else None                         # a handful means we were only shown the teaser


def mol_worker():
    if not MOL_SESSION.exists():
        print("molecool: no session file; those cameras use the cctvnusantara proxy. Run molecool_login.py to speed them up.", flush=True)
        return
    mol_load_names()
    if MOL_CACHE.exists():                                             # a restart starts with the last tokens (still valid for a while)
        try:
            cached = json.loads(MOL_CACHE.read_text(encoding="utf-8"))
            mol["tokens"], mol["at"] = cached.get("tokens", {}), cached.get("at", 0.0)
            mol["ok"] = bool(mol["tokens"])
        except Exception:
            pass
    while True:
        wait = MOL_RETRY
        try:
            toks = mol_harvest()
            if toks is None:
                with lock:
                    mol["tokens"], mol["ok"] = {}, False
                mol["note"] = "Molecool session expired (or the list didn't load) - run molecool_login.py again if this repeats"
                print("molecool:", mol["note"], flush=True)
            elif toks:
                wait = MOL_REFRESH
                with lock:
                    mol["tokens"], mol["at"], mol["ok"], mol["note"] = toks, time.time(), True, ""
                try:
                    MOL_CACHE.write_text(json.dumps({"tokens": toks, "at": int(time.time())}), encoding="utf-8")
                except Exception:
                    pass
                print(f"molecool: {len(toks)} camera tokens refreshed", flush=True)
        except Exception as e:
            print("molecool: refresh error:", e, flush=True)
        time.sleep(wait)


def mol_stream_url(view_id):
    """A ready mpegts url for a Molecool camera view id, or None if we have no token for it."""
    name = mol_names.get(view_id)
    if not name and view_id.startswith("balitower-m-"):
        name = view_id                                                # fall back to raw id (shouldn't happen once names load)
    if not mol["ok"] or time.time() - mol["at"] > MOL_FRESH:          # expired: let the page fall back to the relay
        return None
    tok = mol["tokens"].get(name) if name else None
    return f"https://cctv.molecool.id/{name}/mpegts?token={tok}" if tok else None


# ============================== weather (BMKG open data) ==============================
# Warnings are asked only when the page asks, and kept for a minute. Forecasts for every place in web/weather.json are
# fetched in the background, one every 2 s, only after BMKG publishes a new run (twice a day), and saved to
# weather_raw/forecasts.json so a restart doesn't ask again. BMKG's limit is 60 requests a minute per IP; this server
# never sends more than 45. Their terms ask that BMKG is shown as the source; the page does that.
BMKG_UA = {"User-Agent": "tj-live-map/1.0 (personal, non-commercial)"}
NOWCAST = "https://www.bmkg.go.id/alerts/nowcast/en"                   # RSS: one item per province with a warning now
CAP_LINK = re.compile(r"^https://www\.bmkg\.go\.id/alerts/nowcast/en/(C(?:JK|BT|JB)\d+)_alert\.xml$")   # Jakarta, Banten, Jawa Barat only
FORECAST = "https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4="
NEAR = .02                                                             # degrees (~2 km): a warning area this close to one of our stops is shown
_stops = []


def near_stops(ring):
    """Is one of our stops inside this polygon's box, or within ~2 km of it?"""
    if not _stops:
        try:
            _stops.extend((s[2], s[1]) for s in json.loads((WEB / "data.json").read_text())["stops"].values())
        except Exception:
            return True
    xs, ys = [q[0] for q in ring], [q[1] for q in ring]
    w, e, s_, n = min(xs) - NEAR, max(xs) + NEAR, min(ys) - NEAR, max(ys) + NEAR
    return any(w <= x <= e and s_ <= y <= n for x, y in _stops)


WARN_TTL, CAP_TTL = 60, 600                                            # seconds: the warnings list, one warning's details
wx_lock, call_lock = threading.Lock(), threading.Lock()
wx = {"at": 0.0, "ok": False, "list": [], "caps": {}, "calls": []}


def bmkg(url):
    """One request to BMKG, at most 45 a minute from this server (their limit is 60), whatever the page does."""
    with call_lock:
        now = time.time()
        wx["calls"] = [t for t in wx["calls"] if now - t < 60]
        if len(wx["calls"]) >= 45:
            raise RuntimeError("too many BMKG requests this minute")
        wx["calls"].append(now)
    with urlopen(Request(url, headers=BMKG_UA), timeout=10) as r:
        return r.read()


def when(s):
    try:
        return datetime.fromisoformat(s.strip()).timestamp()
    except Exception:
        return None


def read_cap(xml):
    """A BMKG warning (Common Alerting Protocol) -> what the page draws, or None if it is over or outside our area."""
    root = ET.fromstring(xml)
    if (root.findtext("{*}msgType") or "").strip() == "Cancel":
        return None
    info = root.find("{*}info")
    if info is None:
        return None
    t = lambda k: (info.findtext("{*}" + k) or "").strip()
    expires = when(t("expires"))
    if expires is not None and expires < time.time():
        return None
    polys = []
    for area in info.findall("{*}area"):
        for p in area.findall("{*}polygon"):
            try:
                ring = [[round(float(b), 5), round(float(a), 5)] for a, b in (xy.split(",") for xy in p.text.split())]
            except Exception:
                continue
            if len(ring) < 3 or not near_stops(ring):
                continue
            if ring[0] != ring[-1]:
                ring.append(ring[0])
            polys.append(ring)
    if not polys:
        return None
    # The description lists the kecamatan ("... especially in: BALARAJA, CIKUPA, ..."), but not which polygon is which (the order
    # differs), so the page names the routes under the area instead.
    return {"id": (root.findtext("{*}identifier") or "").strip(), "event": t("event"), "severity": t("severity"), "urgency": t("urgency"),
            "certainty": t("certainty"), "headline": t("headline"), "description": t("description"), "sender": t("senderName"),
            "web": t("web"), "effective": when(t("effective")), "expires": expires, "polys": polys}


def warnings():
    with wx_lock:
        now = time.time()
        if now - wx["at"] > WARN_TTL:
            wx["at"] = now
            try:
                rss = ET.fromstring(bmkg(NOWCAST))
                links = [(i.findtext("link") or "").strip() for i in rss.iter("item")]
                links = [l for l in links if CAP_LINK.match(l)]
                found = []
                for l in links:
                    c = wx["caps"].get(l)
                    if not c or now - c[0] > CAP_TTL:
                        try:
                            c = (now, read_cap(bmkg(l)))
                        except Exception as e:
                            print("bmkg warning:", l, e, flush=True)
                            c = c or (now, None)
                        wx["caps"][l] = c
                    if c[1]:
                        found.append(c[1])
                wx["caps"] = {l: c for l, c in wx["caps"].items() if l in links}
                wx["list"], wx["good"] = found, now
            except Exception as e:
                print("bmkg warnings:", e, flush=True)
            wx["ok"] = now - wx.get("good", 0) < 900                       # after a failed refresh, keep what we had for up to 15 min
        live_ = [w for w in wx["list"] if w["expires"] is None or w["expires"] > now]
        if DEMO_WARNING:
            live_ += [DEMO, DEMO2]
        return {"ok": wx["ok"] or DEMO_WARNING, "at": wx.get("good", 0), "warnings": live_}


# --demo-warning: a made-up Moderate warning over Tanah Abang and Setiabudi (routes 1, 6A, 6B, 9, 10H, 13E… pass through it), named "Example"
# everywhere it shows, lasting 3 hours from when the server starts. BMKG's real warnings show next to it as usual.
_t0 = time.time()
DEMO = {"id": f"example-{int(_t0)}", "event": "Example thunderstorm", "severity": "Moderate", "urgency": "Immediate", "certainty": "Observed",
        "headline": "Example warning made up by live_server.py --demo-warning, not from BMKG", "description": "", "sender": "example", "web": "",
        "effective": _t0 - 900, "expires": _t0 + 3 * 3600,
        "polys": [[[106.795, -6.178], [106.808, -6.172], [106.822, -6.176], [106.830, -6.186], [106.828, -6.197], [106.836, -6.205], [106.842, -6.214],
                   [106.840, -6.226], [106.832, -6.236], [106.818, -6.240], [106.806, -6.233], [106.801, -6.221], [106.794, -6.210], [106.789, -6.196],
                   [106.795, -6.178]]]}
# A second, made-up Severe one to the east (Senen, Johar Baru, Cempaka Putih), to see two warnings and their colours
DEMO2 = dict(DEMO, id=f"example-{int(_t0)}-2", severity="Severe", expires=_t0 + 2 * 3600,
             polys=[[[106.838, -6.166], [106.852, -6.160], [106.868, -6.163], [106.880, -6.172], [106.884, -6.186], [106.878, -6.200],
                     [106.864, -6.208], [106.849, -6.205], [106.840, -6.195], [106.836, -6.180], [106.838, -6.166]]])


FC_CACHE = Path(__file__).parent / "weather_raw" / "forecasts.json"
FC_GAP, FC_CHECK, STEPS = 2.0, 1800, 4     # seconds between forecast requests; between looks for a new BMKG run; time steps sent to the page
fc_lock = threading.Lock()
fc = {"made": None, "data": {}, "desc": {}, "body": None, "body_at": 0.0}     # data: adm4 -> {"made", "slots": [[local time, temp, code, rain mm]]}


def fetch_forecast(code):
    try:
        cuaca = json.loads(bmkg(FORECAST + code))["data"][0]["cuaca"]
    except Exception as e:
        if "404" not in str(e):
            raise
        cuaca = []                                                     # BMKG has no forecast for this code: don't ask again until the next run
    slots = [[s["local_datetime"][:16], s.get("t"), s.get("weather"), s.get("tp")] for day in cuaca for s in day]
    made = next((s.get("analysis_date") for day in cuaca for s in day), fc["made"])
    with fc_lock:
        for day in cuaca:
            for s in day:
                if s.get("weather") is not None and s.get("weather_desc_en"):
                    fc["desc"][s["weather"]] = s["weather_desc_en"]
        fc["data"][code] = {"made": made, "slots": slots}
    return made


def save_forecasts():
    with fc_lock:
        body = json.dumps({"made": fc["made"], "desc": fc["desc"], "data": fc["data"]}, separators=(",", ":"))
    try:
        FC_CACHE.parent.mkdir(exist_ok=True)
        tmp = FC_CACHE.with_suffix(".tmp")
        tmp.write_text(body)
        tmp.replace(FC_CACHE)
    except Exception as e:
        print("bmkg forecast: could not save", e, flush=True)


def forecast_worker():
    try:
        places = [p[0] for p in json.loads((WEB / "weather.json").read_text()).get("places", [])]
    except Exception as e:
        print("bmkg forecast: no web/weather.json, so no forecasts (run build_weather.py):", e, flush=True)
        return
    firsts = {}
    for c in places:
        firsts.setdefault(c[:8], c)
    order = list(firsts.values()) + [c for c in places if c not in set(firsts.values())]   # one per kecamatan first: every chip has something soon
    try:
        saved = json.loads(FC_CACHE.read_text())
        known = set(places)
        with fc_lock:
            fc["data"] = {k: v for k, v in saved.get("data", {}).items() if k in known}
            fc["desc"] = {int(k): v for k, v in saved.get("desc", {}).items()}
            fc["made"] = saved.get("made")
    except Exception:
        pass
    while True:
        try:
            made = fetch_forecast(order[0])                            # which BMKG run is the latest
            fc["made"] = made
            stale = [c for c in order[1:] if fc["data"].get(c, {}).get("made") != made]
            if stale:
                print(f"bmkg forecast: run {made}, fetching {len(stale)} places (~{round(len(stale) * FC_GAP / 60)} min)", flush=True)
            for i, c in enumerate(stale):
                time.sleep(FC_GAP)
                try:
                    fetch_forecast(c)
                except Exception as e:
                    print("bmkg forecast:", c, e, flush=True)
                if i % 50 == 49:
                    save_forecasts()
            save_forecasts()
        except Exception as e:
            print("bmkg forecast check:", e, flush=True)
        time.sleep(FC_CHECK)


def forecasts():
    """Every place's forecast at the next few time steps: "now" (the step nearest the current time) and the three after it.
    BMKG's steps are an hour apart in some regions (Kota Tangerang reports 17:00 when Jakarta reports 16:00), so each place
    gets its own step nearest to Jakarta's."""
    now = time.time()
    with fc_lock:
        if fc["body"] and now - fc["body_at"] < 60:
            return fc["body"]
        data, desc, made = dict(fc["data"]), dict(fc["desc"]), fc["made"]
    ts = lambda s: datetime.fromisoformat(s + ":00+07:00").timestamp()
    ref = next((v["slots"] for k, v in sorted(data.items()) if k.startswith("31.") and v["slots"]), None)
    if not ref:
        return {"ok": False, "error": "no forecasts yet"}
    times = [ts(s[0]) for s in ref]
    i0 = min(range(len(times)), key=lambda i: abs(times[i] - now))
    steps = times[i0:i0 + STEPS]
    out = {}
    for k, v in data.items():
        st = [(ts(s[0]), s) for s in v["slots"]]
        row = []
        for t in steps:
            q = min(st, key=lambda q: abs(q[0] - t), default=None)
            row.append(q[1][1:] if q and abs(q[0] - t) <= 5400 else None)
        if any(row):
            out[k] = row
    body = {"ok": True, "made": made, "steps": [int(t) for t in steps], "desc": desc, "data": out}
    with fc_lock:
        fc["body"], fc["body_at"] = body, now
    return body


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        if not self.path.startswith("/api/"):
            super().log_message(fmt, *args)

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == "/api/live":
            # ?since=<epoch seconds> returns only buses updated after that moment (everything if omitted).
            # &bus=<id> also returns that bus's full list of upcoming stops as "full".
            # &view=<lat>,<lon>,<km from the centre to a corner> tells the REST poller where the page is looking.
            since, bus_id, view = 0.0, "", None
            for kv in query.split("&"):
                if kv.startswith("since="):
                    try:
                        since = float(kv[6:])
                    except ValueError:
                        pass
                elif kv.startswith("bus="):
                    bus_id = unquote(kv[4:])
                elif kv.startswith("view="):
                    try:
                        view = tuple(float(x) for x in unquote(kv[5:]).split(","))[:3]
                        view = view if len(view) == 3 and all(math.isfinite(x) for x in view) and view[2] > 0 else None
                    except ValueError:
                        view = None
            now = time.time()
            want["asked"], want["bus"], want["view"] = now, bus_id, view
            with lock:
                out = [b for b in buses.values() if b.get("seen", b["recv"]) > since]
                body = {"ts": now, "connected": stats["mqtt"] or now - stats["rest_at"] < 60, "msgs": stats["msgs"],
                        "last_msg_age": round(now - stats["last_msg"], 1) if stats["last_msg"] else None,
                        "total": len(buses), "buses": out, "names": dict(renamed), "filling": sweep["first"]}
                if bus_id in buses:
                    body["full"] = {"id": bus_id, "recv": buses[bus_id]["recv"], "ups": full.get(bus_id, [])}
            data = json.dumps(body, separators=(",", ":")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/api/cctv-token":
            # Does this Molecool camera have a token right now? If so the page plays it through /api/cctv-stream (below),
            # which is same-origin, so the browser's CORS rules don't block the video (Molecool's mpegts has no CORS headers).
            cam = ""
            for kv in query.split("&"):
                if kv.startswith("cam="):
                    cam = unquote(kv[4:])
            if cam and mol_stream_url(cam):
                # still: the camera's current picture, shown before the video is asked for. Through this server too: loaded straight
                # from Molecool in the browser it was sometimes refused (403) when the same token worked from here.
                self.send_json({"url": "/api/cctv-stream?cam=" + quote(cam, safe=""), "still": "/api/cctv-still?cam=" + quote(cam, safe="")})
            else:
                self.send_error(404)
            return
        if path == "/api/cctv-still":
            cam = ""
            for kv in query.split("&"):
                if kv.startswith("cam="):
                    cam = unquote(kv[4:])
            url = mol_stream_url(cam) if cam else None
            if not url:
                self.send_error(404)
                return
            try:
                with urlopen(Request(url.replace("/mpegts?", "/preview.jpg?"), headers={"User-Agent": MOL_UA}), timeout=15) as r:
                    data = r.read()
            except Exception:
                self.send_error(404 if not url else 502)
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/api/cctv-stream":
            cam = ""
            for kv in query.split("&"):
                if kv.startswith("cam="):
                    cam = unquote(kv[4:])
            url = mol_stream_url(cam) if cam else None
            if not url:
                self.send_error(404)
                return
            self.stream_molecool(url)
            return
        if path == "/api/weather/warnings":
            self.send_json(warnings())
            return
        if path == "/api/weather/forecasts":
            self.send_json(forecasts())
            return
        if path.startswith("/route-images/"):
            self.send_route_image(unquote(path[len("/route-images/"):]))
            return
        super().do_GET()

    def stream_molecool(self, url):
        # Pass Molecool's live MPEG-TS straight through to the browser (byte for byte, no re-chunking), so the page can
        # play it same-origin at Molecool's own ~1-2 s latency. The page plays one camera at a time; the connection ends
        # when it switches away (the browser closes it, which shows up here as a write error).
        try:
            up = urlopen(Request(url, headers={"User-Agent": MOL_UA}), timeout=15)
        except Exception:
            self.send_error(502)
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "video/mp2t")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            while True:
                chunk = up.read1(65536)                    # whatever has arrived, not a full 64 KB
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()                         # stream it out now, don't sit in the buffer
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            up.close()

    def send_json(self, body):
        data = json.dumps(body, separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_route_image(self, name):
        # Only a plain image file name directly inside route_images/ (no sub-folders, no "..", no other file types)
        f = IMG_DIR / name
        if not name or name != Path(name).name or "\\" in name or f.suffix.lower() not in IMG_TYPES or not f.is_file():
            self.send_error(404)
            return
        data = f.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", IMG_TYPES[f.suffix.lower()])
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400")      # the images rarely change
        self.end_headers()
        self.wfile.write(data)

    def end_headers(self):
        if not self.path.startswith(("/api/", "/route-images/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class Server(ThreadingHTTPServer):
    # The page asks for ~30 files at once on load (modules, data, bus pictures). Python's default queue of 5 waiting connections
    # made macOS reset the rest now and then, and the page came up empty ("route data could not be loaded").
    request_queue_size = 128
    daemon_threads = True

    def handle_error(self, request, client_address):
        # The browser hanging up mid-answer (a still picture or a stream it no longer wants) is normal, not worth a traceback
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            return
        super().handle_error(request, client_address)


if __name__ == "__main__":
    start_mqtt()
    threading.Thread(target=rest_worker, daemon=True).start()
    threading.Thread(target=forecast_worker, daemon=True).start()
    threading.Thread(target=mol_worker, daemon=True).start()
    srv = Server(("127.0.0.1", PORT), partial(Handler, directory=str(WEB)))
    print(f"serving {WEB} on http://127.0.0.1:{PORT}  (live feed at /api/live)" + ("  [example weather warning on]" if DEMO_WARNING else ""), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
