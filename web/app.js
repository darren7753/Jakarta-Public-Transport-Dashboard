// Transjakarta live map: map, route lines, live buses, sidebars. Loaded by index.html after Leaflet.
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

// ============================== map ==============================
// Leaflet's own zoom animation and wheel zoom are switched off: it animates tiles with a CSS transition we cannot
// follow frame by frame, so anything we draw ourselves would drift off the tiles. Instead we drive every zoom
// ourselves (smooth wheel zoom, eased +/- and fit) and draw lines, stops and buses from the SAME map state each frame.
const map = L.map("map", { zoomAnimation: false, zoomSnap: 0, zoomDelta: 1, scrollWheelZoom: false })
  .setView([-6.2, 106.83], 11);
const esri = "Tiles &copy; Esri";
const esriTiles = name => L.tileLayer(
  `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${name}/MapServer/tile/{z}/{y}/{x}`,
  { maxNativeZoom: 16, maxZoom: 18, attribution: esri });
const osmAttr = "&copy; OpenStreetMap contributors";
const base = {
  "Light gray (Esri)": esriTiles("World_Light_Gray_Base"),
  "Dark gray (Esri)": esriTiles("World_Dark_Gray_Base"),
  "OpenStreetMap, greyscale": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    { maxZoom: 19, attribution: osmAttr, className: "gray-tiles" }),
  "OpenStreetMap (colourful)": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    { maxZoom: 19, attribution: osmAttr }),
};
base["Light gray (Esri)"].addTo(map);
L.control.layers(base, null, { position: "topright" }).addTo(map);

map.createPane("routes").style.zIndex = 350;   // route lines + stops (our canvas)
map.createPane("live").style.zIndex = 450;     // live buses (our canvas); Leaflet tooltips (z 650) stay above both

let D, activeTypes = new Set(), selected = new Set(), collapsed = new Set(), typeOrder = [];
let routeById = new Map(), visByType = {}, lastVisIds = new Set();
let focusBus = null, followBus = false;   // drill-down: all routes > one route (selected) > one bus (focusBus)
let routeImages = {};                      // route id -> [{file, label}] from route_images.json
let hide1 = localStorage.getItem("tj.hideList") === "1", hide2 = localStorage.getItem("tj.hideImage") === "1";   // each sidebar hides on its own
let imgRoute = null, imgIndex = 0, imgToken = 0;   // which route's image the second sidebar shows
const tripLs = new Map();                  // GTFS trip id -> the line that is drawn for it
let live = null;                 // last /api/live response, or null if the feed is unreachable
let liveByRoute = new Map();     // route id -> number of live buses
let liveUnmatched = 0;
const LIVE_AGE = 120;            // a bus counts as "live" if we heard from it within this many seconds

fetch("data.json").then(r => r.json()).then(d => { D = d; init(); });

function typeColor(t) {
  const first = D.routes.find(r => r.type === t);
  return first ? first.color : "#888";
}

// ============================== our canvases ==============================
function makeCanvas(pane) {
  const c = L.DomUtil.create("canvas", "", map.getPane(pane));
  c.style.position = "absolute";
  return { c, ctx: c.getContext("2d") };
}
const lineCv = makeCanvas("routes"), busCv = makeCanvas("live");
let cw = 0, ch = 0, dpr = 1;
function sizeCanvases() {
  const s = map.getSize();
  dpr = window.devicePixelRatio || 1; cw = s.x; ch = s.y;
  [lineCv, busCv].forEach(k => {
    k.c.width = Math.round(cw * dpr); k.c.height = Math.round(ch * dpr);
    k.c.style.width = cw + "px"; k.c.style.height = ch + "px";
  });
  lineKey = "";
}
const pin = k => L.DomUtil.setPosition(k.c, map.containerPointToLayerPoint([0, 0]));   // keep canvas glued to the screen

// World pixels: x0/y0 are web-mercator pixels at zoom 0 (256 px world); at zoom z multiply by f = 2^z.
const RAD = Math.PI / 180, FOUR_PI = 4 * Math.PI;
const wx0 = lon => (lon + 180) / 360 * 256;
const wy0 = lat => { const s = Math.sin(lat * RAD); return (0.5 - Math.log((1 + s) / (1 - s)) / FOUR_PI) * 256; };

function getView() {
  const z = map.getZoom(), pp = map.layerPointToContainerPoint([0, 0]), o = map.getPixelOrigin();
  // container px = world px(at this zoom) - (ox, oy)
  return { z, f: 2 ** z, ox: o.x - pp.x, oy: o.y - pp.y, key: pp.x + "," + pp.y + "," + z + "," + o.x + "," + o.y };
}

// ----- route lines + stops -----
let lineSets = [];                 // one per drawn route shape: { r, head, pts (world px @ z0), n, bb }
let activeStopIds = new Set();
const stopWorld = new Map();       // stop id -> [x0, y0, name]
let linesDirty = true, lineKey = "";

const M_PER_PX0 = 156543.03 * Math.cos(6.2 * RAD);        // metres per zoom-0 world pixel at Jakarta's latitude
function decimate(pts, n, minMetres) {                    // keep a point only if it is >= minMetres from the last kept one
  const min2 = (minMetres / M_PER_PX0) ** 2, out = [pts[0], pts[1]];
  let lx = pts[0], ly = pts[1];
  for (let i = 1; i < n - 1; i++) {
    const x = pts[2 * i], y = pts[2 * i + 1], dx = x - lx, dy = y - ly;
    if (dx * dx + dy * dy >= min2) { out.push(x, y); lx = x; ly = y; }
  }
  out.push(pts[2 * (n - 1)], pts[2 * (n - 1) + 1]);
  return { pts: Float64Array.from(out), n: out.length / 2, m: minMetres };
}

function buildLineSets() {
  lineSets = [];
  D.routes.forEach(r => {
    const byKey = new Map();
    r.trips.forEach(t => {
      const key = t.dir + "|" + t.head;
      const sh = D.shapes[t.shape];
      if (byKey.has(key)) { tripLs.set(t.id, byKey.get(key)); return; }
      if (!sh) return;
      const pts = new Float64Array(sh.length * 2);
      let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
      for (let i = 0; i < sh.length; i++) {
        const x = wx0(sh[i][1]), y = wy0(sh[i][0]);
        pts[2 * i] = x; pts[2 * i + 1] = y;
        if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y;
      }
      // coarser copies for zoomed-out views (points closer than ~1 px are invisible, but still cost time every frame)
      const ls = { r, head: t.head, pts, n: sh.length, bb: [a, b, c, d],
                   lods: [{ pts, n: sh.length, m: 0 }, decimate(pts, sh.length, 40), decimate(pts, sh.length, 100), decimate(pts, sh.length, 250)] };
      lineSets.push(ls); byKey.set(key, ls); tripLs.set(t.id, ls);
    });
  });
}
function stopPos(id) {
  let s = stopWorld.get(id);
  if (!s && D.stops[id]) { const p = D.stops[id]; s = [wx0(p[2]), wy0(p[1]), p[0]]; stopWorld.set(id, s); }
  return s;
}

