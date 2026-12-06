"""Builds web/weather.json: every kelurahan/desa the weather chips can show, with its kecamatan and city.

BMKG's open forecast (https://data.bmkg.go.id/prakiraan-cuaca/) is asked per kelurahan/desa by its Kepmendagri code
(e.g. 31.71.01.1001); the page groups them into kecamatan and cities itself. Kept: every kecamatan whose first kelurahan
is within 3 km of one of our stops, with all its kelurahan (so a kecamatan's or city's chip covers all of it).
The codes come from github.com/cahyadsn/wilayah (MIT, Kepmendagri 2025), saved to weather_raw/wilayah.sql.
Where each place is comes from BMKG's own answer (its "lokasi"), saved in weather_raw/places.json so a rebuild only
asks about new codes. BMKG allows 60 requests a minute per IP; this asks about one a second.
Don't run it while live_server.py is fetching forecasts (just after it starts): together they would go over that limit.

Usage: uv run build_weather.py            (first run: ~800 requests, about 14 minutes)
       uv run build_weather.py --offline  (rebuild from the saved copies only)
"""
import json
import math
import re
import sys
import time
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).parent
RAW = ROOT / "weather_raw"
CODES_URL = "https://raw.githubusercontent.com/cahyadsn/wilayah/master/db/wilayah.sql"
BMKG = "https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4="
UA = {"User-Agent": "tj-live-map/1.0 (personal, non-commercial)"}
# The cities and regencies our routes run through: DKI Jakarta (not Kepulauan Seribu), and around it in Banten and Jawa Barat
REGIONS = ["31.71", "31.72", "31.73", "31.74", "31.75",
           "36.71", "36.74", "36.03",                     # Kota Tangerang, Kota Tangerang Selatan, Kab. Tangerang
           "32.75", "32.76", "32.71", "32.16", "32.01"]   # Kota Bekasi, Kota Depok, Kota Bogor, Kab. Bekasi, Kab. Bogor
NEAR_M = 3000                                             # keep a place only within this distance of one of our stops
OFFLINE = "--offline" in sys.argv


def get(url):
    with urlopen(Request(url, headers=UA), timeout=20) as r:
        return r.read()


def codes():
    f = RAW / "wilayah.sql"
    if not f.exists():
        if OFFLINE:
            sys.exit("weather_raw/wilayah.sql is missing; run without --offline once")
        RAW.mkdir(exist_ok=True)
        f.write_bytes(get(CODES_URL))
    rows = dict(re.findall(r"\('(\d\d\.\d\d(?:\.\d\d(?:\.\d{4})?)?)','([^']*)'\)", f.read_text(encoding="utf-8")))
    firsts = {}                                           # kecamatan code -> its first kelurahan/desa code
    for k in sorted(rows):
        if len(k) == 13 and k[:5] in REGIONS:
            firsts.setdefault(k[:8], k)
    return rows, firsts


def locate(cache, todo):
    for i, code in enumerate([] if OFFLINE else todo):
        for attempt in range(3):
            try:
                loc = json.loads(get(BMKG + code))["lokasi"]
                cache[code] = [round(float(loc["lat"]), 5), round(float(loc["lon"]), 5), loc.get("kotkab", "")]
                break
            except Exception as e:                        # 404 = BMKG has no forecast for that code; anything else: try again
                if "404" in str(e):
                    cache[code] = None
                    break
                time.sleep(3)
        if i % 20 == 19:
            cache_f.write_text(json.dumps(cache, indent=0))
            print(f"  {i + 1}/{len(todo)}", flush=True)
        time.sleep(1.05)
    RAW.mkdir(exist_ok=True)
    cache_f.write_text(json.dumps(cache, indent=0))


cache_f = RAW / "places.json"


def main():
    rows, firsts = codes()
    cache = json.loads(cache_f.read_text()) if cache_f.exists() else {}
    todo = [c for c in firsts.values() if c not in cache]
    print(f"{len(firsts)} kecamatan in {len(REGIONS)} cities/regencies; asking BMKG about {0 if OFFLINE else len(todo)} new places", flush=True)
    locate(cache, todo)

    stops = [(s[1], s[2]) for s in json.loads((ROOT / "web" / "data.json").read_text())["stops"].values()]
    def near(lat, lon):
        k = math.cos(math.radians(lat)) * 111320
        return any(math.hypot((lon - x) * k, (lat - y) * 110540) < NEAR_M for y, x in stops)

    kept = [kec for kec, code in sorted(firsts.items()) if cache.get(code) and near(*cache[code][:2])]
    kels = [k for k in sorted(rows) if len(k) == 13 and k[:8] in kept]
    todo = [k for k in kels if k not in cache]
    print(f"{len(kept)} kecamatan within {NEAR_M} m of a stop, {len(kels)} kelurahan/desa in them; asking BMKG about {0 if OFFLINE else len(todo)} new ones", flush=True)
    locate(cache, todo)

    # City names from BMKG ("Kota Adm. Jakarta Pusat", "Kota Bekasi", "Bekasi" = the regency): Kota codes are 71 and up
    city = lambda code, s: re.sub(r"^(Kota Adm\. |Kota Administrasi |Kota )", "", s) if int(code[3:5]) >= 71 else "Kab. " + re.sub(r"^Kab(upaten|\.) ", "", s)
    cities, kecs, places, missing = {}, {}, [], 0
    for k in kels:
        c = cache.get(k)
        if not c:
            missing += 1
            continue
        cities.setdefault(k[:5], city(k, c[2]))
        kecs.setdefault(k[:8], rows.get(k[:8], k[:8]))
        places.append([k, rows.get(k, k), c[0], c[1]])
    out = {"source": "BMKG open forecast; codes from github.com/cahyadsn/wilayah (MIT)", "cities": cities, "kec": kecs, "places": places}
    (ROOT / "web" / "weather.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    print(f"web/weather.json: {len(places)} kelurahan/desa in {len(kecs)} kecamatan and {len(cities)} cities ({missing} without a BMKG forecast)")


if __name__ == "__main__":
    main()
