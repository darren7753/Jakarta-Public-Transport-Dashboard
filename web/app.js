// Transjakarta Live: what is selected, and the panels around the map. Uses map.js, buses.js and viewer.js.
import { map, dark, tilted, inset, pose, turn, setChase, endChase, settle, setTilt, calm, ease, hex2rgb, mapColour, setTheme, buildLines, boundsOf, join, showLines, setCams, showCams, peek, cameraFor, fit, setInset } from "./map.js";
import { LIVE_AGE, fleet, busLayer, headingAt, posAt, ageOf, isLive, lngLatOf, ingest, styleBuses, uploadBuses, redrawBuses, setServerTime, busAt, viewNow, screenOf } from "./buses.js";
import { MODELS, VEHICLE, vehicleOf } from "./vehicles.js";
import { ORIGIN, initRoads } from "./road.js";
import { viewer } from "./viewer.js";
import { stopKind, glyph, camGlyph } from "./icons.js";
import { initCams, spotAt, camsAhead, secondsTo, far, soon, player, warm, stillOf } from "./cctv.js";
import { initLine, showLine, updateLine, redrawLine, lineWidth, lineInfo, onLineClick, setFull, clock, forgetNames } from "./line.js";
import { initWeather, routeWarning, bolted, showChips, placeWx } from "./weather.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const svg = (d, s = 20) => `<svg width="${s}" height="${s}" viewBox="0 0 20 20" aria-hidden="true">${d}</svg>`;
const ICON = {
  back: svg('<path d="M12.500 4 6.500 10l6 6"/>', 22), chev: svg('<path d="m7.500 4.500 5.500 5.500-5.500 5.500"/>', 14), search: svg('<circle cx="8.500" cy="8.500" r="5.500"/><path d="m13 13 4 4"/>', 18),
  side: svg('<rect x="2.500" y="3.500" width="15" height="13" rx="3"/><path d="M8 3.500v13"/>', 18), close: svg('<path d="m5.500 5.500 9 9m0-9-9 9"/>', 16),
  plus: svg('<path d="M10 4v12M4 10h12"/>'), minus: svg('<path d="M4 10h12"/>'), home: svg('<path d="M3 7V4.500A1.500 1.500 0 0 1 4.500 3H7m6 0h2.500A1.500 1.500 0 0 1 17 4.500V7m0 6v2.500a1.500 1.500 0 0 1-1.500 1.500H13m-6 0H4.500A1.500 1.500 0 0 1 3 15.500V13"/>'),
  route: svg('<circle cx="5" cy="15" r="2"/><circle cx="15" cy="5" r="2"/><path d="M7 15h5.500a2.500 2.500 0 0 0 0-5h-5a2.500 2.500 0 0 1 0-5H13"/>'),
  north: svg('<path d="M10 2.500 13 10H7z" fill="#ff3b30" stroke="none"/><path d="M10 17.500 13 10H7z" fill="currentColor" stroke="none" opacity=".4"/>', 24),
  info: svg('<circle cx="10" cy="10" r="7.500"/><path d="M10 9v5M10 6.300v.1"/>'),
  opts: svg('<path d="M3 6.500h7m5 0h2M3 13.500h2m5 0h7"/><circle cx="12.500" cy="6.500" r="2"/><circle cx="7.500" cy="13.500" r="2"/>'),
  bus: svg('<path d="M4 14.500V5.500A2 2 0 0 1 6 3.500h8a2 2 0 0 1 2 2v9zM4 10h12M6.500 14.500v2m7-2v2"/>', 20),
  pin: svg('<path d="M7.500 3h5l-.8 4.600 2.800 2.800H5.500l2.800-2.800zM10 10.400V17"/>', 16),
};
const n = x => x.toLocaleString("en-US"), plural = (k, w, ws = w + "s") => `${n(k)} ${k === 1 ? w : ws}`;
const dash = s => String(s ?? "").replace(/ - /g, " – ");
const ago = s => s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
// What "live" means here: the feed has no "in service" flag, a bus just stops sending (parked, end of shift)
const QUIET = `${LIVE_AGE / 60} minutes`;
const hm = m => m >= 60 ? `${+(m / 60).toFixed(1)} h` : `${m} min`;
const toMin = s => { const [a, b] = s.split(":"); return +a * 60 + +b; };
const compass = d => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((d % 360) + 360) % 360) / 45) % 8];
function daysLabel(s) {
  const d = (s || "").split(" ");
  return d.length === 7 ? "Daily" : { "Mon Tue Wed Thu Fri": "Mon–Fri", "Mon Tue Wed Thu Fri Sat": "Mon–Sat", "Sat Sun": "Sat–Sun" }[s] || d.join(", ");
}
const badge = r => `<span class="badge" style="background:${r.color};color:${r.text}">${esc(r.short)}</span>`;

// ============================== state ==============================
// Four levels, one panel: all services > one service > one route > one bus. Back, Esc and clicking empty map go up one.
let D, routeById = new Map(), types = [], routeImages = {}, network, stopText = new Map(), routesAt = new Map();
let service = null, route = null, bus = null, follow = false;
let live = null, polled = false, liveCount = 0, liveByRoute = new Map(), liveByType = new Map();
let hide1 = false, hide2 = false;
let camOpen = null, camsOn = true, camSel = null;      // camOpen: the camera spot shown in the panel (over whatever was there); camSel: the one ringed on the map
try { camsOn = localStorage.getItem("tj.cams") !== "0"; } catch (e) {}
try { hide1 = localStorage.getItem("tj.hideList") === "1"; hide2 = localStorage.getItem("tj.hideImage") === "1"; } catch (e) {}
let returnCam = null;                                    // where the map was before drilling into a route from a list
const query = { home: "" };                              // search text, remembered per list
const listKey = () => service ? "s:" + service : "home";
const routeOfBus = () => bus && fleet.get(bus) ? routeById.get(fleet.get(bus).b.route) : null;

const byShort = (a, b) => a.short.localeCompare(b.short, undefined, { numeric: true });
// A search matches a route's number or name; from 3 letters on it also finds routes by the stops they serve.
function listed() {
  const q = (query[listKey()] || "").trim().toLowerCase();
  const pool = D.routes.filter(r => r.trips.length && (!service || r.type === service));
  if (!q) return { q, direct: pool, viaStop: [] };
  const flat = q.replace(/[\s.]/g, "");
  const hit = r => r.long.toLowerCase().includes(q) || r.short.toLowerCase().replace(/[\s.]/g, "").includes(flat);
  const direct = pool.filter(hit).sort(byShort);
  direct.sort((a, b) => (b.short.toLowerCase() === q) - (a.short.toLowerCase() === q));
  const viaStop = q.length < 3 ? [] : pool.filter(r => !hit(r)).map(r => [r, stopText.get(r.id).find(s => s.toLowerCase().includes(q))]).filter(x => x[1]).sort((a, b) => byShort(a[0], b[0]));
  return { q, direct, viaStop };
}

// ============================== going somewhere ==============================
function go(next, { cam = null } = {}) {
  const from = depth(); camOpen = null;
  if (next.route && !route) returnCam = { center: map.getCenter(), zoom: map.getZoom() };
  if ("service" in next) service = next.service;
  const chasing = follow && turning; endChase(false);
  route = next.route ?? null; bus = next.bus ?? null; follow = false; paintFollow();
  map.scrollZoom.enable();
  busLayer.halo = bus; peek(null);
  syncMap(); showView(depth() >= from ? 1 : -1);
  openMap(route).then(cam || (() => {})).then(() => { if (chasing && !map.isEasing()) settle(); });      // nothing else moved the camera: undo the turn here
}
const depth = () => bus ? 3 : route ? 2 : service ? 1 : 0;
const fitRoute = () => route && boundsOf.has(route) && fit(boundsOf.get(route), { pad: 56 });
const fitList = () => service ? fit(join(D.routes.filter(r => r.type === service && boundsOf.has(r.id)).map(r => boundsOf.get(r.id)))) : fit(network, { pad: 24 });