// Paints route lines + stops onto ANY canvas context. (f, ox, oy) is the view: x = world0 * f - ox; w/h is the canvas
// size in CSS px (used to skip anything off-canvas); tol is how coarse the line copies may be (in px of point spacing).
function paintLines(ctx, f, ox, oy, w, h, tol) {
  const anySel = selected.size > 0;
  ctx.lineJoin = ctx.lineCap = "round";
  const inView = ls => ls.bb[0] * f - ox < w + 8 && ls.bb[2] * f - ox > -8 && ls.bb[1] * f - oy < h + 8 && ls.bb[3] * f - oy > -8;
  const mpp = 155600 / f;                                // metres per screen pixel (approx., Jakarta)
  const trace = ls => {                                  // use the coarsest copy whose point spacing is still <= tol px
    let lod = ls.lods[0];
    for (let k = ls.lods.length - 1; k > 0; k--) if (ls.lods[k].m <= tol * mpp) { lod = ls.lods[k]; break; }
    const p = lod.pts, n = lod.n; let lx = 0, ly = 0;
    for (let i = 0; i < n; i++) {
      const x = p[2 * i] * f - ox, y = p[2 * i + 1] * f - oy;
      if (i === 0) { ctx.moveTo(x, y); lx = x; ly = y; }
      else if (i === n - 1 || (x - lx) * (x - lx) + (y - ly) * (y - ly) >= 2.25) { ctx.lineTo(x, y); lx = x; ly = y; }
    }
  };
  if (anySel) {
    ctx.strokeStyle = "rgba(138,138,143,0.12)"; ctx.lineWidth = 1.2; ctx.beginPath();
    lineSets.forEach(ls => { if (lastVisIds.has(ls.r.id) && !selected.has(ls.r.id) && inView(ls)) trace(ls); });
    ctx.stroke();
    const fb = focusBus && fleet.get(focusBus), fl = fb && tripLs.get(fb.b.trip);
    if (fl && lastVisIds.has(fl.r.id) && inView(fl)) {         // the direction this bus is running: dark casing under the line
      ctx.lineWidth = 10; ctx.globalAlpha = 0.3; ctx.strokeStyle = "#000"; ctx.beginPath(); trace(fl); ctx.stroke();
    }
    ctx.lineWidth = 5; ctx.globalAlpha = 0.95;
    lineSets.forEach(ls => {
      if (selected.has(ls.r.id) && lastVisIds.has(ls.r.id) && inView(ls)) { ctx.strokeStyle = ls.r.color; ctx.beginPath(); trace(ls); ctx.stroke(); }
    });
    ctx.globalAlpha = 1;
  } else {
    ctx.lineWidth = 2.5; ctx.globalAlpha = 0.85;
    lineSets.forEach(ls => {
      if (lastVisIds.has(ls.r.id) && inView(ls)) { ctx.strokeStyle = ls.r.color; ctx.beginPath(); trace(ls); ctx.stroke(); }
    });
    ctx.globalAlpha = 1;
  }
  if (activeStopIds.size) {
    ctx.fillStyle = "#fff"; ctx.strokeStyle = "#333"; ctx.lineWidth = 1;
    activeStopIds.forEach(id => {
      const s = stopPos(id); if (!s) return;
      const x = s[0] * f - ox, y = s[1] * f - oy;
      if (x < -6 || x > w + 6 || y < -6 || y > h + 6) return;
      ctx.beginPath(); ctx.arc(x, y, 3.5, 0, 6.2832); ctx.fill(); ctx.stroke();
    });
  }
}

// ----- line bitmap cache -----
// Retracing 100,000+ line points on every frame of a zoom is the expensive part. So once the map is at rest we also
// paint the lines into an off-screen bitmap that is larger than the screen. While a zoom/pan is running, each frame
// just repositions (scales/shifts) that bitmap with one drawImage: the same affine maths as redrawing, ~1 ms.
// If a gesture runs past the bitmap's edge (or scales it too far), we fall back to real drawing for those frames.
// When the gesture ends the lines are redrawn crisp and the bitmap is rebuilt.
const cache = { c: document.createElement("canvas"), valid: false, f: 1, ox: 0, oy: 0, padX: 0, padY: 0, w: 0, h: 0, dpr: 1 };
let cacheTimer = 0, cachePending = false;
function scheduleCache(delay = 150) {
  clearTimeout(cacheTimer); cachePending = true;
  cacheTimer = setTimeout(() => { cachePending = false; if (gestureMotion()) scheduleCache(300); else buildCache(); }, delay);
}
function invalidateCache() { cache.valid = false; scheduleCache(); }
function buildCache() {
  if (!lineSets.length || !cw) return;
  const v = getView();
  const padX = Math.round(cw * 0.4), padY = Math.round(ch * 0.4);
  const cd = Math.min(dpr, 1.5);                         // keep memory sane on high-DPI screens
  cache.w = cw + 2 * padX; cache.h = ch + 2 * padY; cache.dpr = cd;
  cache.c.width = Math.round(cache.w * cd); cache.c.height = Math.round(cache.h * cd);
  const ctx = cache.c.getContext("2d");
  ctx.setTransform(cd, 0, 0, cd, 0, 0);
  ctx.clearRect(0, 0, cache.w, cache.h);
  paintLines(ctx, v.f, v.ox - padX, v.oy - padY, cache.w, cache.h, 2);
  Object.assign(cache, { valid: true, f: v.f, ox: v.ox, oy: v.oy, padX, padY });
}
// where the cache's origin lands on screen for view v: screen = s * cachePx + t
function cacheMap(v) {
  const s = v.f / cache.f;
  return { s, tx: (cache.ox - cache.padX) * s - v.ox, ty: (cache.oy - cache.padY) * s - v.oy };
}
function cacheCovers(v) {
  if (!cache.valid) return false;
  const { s, tx, ty } = cacheMap(v);
  if (s < 0.5 || s > 3) return false;
  return -tx / s >= 0 && (cw - tx) / s <= cache.w && -ty / s >= 0 && (ch - ty) / s <= cache.h;
}

function drawLines(v) {
  const ctx = lineCv.ctx;
  pin(lineCv);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  const motion = inMotion();
  if (motion && cacheCovers(v)) {                        // fast path while zooming/panning
    const { s, tx, ty } = cacheMap(v);
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * tx, dpr * ty);
    ctx.drawImage(cache.c, 0, 0, cache.w, cache.h);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return;
  }
  paintLines(ctx, v.f, v.ox, v.oy, cw, ch, motion ? 4 : 2);
}

// ============================== live buses ==============================
// Each bus is drawn as a small 3D model (buses.js) that points where it is heading; plain dots are the fallback.
// Every bus ever seen stays in `fleet`; only buses heard from within LIVE_AGE seconds are drawn.
// Movement: each bus glides from where it is drawn to its newly reported position over about one reporting
// interval, so the motion is continuous (the display runs a few seconds behind real time by design).
const fleet = new Map();      // id -> { b, cur, from, to, t0, dur, gap, vis, col, faded, sx, sy, model, hdg }
let drawOrder = [];           // the visible buses, north to south, so nearer ones overlap the ones behind them
const moving = new Set();     // ids currently gliding
let serverClock = { ts: 0, local: 0 };
let lastSince = 0, fleetTotal = 0, liveCount = 0, staleCount = 0;

const serverNow = () => serverClock.ts + (performance.now() - serverClock.local) / 1000;
const ageOf = b => Math.max(0, serverNow() - b.recv);
const isLive = b => ageOf(b) <= LIVE_AGE;
const ago = s => s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)} min`
  : s < 129600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 86400)} d`;

function ingest(b) {
  const to = [b.lat, b.lon];
  const e = fleet.get(b.id);
  if (!e) {
    fleet.set(b.id, { b, cur: to, from: to, to, t0: 0, dur: 1, gap: 3000, vis: false, col: "#9a9a9f", faded: false,
                      model: busModel(b.id, b.type), hdg: b.brg ?? 90 });
    return;
  }
  if (b.recv <= e.b.recv) return;                       // duplicate from the overlap window
  const gap = (b.recv - e.b.recv) * 1000;               // time between this bus's last two reports
  e.gap = e.gap * 0.6 + Math.min(gap, 20000) * 0.4;     // smoothed reporting interval
  if (to[0] !== e.to[0] || to[1] !== e.to[1]) {
    if (gap > 20000) {                                  // long silence: don't streak across the map, just jump
      e.cur = e.from = e.to = to; moving.delete(b.id);
    } else {
      const prevDir = [e.to[0] - e.from[0], e.to[1] - e.from[1]];
      const newDir = [to[0] - e.cur[0], to[1] - e.cur[1]];
      const backwards = prevDir[0] * newDir[0] + prevDir[1] * newDir[1] < 0;   // we drifted past where it really is
      e.from = e.cur; e.to = to; e.t0 = performance.now();
      e.dur = Math.min(Math.max(e.gap * 1.1, 1500), 16000) * (backwards ? 2.5 : 1);  // slide back gently
      moving.add(b.id);
    }
  } else if (e.cur[0] !== to[0] || e.cur[1] !== to[1]) {
    // same position reported again (bus stopped) but the dot drifted ahead: ease it back to the real spot
    e.from = e.cur; e.to = to; e.t0 = performance.now(); e.dur = 1500;
    moving.add(b.id);
  }
  e.b = b;
}

