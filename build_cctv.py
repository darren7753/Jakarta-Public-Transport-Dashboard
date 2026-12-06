"""Traffic cameras on Transjakarta routes -> web/cctv.json for the map app.

Usage: uv run build_cctv.py            fetch the camera list again, then build
       uv run build_cctv.py --offline  build from the copy saved last time (cctv_raw/cameras.json)

The list comes from cctvnusantara.com, an aggregator of public cameras (Bali Tower / Molecool, Dishub, Bina Marga...).
Its API is unofficial: fetch it rarely (one request per build) and keep the raw copy.
A camera is kept when it is within MAX_M metres of a route's shape, plays as HLS video, looks at a road (not indoors), and stands on
the street the route itself drives along (matched against OpenStreetMap streets, cached in cctv_raw/roads.json).
Cameras a few metres apart (two or four views of one junction) become one spot.
"""
import json
import math
import re
import sys
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

URL = "https://cctvnusantara.com/api/cameras"
RAW = Path("cctv_raw/cameras.json")
DATA = Path("web/data.json")
OUT = Path("web/cctv.json")
# DKI's own public CCTV page (jakcctv.jakarta.go.id) embeds these streams openly, with no token. Its Flussonic origin
# serves low-latency HLS (~3-4 s behind) and a real preview.jpg, so our player can read them directly instead of via the
# cctvnusantara proxy. We match a cctvnusantara "jakcctv-..." id to the exact origin stream name by its 6-digit site code.
JAK_URL = "https://jakcctv.jakarta.go.id/publik/data"
JAK_RAW = Path("cctv_raw/jakcctv.json")
DKI_ORIGIN = "https://dki-jkt.balitower.co.id:7028"
MAX_M = 30                      # how close to a route a camera must be (the owner's choice, 2026-12-06)
SPOT_M = 25                     # cameras closer than this are views of one spot
INDOOR = {"pengadilan", "gedung"}                        # court rooms, building interiors
TOLL = {"tol", "jalan-tol"}
TOLL_ROUTES = {"Royaltrans", "Transjabodetabek"}         # the only services that drive on toll roads; elsewhere a toll camera
                                                         # near a route is usually on the elevated road above it

# metres around Jakarta, the same sums as web/road.js
X = lambda lon: (lon - 106.8) * 110600
Y = lambda lat: (lat + 6.2) * 110900

