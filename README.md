<div align="center">

# Jakarta Public Transport Dashboard

**Every Transjakarta bus on one live map: about 3,000 buses at rush hour, moving on the real roads, in 2D and 3D.**

![Status](https://img.shields.io/badge/status-in%20development-orange)
![Python](https://img.shields.io/badge/Python-3.14-3776AB?logo=python&logoColor=white)
![MQTT](https://img.shields.io/badge/stream-MQTT-660066?logo=mqtt&logoColor=white)
![MapLibre](https://img.shields.io/badge/map-MapLibre%20GL-396CB2?logo=maplibre&logoColor=white)
![WebGL](https://img.shields.io/badge/render-WebGL%202-990000?logo=webgl&logoColor=white)
![No build step](https://img.shields.io/badge/front%20end-no%20build%20step-555)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

<img src="docs/media/glide.gif" alt="Live buses moving through central Jakarta on the 3D map" width="900">

</div>

> [!NOTE]
> **This project is still in development, so it keeps changing.** Right now it covers Transjakarta only. MRT, LRT and KRL are next (see [Roadmap](#roadmap)), and the screenshots here may already be a little behind the code.

## Why I built it

I ride Transjakarta almost every day, and I work in data. I wanted a personal project where I could build a real-time pipeline end to end, on data I actually care about: from a raw stream of messages to something you can look at and understand in one second.

Transjakarta already has an app, but I wanted to see the **whole network at once**: where every bus is right now, how they are spread along a route, when the next one reaches my stop, what the traffic looks like on the road ahead, and whether it is about to rain there.

So I built a dashboard that puts all of that on one map. The long-term goal is to add the rest of Jakarta's public transport (MRT, LRT and KRL) and to keep the history of the stream for analytics.

## What it does

<table>
  <tr>
    <td width="50%"><img src="docs/media/city.jpg" alt="Central Jakarta with thousands of live buses"></td>
    <td width="50%"><img src="docs/media/route.jpg" alt="Route 1 with the live route diagram"></td>
  </tr>
  <tr>
    <td><b>The whole network, live.</b> All 241 routes and every bus that is sending its position, drawn in its route's colour. Hover any bus, line or stop for details.</td>
    <td><b>Live route diagram.</b> Open a route and the right panel redraws the official route poster with every bus on it, the stop it just left, the next stop and arrival times such as "17:42 · 3 min".</td>
  </tr>
  <tr>
    <td><img src="docs/media/bus.jpg" alt="One bus selected, with its live camera card and arrival times"></td>
    <td><img src="docs/media/3d.jpg" alt="3D view at Bundaran HI with real building heights and 3D buses"></td>
  </tr>
  <tr>
    <td><b>One bus.</b> Its arrival time at every stop ahead, its vehicle type, and a live traffic camera on the road it is about to drive, which moves on to the next camera after the bus passes.</td>
    <td><b>3D view.</b> Real building heights and every bus as a 3D model in its real livery and length: articulated, maxi, single, Minitrans, Royaltrans, double-decker and Mikrotrans vans.</td>
  </tr>
  <tr>
    <td><img src="docs/media/dark.jpg" alt="The same map in dark mode"></td>
    <td><img src="docs/media/hero.jpg" alt="The network view with weather chips and a thunderstorm warning banner"></td>
  </tr>
  <tr>
    <td><b>Light and dark.</b> A calm, Apple-style map so the routes stand out, in both themes.</td>
    <td><b>Weather from BMKG.</b> Thunderstorm warnings drawn on the map by severity, the routes they cover, and forecast chips per city, kecamatan and kelurahan with a time bar (now, +3 h, +6 h, +9 h).</td>
  </tr>
</table>

### From the whole network down to one bus

The panel works in four levels: all services → one service → one route → one bus. Back, Esc or a click on empty map goes up one level.

<div align="center">
<img src="docs/media/drill.gif" alt="Clicking from the network view to route 1 and then to one bus" width="900">
</div>

### Follow a bus

**Follow** keeps the camera on one bus. In **Turn with bus** mode the map turns so the bus always heads up, like navigation in Google Maps. **Fixed map** keeps north up.

<div align="center">
<img src="docs/media/follow.gif" alt="Following a route 1 bus with the map turning with it" width="760">
</div>

### Live traffic cameras

<img align="right" src="docs/media/camera.jpg" alt="Camera panel for Jl. MH Thamrin, 5 seconds behind live" width="340">

About 740 traffic cameras at 401 spots sit right on the roads the routes use. A camera only counts for a route when it stands on that route's own street, checked against OpenStreetMap, not just near it.

The cameras that the Jakarta government (Pemprov DKI) publishes openly play straight from the city's own server, about **5 seconds behind real time**. Video only downloads while the card is on screen.

<br clear="right">

### Nine bus models, baked from 3D

<div align="center">
<img src="docs/media/fleet.gif" alt="The nine bus models turning round" width="900">
</div>

Each bus model is built in three.js, painted in its livery and "photographed" from 48 directions into a sprite sheet. The model is picked from the bus's hull number, not its route, because one route runs many kinds of bus. The map draws the pictures, or the real meshes up close in 3D, with my own WebGL shaders. No three.js runs in the browser.

## The pipeline

There are two kinds of data. **Streaming:** bus positions arrive every few seconds over MQTT. **Batch:** the schedule, cameras and weather places are built into static files by Python scripts. A small Python server joins the two, and the browser does the rest.

```mermaid
flowchart LR
    subgraph sources["Sources"]
        MQ["Transjakarta live feed<br/>MQTT over WebSocket<br/>~3,000 buses, every 2-5 s"]
        GT["Transjakarta GTFS<br/>routes, stops, trips, shapes"]
        CC["Camera lists<br/>cctvnusantara + Pemprov DKI"]
        OSM["OpenStreetMap<br/>street names (Overpass)"]
        BM["BMKG open data<br/>forecasts + warnings"]
        WL["Region codes<br/>kelurahan, kecamatan"]
    end

    subgraph batch["Batch build, Python"]
        B1["build_web_data.py"]
        B2["build_cctv.py"]
        B3["build_weather.py"]
    end

    subgraph files["Static files"]
        F1[("data.json<br/>241 routes · 694 trips")]
        F2[("cctv.json<br/>401 camera spots")]
        F3[("weather.json<br/>~600 places")]
    end

    subgraph server["live_server.py"]
        SUB["MQTT subscriber thread<br/>latest message per bus,<br/>in memory"]
        FW["Forecast worker thread<br/>BMKG, rate-limited"]
        API["HTTP API<br/>/api/live<br/>/api/weather/*"]
    end

    subgraph browser["Browser, plain ES modules"]
        APP["Map, panels, diagram<br/>MapLibre GL + WebGL 2"]
    end

    MQ --> SUB --> API
    BM --> FW --> API
    GT --> B1 --> F1
    CC --> B2
    OSM --> B2 --> F2
    WL --> B3
    BM --> B3 --> F3
    F1 --> APP
    F2 --> APP
    F3 --> APP
    API -- "poll every 1 s<br/>only what changed" --> APP
    CC -. "live video (HLS)" .-> APP

    classDef src fill:#f1f1f1,stroke:#777,color:#222
    classDef job fill:#fff4e0,stroke:#e08a00,color:#222
    classDef data fill:#e6f0ff,stroke:#0060af,color:#222
    classDef live fill:#e3f6e8,stroke:#2e9d4f,color:#222
    class MQ,GT,CC,OSM,BM,WL src
    class B1,B2,B3 job
    class F1,F2,F3 data
    class SUB,FW,API,APP live
```

### Streaming: from MQTT message to a moving bus

The live feed is an MQTT broker. One wildcard subscription gets every bus in the network, one JSON message per bus every 2 to 5 seconds. Each message has the bus number, route, trip, position, the next stops and an ETA in minutes for each.

```mermaid
sequenceDiagram
    participant TJ as MQTT broker
    participant S as live_server.py
    participant B as Browser
    participant G as GPU

    S->>TJ: connect, subscribe to every bus (wildcard)
    loop every 2-5 s per bus
        TJ-->>S: JSON: bus, route, trip, lat/lon, next stops + ETAs
        S->>S: keep only the latest message per bus (in memory)
    end
    loop every 1 s (every 10 s while the tab is hidden)
        B->>S: GET /api/live?since=last poll
        S-->>B: only the buses that changed since then
        B->>B: place each bus on its trip's road
    end
    loop 4 times a second
        B->>G: upload the next 0.3 s of movement for every bus
    end
    loop every frame (60 fps)
        G->>G: shaders blend positions and draw ~3,000 buses
    end
```

A few things I learned while building it:

- **Incremental polling.** `/api/live?since=<time>` returns only the buses that reported since the last poll, so each answer stays small even with 3,000 buses.
- **The GPS heading can't be trusted.** 18% of buses reported a heading more than 20° off their road, some pointing backwards. So every bus is snapped onto its trip's GTFS shape, glides *along the road* between reports, and points from the road under its back to the road under its front. Drawn direction now matches real movement within 5° for 95% of samples.
- **Messy shapes.** Some GTFS shapes fold back over themselves, and some buses drive their listed trip the other way round. Both are detected and handled.
- **The GTFS lags behind renamed stops.** In December 2026 the buses already called Grogol "Grogol Grab", while the official GTFS still said "Grogol". The server compares the stop names in every bus message with the schedule's (matched by stop id), and `/api/live` carries the ones that differ, so the page shows the new name everywhere. New stops and route changes still need a new GTFS file.
- **Live means live.** The feed has no "in service" flag, so a bus that has been quiet for over 2 minutes is hidden rather than shown at a stale position.
- **Smooth at scale.** JavaScript computes all positions in about 1 ms, four times a second. The shaders only interpolate. That keeps a steady 60 fps on an M2 MacBook with ~3,900 buses, and buses stay on the lines while you zoom (checked to within 0.01 px of the map's own projection).

### Batch: schedule, cameras and weather places

| Script | Input | What it does | Output |
|---|---|---|---|
| `build_web_data.py` | Transjakarta GTFS | Joins routes, trips, stops, shapes and frequencies; thins shapes to ~12 m spacing | `web/data.json` |
| `build_cctv.py` | Camera lists, OpenStreetMap | Keeps outdoor cameras within 30 m of a route **and** on the route's own street, groups views into spots, attaches the city's direct streams | `web/cctv.json` |
| `build_weather.py` | Region codes, BMKG | Finds every kelurahan in a kecamatan near a stop, in Jakarta and the 8 cities around it, with BMKG's position for each | `web/weather.json` |

The GTFS feed is **headway-based**: every trip is "every 8 minutes, 05:00 to 22:00", not a timetable. So the live arrival times come from the feed's own ETAs, and the diagram is rebuilt from the trips themselves: every trip is cut into one-way legs, and each direction draws the leg that covers the most service.

### Weather: respecting the source's limits

```mermaid
flowchart LR
    BM["BMKG open data<br/>60 requests/min per IP"]
    subgraph server["live_server.py"]
        W1["Warnings<br/>RSS + CAP polygons<br/>cached 60 s"]
        W2["Forecast worker<br/>checks every 30 min,<br/>1 place every 2 s,<br/>max 45 requests/min"]
        C[("Forecast cache<br/>on disk")]
    end
    APP["Map<br/>warning areas + banner,<br/>forecast chips + time bar"]
    BM --> W1 --> APP
    BM --> W2 --> C --> APP

    classDef ext fill:#f1f1f1,stroke:#777,color:#222
    classDef job fill:#fff4e0,stroke:#e08a00,color:#222
    classDef app fill:#e3f6e8,stroke:#2e9d4f,color:#222
    class BM ext
    class W1,W2,C job
    class APP app
```

BMKG's forecast updates twice a day, so the worker only fetches a place again after BMKG has published a newer run. Warnings are drawn as areas coloured by severity, and the page names the **routes** inside a warning instead of place names, because the area list in BMKG's warning files doesn't follow the same order as their polygons.

## By the numbers

| | |
|---|---|
| Live buses at rush hour | ~3,000 |
| Routes · trips · stops | 241 · 694 · 7,875 |
| Bus models | 9, chosen per hull number |
| Traffic cameras on routes | ~740 at 401 spots |
| Weather places | ~600 kelurahan in Jakarta and the 8 cities around it |
| Frame rate | steady 60 fps with ~3,900 buses |
| Front-end build step | none: plain ES modules |
| Python dependencies | 1 (`paho-mqtt`) |

## Run it yourself

You need [uv](https://docs.astral.sh/uv/) and a modern browser with WebGL 2.

```bash
git clone https://github.com/darren7753/Jakarta-Public-Transport-Dashboard.git
cd Jakarta-Public-Transport-Dashboard
uv sync
uv run live_server.py          # then open http://127.0.0.1:8765/index.html
```

Buses appear within a few seconds, and the weather forecast fills in over the first few minutes. `uv run live_server.py --demo-warning` adds two example thunderstorm warnings, so you can see how a warning looks on a clear day.

To rebuild the generated files:

```bash
uv run build_web_data.py       # after putting a fresh GTFS feed in gtfs_raw/extracted/
uv run build_cctv.py           # refresh the camera list
uv run build_weather.py        # refresh the weather places (rarely needed)
```

The official route-map pictures are not in this repository, so the **Original** tab of the route panel stays off. The live diagram works without them.

## Project layout

```text
live_server.py        MQTT subscriber, BMKG worker and HTTP API (Python standard library + paho-mqtt)
build_web_data.py     GTFS → web/data.json
build_cctv.py         camera lists + OpenStreetMap → web/cctv.json
build_weather.py      region codes + BMKG → web/weather.json
bus_models/           three.js bus models and the script that bakes them into sprite sheets
web/
  index.html          page structure
  styles.css          all styles, light and dark tokens
  app.js              state, panels, search, follow, polling
  map.js              MapLibre map, own basemap style, routes, stops, camera
  buses.js            WebGL shaders that draw and move the buses
  road.js             snapping buses onto their trip's road
  line.js             the live route diagram
  cctv.js             camera spots along the road, the video player
  weather.js          warnings, forecast chips, time bar
  vehicles.js         hull number → bus model
  buses/              baked bus pictures and meshes
  vendor/             MapLibre GL JS and hls.js, served locally
```

## Roadmap

- [x] Live Transjakarta buses on a WebGL map, in 2D and 3D
- [x] Live route diagrams with arrival times
- [x] Follow a bus, in two camera modes
- [x] Live traffic cameras along the route
- [x] BMKG weather warnings and forecasts
- [ ] **MRT Jakarta**, **LRT Jakarta**, **LRT Jabodebek** and **KRL Commuter Line** on the same map
- [ ] Store the stream (raw MQTT JSON → Parquet / DuckDB or Postgres) instead of keeping it only in memory
- [ ] Model it with dbt: GTFS as dimensions, bus positions as a fact table
- [ ] Metrics: buses per route over time, real headways vs the schedule, report gaps, ETA accuracy
- [ ] Automate the GTFS download and rebuild
- [ ] Host it online

## Data sources

| Data | Source | Type |
|---|---|---|
| Live bus positions | Transjakarta live feed | Unofficial |
| Routes, stops, schedule | [Transjakarta GTFS](https://gtfs.transjakarta.co.id) | Official |
| Bus types per hull number | [Wikipedia: Armada Transjakarta](https://id.wikipedia.org/wiki/Armada_Transjakarta) | Open |
| Traffic cameras, DKI | [Pemprov DKI Jakarta](https://jakcctv.jakarta.go.id/publik) | Official |
| Traffic cameras, others | [cctvnusantara.com](https://cctvnusantara.com) | Unofficial |
| Weather forecasts and warnings | [BMKG](https://data.bmkg.go.id) | Official |
| Region codes | [cahyadsn/wilayah](https://github.com/cahyadsn/wilayah) (MIT) | Open |
| Basemap | [OpenFreeMap](https://openfreemap.org), © [OpenMapTiles](https://openmaptiles.org), © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) | Open |
| Map library, video player | [MapLibre GL JS](https://maplibre.org) (BSD), [hls.js](https://github.com/video-dev/hls.js) (Apache 2.0) | Open |
| Icons | [Material Design Icons](https://pictogrammers.com/library/mdi/), [Temaki](https://github.com/rapideditor/temaki) | Open |

The app shows the same list in its **Sources** card (the ⓘ button, bottom right).

## Disclaimer

This is a personal, non-commercial learning project. It is **not affiliated with or endorsed by Transjakarta**, Pemprov DKI Jakarta or BMKG. The live bus feed and some camera streams are not published for public use. The app only reads them, lightly, and stores nothing. If you run it, please keep it that way. Arrival times are Transjakarta's own estimates and are shown as they come.

## License

The code is released under the [MIT License](LICENSE). It covers the code in this repository only. The data it shows (the live bus feed, the GTFS schedule, camera streams, BMKG weather, map tiles, region codes and icons) belongs to its owners and keeps its own terms; see [Data sources](#data-sources).