const radiusFor = z => Math.min(5.5, Math.max(3, 3 + (z - 10.5) * 0.5));   // the fallback dots grow smoothly with zoom
const FADED_SIZE = 0.75;                                  // buses of other routes while one route is focused: smaller and see-through

let lastTurn = 0;
function drawBuses(v) {
  const ctx = busCv.ctx;
  pin(busCv);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!document.getElementById("showlive").checked) return;
  const W = 256 * v.f, { ox, oy } = v, r = radiusFor(v.z), px = busPx(v.z), edge = px * 1.5;
  const now = performance.now(), ease = 1 - Math.exp(-Math.min(now - lastTurn, 1000) / 450); lastTurn = now;
  const fe = focusBus && fleet.get(focusBus);
  const one = (e, size) => {
    if (drawBusSprite(ctx, dpr, e.model, e.sx, e.sy, e.hdg, size)) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);               // picture not loaded: a dot in the route's colour
    ctx.fillStyle = e.col; ctx.beginPath(); ctx.arc(e.sx, e.sy, r, 0, 6.2832); ctx.fill();
  };
  drawOrder.forEach(e => {                                // where is it on screen, and which way does it point
    const lat = e.cur[0], lon = e.cur[1];
    const s = Math.sin(lat * RAD);
    e.sx = (lon + 180) / 360 * W - ox; e.sy = (0.5 - Math.log((1 + s) / (1 - s)) / FOUR_PI) * W - oy;
    e.on = e.sx > -edge && e.sx < cw + edge && e.sy > -edge && e.sy < ch + edge;
    if (e.b.brg != null) e.hdg += (((e.b.brg - e.hdg) % 360 + 540) % 360 - 180) * ease;   // turn smoothly, the short way round
  });
  ctx.globalAlpha = 0.3;                                  // pass 1: faded buses (other routes while one is focused)
  drawOrder.forEach(e => { if (e.on && e.faded) one(e, px * FADED_SIZE); });
  ctx.globalAlpha = 1;                                    // pass 2: normal buses on top
  drawOrder.forEach(e => { if (e.on && !e.faded && e !== fe) one(e, px); });
  if (fe && fe.vis && fe.on) {                            // the drilled-down bus: bigger, on a disc in its route's colour
    const big = px * 1.25, R = busLen(busSheets[fe.model] || { len: 12 }, big) * 0.5 + 7;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath(); ctx.arc(fe.sx, fe.sy, R, 0, 6.2832);
    ctx.globalAlpha = 0.25; ctx.fillStyle = fe.col; ctx.fill(); ctx.globalAlpha = 1;
    ctx.lineWidth = 5; ctx.strokeStyle = "#fff"; ctx.stroke(); ctx.lineWidth = 2; ctx.strokeStyle = "#111"; ctx.stroke();
    one(fe, big);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// One entry point for drawing. Called from every map move/zoom event (synchronously, so the overlays are updated in
// the same frame as the tiles) and from the animation loop below.
let lastBusDraw = 0;
function redraw(forceLines = false) {
  const v = getView();
  if (linesDirty || forceLines || v.key !== lineKey) { drawLines(v); lineKey = v.key; linesDirty = false; }
  drawBuses(v);
  lastBusDraw = performance.now();
}
// Leaflet fires both 'zoom' and 'move' for one step of a zoom; draw once per distinct view, not once per event.
let lastEventKey = "";
map.on("move zoom viewreset", () => { const k = getView().key; if (k === lastEventKey) return; lastEventKey = k; redraw(); });
map.on("resize", () => { sizeCanvases(); lastEventKey = ""; redraw(true); invalidateCache(); });

function tick(now) {
  moving.forEach(id => {
    const e = fleet.get(id);
    const p = (now - e.t0) / e.dur;
    let f = p;
    if (p > 1) {
      // The next report is late: keep drifting at the last speed, slowing smoothly to a stop (no abrupt pause).
      const q = Math.min(p - 1, 1);
      f = 1 + q - q * q / 2;
      if (p - 1 >= 1) moving.delete(id);
    }
    e.cur = [e.from[0] + (e.to[0] - e.from[0]) * f, e.from[1] + (e.to[1] - e.from[1]) * f];
  });
  if (followBus && focusBus && fleet.has(focusBus) && !gestureMotion()) {   // keep the focused bus centred
    const c = fleet.get(focusBus).cur;
    map._move(L.latLng(c[0], c[1]), map.getZoom(), { pinch: true });
    if (!cachePending && !cacheCovers(getView())) scheduleCache(50);        // lines bitmap: refresh when we outrun it
  }
  if (now - lastBusDraw > 3) { const v = getView(); if (v.key !== lineKey) redraw(); else drawBuses(v), lastBusDraw = now; }
  if (hoverBusId && fleet.has(hoverBusId)) hoverTip.setLatLng(fleet.get(hoverBusId).cur);   // tooltip follows its bus
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

function recount() {
  liveByRoute = new Map(); liveUnmatched = 0; liveCount = 0; staleCount = 0;
  fleet.forEach(e => {
    if (!isLive(e.b)) { staleCount++; return; }
    liveCount++;
    if (routeById.has(e.b.route)) liveByRoute.set(e.b.route, (liveByRoute.get(e.b.route) || 0) + 1);
    else liveUnmatched++;
  });
}

async function pollLive() {
  try {
    const res = await fetch(`/api/live?since=${lastSince}`, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    const j = await res.json();
    live = j;
    serverClock = { ts: j.ts, local: performance.now() };
    j.buses.forEach(ingest);
    lastSince = Math.max(0, j.ts - 3);                  // small overlap so nothing is missed
    fleetTotal = j.total;
  } catch (e) {
    live = null;
  }
  recount();
  updateLiveMarkers();
  paintLive();
  if (hoverBusId && fleet.has(hoverBusId)) hoverTip.setContent(liveTip(fleet.get(hoverBusId)));
  setTimeout(pollLive, 1000);
}

// Decide, for every bus, whether it is shown and how (the drawing itself happens every frame)
function updateLiveMarkers() {
  const anySel = selected.size > 0;
  const allTypes = activeTypes.size === typeOrder.length && !document.getElementById("q").value.trim();
  fleet.forEach(e => {
    const b = e.b, r = routeById.get(b.route);
    e.vis = isLive(b) && (r ? lastVisIds.has(r.id) : allTypes);          // only buses transmitting right now
    e.faded = anySel && !(r && selected.has(r.id));
    e.col = r ? r.color : "#9a9a9f";
    if (!e.vis) e.sx = undefined;
  });
  drawOrder = [...fleet.values()].filter(e => e.vis).sort((a, b) => b.cur[0] - a.cur[0]);
}

const liveTip = e => {
  const b = e.b, r = routeById.get(b.route), a = ageOf(b);
  return `<b>${esc(b.id)}</b> · ${esc(r ? r.short : b.route || "?")} <span class="muted">${esc(b.type || "")}</span>` +
    `<br>→ ${esc(b.head || "")}<br>next: ${esc(b.next || "—")} · ETA ${b.eta ?? "—"} min` +
    `<br><span class="muted">heard ${ago(a)} ago</span>` + (r ? "" : `<br><i>route not in the schedule</i>`);
};

// ============================== hover + click (hit-testing by hand) ==============================
const BUS_HIT_PX = 5, LINE_HIT_PX = 7, STOP_HIT_PX = 7;
let hoverBusId = null, hover = { kind: null, key: null }, hoverRaf = 0, hoverPt = null;
const hoverTip = L.tooltip({ direction: "top", offset: [0, -8], opacity: 0.96 });

function busAt(pt) {                                      // the bus whose body is under (or within a few px of) the pointer
  let best = null, bestD = 1;
  const px = busPx(map.getZoom());
  fleet.forEach((e, id) => {
    if (!e.vis || e.sx === undefined) return;
    const m = busSheets[e.model], size = px * (e.faded ? FADED_SIZE : id === focusBus ? 1.25 : 1);
    const len = m ? busLen(m, size) : 8, wid = m ? len * m.wid / m.len * 1.5 : 8;      // x1.5: from this angle you also see its side
    const dx = e.sx - pt.x, dy = e.sy - pt.y, a = e.hdg * RAD, s = Math.sin(a), c = Math.cos(a);
    const along = (dx * s - dy * c) / (len / 2 + BUS_HIT_PX), across = (dx * c + dy * s) / (wid / 2 + BUS_HIT_PX);
    const d = along * along + across * across;            // < 1 = inside an ellipse around the bus
    if (d < bestD) { bestD = d; best = id; }
  });
  return best;
}
function stopAt(pt) {
  if (!activeStopIds.size) return null;
  const v = getView(); let best = null, bestD = STOP_HIT_PX * STOP_HIT_PX;
  activeStopIds.forEach(id => {
    const s = stopPos(id); if (!s) return;
    const dx = s[0] * v.f - v.ox - pt.x, dy = s[1] * v.f - v.oy - pt.y, d = dx * dx + dy * dy;
    if (d <= bestD) { bestD = d; best = id; }
  });
  return best;
}
function lineAt(pt) {                                   // nearest visible route line within a few pixels
  const v = getView(), { f, ox, oy } = v, m = LINE_HIT_PX + 3;
  let best = null, bestD = LINE_HIT_PX;
  lineSets.forEach(ls => {
    if (!lastVisIds.has(ls.r.id)) return;
    if (ls.bb[0] * f - ox > pt.x + m || ls.bb[2] * f - ox < pt.x - m || ls.bb[1] * f - oy > pt.y + m || ls.bb[3] * f - oy < pt.y - m) return;
    const p = ls.pts, n = ls.n;
    let ax = p[0] * f - ox, ay = p[1] * f - oy;
    for (let i = 1; i < n; i++) {
      const bx = p[2 * i] * f - ox, by = p[2 * i + 1] * f - oy;
      if (!((ax < pt.x - m && bx < pt.x - m) || (ax > pt.x + m && bx > pt.x + m) || (ay < pt.y - m && by < pt.y - m) || (ay > pt.y + m && by > pt.y + m))) {
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        let t = L2 ? ((pt.x - ax) * dx + (pt.y - ay) * dy) / L2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const d = Math.hypot(ax + t * dx - pt.x, ay + t * dy - pt.y) - (selected.has(ls.r.id) ? 2 : 0);   // focused route wins ties
        if (d < bestD) { bestD = d; best = ls; }
      }
      ax = bx; ay = by;
    }
  });
  return best;
}

function hoverUpdate() {
  hoverRaf = 0;
  let next = { kind: null, key: null };
  if (hoverPt) {
    const bus = busAt(hoverPt);
    if (bus) next = { kind: "bus", key: bus };
    else {
      const st = stopAt(hoverPt);
      if (st) next = { kind: "stop", key: st };
      else { const ls = lineAt(hoverPt); if (ls) next = { kind: "line", key: ls }; }
    }
  }
  if (next.kind === hover.kind && next.key === hover.key) {
    if (next.kind === "line" && hoverPt) hoverTip.setLatLng(map.containerPointToLatLng(hoverPt));   // follows the cursor
    return;
  }
  hover = next;
  hoverBusId = next.kind === "bus" ? next.key : null;
  map.getContainer().style.cursor = next.kind ? "pointer" : "";
  if (!next.kind) { map.removeLayer(hoverTip); return; }
  let html, at;
  hoverTip.options.offset = L.point(0, next.kind === "bus" ? -busPx(map.getZoom()) * 0.45 - 4 : -8);   // clear of the bus's roof
  if (next.kind === "bus") { const e = fleet.get(next.key); html = liveTip(e); at = e.cur; }
  else if (next.kind === "stop") { const s = stopPos(next.key); html = `<b>${esc(s[2])}</b><br><span class="muted">stop</span>`; at = map.containerPointToLatLng(hoverPt); }
  else { const r = next.key.r; html = `<b>${esc(r.short)}</b> ${esc(r.long)}<br>→ ${esc(next.key.head)}`; at = map.containerPointToLatLng(hoverPt); }
  hoverTip.setLatLng(at).setContent(html);
  if (!map.hasLayer(hoverTip)) hoverTip.addTo(map);
}
map.on("mousemove", e => { hoverPt = e.containerPoint; if (!hoverRaf) hoverRaf = requestAnimationFrame(hoverUpdate); });
map.on("mouseout", () => { hoverPt = null; hoverUpdate(); });
map.on("click", e => {
  const id = busAt(e.containerPoint);
  if (id) { selectBus(id); return; }                          // a bus: drill down to it (click it again to step back)
  const ls = lineAt(e.containerPoint);
  if (ls) { selectRoute(ls.r.id); return; }
  stepUp();                                                   // click on empty map: one level back up
});

// ============================== zoom + pan animation (ours) ==============================
// Every frame calls map._move(centre, zoom, {pinch:true}) -- the same call Leaflet's own pinch-zoom uses -- so tiles
// stay in step with our canvases (both are computed from the same centre/zoom).
let vAnim = null, wheelTarget = null, wheelAnchor = null, wheelWorld = null, wheelRaf = 0, wheelLast = 0;
const easeOutCubic = p => 1 - Math.pow(1 - p, 3);

function stopAnim() {
  if (vAnim) { cancelAnimationFrame(vAnim.raf); vAnim = null; }
  if (wheelRaf) { cancelAnimationFrame(wheelRaf); wheelRaf = 0; wheelTarget = null; }
}

// Interpolates from the current view to (centre1, zoom1) keeping one world point fixed on screen (this is what makes a
// zoom feel anchored, e.g. around the cursor); a pure pan falls back to a straight-line move.
// World-pixel position (at the current zoom) of the point at the middle of the screen, as it is actually RENDERED.
// (map.getCenter() is unrounded; the tiles and our canvases use a rounded pixel origin, and a tiny difference there
// would be multiplied by the zoom factor and show up as a slow slide.)
function renderedCenterPx() {
  const v = getView(), h = map.getSize().divideBy(2);
  return L.point(h.x + v.ox, h.y + v.oy);
}
function makeInterpolator(center1, zoom1) {
  center1 = L.latLng(center1);
  const z0 = map.getZoom(); zoom1 = map._limitZoom(zoom1);
  const c0 = renderedCenterPx();
  const S = 2 ** (zoom1 - z0);
  const c1 = map.project(center1, zoom1).divideBy(S);               // new centre expressed in z0-scale world px
  const fixed = Math.abs(S - 1) > 1e-6 ? c1.multiplyBy(S).subtract(c0).divideBy(S - 1) : null;
  return u => {
    const z = u >= 1 ? zoom1 : z0 + (zoom1 - z0) * u;
    let c;
    if (u >= 1) c = center1;
    else if (fixed) { const sg = 2 ** (z - z0); c = map.unproject(fixed.subtract(fixed.subtract(c0).divideBy(sg)), z0); }
    else c = map.unproject(c0.add(c1.subtract(c0).multiplyBy(u)), z0);
    return { center: c, zoom: z };
  };
}

function animateView(center1, zoom1, ms = 380) {
  stopAnim();
  const at = makeInterpolator(center1, zoom1), t0 = performance.now();
  map._moveStart(true, false);
  vAnim = { raf: 0 };
  const step = now => {
    const p = Math.min(1, (now - t0) / ms), v = at(easeOutCubic(p));
    map._move(v.center, v.zoom, { pinch: true });
    if (p < 1) vAnim.raf = requestAnimationFrame(step);
    else { vAnim = null; map._moveEnd(true); }          // NOT _resetView: that throws away every map tile (a visible blank blip)
  };
  vAnim.raf = requestAnimationFrame(step);
}
// +/- buttons, double-click zoom, fitBounds, setView... all arrive here (unless called with animate:false)
map._tryAnimatedZoom = (center, zoom, options) => {
  if (options && options.animate === false) return false;
  animateView(center, zoom);
  return true;
};

// Smooth wheel / trackpad zoom, centred on the cursor
map.getContainer().addEventListener("wheel", ev => {
  ev.preventDefault();
  if (vAnim) stopAnim();
  const dy = ev.deltaMode === 1 ? ev.deltaY * 18 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
  const baseZ = wheelTarget ?? map.getZoom();
  wheelTarget = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), baseZ - dy / 260));
  const a = map.mouseEventToContainerPoint(ev);
  if (!wheelAnchor || !wheelRaf || Math.hypot(a.x - wheelAnchor.x, a.y - wheelAnchor.y) > 3) {
    // pin the world point under the cursor; every frame then places the view so that point stays put (no accumulation)
    const v = getView();
    wheelWorld = [(a.x + v.ox) / v.f, (a.y + v.oy) / v.f];
    wheelAnchor = a;
  }
  if (!wheelRaf) { wheelLast = performance.now(); map._moveStart(true, false); wheelRaf = requestAnimationFrame(wheelStep); }
}, { passive: false });