if "--offline" not in sys.argv:
    req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = json.load(r)
    RAW.parent.mkdir(exist_ok=True)
    body["fetchedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    RAW.write_text(json.dumps(body, ensure_ascii=False))
    # the city's public list, for the exact (openly playable) origin stream names
    pages, seen = [], set()
    for pg in range(1, 15):
        jr = urllib.request.Request(f"{JAK_URL}?q=&page={pg}", headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
        with urllib.request.urlopen(jr, timeout=60) as r:
            cards = json.load(r).get("cards", "")
        fresh = [n for n in re.findall(r'7028/([^/"]+)/embed', cards) if n not in seen]
        if not fresh:
            break
        seen.update(fresh); pages.append(cards)
    JAK_RAW.write_text(json.dumps({"cards": pages, "fetchedAt": body["fetchedAt"]}, ensure_ascii=False))
raw = json.loads(RAW.read_text())
cams = raw["cameras"]
D = json.loads(DATA.read_text())

# Exact origin stream names from the city's public page, keyed by (6-digit site code, camera number)
jak = json.loads(JAK_RAW.read_text()) if JAK_RAW.exists() else {"cards": []}
origin = {}
for block in jak.get("cards", []):
    for nm in re.findall(r'7028/([^/"]+)/embed', block):
        m = re.match(r"(\d+)_.*_CCTV-(\d+)$", nm) or re.match(r"(\d+)-.*-C(\d+)$", nm)
        if m:
            origin[(m.group(1), m.group(2).lstrip("0") or "0")] = nm


def direct_url(cam_id):
    """The open DKI origin for a cctvnusantara 'jakcctv-...' id, or None to keep using the proxy."""
    m = re.search(r"jakcctv-(\d+)-.*-cctv-(\d+)", cam_id)
    if not m:
        return None
    nm = origin.get((m.group(1), m.group(2).lstrip("0") or "0"))
    return f"{DKI_ORIGIN}/{nm}" if nm else None

# Every route's shapes, cut into segments and filed in a grid of CELL-metre squares
CELL = 100
grid = defaultdict(list)
for r in D["routes"]:
    for shape in {t["shape"] for t in r["trips"]}:
        pts = [(X(p[1]), Y(p[0])) for p in D["shapes"].get(shape, [])]
        for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
            for gx in range(int(min(x1, x2) // CELL) - 1, int(max(x1, x2) // CELL) + 2):
                for gy in range(int(min(y1, y2) // CELL) - 1, int(max(y1, y2) // CELL) + 2):
                    grid[gx, gy].append((x1, y1, x2, y2, r["id"]))
rtype = {r["id"]: r["type"] for r in D["routes"]}


def seg_dist(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / L))
    return math.hypot(px - x1 - t * dx, py - y1 - t * dy)


def routes_near(lat, lon):
    px, py = X(lon), Y(lat)
    return {rid for x1, y1, x2, y2, rid in grid.get((int(px // CELL), int(py // CELL)), ()) if seg_dist(px, py, x1, y1, x2, y2) <= MAX_M}


kept, why = [], Counter()
for c in cams:
    lat, lon = c.get("lat"), c.get("lng")
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        why["no position"] += 1; continue
    rs = routes_near(lat, lon)
    if not rs:
        continue
    if c.get("kategori") in INDOOR:
        why["indoor"] += 1; continue
    if c.get("tipe") != "hls":
        why["not HLS video"] += 1; continue
    if c.get("kategori") in TOLL or c.get("kota") == "tol":
        rs = {r for r in rs if rtype[r] in TOLL_ROUTES}
        if not rs:
            why["toll road above a street route"] += 1; continue
    kept.append({**c, "routes": rs, "x": X(lon), "y": Y(lat)})

# ---- Only cameras on the route's own road (owner, 2026-12-06) ----
# Distance alone can't tell: a camera on a side street can be 25 m from a route on a narrow road, while one on Thamrin or Gatot Subroto
# stands 20 m from the busway line because the road is that wide. So each camera is matched to the OpenStreetMap streets around it:
# it counts for a route only when the street it stands on (or one within ROAD_SLACK m of the nearest, for junction corners) is the street
# the route drives along there: same name (or the same unnamed way), running the same way. Streets are cached in cctv_raw/roads.json,
# so a build only asks OpenStreetMap about cameras it hasn't seen.
ROADS = Path("cctv_raw/roads.json")
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
HIGHWAYS = ("motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|"
            "unclassified|residential|living_street|service|busway|road")
ROAD_SLACK = 8                  # a road this much further than the nearest still counts as "the camera's road" (corner cameras)
ROAD_REACH = 40                 # streets further than this from a camera are ignored
SAME_WAY = 35                   # degrees: the route and the street run the same way
LANES_M = 30                    # busway / unnamed lanes this close to the route line, running its way, are part of its road


def fetch_roads(points):
    import time
    import urllib.parse
    have = json.loads(ROADS.read_text()) if ROADS.exists() else {"points": [], "ways": {}}
    done = {tuple(p) for p in have["points"]}
    todo = sorted(set(points) - done)
    if not todo:                                         # (also in --offline: only new camera positions are asked about)
        return have["ways"]
    for k in range(0, len(todo), 100):
        chunk = todo[k:k + 100]
        body = "[out:json][timeout:180];(" + "".join(f'way[highway~"^({HIGHWAYS})$"](around:{ROAD_REACH + 20},{a},{b});' for a, b in chunk) + ");out tags geom;"
        for attempt in range(6):
            try:
                req = urllib.request.Request(OVERPASS[attempt % len(OVERPASS)], data=urllib.parse.urlencode({"data": body}).encode(),
                                             headers={"User-Agent": "tj-map-build/1.0"})
                with urllib.request.urlopen(req, timeout=200) as r:
                    els = json.load(r)["elements"]
                break
            except Exception as e:
                print(f"  OpenStreetMap busy ({e}), retrying", flush=True)
                time.sleep(15 * (attempt + 1))
        else:
            sys.exit("OpenStreetMap streets could not be fetched; run again later (cameras fetched so far are saved)")
        for w in els:
            t = w.get("tags", {})
            if t.get("service") in ("parking_aisle", "driveway", "drive-through"):
                continue
            have["ways"][str(w["id"])] = {"n": t.get("name") or t.get("ref") or "", "g": [[round(p["lat"], 6), round(p["lon"], 6)] for p in w["geometry"]]}
        have["points"] += [list(p) for p in chunk]
        ROADS.write_text(json.dumps(have, ensure_ascii=False, separators=(",", ":")))
        print(f"  streets around {min(k + 100, len(todo))}/{len(todo)} new camera positions", flush=True)
    return have["ways"]


ways = fetch_roads({(round(c["lat"], 6), round(c["lng"], 6)) for c in kept})
RCELL = 50
roadgrid = defaultdict(list)
for wid, w in ways.items():
    key = w["n"].lower() or "#" + wid                    # an unnamed street only matches itself
    pts = [(X(lon), Y(lat)) for lat, lon in w["g"]]
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        for gx in range(int(min(x1, x2) // RCELL) - 1, int(max(x1, x2) // RCELL) + 2):
            for gy in range(int(min(y1, y2) // RCELL) - 1, int(max(y1, y2) // RCELL) + 2):
                roadgrid[gx, gy].append((x1, y1, x2, y2, key))


def angle_gap(a, b):
    d = abs(a - b) % 180
    return min(d, 180 - d)


def streets_at(px, py, reach):
    """[(distance, street key, direction in degrees)] for street segments within reach of a point."""
    out = []
    for gx in range(int((px - reach) // RCELL), int((px + reach) // RCELL) + 1):
        for gy in range(int((py - reach) // RCELL), int((py + reach) // RCELL) + 1):
            for x1, y1, x2, y2, key in roadgrid.get((gx, gy), ()):
                d = seg_dist(px, py, x1, y1, x2, y2)
                if d <= reach:
                    out.append((d, key, math.degrees(math.atan2(y2 - y1, x2 - x1))))
    return out


def route_at(px, py, rid):
    """The nearest point of a route's shapes to a point, and the route's direction there."""
    best = None
    for x1, y1, x2, y2, r in grid.get((int(px // CELL), int(py // CELL)), ()):
        if r != rid:
            continue
        dx, dy = x2 - x1, y2 - y1
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / L))
        d = math.hypot(px - x1 - t * dx, py - y1 - t * dy)
        if best is None or d < best[0]:
            best = (d, x1 + t * dx, y1 + t * dy, math.degrees(math.atan2(dy, dx)))
    return best


def on_route_road(c, rid):
    here = streets_at(c["x"], c["y"], ROAD_REACH)
    if not here:
        return True                                      # no street data around it: can't judge, keep
    near = min(d for d, _, _ in here)
    mine = {k for d, k, _ in here if d <= near + ROAD_SLACK}
    hit = route_at(c["x"], c["y"], rid)
    if not hit:
        return False
    _, rx, ry, rdir = hit
    along = [(d, k) for d, k, a in streets_at(rx, ry, LANES_M) if angle_gap(a, rdir) <= SAME_WAY]
    if not along:
        return True                                      # the route's road isn't in the street data: keep
    top = min(d for d, _ in along)
    # the route's road: the street(s) its line follows, plus the lanes beside it that OpenStreetMap draws as their own ways
    # (the busway lane "Transjakarta Busway Koridor …", unnamed slip lanes and carriageways), when they run the same way
    road = {k for d, k in along if d <= top + ROAD_SLACK or "busway" in k or k.startswith("#")}
    return bool(mine & road)


before = len(kept)
for c in kept:
    c["routes"] = {r for r in c["routes"] if on_route_road(c, r)}
kept = [c for c in kept if c["routes"]]
why["not on the route's own road"] = before - len(kept)

# Spots: join cameras that stand within SPOT_M of each other
parent = list(range(len(kept)))
def find(i):
    while parent[i] != i:
        parent[i] = parent[parent[i]]; i = parent[i]
    return i
for i, a in enumerate(kept):
    for j in range(i + 1, len(kept)):
        b = kept[j]
        if abs(a["x"] - b["x"]) < SPOT_M and math.hypot(a["x"] - b["x"], a["y"] - b["y"]) < SPOT_M:
            parent[find(i)] = find(j)
groups = defaultdict(list)
for i, c in enumerate(kept):
    groups[find(i)].append(c)

# "Bendungan Hilir 001" -> "Bendungan Hilir", "Jl. MH Thamrin (Depan Grand Indonesia) — Sudut 2" -> "Jl. MH Thamrin (Depan Grand Indonesia)"
base = lambda n: re.sub(r"\s+0*\d{1,3}$", "", re.sub(r"\s*[—–-]\s*Sudut\s*\d+$", "", n.strip())).strip()
spots = []
for g in groups.values():
    g.sort(key=lambda c: c["nama"])
    names = {base(c["nama"]) for c in g}
    spots.append({"g": g, "base": names.pop() if len(names) == 1 else None})
taken = Counter(s["base"] for s in spots)
out = []
for s in sorted(spots, key=lambda s: (s["base"] or s["g"][0]["nama"], s["g"][0]["nama"])):
    g = s["g"]
    name = s["base"] if s["base"] and taken[s["base"]] == 1 else re.sub(r"\s*[—–-]\s*Sudut\s*\d+$", "", g[0]["nama"])
    entry = {
        "n": name,
        "p": [round(sum(c["lat"] for c in g) / len(g), 6), round(sum(c["lng"] for c in g) / len(g), 6)],
        "v": [c["id"] for c in g],
        "r": sorted(set().union(*(c["routes"] for c in g)), key=lambda r: (len(r), r)),
        "src": Counter(c.get("sumber") or c.get("kotaNama") or "" for c in g).most_common(1)[0][0],
    }
    direct = [direct_url(c["id"]) for c in g]                 # open origin per view, aligned with "v"; None = play via the proxy
    if any(direct):
        entry["d"] = direct
    out.append(entry)

OUT.write_text(json.dumps({"fetched": raw.get("fetchedAt") or raw.get("generatedAt"), "source": "cctvnusantara.com", "max_m": MAX_M, "spots": out},
                          ensure_ascii=False, separators=(",", ":")))
covered = set().union(*(s["r"] for s in out))
print(f"{len(cams)} cameras in the list; {len(kept)} kept at {len(out)} spots (within {MAX_M} m of a route)")
print("left out:", dict(why))
print(f"{len(covered)} of {len(D['routes'])} routes have a camera; none on:", sorted(set(rtype) - covered))
direct_spots = sum(1 for s in out if s.get("d"))
direct_views = sum(1 for s in out for u in s.get("d") or [] if u)
print(f"{direct_views} views at {direct_spots} spots play directly from the open DKI origin ({DKI_ORIGIN})")
print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB)")