const facing = e => { const h = e ? headingAt(e) : -100; if (h < -50) return ""; const d = ((Math.round(h * 180 / Math.PI) % 360) + 360) % 360; return `${compass(d)}, ${d}°`; };
const nearBus = () => tilted ? 16 : 14.2;               // in 3D, close enough to see the buildings and the bus itself
const openService = t => go({ service: t }, { cam: () => service === t && fitList() });
const openRoute = (id, move) => go({ route: id }, { cam: () => move && route === id && !bus && fitRoute() });
function openBus(id) {
  const e = fleet.get(id); if (!e) return;
  const r = routeById.get(e.b.route);
  go({ route: r ? r.id : null, bus: id }, { cam: () => bus === id && map.flyTo({ center: lngLatOf(e), zoom: Math.max(map.getZoom(), nearBus()), ...pose(), duration: 1200, curve: 1.25, easing: ease }) });
}
function up(move = true) {
  if (camOpen != null) { camOpen = null; showView(-1); return; }
  if (bus) { const r = route; go({ route: r }, { cam: () => move && (r ? route === r && !bus && fitRoute() : fitList()) }); }
  else if (route) { const c = returnCam; go({}, { cam: () => move && !route && (c ? map.easeTo({ ...c, ...pose(), duration: 800, easing: ease }) : fitList()) }); }
  else if (service) go({ service: null }, { cam: () => move && !service && !route && fitList() });
}

// ============================== tell the map what to show ==============================
let visible = new Set(), allVisible = true;
function syncMap() {
  const { q, direct, viaStop } = listed();
  visible = new Set([...direct, ...viaStop.map(x => x[0])].map(r => r.id));
  allVisible = !q && !service;
  const everyStop = $("allstops").checked, key = route ? "r:" + route + namesVer : everyStop ? "all:" + (allVisible ? "*" : [...visible].join()) + namesVer : "";
  showLines({ visible, all: allVisible, selected: route, trip: bus && fleet.get(bus)?.b.trip,
    stops: { key, list: () => {
      const ids = new Set(), ends = new Set();
      if (route) routeById.get(route).trips.forEach(t => ends.add(t.stops[0]).add(t.stops[t.stops.length - 1]));
      (route ? [routeById.get(route)] : everyStop ? D.routes.filter(r => visible.has(r.id)) : []).forEach(r => r.trips.forEach(t => t.stops.forEach(s => ids.add(s))));
      return [...ids].filter(s => D.stops[s]).map(s => [s, ...D.stops[s], stopKind(s, D.stops[s][0], ends.has(s))]);
    } } });
  $("c-route").hidden = !route;
  syncCams(); styleAll();
}
const syncCams = () => showCams({ on: camsOn, route, sel: camSel });

const selCam = sp => { if (camSel !== sp) { camSel = sp; syncCams(); } };
let hoverBus = null;
function styleAll() {
  styleBuses(e => {
    const r = routeById.get(e.b.route);
    if (!isLive(e.b) || !(r ? visible.has(r.id) : allVisible)) return [0, .4];
    if (e.b.id === bus) return [1, 1.5];
    if (e.b.id === hoverBus) return [1, 1.3];
    return route && r?.id !== route || bus && !r ? [.22, .62] : bus ? [.8, 1] : [1, 1];
  });
}
const busRgb = {};
function colourBuses() {
  fleet.forEach(e => { const k = (routeById.get(e.b.route)?.color || "#9a9a9f") + dark; e.rgb = busRgb[k] ||= hex2rgb(mapColour(k.slice(0, 7), dark)).map(v => v / 255); });
}

// ============================== the panel ==============================
// Each level is a "view". Going deeper slides the new one in from the right, going back from the left. The two list views
// are kept so their scroll position and search text are still there when you come back.
let current = null;
const kept = new Map();
const viewKey = () => camOpen != null ? "cam:" + camOpen : bus ? "bus:" + bus : route ? "route:" + route : listKey();

function showView(dir) {
  const key = viewKey(), old = current;
  if (old?.key === key) { old.update(); return; }
  if (old?.scroller) old.top = old.scroller.scrollTop;
  if (old) old.leave?.();
  const v = kept.get(key) || (camOpen != null ? camView(spotAt(camOpen)) : bus ? busView(bus) : route ? routeView(routeById.get(route)) : listView());
  v.key = key;
  if (!bus && !route && camOpen == null) kept.set(key, v);
  current = v;
  v.el.getAnimations().forEach(a => a.cancel());
  $("side").append(v.el); v.el.inert = false;
  v.update(); v.scroller.scrollTop = v.top || 0;
  pillText();
  if (!old) return;
  old.el.inert = true;
  const o = { duration: calm.matches ? 1 : 420, easing: "cubic-bezier(.32,.72,0,1)", fill: "both" };
  const out = old.el.animate([{ transform: "none", opacity: 1 }, { transform: `translate3d(${dir * -90}px,0,0)`, opacity: 0 }], { ...o, duration: o.duration * .6 });
  v.el.animate([{ transform: `translate3d(${dir * 120}px,0,0)`, opacity: 0 }, { transform: "none", opacity: 1 }], o).onfinish = e => e.target.cancel();
  out.onfinish = () => { if (current !== old) old.el.remove(); out.cancel(); };
}
function shell(backLabel, head, body) {
  const el = document.createElement("div"); el.className = "view" + (backLabel ? "" : " top");
  el.innerHTML = `<div class="bar">${backLabel ? `<button class="back" type="button" data-act="up">${ICON.back}<span>${esc(backLabel)}</span></button>` : "<span></span>"}
    <button class="round" type="button" data-act="hide" aria-label="Hide this panel" title="Hide this panel">${ICON.side}</button></div>
    <div class="head">${head}</div><div class="scroll">${body}</div>`;
  return { el, scroller: el.querySelector(".scroll"), $: s => el.querySelector(s) };
}
const put = (el, html) => { if (el && el._h !== html) { el._h = html; el.innerHTML = html; } };    // touch the page only when something changed
const feedNote = () => !polled ? "" : !live ? "The live feed is offline. Start it with: uv run live_server.py"
  : live.last_msg_age == null || live.last_msg_age > 30 ? "Waiting for buses to report in. Reconnecting…"
  : live.filling ? "Still finding buses across the city. The first pass takes about a minute." : "";

const routeRow = (r, sub) => `<button class="row" type="button" data-route="${esc(r.id)}">${badge(r)}<span class="main"><span class="name">${esc(dash(r.long))}</span>${sub ? `<small>Stops at ${esc(sub)}</small>` : ""}</span><span class="num" data-n="${esc(r.id)}"></span></button>`;