function wheelStep(now) {
  const dt = Math.min(50, now - wheelLast); wheelLast = now;
  const z = map.getZoom(), dz = wheelTarget - z;
  const zn = Math.abs(dz) < 0.004 ? wheelTarget : z + dz * (1 - Math.exp(-dt / 70));   // ease toward the target
  const half = map.getSize().divideBy(2), f = 2 ** zn;
  const c = map.unproject(L.point(wheelWorld[0] * f - (wheelAnchor.x - half.x), wheelWorld[1] * f - (wheelAnchor.y - half.y)), zn);
  map._move(c, zn, { pinch: true });
  if (zn === wheelTarget) { wheelRaf = 0; wheelTarget = null; map._moveEnd(true); }
  else wheelRaf = requestAnimationFrame(wheelStep);
}
let draggingMap = false;
map.on("dragstart", () => { draggingMap = true; stopAnim(); if (followBus) { followBus = false; refreshDetailLive(); } });
map.on("dragend", () => { draggingMap = false; });
const gestureMotion = () => !!(vAnim || wheelRaf || draggingMap || (map._panAnim && map._panAnim._inProgress));
const inMotion = () => gestureMotion() || !!(followBus && focusBus);   // following a bus is continuous motion too
// when any zoom/pan finishes, redraw the lines at full quality
map.on("moveend", () => { if (!gestureMotion()) { redraw(true); scheduleCache(); } });

