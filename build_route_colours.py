"""Route colours as Transjakarta shows them on transjakarta.co.id/rute -> route_colours.json.

Usage: uv run build_route_colours.py     then  uv run build_web_data.py  to use them

The GTFS colours are partly wrong (corridor 7 brown instead of pink, Mikrotrans dark blue instead of cyan), so the map uses
the colour of each route's number badge on Transjakarta's own route page instead. That page loads each group of routes
(BRT, Mikrotrans, Royaltrans, ...) with one POST to /antarmuka, like a browser does: 1 page + 9 small requests, 1 s apart.
robots.txt there only disallows /aset/ and /berkas/.
"""
import json
import re
import time
from datetime import date
from http.cookiejar import CookieJar
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, Request, build_opener

PAGE = "https://transjakarta.co.id/rute"
PART = "https://transjakarta.co.id/antarmuka"
OUT = Path("route_colours.json")
UA = {"User-Agent": "Mozilla/5.0 (tj-live-map, personal, non-commercial)"}

web = build_opener(HTTPCookieProcessor(CookieJar()))                   # the page hands out a session cookie the parts need
get = lambda req: web.open(req, timeout=60).read().decode("utf-8", "replace")

page = get(Request(PAGE, headers=UA))
groups = dict.fromkeys(re.findall(r'name="kunci-(\d+)"', page))      # group id, in page order
colours = {}                                                           # route code -> {"color", "group"}
for gid in groups:
    key = re.search(rf'name="kunci-{gid}"[^>]*value="([^"]*)"', page).group(1)
    html = get(Request(PART, data=urlencode({"html": "rute", "kategori": gid, "kunci": key}).encode(), headers=UA))
    group = (re.findall(r'data-fancybox="([^"]+)"', html) or ["?"])[0]
    # <div class="nomor" style="background : #D02027;">1</div>
    for colour, code in re.findall(r'class="nomor"\s+style="background\s*:\s*(#[0-9A-Fa-f]{6});?\s*">([^<]+)</div>', html):
        code = code.strip()
        if code in colours and colours[code]["color"] != colour.upper():
            print(f"  {code}: {colours[code]['color']} in {colours[code]['group']}, {colour.upper()} in {group} (keeping the first)")
        colours.setdefault(code, {"color": colour.upper(), "group": group})
    time.sleep(1)

OUT.write_text(json.dumps({"source": PAGE, "fetched": date.today().isoformat(), "routes": colours},
                          ensure_ascii=False, indent=1), encoding="utf-8")
print(f"{len(colours)} route colours from {len(groups)} groups -> {OUT}")