function listView() {
  const s = service;
  const v = shell(s && "All services", `<h1></h1><div class="warn" hidden></div><label class="search">${ICON.search}<input type="search" autocomplete="off" spellcheck="false" aria-label="Search" placeholder="${s ? "Search " + esc(s) : "Route number, place or stop"}"></label>`, `<div class="results"></div>`);
  const input = v.$("input"), box = v.$(".results"), k = listKey(); let timer = 0;
  input.value = query[k] || "";
  v.fill = () => {
    const { q, direct, viaStop } = listed();
    put(box, !q && !s
      ? `<div class="group">${types.map(t => `<button class="row" type="button" data-service="${esc(t.name)}"><span class="tile" style="background:${t.color};color:${t.text}">${ICON.bus}</span>
          <span class="main"><b>${esc(t.name)}</b><small>${plural(t.routes.length, "route")}</small></span><span class="num" data-t="${esc(t.name)}"></span><span class="chev">${ICON.chev}</span></button>`).join("")}</div>
          <p class="note">You can also click any line or bus on the map.<br>A bus is live while it keeps sending its position. Buses quiet for over ${QUIET} (parked, end of shift) are hidden.<br>Positions refresh every few seconds for the bus you open and, zoomed in, the buses on screen; elsewhere about every 2 minutes. Speeds are worked out from how far each bus moved, as the feed has none.</p>`
      : (direct.length ? (q ? `<h2>Routes <span>${direct.length}</span></h2>` : "") + `<div class="group">${(q ? direct : [...direct].sort(byShort)).map(r => routeRow(r)).join("")}</div>` : "") +
        (viaStop.length ? `<h2>By stop <span>${viaStop.length}</span></h2><div class="group">${viaStop.map(([r, st]) => routeRow(r, st)).join("")}</div>` : "") +
        (!direct.length && !viaStop.length ? `<div class="group empty">No route or stop matches “${esc(q)}”.</div>` : ""));
    box.querySelectorAll("[data-n],[data-t]").forEach(x => x._n = undefined);
  };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { query[k] = input.value; if (current !== v) return; v.fill(); v.scroller.scrollTop = 0; v.update(); syncMap(); }, 90); };
  v.fill();
  v.update = () => {
    const on = s ? liveByType.get(s) || 0 : liveCount, note = feedNote();
    put(v.$("h1"), `<b>${esc(s || "Transjakarta")}.</b> ` + (on ? (s ? `${plural(on, "bus", "buses")} on ${plural(types.find(t => t.name === s).routes.length, "route")}.` : `${n(on)} buses on the road right now.`)
      : note ? "Live map of every route." : polled ? "No buses on the road right now." : "Finding buses…"));
    v.$(".warn").hidden = !note; v.$(".warn").textContent = note;
    box.querySelectorAll("[data-n],[data-t]").forEach(x => {
      const c = x.dataset.n ? liveByRoute.get(x.dataset.n) || 0 : liveByType.get(x.dataset.t) || 0;
      if (x._n === c) return; x._n = c;
      x.textContent = c ? n(c) : "–"; x.classList.toggle("on", !!c); x.title = c ? plural(c, "live bus", "live buses") : "No live bus right now";
    });
  };
  return v;
}

const FEW = 5;                                           // live buses listed before "Show all"
const stopList = (t, c) => `<ol class="stops" style="--c:${c}">${t.stops.map(s => `<li>${esc(D.stops[s]?.[0] || s)}</li>`).join("")}</ol>`;
function routeView(r) {
  const trips = r.trips.map(t => {
    const mins = t.first && t.last ? toMin(t.last) - toMin(t.first) : 0, days = esc(daysLabel(D.services[t.svc] || t.svc));
    return `<div class="trip"><b>To ${esc(t.head)}</b>${t.freq.length ? t.freq.map(x => `<p>Every ${hm(x[2])}, ${esc(x[0])}–${esc(x[1])} · ${days}</p>`).join("") : `<p>Departure times not listed · ${days}</p>`}
      ${mins > 0 ? `<p>About ${hm(mins)} end to end</p>` : ""}<details data-trip="${esc(t.id)}"><summary>${plural(t.stops.length, "stop")} ${ICON.chev}</summary></details></div>`;
  }).join("");
  const v = shell(service || (query.home ? "Search results" : "All services"), `<h1></h1><div class="warn wxline" hidden></div><div class="acts"><button class="pill" type="button" data-act="image"></button></div>`,
    `<h2>Live now</h2><div class="group live"></div><h2>Schedule</h2><div class="group">${trips}</div>`);
  v.el.addEventListener("toggle", e => {                 // build a stop list only when it is opened
    const d = e.target; if (d.open && !d.querySelector("ol")) d.insertAdjacentHTML("beforeend", stopList(r.trips.find(t => t.id === d.dataset.trip), r.color));
  }, true);
  v.update = () => {
    const rows = [...fleet.values()].filter(e => e.b.route === r.id && isLive(e.b)).sort((a, b) => (a.b.head || "").localeCompare(b.b.head || "") || a.b.id.localeCompare(b.b.id));
    put(v.$("h1"), `${badge(r)} <b>${esc(dash(r.long))}.</b> ${rows.length ? plural(rows.length, "bus", "buses") + " live." : "No live bus right now."}`);
    const wx = routeWarning(r), wl = v.$(".wxline"); wl.hidden = !wx; wl.dataset.sev = wx?.sev || ""; put(wl, bolted(wx));      // a BMKG weather warning on this route
    const box = v.$(".live"), some = v.all || rows.length <= FEW + 1 ? rows : rows.slice(0, FEW);
    if (!rows.length) put(box, `<div class="empty">Buses appear here as soon as they start reporting.</div>`);
    else {
      put(box, some.map(e => `<button class="row bus" type="button" data-bus="${esc(e.b.id)}"><span class="main"><b>${esc(e.b.id)}</b><small>To ${esc(e.b.head || "–")}</small></span><span class="nx"><b></b><small></small></span><span class="chev">${ICON.chev}</span></button>`).join("") +
        (some.length < rows.length ? `<button class="row more" type="button" data-act="all">Show all ${rows.length} buses</button>` : ""));
      some.forEach((e, i) => {
        const [t, st] = box.children[i].querySelector(".nx").children, b = e.b, when = !b.next || b.eta == null ? "" : b.eta < 1 ? "Now" : b.eta + " min";
        if (t.textContent !== when) t.textContent = when;
        if (st.textContent !== (b.next || "")) st.textContent = b.next || "";
      });
    }
    imageButton(v.$('[data-act="image"]'));
  };
  return v;
}

function busView(id) {
  const r = routeOfBus();
  const v = shell(r ? "Route " + r.short : "All services", `<h1></h1><p class="quiet" hidden></p><div class="acts"><button class="pill" type="button" data-act="follow"></button>${r ? `<button class="pill" type="button" data-act="image"></button>` : ""}</div>`,
    `<div class="ride"></div><div class="camgap" hidden></div><h2 class="camnext" hidden>Next cameras <span></span></h2><div class="group camlist" hidden></div><h2>Details</h2><div class="group info"></div>`);
  v.cam = camCard(true); v.$(".ride").append(v.cam.el);
  v.ride = { cur: null, pinned: false, passedAt: 0 };
  v.leave = () => { player.stop(); selCam(null); };
  v.update = () => {
    const e = fleet.get(id), b = e.b, age = ageOf(b), on = age <= LIVE_AGE;
    ride(v, e, on);
    put(v.$("h1"), `${r ? badge(r) : ""} <b class="id">${esc(b.id)}.</b> ${on ? "To " + esc(b.head || "an unlisted stop") + "." : "No longer reporting."}`);
    v.$(".quiet").hidden = on; if (!on) put(v.$(".quiet"), `Quiet for ${ago(age)}. Buses are hidden from the map after ${QUIET} without a report.`);
    // The stops ahead, with their times, are on the live diagram; only when it isn't on screen does the next one show here
    const u = (b.ups || []).find(x => x && x[1]) || (b.next ? [null, b.next, b.eta] : null);
    const nextStop = !u || (document.body.classList.contains("img") && shownMode() === "live") ? "" :
      esc(u[1]) + (u[2] == null ? ", here now" : u[2] < 1 ? ", now" : ` · ${clock(b.recv, u[2])} · ${u[2]} min`);
    const trip = r && r.trips.find(t => t.id === b.trip);
    const plan = trip && trip.freq.length ? trip.freq.map(x => `Every ${hm(x[2])}, ${esc(x[0])}–${esc(x[1])}`).join("<br>") + "<br>" + esc(daysLabel(D.services[trip.svc] || trip.svc)) : "";
    put(v.$(".info"), [["Next stop", on && nextStop], ["Last heard", ago(age) + " ago" + (on ? `<small>checked every 3 s while open</small><small>hidden after ${LIVE_AGE / 60} min without a report</small>` : "")], ["Speed", on && speedText(e, true)], ["Route", r ? esc(dash(r.long)) : "Not in the schedule"], ["Service", esc(b.type)], ["Vehicle", VEHICLE[vehicleOf(b.id, b.type)]], ["Direction", esc(b.dir ? b.dir[0].toUpperCase() + b.dir.slice(1) : "")], ["Scheduled", plan], ["Passengers", esc(b.pax)],
      ["Facing", facing(fleet.get(b.id))], ["Position", `${b.lat.toFixed(5)}, ${b.lon.toFixed(5)}`], ["Trip", esc(b.trip)]].filter(x => x[1]).map(([a, c]) => `<div class="kv"><span>${a}</span><span>${c}</span></div>`).join(""));
    const f = v.$('[data-act="follow"]'); f.textContent = follow ? "Following" : "Follow"; f.classList.toggle("on", !follow); f.setAttribute("aria-pressed", follow);
    imageButton(v.$('[data-act="image"]'));
  };
  return v;
}