// ============================== page logic ==============================
function init() {
  const counts = {};
  D.routes.forEach(r => counts[r.type] = (counts[r.type] || 0) + 1);
  const types = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  typeOrder = types;
  types.forEach(t => activeTypes.add(t));
  document.getElementById("types").innerHTML = types.map(t =>
    `<label class="chip"><input type="checkbox" data-t="${esc(t)}" checked>
     <span class="dot" style="background:${typeColor(t)}"></span>${esc(t)} <span class="muted">${counts[t]}</span></label>`).join("");
  const syncChips = () => document.querySelectorAll("#types .chip").forEach(l =>
    l.classList.toggle("off", !l.querySelector("input").checked));
  document.getElementById("types").onchange = e => {
    const t = e.target.dataset.t;
    e.target.checked ? activeTypes.add(t) : activeTypes.delete(t);
    syncChips(); render();
  };
  const setAll = on => {
    document.querySelectorAll("#types input").forEach(i => {
      i.checked = on;
      on ? activeTypes.add(i.dataset.t) : activeTypes.delete(i.dataset.t);
    });
    syncChips(); render();
  };
  document.getElementById("selall").onclick = () => setAll(true);
  document.getElementById("deselall").onclick = () => setAll(false);
  document.getElementById("q").oninput = render;
  document.getElementById("allstops").onchange = render;
  document.getElementById("showlive").onchange = () => { updateLiveMarkers(); redraw(); };
  routeById = new Map(D.routes.map(r => [r.id, r]));
  buildLineSets();
  fetch("route_images.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {}).catch(() => ({}))
    .then(j => { routeImages = j; imgRoute = null; renderImagePanel(); });
  document.getElementById("imgtabs").onclick = e => {
    const b = e.target.closest("button[data-i]"); if (!b) return;
    imgIndex = +b.dataset.i; showRouteImage();
  };
  initImageViewer();
  const setHidden = (which, v) => () => {                // hide / show one sidebar, and remember the choice
    if (which === 1) hide1 = v; else hide2 = v;
    try { localStorage.setItem(which === 1 ? "tj.hideList" : "tj.hideImage", v ? "1" : "0"); } catch (e) {}
    applyLayout();
  };
  document.getElementById("hide1").onclick = setHidden(1, true);
  document.getElementById("show1").onclick = setHidden(1, false);
  document.getElementById("hide2").onclick = setHidden(2, true);
  document.getElementById("show2").onclick = setHidden(2, false);
  pollLive();
  document.addEventListener("keydown", e => { if (e.key === "Escape") stepUp(); });
  // Limit the map to the extent of the route lines (Jabodetabek), nothing more
  area = L.latLngBounds([]);
  Object.values(D.shapes).forEach(pts => pts.forEach(p => area.extend(p)));
  Object.values(D.stops).forEach(p => area.extend([p[1], p[2]]));
  map.setMaxBounds(area.pad(0.03));
  map.options.maxBoundsViscosity = 1.0;
  sizeCanvases();
  goHome();
  window.addEventListener("resize", () => { map.invalidateSize(); updateMinZoom(); });
  render();
  setTimeout(goHome, 250); // re-fit once the layout has settled
}

let area;
const HOME_PAD = [16, 16];
function updateMinZoom() {
  // getBoundsZoom() never returns less than the current minimum zoom, so lift the minimum first. Otherwise the limit
  // could only ever go up, and after the map got narrower (sidebars opening) you could not zoom out to see everything.
  map.setMinZoom(0);
  map.setMinZoom(map.getBoundsZoom(area, false, L.point(HOME_PAD)));
}
function goHome(animate = false) {
  map.invalidateSize();
  updateMinZoom();
  map.fitBounds(area, { padding: HOME_PAD, animate });
}

// "Reset view" button, placed under the zoom +/- buttons
const HomeControl = L.Control.extend({
  options: { position: "topleft" },
  onAdd() {
    const bar = L.DomUtil.create("div", "leaflet-bar");
    const a = L.DomUtil.create("a", "", bar);
    a.href = "#"; a.title = "Reset to default view"; a.setAttribute("role", "button");
    a.setAttribute("aria-label", "Reset to default view");
    a.innerHTML = "&#8962;"; a.style.fontSize = "18px"; a.style.lineHeight = "30px";
    L.DomEvent.disableClickPropagation(bar);
    L.DomEvent.on(a, "click", e => { L.DomEvent.preventDefault(e); goHome(true); });
    return bar;
  }
});
map.addControl(new HomeControl());

// Second reset button, shown only while a route is focused: back to the view that fits that route
function focusedRouteBounds() {
  if (!selected.size) return null;
  const r = routeById.get([...selected][0]);
  if (!r) return null;
  const pts = [];
  r.trips.forEach(t => { const sh = D.shapes[t.shape]; if (sh) for (const p of sh) pts.push(p); });
  return pts.length ? L.latLngBounds(pts) : null;
}
function resetToRoute(animate = true) {
  const b = focusedRouteBounds();
  if (b) map.fitBounds(b, { padding: [30, 30], animate });
}
let routeHomeBar;
const RouteHomeControl = L.Control.extend({
  options: { position: "topleft" },
  onAdd() {
    const bar = routeHomeBar = L.DomUtil.create("div", "leaflet-bar");
    bar.hidden = true;
    const a = L.DomUtil.create("a", "", bar);
    a.href = "#"; a.title = "Reset to this route's view"; a.setAttribute("role", "button");
    a.setAttribute("aria-label", "Reset to this route's view");
    a.innerHTML = "&#9678;"; a.style.fontSize = "17px"; a.style.lineHeight = "30px";
    L.DomEvent.disableClickPropagation(bar);
    L.DomEvent.on(a, "click", e => { L.DomEvent.preventDefault(e); if (followBus) { followBus = false; refreshDetailLive(); } resetToRoute(true); });
    return bar;
  }
});
map.addControl(new RouteHomeControl());

function visibleRoutes() {
  const q = document.getElementById("q").value.trim().toLowerCase();
  return D.routes.filter(r => activeTypes.has(r.type) && r.trips.length &&
    (!q || r.short.toLowerCase().includes(q) || r.long.toLowerCase().includes(q) || r.id.toLowerCase().includes(q)));
}

// One route can be focused at a time. Sources: a row in the list, a route line on the map, or a bus.
// Choosing the focused route again (or clicking empty map, the ✕, or Esc) goes back to all routes.
function selectRoute(id, fit = false) {
  const was = selected.has(id) && !focusBus;              // choosing the focused route again steps back (route level only)
  selected.clear(); focusBus = null; followBus = false;
  if (id && !was) {
    selected.add(id);
    const r = routeById.get(id);
    if (r) collapsed.delete(r.type);                      // make sure its group is open in the list
    render(fit, true);
  } else {
    render();
  }
}

// Drill down to one bus (from a dot on the map or a row in the route card). Choosing the same bus again steps back.
function selectBus(id) {
  const e = fleet.get(id); if (!e) return;
  if (focusBus === id) { focusBus = null; followBus = false; render(); return; }
  const r = routeById.get(e.b.route);
  selected.clear();
  if (r) { selected.add(r.id); collapsed.delete(r.type); }
  focusBus = id; followBus = false;
  render(false, true);
  animateView(L.latLng(e.cur[0], e.cur[1]), Math.max(map.getZoom(), 15));
}

// Esc, ✕ and clicking empty map all go back exactly one level: bus -> route -> all routes
function stepUp() {
  if (focusBus) { focusBus = null; followBus = false; render(); }
  else if (selected.size) selectRoute(null);
}

function render(fit = false, scrollToSel = false) {
  const vis = visibleRoutes();
  // a focused route that the type chips / search now hide can no longer be focused
  if (selected.size && ![...selected].every(id => vis.some(r => r.id === id))) selected.clear();
  if (focusBus) {                                          // a focused bus needs its route to still be focused
    const fe = fleet.get(focusBus), fr = fe && routeById.get(fe.b.route);
    if (!fe || (fr && !selected.has(fr.id))) { focusBus = null; followBus = false; }
  }
  const focus = selected.size ? routeById.get([...selected][0]) : null;
  document.getElementById("summary").textContent =
    `${vis.length} of ${D.routes.length} routes shown` + (focus ? ` · focused on ${focus.short}` : "") + (focusBus ? ` › ${focusBus}` : "");
  document.getElementById("hint").hidden = !!(focus || focusBus);        // free up room for the list while a route is focused
  if (routeHomeBar) routeHomeBar.hidden = !focus;                        // "reset to this route" exists only while a route is focused

  // route list (always the full filtered list; the focused route is highlighted)
  const list = document.getElementById("routes");
  const byType = {};
  vis.forEach(r => (byType[r.type] ||= []).push(r));
  visByType = byType;
  lastVisIds = new Set(vis.map(r => r.id));
  const keepScroll = list.scrollTop;
  list.innerHTML = typeOrder.filter(t => byType[t]).map(t => {
    const rs = byType[t].sort((a, b) => a.short.localeCompare(b.short, undefined, { numeric: true }));
    const open = !collapsed.has(t);
    return `<div class="gh" data-g="${esc(t)}"><span>${open ? "▾" : "▸"}</span>
        <span class="dot" style="background:${typeColor(t)}"></span><b>${esc(t)}</b>
        <span class="gl"></span>
        <span class="muted">${rs.length} route${rs.length === 1 ? "" : "s"}</span></div>` +
      (open ? rs.map(r => `<div class="r ${selected.has(r.id) ? "sel" : ""}" data-id="${esc(r.id)}">
        <span class="badge" style="background:${r.color};color:${r.text}">${esc(r.short)}</span>
        <span class="rn">${esc(r.long)}</span><span class="lv"></span></div>`).join("") : "");
  }).join("");
  list.scrollTop = keepScroll;
  list.onclick = e => {
    const gh = e.target.closest(".gh");
    if (gh) { const t = gh.dataset.g; collapsed.has(t) ? collapsed.delete(t) : collapsed.add(t); render(); return; }
    const el = e.target.closest(".r"); if (!el) return;
    selectRoute(el.dataset.id, true);
  };

  // map: say what to draw (the canvases do the drawing) and what to zoom to
  activeStopIds = new Set();
  const bounds = [];
  vis.forEach(r => {
    const isSel = selected.has(r.id);
    if (isSel) r.trips.forEach(t => { const sh = D.shapes[t.shape]; if (sh) for (const p of sh) bounds.push(p); });
    if (isSel || document.getElementById("allstops").checked) r.trips.forEach(t => t.stops.forEach(s => activeStopIds.add(s)));
  });
  linesDirty = true;
  invalidateCache();
  updateLiveMarkers();
  renderDetail();
  renderImagePanel();
  applyLayout();
  paintLive();
  redraw(true);
  if (scrollToSel) {                                       // centre the row by scrolling only the list (scrollIntoView can scroll the whole page);
    const el = list.querySelector(".r.sel");               // done last, once the detail card has settled the list's height
    if (el) list.scrollTop = el.offsetTop - list.offsetTop - (list.clientHeight - el.offsetHeight) / 2;
  }
  if (fit === true && bounds.length) map.fitBounds(L.latLngBounds(bounds), { padding: [30, 30] });
}

// Fill in the "● 3" on each route row, the "● 12/98 live" on each group header, and the status line
function paintLive() {
  const stat = document.getElementById("livestat");
  if (!live) {
    stat.className = "off"; stat.textContent = "○ Live feed offline — start it with: uv run live_server.py";
  } else if (live.last_msg_age == null || live.last_msg_age > 30) {
    // the broker drops us every ~10-20 s and the server reconnects quickly; only warn if data actually stopped
    stat.className = "warn"; stat.textContent = "◐ Live feed: no messages for a while, reconnecting…";
  } else {
    stat.className = "ok";
    stat.innerHTML = `● Live: ${liveCount.toLocaleString()} buses transmitting on ${liveByRoute.size} routes` +
      (liveUnmatched ? ` · ${liveUnmatched} not in the schedule` : "");
  }
  document.querySelectorAll("#routes .r").forEach(el => {
    const lv = el.querySelector(".lv");
    if (!live) { lv.className = "lv"; lv.textContent = ""; lv.title = ""; return; }
    const n = liveByRoute.get(el.dataset.id) || 0;
    lv.className = "lv" + (n ? "" : " off");
    lv.innerHTML = `<span class="lvdot"></span>${n || ""}`;
    lv.title = n ? `${n} live bus${n === 1 ? "" : "es"} on this route right now` : "no live bus detected on this route";
  });
  document.querySelectorAll("#routes .gh").forEach(el => {
    const gl = el.querySelector(".gl");
    const rs = visByType[el.dataset.g] || [];
    if (!live) { gl.className = "gl"; gl.textContent = ""; gl.title = ""; return; }
    const on = rs.filter(r => liveByRoute.get(r.id) > 0).length;
    const cls = on === rs.length && rs.length ? "all" : on ? "some" : "none";
    gl.className = "gl " + cls;
    gl.textContent = cls === "all" ? "● all live" : `● ${on}/${rs.length} live`;
    gl.title = cls === "all" ? "every route in this group has a live bus right now"
      : `${on} of ${rs.length} routes in this group have a live bus right now`;
  });
  refreshDetailLive();
}

const hm = m => m >= 60 ? `${+(m / 60).toFixed(1)} h` : `${m} min`;
const toMin = s => { const [a, b] = s.split(":"); return +a * 60 + +b; };
function daysLabel(s) {
  const d = (s || "").split(" ");
  if (d.length === 7) return "Daily";
  if (s === "Mon Tue Wed Thu Fri") return "Mon–Fri";
  if (s === "Mon Tue Wed Thu Fri Sat") return "Mon–Sat";
  if (s === "Sat Sun") return "Sat–Sun";
  return d.join(", ");
}
const compass = d => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((d % 360) + 360) % 360) / 45) % 8];

