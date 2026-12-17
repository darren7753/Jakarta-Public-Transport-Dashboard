"""Turn the GTFS CSVs into one compact web/data.json for the map app.

Usage: uv run build_web_data.py
"""
import csv
import json
import math
from collections import defaultdict
from pathlib import Path

SRC = Path("gtfs_raw/extracted")
OUT = Path("web/data.json")


def rows(name):
    with open(SRC / name, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


routes = rows("routes.txt")
trips = rows("trips.txt")
stops = {s["stop_id"]: s for s in rows("stops.txt")}
calendar = {c["service_id"]: c for c in rows("calendar.txt")}

# stop_times grouped by trip, ordered
st_by_trip = defaultdict(list)
for r in rows("stop_times.txt"):
    st_by_trip[r["trip_id"]].append(r)
for v in st_by_trip.values():
    v.sort(key=lambda r: int(r["stop_sequence"]))

freq_by_trip = defaultdict(list)
for r in rows("frequencies.txt"):
    freq_by_trip[r["trip_id"]].append([r["start_time"][:5], r["end_time"][:5], int(r["headway_secs"]) // 60])

# shapes, thinned: drop points closer than ~12 m to the previous kept one
shape_pts = defaultdict(list)
for r in rows("shapes.txt"):
    shape_pts[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))


def thin(pts, min_m=12):
    pts.sort()
    out = []
    for _, lat, lon in pts:
        if out:
            dy = (lat - out[-1][0]) * 111_000
            dx = (lon - out[-1][1]) * 111_000 * math.cos(math.radians(lat))
            if dx * dx + dy * dy < min_m * min_m:
                continue
        out.append((lat, lon))
    return [[round(a, 5), round(b, 5)] for a, b in out]


DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
LABEL = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
services = {
    sid: " ".join(l for d, l in zip(DAYS, LABEL) if c[d] == "1") for sid, c in calendar.items()
}

trips_by_route = defaultdict(list)
used_shapes, used_stops = set(), set()
for t in trips:
    sts = st_by_trip.get(t["trip_id"], [])
    sids = [s["stop_id"] for s in sts if s["stop_id"] in stops]
    used_stops.update(sids)
    if t["shape_id"] in shape_pts:
        used_shapes.add(t["shape_id"])
    trips_by_route[t["route_id"]].append({
        "id": t["trip_id"],
        "head": t["trip_headsign"],
        "dir": t["direction_id"],
        "svc": t["service_id"],
        "shape": t["shape_id"],
        "stops": sids,
        "first": sts[0]["departure_time"][:5] if sts else "",
        "last": sts[-1]["arrival_time"][:5] if sts else "",
        "freq": freq_by_trip.get(t["trip_id"], []),
    })

# ---- route colours: as Transjakarta shows them on transjakarta.co.id/rute (build_route_colours.py), else the GTFS's ----
# The GTFS has corridor 7 brown (pink everywhere else) and Mikrotrans dark blue (cyan on the site and at the stops).
import re

SITE = Path("route_colours.json")
site_colour = {}
if SITE.exists():
    site_colour = {re.sub(r"[^A-Z0-9]", "", k.upper()): v["color"] for k, v in json.loads(SITE.read_text(encoding="utf-8"))["routes"].items()}


def luminance(h):
    c = [int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    c = [v / 12.92 if v <= .03928 else ((v + .055) / 1.055) ** 2.4 for v in c]
    return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]


def colours(r):
    """(fill, text): the site's colour with white or near-black text (whichever reads better), else the GTFS's pair."""
    fill = site_colour.get(re.sub(r"[^A-Z0-9]", "", r["route_id"].upper()))
    if not fill:
        return "#" + (r["route_color"] or "888888"), "#" + (r["route_text_color"] or "000000")
    lum = luminance(fill)
    return fill, "#FFFFFF" if 1.05 / (lum + .05) >= (lum + .05) / (luminance("#1D1D1F") + .05) else "#1D1D1F"


out = {
    "services": services,
    "routes": [
        {
            "id": r["route_id"], "short": r["route_short_name"], "long": r["route_long_name"],
            "type": r["route_desc"] or "Other", "color": colours(r)[0], "text": colours(r)[1],
            "trips": trips_by_route.get(r["route_id"], []),
        }
        for r in routes
    ],
    "stops": {
        sid: [stops[sid]["stop_name"], round(float(stops[sid]["stop_lat"]), 5), round(float(stops[sid]["stop_lon"]), 5)]
        for sid in used_stops
    },
    "shapes": {sid: thin(shape_pts[sid]) for sid in used_shapes},
}

OUT.parent.mkdir(exist_ok=True)
OUT.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
print(f"routes={len(out['routes'])} trips={len(trips)} stops={len(out['stops'])} shapes={len(out['shapes'])} "
      f"-> {OUT} ({OUT.stat().st_size/1e6:.2f} MB)")

# ---- route map images: route_images/manifest.csv -> web/route_images.json  { route_id: [ {file, label}, ... ] } ----

IMG_DIR = Path("route_images")
if (IMG_DIR / "manifest.csv").exists():
    norm = lambda c: re.sub(r"[^A-Z0-9]", "", c.upper())      # the manifest says JAK01, the GTFS feed says JAK.01
    gtfs_ids = {norm(r["id"]): r["id"] for r in out["routes"]}
    images, unmatched = {}, []
    with open(IMG_DIR / "manifest.csv", encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            if row["status"] != "ok" or not (IMG_DIR / row["file"]).exists():
                continue
            rid = gtfs_ids.get(norm(row["route_code"]))
            if rid is None:
                unmatched.append(row["route_code"])
                continue
            images.setdefault(rid, []).append({"file": row["file"], "label": row["group"]})
    for lst in images.values():                                # same label twice on one route: number them
        if len({i["label"] for i in lst}) < len(lst):
            for n, i in enumerate(lst, 1):
                i["label"] = f"{i['label']} {n}"
    Path("web/route_images.json").write_text(json.dumps(images, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    no_image = [r["id"] for r in out["routes"] if r["id"] not in images]
    print(f"route images: {len(images)} routes have an image ({sum(len(v) for v in images.values())} files) -> web/route_images.json"
          f" | images matching no route: {unmatched} | routes with no image: {no_image}")