// ============================== traffic cameras in the panel ==============================
// The card: the video, its name and a line under it, the views of the spot (some junctions have 2 to 7) and, for a bus, a pin.
// Tap to play (owner, 2026-12-17: as light as possible). A camera first shows one still picture (where its source has one) and
// a play button; nothing streams until it is tapped. After that the card keeps playing as it moves on to the next cameras, until
// stop is pressed or the bus (or camera) is left: `watch` lives on the card, and the card lives as long as its panel.
// PLAY is optically centred: the triangle's middle of mass, not its box, sits on the circle's centre
const PLAY = svg('<path d="M6.100 2.500v15l13-7.500z" fill="currentColor" stroke="none"/>', 36), STOP = svg('<rect x="5.500" y="5.500" width="9" height="9" rx="1.500" fill="currentColor" stroke="none"/>', 14);
function camCard(pin) {
  const el = document.createElement("div"); el.className = "camcard";
  el.innerHTML = `<div class="vid"><video class="on" muted playsinline disablepictureinpicture></video><video muted playsinline disablepictureinpicture></video><img class="still" alt="" hidden><span class="live"></span>
    <button class="playbtn" type="button" data-act="camplay"><span>${PLAY}</span>Watch live</button><button class="stopbtn" type="button" data-act="camstop" aria-label="Stop the video" title="Stop the video">${STOP}</button>
    <div class="vfoot"><b></b><small></small></div><p class="msg" hidden></p></div>
    <div class="under"><div class="seg views"></div>${pin ? `<button class="round pin" type="button" data-act="pin" aria-pressed="false" title="Keep this camera">${ICON.pin}</button>` : ""}</div>`;
  const q = s => el.querySelector(s), [v1, v2] = el.querySelectorAll("video"), img = q(".still");
  const c = { el, spot: null, view: 0, watch: false, pic: null,
    show(sp, view, name, sub) {
      c.spot = sp; c.view = view;
      put(q(".views"), sp.v.length > 1 ? sp.v.map((_, k) => `<button type="button" data-view="${k}" class="${k === view ? "on" : ""}" aria-pressed="${k === view}">View ${k + 1}</button>`).join("") : "");
      q(".views").hidden = sp.v.length < 2;
      put(q(".vfoot b"), esc(name)); put(q(".vfoot small"), esc(sub));
      const id = sp.v[view];
      if (c.watch) { player.bind(v1, v2); if (!document.hidden && !hide1) player.play(id); }
      else {
        if (player.cam) player.stop();
        if (c.pic?.id !== id) {                          // this camera's picture: one download, not a stream
          c.pic = { id, at: 0 }; img.hidden = true; img.removeAttribute("src");
          stillOf(id).then(s => { if (c.pic?.id !== id || !s) return; img.onload = () => { if (c.pic?.id === id) { c.pic.at = s.at; img.hidden = false; c.paint(); } }; img.src = s.url; });
        }
      }
      c.paint();
    },
    paint() {
      el.classList.toggle("watching", c.watch);
      if (!c.watch) {
        const age = c.pic?.at ? Math.round((Date.now() - c.pic.at) / 1000) : null;
        put(q(".live"), age == null ? "" : `Picture <em>· ${age < 5 ? "just now" : age < 90 ? age + " s ago" : Math.round(age / 60) + " min ago"}</em>`);
        q(".live").className = "live pic"; q(".live").hidden = age == null; q(".vid").classList.remove("frozen"); q(".msg").hidden = true;
        return;
      }
      img.hidden = true; q(".live").hidden = false;
      const st = player.cam === c.spot?.v[c.view] ? player.state : "loading", lag = player.lag();
      put(q(".live"), st === "playing" ? `LIVE <em>· ${lag == null || lag < 4 ? "a few seconds" : Math.round(lag / 5) * 5 + " s"} behind</em>` : st === "error" ? "OFFLINE" : st === "switching" ? "Loading next camera" : "Loading");
      q(".live").className = "live " + st; q(".vid").classList.toggle("frozen", st === "switching");
      q(".msg").hidden = st !== "error"; q(".msg").textContent = "This camera isn't sending video right now.";
    },
  };
  return c;
}
player.onchange = () => current?.cam?.paint();
const GAP = 3000;                                        // metres: further than this, the card waits instead of showing a camera the bus won't reach for a while
const HOLD = 10;                                         // seconds the card stays on a passed camera, on top of the video's own delay
const samePass = (a, b) => a && b && a.spot === b.spot && Math.abs(a.d - b.d) < 400;      // by distance ahead, not place on the road: a bus can switch roads (see roadOf)
// The camera the bus is driving towards. When the bus has passed it, the card waits until the (late) video should have shown it, then moves on.
function ride(v, e, on) {
  const R = v.ride, list = on ? camsAhead(e) : null, now = performance.now(), box = v.$(".ride"), gap = v.$(".camgap"), head = v.$(".camnext"), rows = v.$(".camlist");
  if (!list) {                                           // quiet, or nowhere near any road of its route: say so rather than leave a hole
    box.hidden = head.hidden = rows.hidden = true; gap.hidden = !on; if (player.cam) player.stop(); selCam(null);
    put(gap, `${camGlyph(26)}<b>No camera for now</b>This bus is away from its route's roads, so it is not clear which camera it will pass.`); return;
  }
  const lag = player.lag() ?? 30, hold = (lag + HOLD) * 1000, ahead = list.find(p => p.d > -15);
  let cur = R.cur && list.find(p => samePass(p, R.cur));
  if (cur && cur.d <= -15) R.passedAt ||= now;
  if (!R.pinned) {
    if (cur && cur.d <= -15 && now - R.passedAt > hold) cur = null;
    else if (cur && cur.d > 0 && ahead && !samePass(ahead, cur)) cur = null;      // the bus jumped past it, or a nearer one is ahead
    if (!cur) cur = ahead || null;
  }
  if (!samePass(cur, R.cur)) { R.view = 0; R.passedAt = cur && cur.d <= -15 ? now : 0; }
  R.cur = cur;
  const waiting = !cur || (!R.pinned && cur.d > GAP);
  box.hidden = waiting; gap.hidden = !waiting;
  if (waiting) {
    if (player.cam) player.stop(); selCam(null);
    put(gap, !list.length ? `${camGlyph(26)}<b>No traffic cameras on this trip</b>` : !cur ? `${camGlyph(26)}<b>No more cameras on this trip</b>` :
      `${camGlyph(26)}<b>No camera for ${far(cur.d)}</b>Next: ${esc(cur.spot.n)}, ${soon(secondsTo(e, cur.d))}<button class="pill" type="button" data-act="camwatch">Watch now</button>`);
  } else {
    let sub;
    if (cur.d > 30) sub = `in ${far(cur.d)} · ${soon(secondsTo(e, cur.d))}`;
    else if (cur.d > -15) sub = "Bus is passing now";
    else if (now - R.passedAt < hold) { const left = (R.passedAt + lag * 1000 - now) / 1000; sub = left > 3 ? `Bus should appear in ~${Math.ceil(left / 5) * 5} s` : "Bus should be on screen now"; }
    else sub = `Bus passed here, ${far(-cur.d)} back`;
    v.cam.show(cur.spot, Math.min(R.view, cur.spot.v.length - 1), cur.spot.n, sub);
    const pin = v.$(".pin"); pin.classList.toggle("on", R.pinned); pin.setAttribute("aria-pressed", R.pinned); pin.title = R.pinned ? "Follow the bus again" : "Keep this camera";
    selCam(cur.spot);
  }
  const next = list.filter(p => p.d > Math.max(-15, cur ? cur.d : -15) && !samePass(p, cur));
  head.hidden = rows.hidden = !next.length;
  put(head.querySelector("span"), next.length > 3 ? `· ${next.length} on the way` : "");
  put(rows, next.slice(0, 3).map(p => `<button class="camrow" type="button" data-spot="${p.spot.i}" data-s="${p.s.toFixed(1)}">${camGlyph(18)}<span>${esc(p.spot.n)}</span><time>${far(p.d)} · ${soon(secondsTo(e, p.d))}</time></button>`).join(""));
}
function camView(sp) {
  const back = bus || (route ? "Route " + routeById.get(route).short : service || (query.home ? "Search results" : "All services"));
  const rs = sp.r.map(id => routeById.get(id)).filter(Boolean).sort(byShort);
  const v = shell(back, `<h1></h1>`, `<div class="ride"></div><h2>Routes past this camera <span>${rs.length}</span></h2><div class="group">${rs.map(r => routeRow(r)).join("")}</div>
    <p class="note">Video from ${esc(sp.src || "the city's cameras")}. Tap the picture to watch it live.</p>`);
  v.cam = camCard(false); v.$(".ride").append(v.cam.el); v.view = 0;
  v.leave = () => { player.stop(); selCam(null); };
  v.update = () => {
    put(v.$("h1"), `<b>${esc(sp.n)}.</b> Traffic camera${sp.v.length > 1 ? `, ${sp.v.length} views` : ""}.`);
    v.cam.show(sp, v.view, sp.n, sp.src || ""); selCam(sp);
  };
  return v;
}
function openCam(i) { if (camOpen === i) return; camOpen = i; peek(null); showView(1); }
document.addEventListener("visibilitychange", () => player.pause(document.hidden || hide1));

