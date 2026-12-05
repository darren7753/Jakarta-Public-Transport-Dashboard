"""Serves web/ and a live bus feed.

A background thread subscribes to the Transjakarta MQTT broker (read-only, wildcard) and keeps
the latest message per bus in memory. The page polls /api/live.

Usage: uv run live_server.py [port]      (default 8765, bound to 127.0.0.1 only)
"""
import json
import random
import string
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

import paho.mqtt.client as mqtt

WEB = Path(__file__).parent / "web"
IMG_DIR = Path(__file__).parent / "route_images"       # route map images, served at /route-images/<file>
IMG_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
buses = {}  # bus_body_no -> slim dict, the latest message per bus (in memory only; the page decides who is "live")
full = {}   # bus_body_no -> every upcoming stop [stop_id, name, eta], sent only for the bus being looked at
lock = threading.Lock()
stats = {"connected": False, "msgs": 0, "last_msg": 0.0, "since": time.time()}


def on_connect(c, ud, flags, rc, props=None):
    print("mqtt connect:", rc, flush=True)
    stats["connected"] = not rc.is_failure
    if not rc.is_failure:
        c.subscribe("/mobile_armada/#", qos=0)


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
    with lock:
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
    c.connect_async("mqtt.tj.co.id", 8084, keepalive=30)
    c.loop_start()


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
                        "total": len(buses), "buses": out}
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
        if path.startswith("/route-images/"):
            self.send_route_image(unquote(path[len("/route-images/"):]))
            return
        super().do_GET()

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


if __name__ == "__main__":
    start_mqtt()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), partial(Handler, directory=str(WEB)))
    print(f"serving {WEB} on http://127.0.0.1:{PORT}  (live feed at /api/live)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