function liveListHtml(r) {                               // the live buses of one route, nearest-to-next-stop first
  const rows = [];
  fleet.forEach(e => { if (e.b.route === r.id && isLive(e.b)) rows.push(e); });
  rows.sort((a, b) => (a.b.eta ?? 999) - (b.b.eta ?? 999) || a.b.id.localeCompare(b.b.id));
  if (!rows.length) return `<div class="muted" style="padding:8px">No live bus detected on this route right now.</div>`;
  return rows.map(e => { const b = e.b;
    return `<div class="bus-row" data-bus="${esc(b.id)}"><b>${esc(b.id)}</b><span class="bus-to">→ ${esc(b.head || "")}</span>` +
      `<span class="muted">next: ${esc(b.next || "—")} · ${b.eta ?? "—"} min</span></div>`; }).join("");
}

function busBodyHtml(e) {
  const b = e.b, r = routeById.get(b.route), a = ageOf(b), liveNow = a <= LIVE_AGE;
  const trip = r && r.trips.find(t => t.id === b.trip);
  const plan = trip && trip.freq.length
    ? trip.freq.map(x => `every ${hm(x[2])}, ${esc(x[0])}–${esc(x[1])}`).join("; ") + " · " + esc(daysLabel(D.services[trip.svc] || trip.svc)) : "";
  const kv = (k, v) => v ? `<div class="kv"><span class="muted">${k}</span><span>${v}</span></div>` : "";
  const ups = (b.ups || []).filter(u => u && u[1]);
  return `<div class="bus-status" style="color:${liveNow ? "#1a7f37" : "#b26a00"}">${liveNow ? "● transmitting" : "○ not transmitting"} · heard ${ago(a)} ago</div>` +
    kv("Heading to", esc(b.head || "")) + kv("Direction", esc(b.dir || "")) + kv("Type", esc(b.type || "")) + kv("Vehicle", esc(BUS_LABEL[e.model] || "")) +
    kv("Current stop", esc(b.cur || "")) + kv("Previous stop", esc(b.prev || "")) +
    kv("Next stop", b.next ? `${esc(b.next)} · ${b.eta ?? "—"} min` : "") +
    kv("Position", `${b.lat.toFixed(5)}, ${b.lon.toFixed(5)}`) +
    kv("Bearing", b.brg != null ? `${Math.round(b.brg)}° ${compass(b.brg)}` : "") +
    kv("Passengers", esc(b.pax || "")) + kv("Trip", esc(b.trip || "")) + kv("Scheduled", plan) +
    (ups.length ? `<div class="dcap muted">Upcoming stops</div>` +
      ups.map(u => `<div class="kv"><span>${esc(u[1])}</span><span class="muted">${u[2] ?? "—"} min</span></div>`).join("") : "");
}