$("side").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  const d = b.dataset;
  if (d.view && current.cam) { const k = +d.view; current.ride ? current.ride.view = k : current.view = k; current.update(); return; }
  if (d.spot && current.ride) { const R = current.ride, p = camsAhead(fleet.get(bus))?.find(x => x.spot.i === +d.spot && Math.abs(x.s - +d.s) < 1); if (p) { R.cur = p; R.pinned = true; R.view = 0; R.passedAt = 0; current.update(); } return; }
  if (d.act === "pin" && current.ride) { current.ride.pinned = !current.ride.pinned; current.update(); return; }
  if (d.act === "camwatch" && current.ride) { current.ride.pinned = true; if (current.cam) current.cam.watch = true; current.update(); return; }
  if (d.act === "camplay" && current.cam) { current.cam.watch = true; current.update(); return; }
  if (d.act === "camstop" && current.cam) { current.cam.watch = false; current.cam.pic = null; player.stop(); current.update(); return; }
  if (d.service) openService(d.service);
  else if (d.route) openRoute(d.route, true);
  else if (d.bus) openBus(d.bus);
  else if (d.act === "all") { current.all = true; current.update(); }
  else if (d.act === "up") up();
  else if (d.act === "hide") setHide1(true);
  else if (d.act === "image") setHide2(!hide2);
  else if (d.act === "follow") setFollow(!follow);
});
$("side").addEventListener("pointerover", e => peek(e.target.closest("[data-route]")?.dataset.route || null));
$("side").addEventListener("pointerleave", () => peek(null));

// ============================== layout: what covers the map ==============================
// The right-hand panel shows the route as our live diagram, or as the official picture.
let image = null, imageFor = null, imageIndex = 0;       // image: the loaded official picture for the focused route, or null
let mode = "live";
try { if (localStorage.getItem("tj.mapMode") === "original") mode = "original"; } catch (e) {}
const pictures = () => routeImages[route] || [];
const shownMode = () => mode === "original" && pictures().length ? "original" : "live";
const BAR = 56;
const sheet = matchMedia("(max-width: 760px)");
function layout(move = true) {
  const m = shownMode(), showImg = !!(route && !hide2 && (m === "live" ? lineInfo() : image)), s2 = $("side2"), g = sheet.matches ? 8 : 16;
  document.body.classList.toggle("hide1", hide1); document.body.classList.toggle("img", showImg);
  if (route) s2.dataset.mode = m;
  $("side").inert = hide1; s2.inert = !showImg;
  if (showImg && !sheet.matches) {                        // exactly as wide as the whole image needs, so no empty strip beside it
    s2.style.width = Math.round(Math.max(280, Math.min(520, innerWidth * .36, (innerHeight - 2 * g - BAR) * viewer.ratio))) + "px";
    if (m === "live") s2.style.width = Math.min(lineWidth(), innerWidth * .36) + "px";
  }
  const next = { left: hide1 || sheet.matches ? 0 : 380 + g, right: showImg && !sheet.matches ? parseInt(s2.style.width) + g : 0, top: 0, bottom: sheet.matches && !hide1 ? Math.round(innerHeight * .5) + g : 0 };
  const st = document.documentElement.style;
  st.setProperty("--in-l", next.left + "px"); st.setProperty("--in-r", next.right + "px"); st.setProperty("--in-b", next.bottom + "px");
  setInset(next, move);
  placeWx();
}
const save = (k, v) => { try { localStorage.setItem(k, v ? "1" : "0"); } catch (e) {} };
function setHide1(v) { hide1 = v; save("tj.hideList", v); player.pause(v || document.hidden); pillText(); layout(); (v ? $("show1") : current.$("button")).focus({ preventScroll: true }); }
function setHide2(v) { hide2 = v; save("tj.hideImage", v); layout(); current.update(); }
function pillText() {
  const r = route && routeById.get(route);
  put($("show1"), ICON.side + (r ? badge(r) : "") + `<span>${esc(bus || (r ? dash(r.long) : service || "Transjakarta"))}</span>`);
}
function imageButton(b) {
  if (!b) return;
  b.textContent = hide2 ? "Show route map" : "Hide route map";
}

