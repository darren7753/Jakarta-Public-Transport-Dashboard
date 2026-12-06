// Weather from BMKG's open data, through live_server.py (/api/weather/...):
//  - warnings (BMKG's nowcast): their areas as a light wash on the map, a banner over the map, and a line in the route panel
//    naming the stretch of the route inside the area ("Thunderstorm warning until 14:30 between Polda Metro Jaya and Bank Indonesia");
//  - forecast chips on the map, per city, kecamatan or kelurahan depending on the zoom, for now or one of the next 3-hour steps.
// BMKG's terms ask that BMKG is shown as the source: the banner, the chip cards and the map credits do that.
import { map, inset, setWarnings, fit, join } from "./map.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const put = (el, html) => { if (el._h !== html) { el._h = html; el.innerHTML = html; } };
const WIB = 7 * 3600e3;                                  // Jakarta time, whatever the computer's own time zone is
const hhmm = sec => new Date(sec * 1000 + WIB).toISOString().slice(11, 16);

// ============================== icons ==============================
const ico = (d, s = 20, w = 1.8) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" stroke-width="${w}" aria-hidden="true">${d}</svg>`;
const CLOUD = "M7 18h10a4 4 0 0 0 .4-7.98A6 6 0 0 0 6.2 10.9 3.6 3.6 0 0 0 7 18z", HIGH = "M7 15h10a3.6 3.6 0 0 0 .4-7.2A5.5 5.5 0 0 0 6.6 8.5 3.3 3.3 0 0 0 7 15z";
const SHAPES = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon: '<path d="M19.5 14.5A8 8 0 1 1 9.5 4.5a6.5 6.5 0 0 0 10 10z"/>',
  pcloud: '<path d="M8 4.5v1.2M3.8 8.6H5M5 5.6l.9.9M12.1 5.6l-.9.9"/><path d="M5.6 11a3 3 0 0 1 5.3-2.6"/><path d="M9 19h8.5a3.4 3.4 0 0 0 .3-6.8A5 5 0 0 0 8.4 12a3.5 3.5 0 0 0 .6 7z"/>',
  pmoon: '<path d="M11.4 9.4A4.3 4.3 0 1 1 7.6 3.8a3.4 3.4 0 0 0 3.8 5.6z"/><path d="M9 19h8.5a3.4 3.4 0 0 0 .3-6.8A5 5 0 0 0 8.4 12a3.5 3.5 0 0 0 .6 7z"/>',
  cloud: `<path d="${CLOUD}"/>`,
  haze: '<path d="M4 8h16M6 12h12M4 16h16M8 20h8"/>',
  rain: `<path d="${HIGH}"/><path d="M9 18l-1 2.5M13 18l-1 2.5M17 18l-1 2.5"/>`,
  storm: `<path d="${HIGH}"/><path d="M12.8 15.5l-2.2 3.3h3l-2 3.2"/>`,
};
const BOLT = '<path d="M13.5 3L6 13.5h5.5L10.5 21 18 10.5h-5.5z" fill="currentColor" stroke="none"/>';
const bolt = (s = 16) => ico(BOLT, s);
const CLOSE = '<path d="M7 7l10 10M17 7L7 17"/>';
// BMKG weather codes: 0-1 clear, 2 partly cloudy, 3-4 cloudy/overcast, 5/10/45 haze, smoke, fog, 60-63 and 80 rain, 95/97 thunderstorm
function kind(code, night) {
  if (code <= 1) return night ? "moon" : "sun";
  if (code === 2) return night ? "pmoon" : "pcloud";
  if (code === 5 || code === 10 || code === 45) return "haze";
  if (code >= 95) return "storm";
  if (code >= 60) return "rain";
  return "cloud";
}
const tint = { sun: "sun", pcloud: "sun", rain: "rain", storm: "storm" };
const wxIcon = (k, s, w) => `<span class="wi ${tint[k] || ""}">${ico(SHAPES[k], s, w)}</span>`;
const label = (desc, night) => night && /^(sunny|clear)/i.test(desc || "") ? "Clear" : desc || "–";

// ============================== state ==============================
let D = null, onChange = () => {}, state = () => ({ follow: false, hide1: false });
let warns = [], version = 0, page = 0, pageId = null;      // page: which warning the banner shows (most severe first)
const routesAt = new Map();                              // stop id -> route ids, to name the routes under a warning
// Active warnings, the worst first (BMKG's severity: Extreme, Severe, Moderate, Minor), then the one lasting longest
const RANK = { Extreme: 3, Severe: 2, Moderate: 1, Minor: 0 };
const active = () => warns.filter(w => !w.expires || w.expires * 1000 > Date.now()).sort((a, b) => (RANK[b.severity] ?? 1) - (RANK[a.severity] ?? 1) || (b.expires || 0) - (a.expires || 0));