function renderDetail() {
  const box = document.getElementById("detail");
  if (!selected.size && !focusBus) { box.hidden = true; box.innerHTML = ""; return; }
  const r = selected.size ? routeById.get([...selected][0]) : null;
  const be = focusBus ? fleet.get(focusBus) : null;
  const crumbs = `<div class="crumbs"><a data-up="all">All routes</a>` +
    (r ? ` › ${be ? `<a data-up="route">${esc(r.short)}</a>` : `<b>${esc(r.short)}</b>`}` : "") +
    (be ? ` › <b>${esc(focusBus)}</b>` : "") + `</div>`;
  box.hidden = false;
  if (be) {
    box.innerHTML = `<div class="dhead">
        ${r ? `<span class="badge" style="background:${r.color};color:${r.text}">${esc(r.short)}</span>` : ""}
        <div class="dtitle"><b>${esc(focusBus)}</b>
          <div class="muted">${r ? esc(r.long) : "route not in the schedule"}</div></div>
        <button id="dfollow" type="button" title="Keep this bus in the middle of the map">Follow</button>
        <button id="dclose" type="button" title="Back to the route (Esc)">✕</button>
      </div>
      <div class="dbody">${crumbs}<div id="busbody"></div></div>`;
  } else {
    const trips = r.trips.map(t => {
      const mins = t.first && t.last ? toMin(t.last) - toMin(t.first) : 0;
      const when = t.freq.length
        ? t.freq.map(x => `<b>Every ${hm(x[2])}</b> · ${esc(x[0])}–${esc(x[1])}`).join("<br>")
        : "Departure times not listed";
      return `<div class="trip">
        <div class="tr-head">→ ${esc(t.head)}</div>
        <div class="tr-line">${when} · ${esc(daysLabel(D.services[t.svc] || t.svc))}</div>
        <div class="tr-line muted">${t.stops.length} stops${mins > 0 ? ` · about ${hm(mins)} end to end` : ""}</div>
      </div>`;
    }).join("");
    box.innerHTML = `<div class="dhead">
        <span class="badge" style="background:${r.color};color:${r.text}">${esc(r.short)}</span>
        <div class="dtitle"><b>${esc(r.long)}</b>
          <div class="muted">${esc(r.type)} <span class="dlv" data-id="${esc(r.id)}"></span></div></div>
        <button id="dclose" type="button" title="Back to all routes (Esc)">✕</button>
      </div>
      <div class="dbody">${crumbs}
        <div class="dcap muted">Live buses on this route · click one to drill down</div><div id="livelist"></div>
        <div class="dcap muted" style="margin-top:10px">Planned schedule · each line is one kind of trip on this route</div>${trips}</div>`;
  }
  box.onclick = ev => {
    const row = ev.target.closest(".bus-row");
    if (row) { selectBus(row.dataset.bus); return; }
    const up = ev.target.closest("[data-up]");
    if (up) { up.dataset.up === "all" ? selectRoute(null) : selectRoute(r.id); return; }
    if (ev.target.closest("#dclose")) { stepUp(); return; }
    if (ev.target.closest("#dfollow")) {
      followBus = !followBus;
      const e = fleet.get(focusBus);
      if (followBus && e) animateView(L.latLng(e.cur[0], e.cur[1]), Math.max(map.getZoom(), 15));
      refreshDetailLive();
    }
  };
  refreshDetailLive();
}

// Called once a second with the live data: refreshes the parts of the detail card that change
function refreshDetailLive() {
  const box = document.getElementById("detail");
  if (box.hidden) return;
  const lst = document.getElementById("livelist");
  if (lst && selected.size) {
    const html = liveListHtml(routeById.get([...selected][0]));
    if (lst.dataset.html !== html) { lst.innerHTML = html; lst.dataset.html = html; }
  }
  const bb = document.getElementById("busbody");
  if (bb) { const e = fleet.get(focusBus); bb.innerHTML = e ? busBodyHtml(e) : ""; }
  box.querySelectorAll(".dlv").forEach(el => {
    const n = liveByRoute.get(el.dataset.id) || 0;
    el.textContent = !live ? "" : n ? `● ${n} live bus${n === 1 ? "" : "es"} now` : "○ no live bus detected";
    el.style.color = n ? "#1a7f37" : "#8a8a8f";
  });
  const fb = document.getElementById("dfollow");
  if (fb) { fb.textContent = followBus ? "Following ✓" : "Follow"; fb.style.background = followBus ? "#e6eefc" : ""; }
}