// Gets the panel ready before the camera moves, so it opens at its final width and the camera moves only once.
function openMap(id, index = 0) {
  showLine(id ? routeById.get(id) : null); updateLine(bus);
  paintMode();
  if (!id || shownMode() === "live") { if (imageFor !== id) imageFor = image = null; layout(false); return Promise.resolve(); }
  if (id === imageFor && index === imageIndex && image) { layout(false); return Promise.resolve(); }
  imageFor = id; imageIndex = index; image = null;
  const list = pictures(), tabs = $("imgtabs"), im = new Image(); im.src = "/route-images/" + encodeURIComponent(list[index].file);
  let late = false;                                      // slow picture: let the camera go first, then make room for it
  const ready = im.decode().then(() => {
    if (imageFor !== id || imageIndex !== index) return;
    image = im;
    tabs.hidden = list.length < 2;                       // a few routes have two maps, e.g. Mikrotrans and Layanan AMARI
    put(tabs, list.map((x, i) => `<button type="button" data-i="${i}" class="${i === index ? "on" : ""}">${esc(x.label)}</button>`).join(""));
    layout(late);
    viewer.show(im, "Official map of route " + routeById.get(id).short);
  }).catch(() => { if (imageFor === id) { mode = "live"; paintMode(); layout(late); } });
  return Promise.race([ready, new Promise(r => setTimeout(() => { late = true; if (!image) layout(false); r(); }, 250))]);
}
function paintMode() {
  $("mapmode").querySelectorAll("button").forEach(b => {
    const on = b.dataset.v === shownMode(); b.classList.toggle("on", on); b.setAttribute("aria-pressed", on);
    if (b.dataset.v === "original") { b.disabled = !!route && !pictures().length; b.title = b.disabled ? "There is no official map for this route" : ""; }
  });
}
$("mapmode").onclick = e => {
  const b = e.target.closest("button"); if (!b || b.dataset.v === shownMode()) return;
  mode = b.dataset.v; try { localStorage.setItem("tj.mapMode", mode); } catch (err) {}
  const id = route; openMap(id).then(() => { if (route === id) map.easeTo({ ...pose(), duration: 500, easing: ease }); });
};
$("imgtabs").onclick = e => { const b = e.target.closest("[data-i]"); if (b) openMap(route, +b.dataset.i); };
onLineClick(id => openBus(id), center => { if (follow) setFollow(false); map.flyTo({ center, zoom: Math.max(map.getZoom(), 15), ...pose(), duration: 1000, curve: 1.25, easing: ease }); });
$("hide2").onclick = () => setHide2(true);
$("show1").onclick = () => setHide1(false);

// ============================== follow a bus ==============================
// Two ways: the map turns so the bus always heads up the screen (like car navigation), or the map stays as it is. Both keep the bus in place.
let zoomTo = null, turning = true, cam = null;                          // cam: the follow camera between frames
try { turning = localStorage.getItem("tj.follow") !== "fixed"; } catch (e) {}
let preferred = turning;                                 // turning by hand only lasts until you follow the next bus
const ahead = e => { const h = headingAt(e, performance.now(), 30); return h < -50 ? map.getBearing() : h * 180 / Math.PI; };      // degrees; looks 30 m up and down the road, so it is calm
const angle = d => ((d + 180) % 360 + 360) % 360 - 180;
function paintFollow() {
  $("followbar").classList.toggle("on", follow); $("followbar").inert = !follow;
  $("followbar").querySelectorAll("button").forEach(b => { const on = (b.dataset.v === "turn") === turning; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
  $("c-north").hidden = !tilted && !(follow && turning);
  placeWx();
}
function setFollow(v, ease2 = true) {
  const was = follow && turning; if (v && !follow) turning = preferred; follow = v; cam = null; zoomTo = null;
  v ? map.scrollZoom.enable({ around: "center" }) : map.scrollZoom.enable();
  if (v) {
    const e = fleet.get(bus); if (turning) setChase(ahead(e)); else endChase(false);
    map.easeTo({ center: lngLatOf(e), zoom: Math.max(map.getZoom(), turning ? tilted ? 16.4 : 15.6 : nearBus()), ...pose(), duration: 1000, easing: ease });
  } else if (was) { endChase(true); ease2 ? settle() : map.once("moveend", () => { if (!follow && !map.isMoving()) settle(); }); }      // after a drag, wait until it is over
  paintFollow(); current.update();
}
function setTurning(v) {
  if (v === turning) return;
  turning = preferred = v; try { localStorage.setItem("tj.follow", v ? "turn" : "fixed"); } catch (e) {}
  if (follow) setFollow(true); else paintFollow();
}
function holdMap() {                                     // turning the map by hand while it follows the bus round: you take over the angle
  if (!follow || !turning) return;
  turning = false; endChase(true); cam = null; paintFollow();
}
$("followbar").onclick = e => { const b = e.target.closest("button"); if (b) setTurning(b.dataset.v === "turn"); };
map.on("rotatestart", e => { if (e.originalEvent) holdMap(); });
map.on("dragstart", () => { if (follow) setFollow(false, false); });

// Once per frame. `x, y` is how far the camera still is from the bus; it fades to nothing, so zooming or a jump in the feed never makes it snap.
busLayer.beforeFrame = () => {
  if (!follow || !bus || map.isMoving()) { cam = null; return; }
  const now = performance.now(), e = fleet.get(bus), p = posAt(e, now), v = viewNow();
  if (!cam) cam = { x: v.cx - p[0], y: v.cy - p[1], p, t: now };
  const dt = Math.min(100, now - cam.t), k = Math.exp(-dt / 220), z = map.getZoom(), to = {};
  if (Math.hypot(p[0] - cam.p[0], p[1] - cam.p[1]) * v.world > 60) { cam.x += cam.p[0] - p[0]; cam.y += cam.p[1] - p[1]; }
  cam.x *= k; cam.y *= k; cam.p = p; cam.t = now;
  const x = p[0] + cam.x, y = p[1] + cam.y; let go = Math.hypot(x - v.cx, y - v.cy) * v.world > .02;
  if (turning) { const b = map.getBearing(), d = angle(ahead(e) - b); if (Math.abs(d) > .02) { to.bearing = b + d * (1 - Math.exp(-dt / 650)); setChase(to.bearing); go = true; } }
  else { const b = map.getBearing(), d = angle(pose().bearing - b); if (Math.abs(d) > .02) { to.bearing = b + d * (1 - k); go = true; } }
  const top = map.getPadding().top, want = pose().padding; if (Math.abs(want.top - top) > .2) { to.padding = { ...want, top: want.top + (top - want.top) * k }; go = true; }
  if (zoomTo != null) { const d = zoomTo - z; if (Math.abs(d) < .002) zoomTo = null; else { to.zoom = z + d * (1 - Math.exp(-dt / 110)); go = true; } }
  if (go) map.jumpTo({ center: new maplibregl.MercatorCoordinate(x + ORIGIN[0], y + ORIGIN[1]).toLngLat(), ...to });
};

// ============================== pointer on the map ==============================
const tip = $("tip"), canvas = map.getCanvas();
let pt = null, hoverRaf = 0, hoverKey = "";
function lineAt(p, r = 5) {
  const hit = map.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: ["sel", "routes"] })[0];
  return hit && hit.properties;
}
function camAt(p) { const r = 7, f = map.getSource("cams") && map.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: ["cam-sel", "cam-icons"] })[0]; return f ? spotAt(f.properties.i) : null; }
function stopAt(p) { const r = 6, f = map.getSource("stops") && map.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: ["stop-icons", "stop-ends"] })[0]; return f && f.properties; }
// Text colour on a route's own colour: the official one, unless it is too faint for small text (white on the light greens is).
const lum = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
const inkOn = r => contrast(r.color, r.text) >= 4 ? r.text : ["#ffffff", "#1d1d1f"].sort((a, b) => contrast(r.color, b) - contrast(r.color, a))[0];
// The vehicle most of a route's live buses are; with none live, the usual one of its service.
function usualModel(r) {
  const k = new Map(); let best = null;
  fleet.forEach(e => { if (e.b.route === r.id && isLive(e.b)) k.set(e.kind, (k.get(e.kind) || 0) + 1); });
  k.forEach((c, kind) => { if (best == null || c > k.get(best)) best = kind; });
  return best == null ? vehicleOf("", r.type) : MODELS[best];
}
// Tooltip: a title band (the route's colour, or grey for a stop) over a plain body. Bus, line and stop share the layout.
const band = (r, txt) => `<div class="band"${r ? ` style="background:${r.color};color:${inkOn(r)}"` : ""}>${txt}</div>`;
const routeBand = (r, id) => band(r, r ? `<b class="code">${esc(r.short)}</b><span>${esc(dash(r.long))}</span>` : `<b class="code">${esc(id || "?")}</b>`);
const tipBody = (model, txt) => `<div class="body">${model ? `<i class="veh" style="background-image:url(buses/${model}.webp)"></i>` : ""}<span>${txt}</span></div>`;
// How fast a bus is going: buses.js measures it from how far it moved between its last two reports (the feed has no speed).
// Buses on screen report every ~10 s; elsewhere the server only sweeps every ~2 min, so those are an average over that time.
// "" when unknown or out of date. long: with how it was measured (the Details list); short: one line (the hover card).
function speedText(e, long) {
  const s = e.speed; if (!s || e.b.recv - s.at > 60 || !isLive(e.b)) return "";
  const k = Math.round(s.kmh), avg = s.dt > 45, over = avg ? `${Math.round(s.dt / 60)} min` : `${Math.round(s.dt)} s`;
  if (k < 2) return e.b.cur ? "At a stop" : "Not moving";
  return long ? `${avg ? "~" : ""}${k} km/h<small>${avg ? "average over the last " : "from how far it moved in the last "}${over}</small>`
              : `<b>${avg ? "~" : ""}${k} km/h</b>${avg ? `, ${over} average` : ""}`;
}
const busTip = e => { const b = e.b, r = routeById.get(b.route), sp = speedText(e, false); return routeBand(r, b.route) + tipBody(MODELS[e.kind], `<b>${esc(b.id)}</b> to ${esc(b.head || "–")}${b.next ? `<small>Next: ${esc(b.next)}${b.eta != null ? `, ${b.eta} min` : ""}</small>` : ""}${sp ? `<small>${sp}</small>` : ""}<small>${VEHICLE[MODELS[e.kind]]}</small>`); };
const lineTip = r => routeBand(r) + tipBody(usualModel(r), `<b>${!live ? "No live data" : liveByRoute.get(r.id) ? plural(liveByRoute.get(r.id), "bus", "buses") + " live" : "No bus live right now"}</b><small>${esc(r.type)}</small>`);
const TIP_ROUTES = 6;      // badges shown on a stop before "+n"
const stopTip = s => { const rs = routesAt.get(s.id) || [];
  return band(null, `${glyph(s.kind, 16)}<span>${{ terminal: "Terminus", station: "BRT station", stop: "Bus stop" }[s.kind]}</span>`) +
    tipBody(null, `<b>${esc(s.name)}</b>${rs.length ? `<span class="routes">${rs.slice(0, TIP_ROUTES).map(badge).join("")}${rs.length > TIP_ROUTES ? `<small>+${rs.length - TIP_ROUTES}</small>` : ""}</span>` : ""}`); };
