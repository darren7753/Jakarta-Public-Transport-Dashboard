"""Serves web/ and a live bus feed.

A background thread subscribes to the Transjakarta MQTT broker (read-only, wildcard) and keeps
the latest message per bus in memory. The page polls /api/live, which also carries the stop names the buses report
where they differ from the timetable (renamed stops), so the page can show the new names.
Weather from BMKG's open data: /api/weather/warnings (active warnings around Jakarta, with their areas, fetched when
asked) and /api/weather/forecasts (every kelurahan in web/weather.json at the next few time steps, fetched in the background).

Usage: uv run live_server.py [port]      (default 8765, bound to 127.0.0.1 only)
       uv run live_server.py --demo-warning   (adds an example weather warning over central Jakarta, to see how one looks)
"""
import json
import random
import re
import string
import sys
import threading
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote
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
stats ={"connected": False, "msgs": 0, "last_msg": 0.0, "since": time.time()}


def on_connect(c, ud, flags, rc, props=None):
    print("mqtt connect:", rc, flush=True)
    stats["connected"] = not rc.is_failure
    if not rc.is_failure:
        c.subscribe("/topic/#", qos=0)


def on_disconnect(c, ud, flags, rc, props=None):
    print("mqtt disconnect:", rc, "(auto-reconnecting)", flush=True)
    stats["connected"] = False


def on_message(c, ud, msg):
    try:
        p = json.loads(msg.payload)
        bid = p["bus_body_no"]
        lat, lon = float(p["latitude"]), float(p["longitude"])
    except Exception:
        return
    now = time.time()
    nxt = (p.get("next_stops") or "")
    name_of = lambda s: (s or "").split("-", 1)[-1]          # "H00082P-Jatinegara" -> "Jatinegara"
    allups = [[s.get("stop_id"), s.get("name"), s.get("eta")]  # every upcoming stop with its ETA in minutes, usually to the end of the trip
              for s in (p.get("stops") or []) if isinstance(s, dict)]
    ups = allups[:6]                                          # the first few go to every client; the rest only for the bus being looked at
    slim = {
        "cur": name_of(p.get("curr_stops")), "prev": name_of(p.get("prev_stops")), "ups": ups,
        "pax": p.get("passengers_status") or "",
        "id": bid, "route": p.get("route_code"), "trip": p.get("trip_id"), "type": p.get("type"),
        "head": p.get("trip_headsign"), "lat": round(lat, 6), "lon": round(lon, 6),
        "brg": p.get("bearing"), "eta": p.get("next_gate_eta"),
        "next": nxt.split("-", 1)[-1] if nxt else "", "dir": p.get("direction"),
        "gps": (p.get("timestamp") or 0) / 1000, "recv": now,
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
        buses[bid] = slim
        full[bid] = allups
        stats["msgs"] += 1
        stats["last_msg"] = now


def start_mqtt():
    cid = "mqttjs_" + "".join(random.choices(string.hexdigits.lower(), k=8))
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=cid, transport="websockets")
    c.ws_set_options(path="/mqtt")
    c.tls_set()
    c.on_connect, c.on_disconnect, c.on_message = on_connect, on_disconnect, on_message
    c.reconnect_delay_set(min_delay=2, max_delay=30)
    c.connect_async("mqtt.example", 8084, keepalive=30)
    c.loop_start()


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
            since, want = 0.0, ""
            for kv in query.split("&"):
                if kv.startswith("since="):
                    try:
                        since = float(kv[6:])
                    except ValueError:
                        pass
                elif kv.startswith("bus="):
                    want = unquote(kv[4:])
            now = time.time()
            with lock:
                out = [b for b in buses.values() if b["recv"] > since]
                body = {"ts": now, "connected": stats["connected"], "msgs": stats["msgs"],
                        "last_msg_age": round(now - stats["last_msg"], 1) if stats["last_msg"] else None,
                        "total": len(buses), "buses": out, "names": dict(renamed)}
                if want in buses:
                    body["full"] = {"id": want, "recv": buses[want]["recv"], "ups": full.get(want, [])}
            data = json.dumps(body, separators=(",", ":")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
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


if __name__ == "__main__":
    start_mqtt()
    threading.Thread(target=forecast_worker, daemon=True).start()
    srv = Server(("127.0.0.1", PORT), partial(Handler, directory=str(WEB)))
    print(f"serving {WEB} on http://127.0.0.1:{PORT}  (live feed at /api/live)" + ("  [example weather warning on]" if DEMO_WARNING else ""), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