// ============================== sidebars + route map image ==============================
// Each sidebar hides on its own: the route list (#side) and the route map (#side2, which exists only while a route is
// focused). A hidden sidebar leaves a small tab on the map's left edge to bring it back. When the map's size changes,
// tell Leaflet (which then resizes our canvases).
let lastMapW = 0, lastMapH = 0;
function applyLayout() {
  const hasRoute = selected.size > 0;
  document.body.classList.toggle("hide1", hide1);
  document.body.classList.toggle("hide2", hide2);
  document.body.classList.toggle("has-route", hasRoute);
  document.getElementById("show1").hidden = !hide1;
  document.getElementById("show2").hidden = !(hide2 && hasRoute);
  const el = document.getElementById("map"), w = el.clientWidth, h = el.clientHeight;
  if (w !== lastMapW || h !== lastMapH) {
    lastMapW = w; lastMapH = h;
    map.invalidateSize();
    if (area) updateMinZoom();
  }
}

// Called whenever the selection changes. Picking a bus on the same route keeps the image as it is.
function renderImagePanel() {
  const r = selected.size ? routeById.get([...selected][0]) : null;
  if (!r) { imgRoute = null; return; }
  if (imgRoute === r.id) return;
  imgRoute = r.id; imgIndex = 0;
  const list = routeImages[r.id] || [];
  const tabs = document.getElementById("imgtabs");
  tabs.hidden = list.length < 2;                         // a route can have 2 maps, e.g. Mikrotrans and Layanan AMARI
  tabs.innerHTML = list.map((im, i) => `<button type="button" data-i="${i}">${esc(im.label)}</button>`).join("");
  showRouteImage();
}

function showRouteImage() {
  const r = routeById.get(imgRoute), list = routeImages[imgRoute] || [];
  const img = document.getElementById("routeimg"), st = document.getElementById("imgstatus"), box = document.getElementById("imgbox");
  document.querySelectorAll("#imgtabs button").forEach((b, i) => b.classList.toggle("on", i === imgIndex));
  const token = ++imgToken;                              // ignore a late load/error from an image we've already left
  img.removeAttribute("src"); img.removeAttribute("style"); img.hidden = true; st.hidden = false;
  view.nw = view.nh = 0; view.mode = "page";
  box.scrollTop = 0; box.scrollLeft = 0; box.classList.remove("zoomed");
  document.getElementById("imgbar").hidden = !list.length;
  if (!list.length) { st.textContent = "No route map image for this route."; sizeImagePanel(); return; }
  st.textContent = "Loading route map…";
  img.onload = () => {
    if (token !== imgToken) return;
    st.hidden = true; img.hidden = false;
    view.nw = img.naturalWidth; view.nh = img.naturalHeight; view.mode = "page";   // always start by showing the whole image
    sizeImagePanel();                                    // make the panel exactly as wide as the image
    refit();
  };
  img.onerror = () => { if (token === imgToken) { img.hidden = true; st.hidden = false; st.textContent = "Couldn't load this image."; view.nw = view.nh = 0; sizeImagePanel(); } };
  img.alt = "Route map " + (r ? r.short : "");
  img.src = "/route-images/" + encodeURIComponent(list[imgIndex].file);
}

// The second sidebar is exactly as wide as the whole image is at "fit page", so there is no empty strip beside it.
// (Its height is the window's height; the image is tall and narrow, so its width follows from the proportions.)
function sizeImagePanel() {
  const side2 = document.getElementById("side2");
  let w = 300;                                           // while there is no image: a default width for the message
  if (view.nw && view.nh) {
    const H = side2.clientHeight || window.innerHeight;
    const cap = Math.min(520, Math.round(window.innerWidth * 0.42));    // never take more than ~40% of the window
    w = Math.max(220, Math.min(cap, Math.ceil(H * view.nw / view.nh)));   // round UP: the image is then exactly as tall as the panel
  }
  if (side2.style.width !== w + "px") side2.style.width = w + "px";
  applyLayout();                                         // the map just got a different width
}

// ----- the image viewer: fit page (default) / zoom in and out / drag to move -----
const view = { mode: "page", scale: 1, nw: 0, nh: 0 };   // mode: "page" (whole image) | "custom" (zoomed); scale = shown size / real size
const imgEl = () => document.getElementById("routeimg"), boxEl = () => document.getElementById("imgbox");

function fitScale() {                                   // the scale at which the whole image is visible
  const box = boxEl(), bw = box.offsetWidth, bh = box.offsetHeight;      // outer size, so scrollbars don't change it
  if (!view.nw || !bw || !bh) return 1;
  return Math.min(bw / view.nw, bh / view.nh);
}
const minScale = () => fitScale();                       // you can't zoom out past "whole image visible"
const maxScale = () => 3;                                // up to 300% of the image's real size

function applyScale() {
  const img = imgEl();
  img.style.width = Math.round(view.nw * view.scale) + "px";
  img.style.height = Math.round(view.nh * view.scale) + "px";
  boxEl().classList.toggle("zoomed", view.scale > minScale() * 1.01);
  document.getElementById("imgfitpage").classList.toggle("on", view.mode === "page");
  document.getElementById("imgpct").textContent = Math.round(view.scale * 100) + "%";
}
function refit() {                                       // re-apply the current mode (new image, or the panel changed size)
  if (!view.nw) return;
  if (view.mode === "custom") view.scale = Math.min(maxScale(), Math.max(minScale(), view.scale));
  else view.scale = fitScale();
  applyScale();
}
function setMode(mode) {
  view.mode = mode; refit();
  const box = boxEl(); box.scrollLeft = 0; if (mode === "page") box.scrollTop = 0;
}
// zoom by `factor`, keeping the image point under (clientX, clientY) where it is
function zoomAt(clientX, clientY, factor) {
  if (!view.nw) return;
  const img = imgEl(), box = boxEl(), r0 = img.getBoundingClientRect();
  const px = (clientX - r0.left) / view.scale, py = (clientY - r0.top) / view.scale;
  view.mode = "custom";
  view.scale = Math.min(maxScale(), Math.max(minScale(), view.scale * factor));
  if (Math.abs(view.scale - minScale()) < 0.002) view.mode = "page";      // back at "whole image": track the panel again
  applyScale();
  const r1 = img.getBoundingClientRect();
  box.scrollLeft += r1.left + px * view.scale - clientX;
  box.scrollTop += r1.top + py * view.scale - clientY;
}

function initImageViewer() {
  const box = boxEl();
  document.getElementById("imgfitpage").onclick = () => setMode("page");
  const centred = f => { const r = box.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); };
  document.getElementById("imgzoomin").onclick = () => centred(1.25);
  document.getElementById("imgzoomout").onclick = () => centred(0.8);
  box.addEventListener("wheel", e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY / 400)); }, { passive: false });
  let drag = null;                                       // drag to move around once zoomed in
  box.addEventListener("pointerdown", e => {
    if (e.button !== 0 || !box.classList.contains("zoomed")) return;
    drag = { x: e.clientX, y: e.clientY, sl: box.scrollLeft, st: box.scrollTop };
    try { box.setPointerCapture(e.pointerId); } catch (err) {}
    box.classList.add("panning");
  });
  box.addEventListener("pointermove", e => {
    if (!drag) return;
    box.scrollLeft = drag.sl - (e.clientX - drag.x); box.scrollTop = drag.st - (e.clientY - drag.y);
  });
  const endDrag = () => { drag = null; box.classList.remove("panning"); };
  box.addEventListener("pointerup", endDrag); box.addEventListener("pointercancel", endDrag);
  new ResizeObserver(() => refit()).observe(box);        // the panel appeared, or the window was resized
  window.addEventListener("resize", sizeImagePanel);     // a taller/shorter window changes how wide the image is at fit-page
}