const camTip = sp => { const rs = sp.r.map(id => routeById.get(id)).filter(Boolean).sort(byShort);
  return band(null, `${camGlyph(16)}<span>Traffic camera${sp.v.length > 1 ? ` · ${sp.v.length} views` : ""}</span>`) +
    tipBody(null, `<b>${esc(sp.n)}</b><small>${esc(sp.src)}</small>${rs.length ? `<span class="routes">${rs.slice(0, TIP_ROUTES).map(badge).join("")}${rs.length > TIP_ROUTES ? `<small>+${rs.length - TIP_ROUTES}</small>` : ""}</span>` : ""}`); };
function hover() {
  hoverRaf = 0;
  let key = "", html = "", rid = null, hb = null;
  if (pt && !map.isMoving()) {
    const id = busAt(pt);
    if (id) { hb = id; key = "b" + id; html = busTip(fleet.get(id)); }
    else {
      const s = stopAt(pt), c = !s && camAt(pt), l = !s && !c && lineAt(pt);
      if (s) { key = "s" + s.id; html = stopTip(s); }
      else if (c) { key = "c" + c.i; html = camTip(c); }
      else if (l) { rid = l.rid; key = "l" + l.rid; html = lineTip(routeById.get(l.rid)); }
    }
  }
  if (key) {
    put(tip, html);
    const w = tip.offsetWidth, h = tip.offsetHeight;      // kept clear of the panels and of the buttons on the right (68 px)
    tip.style.transform = `translate3d(${Math.round(Math.max(inset.left + 8, Math.min(innerWidth - inset.right - 68 - w, pt.x - w / 2)))}px,${Math.round(pt.y - h - 16 < 8 ? pt.y + 20 : pt.y - h - 16)}px,0)`;
  }
  if (key === hoverKey) return;
  hoverKey = key;
  tip.classList.toggle("on", !!key); canvas.style.cursor = key ? "pointer" : "";
  peek(rid);
  if (hb !== hoverBus) { hoverBus = hb; styleAll(); }
}
const queueHover = () => { if (!hoverRaf) hoverRaf = requestAnimationFrame(hover); };
map.on("mousemove", e => { pt = e.point; queueHover(); });
map.on("mouseout", () => { pt = null; queueHover(); });
map.on("movestart", queueHover);
map.on("click", e => {
  const id = busAt(e.point);
  if (id) { id === bus ? up(false) : openBus(id); return; }
  const c = !stopAt(e.point) && camAt(e.point);
  if (c) { openCam(c.i); return; }
  if (camOpen != null && !lineAt(e.point)) { up(false); return; }
  const l = lineAt(e.point);
  if (l) { if (l.rid !== route || bus) openRoute(l.rid, false); return; }
  if (!stopAt(e.point) && route) up(false);              // empty map: one level up, without moving the map
});

// ============================== controls ==============================
[["c-route", "route"], ["c-home", "home"], ["c-in", "plus"], ["c-out", "minus"], ["c-opts", "opts"], ["c-src", "info"], ["hide2", "close"], ["imgzoomin", "plus"], ["imgzoomout", "minus"]].forEach(([id, k]) => $(id).innerHTML = ICON[k]);
const zoomBy = d => { zoomTo = Math.min(18, Math.max(map.getMinZoom(), (zoomTo ?? map.getZoom()) + d)); if (follow) return;      // the follow camera zooms by itself
  map.easeTo({ ...pose(), zoom: zoomTo, duration: 420, easing: ease }); };