// ============================== warnings ==============================
function inside(x, y, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const inWarn = (w, x, y) => x >= w.box[0] && x <= w.box[2] && y >= w.box[1] && y <= w.box[3] && w.polys.some(r => inside(x, y, r));
const stopIn = (w, s) => { const p = D.stops[s]; return p && inWarn(w, p[2], p[1]); };

function setList(list) {
  const key = list.map(w => w.id + w.expires).join();
  if (key === warns.key) return;
  warns = list; warns.key = key; version++;
  warns.forEach(w => {
    w.box = join(w.polys.map(r => join(r.map(([x, y]) => [x, y, x, y]))));
    const rs = new Set();
    Object.keys(D.stops).forEach(s => { if (stopIn(w, s)) (routesAt.get(s) || []).forEach(r => rs.add(r)); });
    w.routes = [...rs].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  });
  routeText.clear();
  paintBar(); onChange();
}
// The areas on the map, coloured by severity; the one the banner shows gets a solid edge. Its time and severity are in the banner.
function drawAreas(list, shown) {
  const sev = w => w.severity in RANK ? w.severity : "Moderate";
  setWarnings(list.flatMap(w => w.polys.map(r => ({ type: "Feature", properties: { id: w.id, sev: sev(w), on: w === shown && list.length > 1 }, geometry: { type: "Polygon", coordinates: [r] } }))));
}
async function pollWarnings() {
  try {
    const j = await (await fetch("/api/weather/warnings", { cache: "no-store" })).json();
    if (j.ok) setList(j.warnings || []);
  } catch (e) {}                                         // server without weather, or offline: keep what we have
}
const span = w => w.effective && w.effective * 1000 > Date.now() + 60e3 ? `from ${hhmm(w.effective)} to ${hhmm(w.expires)}` : w.expires ? `until ${hhmm(w.expires)}` : "now";
const eventName = w => (w.event || "Weather").replace(/^./, c => c.toUpperCase());
const sevName = w => w.severity in RANK ? w.severity : "Moderate";

// The line in the route panel: where on the route the warning is, by the route's own stops. It looks at the busiest trip that
// enters the area (most departures a day: on route 1 the main corridor, not a morning variant), and of its unbroken runs of stops
// inside the area takes the one reaching furthest: from its first stop to the stop furthest from that. Not its last stop: an
// out-and-back trip (Blok M - Tosari - Blok M) would start and end the run at the same stop.
const toMin = s => +s.slice(0, 2) * 60 + +s.slice(3, 5);
const runs = t => t.freq.reduce((n, [a, b, h]) => n + Math.max(0, toMin(b) - toMin(a)) / (h || 60), 0);
const routeText = new Map();
function routeWarning(r) {
  const k = r.id + "|" + version + "|" + Math.floor(Date.now() / 60e3);
  if (routeText.has(k)) return routeText.get(k);
  let out = null;
  for (const w of active()) {
    let best = null, whole = false;
    for (const t of r.trips) {
      const ins = t.stops.map(s => stopIn(w, s));
      if (ins.length && ins.every(Boolean)) { whole = true; break; }
      for (let i = 0; i < ins.length; i++) {
        if (!ins[i] || (i && ins[i - 1])) continue;
        const p = D.stops[t.stops[i]], k = Math.cos(p[1] * Math.PI / 180);
        let far = i, d = 0;
        for (let j = i + 1; j < ins.length && ins[j]; j++) {
          const q = D.stops[t.stops[j]], dj = ((q[2] - p[2]) * k) ** 2 + (q[1] - p[1]) ** 2;
          if (dj > d) { d = dj; far = j; }
        }
        const n = runs(t);
        if (!best || n > best[4] || (n === best[4] && d > best[3])) best = [t, i, far, d, n];
      }
    }
    const name = (t, i) => D.stops[t.stops[i]][0];
    let where = whole ? "on this whole route" : best ? (name(best[0], best[1]) === name(best[0], best[2]) ? `at ${name(best[0], best[1])}` : `between ${name(best[0], best[1])} and ${name(best[0], best[2])}`) : "";
    if (!where && r.trips.some(t => (D.shapes[t.shape] || []).some(([y, x]) => inWarn(w, x, y)))) where = "on part of this route";
    if (where) { out = { text: `${sevName(w) === "Moderate" ? eventName(w) : sevName(w) + " " + eventName(w).toLowerCase()} warning ${span(w)} ${where}.`, sev: sevName(w) }; break; }
  }
  routeText.set(k, out);
  return out;
}
const bolted = wx => wx ? `${bolt(15)}<span>${esc(wx.text)}</span>` : "";

// The banner over the map: always there while a warning is on. One warning at a time, the worst first; the arrows step through them.
const bar = $("wxbar");
bar.innerHTML = `<button class="wxgo" type="button" title="Show the area on the map"><span class="bolt">${bolt(18)}</span><span class="txt"><b></b><small></small></span></button>
  <span class="pager" hidden><button class="round" type="button" data-p="-1" aria-label="Previous warning">‹</button><span></span><button class="round" type="button" data-p="1" aria-label="Next warning">›</button></span>`;
function paintBar() {
  const list = active();
  bar.hidden = !list.length;
  if (!list.length) { drawAreas([], null); place(); return; }
  const at = list.findIndex(w => w.id === pageId);      // stay on the same warning when the list changes
  page = at >= 0 ? at : Math.min(page, list.length - 1);
  const w = list[page]; pageId = w.id;
  const rs = w.routes, sub = !rs.length ? "Close to the network; no stop is inside the area" :
    `Over route${rs.length > 1 ? "s" : ""} ${rs.slice(0, 4).join(", ")}${rs.length > 4 ? ` and ${rs.length - 4} more` : ""}`;
  bar.dataset.sev = sevName(w);
  put(bar.querySelector("b"), `<span class="sev">${esc(sevName(w))}</span>${esc(eventName(w))} warning ${esc(span(w))}`);
  put(bar.querySelector("small"), esc(sub));
  const pg = bar.querySelector(".pager"); pg.hidden = list.length < 2; put(pg.querySelector("span"), `${page + 1} of ${list.length}`);
  bar.querySelector(".wxgo").title = `Show the area on the map. ${w.headline || ""}`;
  drawAreas(list, w);
  place();
}
bar.querySelector(".wxgo").onclick = () => { const w = active()[page]; if (w) fit(w.box, { pad: 40 }); };
bar.querySelector(".pager").onclick = e => {
  const b = e.target.closest("[data-p]"), list = active(); if (!b || !list.length) return;
  page = (page + +b.dataset.p + list.length) % list.length; pageId = list[page].id; paintBar();
};

// ============================== forecast chips ==============================
// One chip per city when zoomed out, per kecamatan further in, per kelurahan (BMKG's own level) close in. A city or kecamatan
// chip sums up every kelurahan inside it: the most common weather, the temperature range, and how many of its kecamatan
// (or kelurahan) expect rain. The bar at the top moves every chip to one of BMKG's next 3-hour steps.
const LEVELS = [{ len: 5, upTo: 11.2, kids: "kecamatan" }, { len: 8, upTo: 13.2, kids: "kelurahan" }, { len: 13, upTo: 99 }];
const SEV = { sun: 0, moon: 0, pcloud: 1, pmoon: 1, haze: 2, cloud: 2, rain: 3, storm: 4 };
const layer = $("wxchips"), timeBar = $("wxtime"), pop = $("wxpop");
let W = null, F = null, groups = [], byId = new Map(), step = 0, stepAt = 0, open = null, chipsOn = true, drawn = new Map();
try { chipsOn = localStorage.getItem("tj.wxChips") !== "0"; } catch (e) {}

function setPlaces(w) {                                  // weather.json -> the three levels of groups
  W = w; groups = [[], [], []]; byId = new Map();
  w.places.forEach(([code, name, lat, lon]) => {
    LEVELS.forEach((L, i) => {
      const id = code.slice(0, L.len);
      let g = byId.get(id);
      if (!g) { g = { id, lv: i, name: i === 0 ? w.cities[id] || id : i === 1 ? w.kec[id] || id : name, kel: [], kids: new Set(), lat: 0, lon: 0 }; byId.set(id, g); groups[i].push(g); }
      g.kel.push(code); g.lat += lat; g.lon += lon;
      if (i < 2) g.kids.add(code.slice(0, LEVELS[i + 1].len));
    });
  });
  byId.forEach(g => { g.lat /= g.kel.length; g.lon /= g.kel.length; g.kids = [...g.kids]; g.box = null; });
  groups.forEach(l => l.sort((a, b) => b.kel.length - a.kel.length));     // the bigger areas win when chips would overlap
}
const pos = c => { const p = W.places.find(q => q[0] === c); return p ? [p[3], p[2]] : null; };
const stepHour = s => +hhmm(F.steps[s]).slice(0, 2), night = s => stepHour(s) >= 18 || stepHour(s) < 6;
const rainy = code => code >= 60;
// What a group's chip says at step s: the most common weather (ties go to the worse), the range, and rain in how many of its parts.
// Kept until the forecasts change, so panning doesn't add it all up again every frame.
const sums = new Map();
const sum = (g, s) => { const k = g.id + "|" + s; if (!sums.has(k)) sums.set(k, add(g, s)); return sums.get(k); };
function add(g, s) {
  const vals = g.kel.map(c => F?.data[c]?.[s]).filter(Boolean);       // [temp, code, rain mm]
  if (!vals.length) return null;
  const n = new Map(); vals.forEach(v => { const k = kind(v[1], night(s)); n.set(k, (n.get(k) || 0) + 1); });
  const icon = [...n].sort((a, b) => b[1] - a[1] || SEV[b[0]] - SEV[a[0]])[0][0];
  const ts = vals.map(v => v[0]), out = { icon, lo: Math.min(...ts), hi: Math.max(...ts), code: vals[0][1] };
  const wet = new Map(); vals.forEach(v => { if (rainy(v[1])) wet.set(v[1], (wet.get(v[1]) || 0) + 1); });
  out.wetCode = [...wet].sort((a, b) => b[1] - a[1])[0]?.[0];                // the most common kind of rain, for the card's wording
  if (g.lv < 2) {
    const kids = g.kids.map(id => byId.get(id)).map(k => k.kel.map(c => F.data[c]?.[s]).filter(Boolean)).filter(v => v.length);
    out.n = kids.length; out.rain = kids.filter(v => v.some(x => rainy(x[1]))).length;
    out.wet = g.kids.map(id => byId.get(id)).filter(k => k.kel.some(c => rainy(F.data[c]?.[s]?.[1]))).map(k => k.name);
  }
  return out;
}
const range = a => a.lo === a.hi ? `${a.lo}°` : `${a.lo}–${a.hi}°`;
const rainWord = a => { const d = (F.desc[a.wetCode] || "").toLowerCase(); return /rain|shower|thunder/.test(d) ? d : "rain"; };
function chipHtml(g, a) {
  const badge = a.n > 1 && a.rain ? `<span class="rb" title="Rain expected in ${a.rain} of its ${a.n} ${LEVELS[g.lv].kids}">${ico(DROP, 11, 2.2)}${a.rain}/${a.n}</span>` : "";
  return `${wxIcon(a.icon, 18, 1.9)}<b>${range(a)}</b><span class="nm">${esc(g.name)}</span>${badge}`;
}
const DROP = '<path d="M12 3.5c3 4 5 6.6 5 9.3a5 5 0 0 1-10 0c0-2.7 2-5.3 5-9.3z"/>';

// Draws the chips for the current zoom: only those on the visible map, the bigger areas first, none overlapping
let raf = 0;
const redraw = () => { if (!raf) raf = requestAnimationFrame(draw); };
function draw() {
  raf = 0;
  const show = chipsOn && F && W && !layer.hidden;
  if (!show) { drawn.forEach(el => el.hidden = true); paintPop(); return; }
  const z = map.getZoom(), lv = LEVELS.findIndex(L => z < L.upTo), b = map.getBounds(), cw = map.getContainer().clientWidth, ch = map.getContainer().clientHeight;
  const seen = new Set(), boxes = [timeBar, bar, $("followbar"), $("controls")]      // keep clear of the bars and buttons over the map
    .filter(el => !el.hidden && getComputedStyle(el).visibility !== "hidden").map(el => { const r = el.getBoundingClientRect(); return [r.left - 4, r.top - 4, r.right + 4, r.bottom + 4]; });
  for (const g of groups[lv]) {
    if (g.lon < b.getWest() || g.lon > b.getEast() || g.lat < b.getSouth() || g.lat > b.getNorth()) continue;
    const a = sum(g, step); if (!a) continue;
    const p = map.project([g.lon, g.lat]), w = 66 + 6.4 * g.name.length + (a.n > 1 && a.rain ? 40 : 0);
    if (p.x - w / 2 < inset.left + 4 || p.x + w / 2 > cw - inset.right - 4 || p.y < inset.top + 16 || p.y > ch - inset.bottom - 22) continue;      // whole chip on the visible map
    // In the way of a bigger area's chip: try a little higher or lower before leaving it out (central Jakarta's cities sit close together)
    const box = [0, 28, -28, 56, -56].map(dy => [p.x - w / 2 - 3, p.y + dy - 16, p.x + w / 2 + 3, p.y + dy + 16])
      .find(q => q[1] > inset.top && q[3] < ch - inset.bottom && !boxes.some(o => !(q[2] < o[0] || q[0] > o[2] || q[3] < o[1] || q[1] > o[3])));
    if (!box) continue;
    p.y = box[1] + 16; boxes.push(box); seen.add(g.id);
    let el = drawn.get(g.id);
    if (!el) { el = document.createElement("button"); el.type = "button"; el.className = "chip"; el.dataset.g = g.id; layer.append(el); drawn.set(g.id, el); }
    put(el, chipHtml(g, a)); el.hidden = false; el.classList.toggle("sel", open === g.id);
    el.setAttribute("aria-label", `${g.name}: ${range(a)}, ${F.desc[a.code] || ""}`);
    el.style.transform = `translate3d(${Math.round(p.x)}px,${Math.round(p.y)}px,0) translate(-50%,-50%)`;
  }
  drawn.forEach((el, id) => { if (!seen.has(id)) el.hidden = true; });
  if (open && !seen.has(open)) open = null;
  paintPop();
}

// The card a chip opens: the area's weather at the chosen step, where it rains, and the next steps
function paintPop() {
  const g = open && byId.get(open), el = g && drawn.get(open);
  pop.hidden = !g || !el || el.hidden;
  if (pop.hidden) return;
  const a = sum(g, step), kids = LEVELS[g.lv].kids;
  const what = g.lv === 2 ? esc(label(F.desc[a.code], night(step))) : a.rain ? `${esc(rainWord(a).replace(/^./, c => c.toUpperCase()))} in ${a.rain} of ${a.n} ${kids}` : `No rain expected in its ${a.n} ${kids}`;
  const wet = g.lv < 2 && a.rain ? `<p>${esc(a.wet.slice(0, 8).join(", "))}${a.wet.length > 8 ? ` and ${a.wet.length - 8} more` : ""}</p>` : "";
  const made = F.made ? new Date(Date.parse(F.made + "Z") + WIB).toISOString().slice(11, 16) : "";
  put(pop, `<div class="band">${wxIcon(a.icon, 16, 1.9)}<span>${esc(g.name)}</span><small>${step ? hhmm(F.steps[step]) : "Now"}</small></div>
    <div class="body"><div class="big">${wxIcon(a.icon, 26, 1.7)}<b>${range(a)}</b><span>${what}</span></div>${wet}
    <div class="strip">${F.steps.map((t, s) => { const q = sum(g, s); return q ? `<button type="button" data-step="${s}" class="${s === step ? "on" : ""}">${s ? hhmm(t) : "Now"}${wxIcon(q.icon, 18, 1.8)}<b>${range(q)}</b></button>` : ""; }).join("")}</div></div>
    <div class="foot"><span>Forecast by BMKG${made ? ", made " + made : ""}</span>${g.lv < 2 ? `<button type="button" data-zoom>Zoom in</button>` : ""}</div>`);
  const r = el.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  const x = Math.max(inset.left + 8, Math.min(innerWidth - inset.right - 68 - w, r.left + r.width / 2 - w / 2));
  const y = r.bottom + 8 + h > innerHeight - inset.bottom - 8 ? r.top - 8 - h : r.bottom + 8;
  pop.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0)`;
}
layer.addEventListener("click", e => { const c = e.target.closest(".chip"); if (!c) return; open = open === c.dataset.g ? null : c.dataset.g; redraw(); });
pop.addEventListener("click", e => {
  const s = e.target.closest("[data-step]");
  if (s) { setStep(+s.dataset.step); return; }
  if (e.target.closest("[data-zoom]")) {
    const g = byId.get(open); if (!g) return;
    g.box ||= join(g.kel.map(pos).filter(Boolean).map(([x, y]) => [x, y, x, y]));
    open = null; fit(g.box, { pad: 60 });
  }
});
document.addEventListener("pointerdown", e => { if (open && !e.target.closest("#wxpop, #wxchips .chip")) { open = null; redraw(); } });
addEventListener("keydown", e => { if (e.key === "Escape" && open) { open = null; redraw(); e.stopImmediatePropagation(); } }, true);      // before the panel's Esc

// The time bar: now and BMKG's next three steps. A chosen step goes back to "now" after three quiet minutes.
function setStep(s) { step = s; stepAt = Date.now(); paintTime(); redraw(); }
function paintTime() {
  timeBar.hidden = !chipsOn || !F || F.steps.length < 2 || state().follow;
  if (!timeBar.hidden) put(timeBar, `<span class="lead">${wxIcon("pcloud", 18, 1.9)}<span>Weather</span></span>` + F.steps.map((t, s) => `<button type="button" data-step="${s}" class="${s === step ? "on" : ""}" aria-pressed="${s === step}">${s ? hhmm(t) : `Now <em>${hhmm(t)}</em>`}</button>`).join(""));
  place();
}
timeBar.addEventListener("click", e => { const b = e.target.closest("[data-step]"); if (b) setStep(+b.dataset.step); });
async function pollForecasts() {
  try {
    const j = await (await fetch("/api/weather/forecasts", { cache: "no-store" })).json();
    if (!j.ok) return;
    const moved = F && F.steps[0] !== j.steps[0];
    F = j; F.got = Date.now(); sums.clear(); if (moved || step >= F.steps.length) step = 0;
    paintTime(); redraw();
  } catch (e) {}
}
function showChips(v) {
  chipsOn = v; try { localStorage.setItem("tj.wxChips", v ? "1" : "0"); } catch (e) {}
  if (!v) open = null;
  paintTime(); redraw();
}

// ============================== where the bars go ==============================
// Top middle of the visible map, one under the other: the follow bar (app.js), the time bar, the warning banner.
// They keep clear of the "show the panel" pill at the top left.
function place() {
  const Wd = innerWidth, narrow = matchMedia("(max-width: 760px)").matches, g = narrow ? 8 : 16, st = state();
  const L = inset.left, R = inset.right;
  const pill = st.hide1 ? $("show1") : null, freeL = pill ? Math.max(L + g, pill.offsetLeft + pill.offsetWidth + 10) : L + g;
  let y = st.follow ? (narrow && st.hide1 ? 64 : 16) + 44 + 10 : g;
  const centre = (el, maxW) => {
    const ctl = $("controls").getBoundingClientRect();     // on a phone the map buttons reach up to here: stay left of them
    const right = y + 90 > ctl.top ? Math.min(ctl.left - 8, Wd - R - g) : Wd - R - g, room = right - freeL, w = Math.min(maxW, Wd - L - R - 2 * g);
    if (maxW < 9999) el.style.maxWidth = Math.min(w, room) + "px";      // as wide as its text, up to this
    const ew = el.offsetWidth; let x = L + g + (Wd - L - R - 2 * g - ew) / 2;
    if (x + ew > right) x = right - ew;
    if (x < freeL) x = freeL;
    move(el, x, y); y += el.offsetHeight + 8;
  };
  if (!timeBar.hidden) centre(timeBar, 9999);
  if (!bar.hidden) centre(bar, 580);
  redraw();                                              // chips keep clear of the bars
}
function move(el, x, y) {
  el.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0)`;
  if (!el.classList.contains("placed")) requestAnimationFrame(() => el.classList.add("placed"));      // slide only after the first placement
}

// ============================== start ==============================
function initWeather(data, opts) {
  D = data; onChange = opts.onChange || onChange; state = opts.state || state;
  D.routes.forEach(r => new Set(r.trips.flatMap(t => t.stops)).forEach(s => routesAt.has(s) ? routesAt.get(s).push(r.short) : routesAt.set(s, [r.short])));
  fetch("weather.json").then(r => r.ok ? r.json() : null).then(j => { if (j?.cities) { setPlaces(j); redraw(); } }).catch(() => {});
  pollWarnings(); pollForecasts();
  map.on("move", redraw);
  [timeBar, bar, $("followbar")].forEach(el => el.addEventListener("transitionend", redraw));     // the bars slide: look again where they stopped
  setInterval(() => {                                    // once a minute: new warnings, expired ones gone; every 5 minutes the forecasts
    if (document.hidden) return;
    pollWarnings(); paintBar(); onChange();
    if (step && Date.now() - stepAt > 180e3) setStep(0);
    if (Date.now() - (F?.got || 0) > 300e3) pollForecasts();
  }, 60e3);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { pollWarnings(); pollForecasts(); } });
  addEventListener("resize", () => { place(); redraw(); });
}

export { initWeather, routeWarning, bolted, showChips, paintTime as placeWx };