map.on("moveend", () => { if (!follow) zoomTo = null; });
map.on("zoomstart", e => { if (e.originalEvent) zoomTo = null; });
$("c-in").onclick = () => zoomBy(1); $("c-out").onclick = () => zoomBy(-1);
$("c-home").onclick = () => { endChase(false); if (follow) setFollow(false); fit(network, { pad: 24 }); };
$("c-route").onclick = () => { endChase(false); if (follow) setFollow(false); fitRoute(); };
// 2D / 3D. In 3D the compass shows north: drag it to turn and tilt the map, click it to face north again.
const north = $("c-north"); north.innerHTML = ICON.north;
const paintTilt = () => { $("c-3d").textContent = tilted ? "2D" : "3D"; $("c-3d").title = tilted ? "Back to the flat map" : "Tilt the map and raise the buildings"; $("c-3d").setAttribute("aria-label", tilted ? "Switch to 2D" : "Switch to 3D"); paintFollow(); };
paintTilt();
$("c-3d").onclick = () => {                               // zoomed out, frame the same thing again for the new angle; close up, stay where you are
  const far = map.getZoom() < 12.5 || (route && !bus && map.getZoom() < 14);
  setTilt(!tilted, far && !follow ? (route ? boundsOf.get(route) : service ? null : network) : null); paintTilt();
};
const spin = () => { north.firstChild.style.transform = `rotateX(${map.getPitch() * .7}deg) rotate(${-map.getBearing()}deg)`; };
map.on("rotate", spin); map.on("pitch", spin); spin();
let grab = null;
north.onpointerdown = e => { north.setPointerCapture(e.pointerId); grab = { x: e.clientX, y: e.clientY, b: map.getBearing(), p: map.getPitch(), moved: false }; };
north.onpointermove = e => {
  if (!grab || !tilted) return; const dx = e.clientX - grab.x, dy = e.clientY - grab.y;
  if (grab.moved ||= Math.hypot(dx, dy) > 4) { holdMap(); turn(grab.b + dx * .6, grab.p - dy * .35); }
};
north.onpointerup = north.onpointercancel = () => { setTimeout(() => grab = null); };
north.onclick = () => { if (grab?.moved) return; holdMap(); tilted ? turn(0, map.getPitch(), 600) : map.easeTo({ ...pose(), duration: 600, easing: ease }); };
// Map options and Sources: two cards that open from the buttons at the bottom right, one at a time
const card = (id, btn) => v => { $(id).classList.toggle("on", v); $(id).inert = !v; $(btn).setAttribute("aria-expanded", v); };
const opts = card("opts", "c-opts"), srcs = card("srcs", "c-src");
opts(false); srcs(false);
$("c-opts").onclick = () => { srcs(false); opts(!$("opts").classList.contains("on")); };
$("c-src").onclick = () => { opts(false); srcs(!$("srcs").classList.contains("on")); };
document.addEventListener("pointerdown", e => { if (!e.target.closest("#opts, #c-opts")) opts(false); if (!e.target.closest("#srcs, #c-src")) srcs(false); });
const paintTheme = () => $("theme").querySelectorAll("button").forEach(b => { b.classList.toggle("on", (b.dataset.v === "dark") === dark); b.setAttribute("aria-pressed", (b.dataset.v === "dark") === dark); });
$("theme").onclick = e => { const b = e.target.closest("button"); if (!b) return; setTheme(b.dataset.v === "dark"); paintTheme(); colourBuses(); uploadBuses(); redrawLine(); };
paintTheme();
$("showlive").onchange = e => { busLayer.show = e.target.checked; redrawBuses(); };
$("allstops").onchange = () => D && syncMap();
$("showcams").checked = camsOn;
try { $("showwx").checked = localStorage.getItem("tj.wxChips") !== "0"; } catch (e) {}
$("showwx").onchange = e => showChips(e.target.checked);
$("showcams").onchange = e => { camsOn = e.target.checked; try { localStorage.setItem("tj.cams", camsOn ? "1" : "0"); } catch (err) {} syncCams(); };
document.addEventListener("keydown", e => {
  const typing = e.target.matches("input[type=search]");
  if (e.key === "/" && !typing && D && !route && !hide1) { e.preventDefault(); current.$("input").focus(); }
  if (e.key !== "Escape" || !D) return;
  if ($("opts").classList.contains("on")) opts(false);
  else if ($("srcs").classList.contains("on")) srcs(false);
  else if (!(typing && e.target.value)) up();            // Esc in a search field first clears it (the browser does that)
});
addEventListener("resize", () => layout(false));

// ============================== live feed ==============================
let since = 0;
// Stop names from the live feed win over the timetable's (matched by stop id), so a renamed stop shows its new name
// without waiting for a new GTFS file. The server sends only the names that differ.
let namesVer = 0;
const timetableName = new Map();
function useLiveNames(names) {
  let changed = false;
  new Set([...Object.keys(names), ...timetableName.keys()]).forEach(id => {
    if (!D.stops[id]) return;
    const want = names[id] ?? timetableName.get(id);
    if (want === D.stops[id][0]) return;
    if (!timetableName.has(id)) timetableName.set(id, D.stops[id][0]);
    D.stops[id][0] = want; changed = true;
  });
  if (!changed) return;
  namesVer++; forgetNames();
  D.routes.forEach(r => stopText.set(r.id, [...new Set(r.trips.flatMap(t => t.stops.map(s => D.stops[s]?.[0] || "")))]));
  syncMap(); redrawLine();
}
async function poll() {
  try {
    // where we are looking, so the server refreshes this area often (km: from the centre to a corner of the screen)
    const c = map.getCenter(), view = `${c.lat.toFixed(4)},${c.lng.toFixed(4)},${(c.distanceTo(map.getBounds().getNorthEast()) / 1000).toFixed(1)}`;
    const res = await fetch(`/api/live?since=${since}&view=${view}${bus ? "&bus=" + encodeURIComponent(bus) : ""}`, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    const j = await res.json();
    live = j; setServerTime(j.ts); setFull(j.full || null);
    if (j.names) useLiveNames(j.names);
    j.buses.forEach(ingest);
    since = Math.max(0, j.ts - 3);                        // small overlap so nothing is missed
  } catch (e) { live = null; }
  polled = true;
  liveCount = 0; liveByRoute = new Map(); liveByType = new Map();
  fleet.forEach(e => {
    if (!isLive(e.b)) return;
    liveCount++;
    const r = routeById.get(e.b.route); if (!r) return;
    liveByRoute.set(r.id, (liveByRoute.get(r.id) || 0) + 1); liveByType.set(r.type, (liveByType.get(r.type) || 0) + 1);
  });
  colourBuses(); styleAll(); current.update(); if (document.body.classList.contains("img")) updateLine(bus);
  if (hoverKey[0] === "b") queueHover();
  setTimeout(poll, document.hidden ? 10000 : 1000);      // rest while the tab is in the background
}

// ============================== start ==============================
Promise.all([fetch("data.json").then(r => r.json()), fetch("route_images.json").then(r => r.ok ? r.json() : {}).catch(() => ({})), fetch("cctv.json").then(r => r.ok ? r.json() : null).catch(() => null)]).then(([d, imgs, cams]) => {
  D = d; routeImages = imgs; initRoads(d); initLine(d); setCams(initCams(cams));
  routeById = new Map(D.routes.map(r => [r.id, r]));
  D.routes.forEach(r => stopText.set(r.id, [...new Set(r.trips.flatMap(t => t.stops.map(s => D.stops[s]?.[0] || "")))]));
  D.routes.forEach(r => new Set(r.trips.flatMap(t => t.stops)).forEach(s => routesAt.has(s) ? routesAt.get(s).push(r) : routesAt.set(s, [r])));
  routesAt.forEach(rs => rs.sort(byShort));
  const g = new Map();
  D.routes.filter(r => r.trips.length).forEach(r => g.has(r.type) ? g.get(r.type).push(r) : g.set(r.type, [r]));
  // A service's tile takes the colour most of its routes share (a tie goes to the colour met first in the file)
  const usual = routes => { const n = new Map(); routes.forEach(r => n.set(r.color.toUpperCase(), (n.get(r.color.toUpperCase()) || 0) + 1));
    const top = [...n].reduce((a, b) => b[1] > a[1] ? b : a)[0]; return routes.find(r => r.color.toUpperCase() === top); };
  types = [...g].map(([name, routes]) => { const u = usual(routes); return { name, routes, color: u.color, text: u.text }; }).sort((a, b) => b.routes.length - a.routes.length);
  buildLines(D);
  network = join([...boundsOf.values()]);
  const w = network[2] - network[0], h = network[3] - network[1];
  layout(false);
  map.jumpTo({ ...cameraFor(network, 24), ...pose() });
  map.setMinZoom(cameraFor(network, 24, { pitch: 0, bearing: 0 }).zoom - .6);
  map.setMaxBounds([[network[0] - w, network[1] - h], [network[2] + w, network[3] + h]]);
  syncMap(); showView(1);
  poll();
  initWeather(D, { onChange: () => current?.update(), state: () => ({ follow, hide1 }) });
  setTimeout(warm, 3000);                                // fetch the video player early, so the first camera only waits for its video
}).catch(e => { console.error(e); $("side").innerHTML = `<div class="view"><div class="head" style="padding-top:28px"><h1><b>Transjakarta.</b> The route data could not be loaded.</h1><div class="warn">Open this page through the server: uv run live_server.py</div></div></div>`; });

// For poking around in the browser console (and for tests)
window.tj = { player, camsAhead, openCam, lineInfo, headingAt, posAt, map, setTilt, fleet, openRoute, openBus, setHide2, lngLatOf, viewNow, screenOf, get state() { return { service, route, bus, camOpen, follow, turning, hide1, hide2, inset, view: current, liveByRoute }; } };
