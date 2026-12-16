// The live line diagram: our own version of the official route poster, with every bus drawn where it is along the line.
//
// 1. Pick what to draw. A route can have a dozen trip variants, and some trips are a loop (there and back). Every trip is
//    cut into one-way legs, legs are sorted into two directions, and each direction shows the leg that covers most service.
// 2. Place a bus. The feed says which stop is next and whether the bus is standing at one; its position along the road
//    between the two stops gives the exact spot. Buses on a variant are matched through the stops they share with the line.
import { map, dark, mapColour } from "./map.js";
import { fleet, isLive, lngLatOf } from "./buses.js";
import { glyph, stopKind } from "./icons.js";
import { MODELS, VEHICLE } from "./vehicles.js";
import { X, Y, at, dist, nearest, geo } from "./road.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let D;
export const initLine = data => { D = data; };
const nameOf = id => D.stops[id]?.[0] || id;
// Arrival time: the feed's whole minutes added to when the bus reported them (not to our clock, so a late report doesn't shift it)
const hhmm = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const clock = (recv, eta) => hhmm.format(new Date((recv + eta * 60) * 1000));
const when = (eta, recv) => eta < 1 ? "Now" : `<b>${clock(recv, eta)}</b> · ${eta} min`;
// The full list of upcoming stops of the selected bus ({ id, recv, ups }); other buses only bring their first few
let full = null;
export const setFull = f => { full = f; };

// ============================== which stops to draw ==============================
function legsOf(t) {
  const n = t.stops.length; if (n < 2) return [];
  const P = t.stops.map(at), loop = n > 4 && (t.stops[0] === t.stops[n - 1] || dist(P[0], P[n - 1]) < 250);
  if (!loop) return [{ t, a: 0, b: n - 1 }];
  let k = 1; for (let i = 1; i < n - 1; i++) if (dist(P[0], P[i]) > dist(P[0], P[k]) && P[i]) k = i;
  return k > 0 && k < n - 1 ? [{ t, a: 0, b: k }, { t, a: k, b: n - 1 }] : [{ t, a: 0, b: n - 1 }];
}
const base = s => s.replace(/^(Sbr\.|Term\.)\s*/i, "").replace(/\s+(\d+|[A-Z]|Arah .*)$/i, "").trim().toLowerCase();
export const forgetNames = () => bases.clear();          // after the live feed renamed a stop
const bases = new Map(), baseOf =id => { let v = bases.get(id); if (v == null) bases.set(id, v = base(nameOf(id))); return v; };
const samePlace = (a, b) => a === b || baseOf(a) === baseOf(b) || dist(at(a), at(b)) < 220;

function plan(r) {
  const legs = r.trips.flatMap(legsOf); if (!legs.length) return null;
  const liveOn = {}; fleet.forEach(e => { if (e.b.route === r.id && isLive(e.b)) liveOn[e.b.trip] = (liveOn[e.b.trip] || 0) + 1; });
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date().getDay()];
  legs.forEach(l => {
    l.ids = l.t.stops.slice(l.a, l.b + 1); l.set = new Set(l.ids);
    const perHour = l.t.freq.reduce((s, f) => s + 60 / Math.max(1, f[2]), 0) || 1;
    l.w = perHour * ((D.services[l.t.svc] || "").includes(day) ? 1 : .1) + 6 * (liveOn[l.t.id] || 0);
  });
  const ref = legs.filter(l => l.t.dir === "0").concat(legs).reduce((a, b) => b.ids.length > a.ids.length ? b : a);
  const along = id => { const p = at(id); let k = 0, d = Infinity; ref.ids.forEach((x, i) => { const e = dist(p, at(x)); if (e < d) { d = e; k = i; } }); return k; };
  legs.forEach(l => { l.down = l === ref || along(l.ids[l.ids.length - 1]) > along(l.ids[0]); });
  const pick = down => {
    const c = legs.filter(l => l.down === down); let best = null, top = -1;
    c.forEach(l => { const score = c.reduce((s, g) => s + g.w * g.ids.filter(x => l.set.has(x)).length / g.ids.length, 0) - l.ids.length * 1e-4; if (score > top) { top = score; best = l; } });
    return best && { down, leg: best, ids: best.ids, idx: new Map(best.ids.map((id, i) => [id, i])) };
  };
  let down = pick(true), up = pick(false); const last = a => a[a.length - 1];
  // Same way up as the route's name: "A - B" has A at the top
  const first = base(r.long.split(" - ")[0] || ""), starts = l => l && (base(nameOf(l.ids[0])).includes(first) || first.includes(base(nameOf(l.ids[0]))));
  if (first && starts(up) && !starts(down)) { [down, up] = [up, down]; legs.forEach(l => { l.down = !l.down; }); down.down = true; up.down = false; }
  return { r, legs, down, up, top: !!up && samePlace(down.ids[0], last(up.ids)), bottom: !!up && samePlace(last(down.ids), up.ids[0]) };
}

// ============================== where is this bus on the diagram? ==============================
const upcoming = b => (b.ups || []).filter(u => u && u[0]);
// A bus that has reached its last stop reports no next stop any more. Draw it waiting there, if that is really where it is.
function finished(p, e, t) {
  const ll = lngLatOf(e), pos = [X(ll.lng), Y(ll.lat)], wait = (lane, k) => ({ lane, k, at: true, done: true, next: k, eta: null });
  if (!t) {                                              // a trip the schedule doesn't know: the end of either lane will do
    const lane = [p.down, p.up].filter(Boolean).find(l => dist(pos, at(l.ids[l.ids.length - 1])) < 120);
    return lane ? wait(lane, lane.ids.length - 1) : null;
  }
  const n = t.stops.length - 1, id = t.stops[n]; if (dist(pos, at(id)) > 120) return null;
  const leg = p.legs.find(l => l.t === t && l.b === n), lane = leg && (leg.down ? p.down : p.up); if (!lane) return null;
  const end = lane.ids.length - 1, k = lane.idx.get(id) ?? (samePlace(id, lane.ids[end]) ? end : null);
  return k == null ? null : wait(lane, k);
}
// -> { lane, k: position in stops (3.4 = 40% of the way from stop 3 to stop 4), at: standing at a stop, next, eta, done: trip finished } or null
function place(p, e) {
  const b = e.b, ups = upcoming(b), t = p.r.trips.find(x => x.id === b.trip);
  if (!ups.length) return finished(p, e, t);
  const id = ups[0][0], standing = ups[0][2] == null, eta = standing ? null : ups[0][2];
  const ll = lngLatOf(e), pos = [X(ll.lng), Y(ll.lat)];
  if (!t) {                                              // a trip the schedule doesn't know (night buses): go by the next stops, and by its place on the road we draw
    for (const lane of [p.down, p.up]) {
      const k = lane?.idx.get(id), k2 = ups[1] && lane?.idx.get(ups[1][0]);
      if (k == null || (ups[1] && !(k2 > k))) continue;
      if (standing || !k) return { lane, k, at: standing, prev: null, next: k, eta };
      const g = geo(lane.leg.t), a = g.stop[lane.leg.a + k - 1], b = g.stop[lane.leg.a + k];
      return { lane, k: k - 1 + (nearest(g, pos, a, b).s - a) / (b - a || 1), at: false, prev: k - 1, next: k, eta };
    }
    return null;
  }
  const g = geo(t);
  let i = -1, s = 0, bd = Infinity;                      // a loop can pass a stop twice: take the pass that fits the position
  t.stops.forEach((x, j) => {
    if (x !== id) return;
    const c = standing || !j ? { s: g.stop[j], d: standing ? Math.abs(nearest(g, pos, Math.max(0, g.stop[j] - 300), g.stop[j] + 300).s - g.stop[j]) : dist(pos, at(x)) } : nearest(g, pos, g.stop[j - 1], g.stop[j]);
    if (ups[1] && t.stops[j + 1] && t.stops[j + 1] !== ups[1][0]) c.d += 500;
    if (c.d < bd) { bd = c.d; i = j; s = c.s; }
  });
  if (i < 0) return null;
  const leg = p.legs.find(l => l.t === t && i >= l.a && i <= l.b), lane = leg && (leg.down ? p.down : p.up); if (!lane) return null;
  const here = lane.idx.get(id);
  if (standing && here != null) return { lane, k: here, at: true, next: here, eta: null };
  let q = i, o = i - 1;
  while (q <= leg.b && !lane.idx.has(t.stops[q])) q++;
  while (o >= leg.a && !lane.idx.has(t.stops[o])) o--;
  if (q > leg.b) return null;
  const kq = lane.idx.get(t.stops[q]);
  if (o < leg.a) return q === leg.a ? { lane, k: kq, at: false, next: kq, eta } : null;      // still on its way to the first stop
  const ko = lane.idx.get(t.stops[o]); if (ko >= kq) return null;
  const f = Math.min(1, Math.max(0, (s - g.stop[o]) / (g.stop[q] - g.stop[o] || 1)));
  return { lane, k: ko + f * (kq - ko), at: false, prev: ko, next: kq, eta: q === i ? eta : (ups.find(u => u[0] === t.stops[q]) || [])[2] ?? null };
}

// ============================== drawing ==============================
const box = document.getElementById("line");
const LANE = 30, PITCH = 48, CAP = 34, EDGE = 58;        // px: half the gap between lanes, least row height, terminus height, room for its name
const BUS = '<svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true"><path d="M4.500 15V5.500a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2V15zM4.500 10.500h11M7 15v1.800M13 15v1.800"/></svg>';
let cur = null, tokens = new Map(), tipKey = null, tipTimer = 0;

// The key above the diagram. Built from the diagram's own parts, so the two always look the same.
const legend = document.getElementById("legend");
const legendItems = kind => [
  [`<b class="st ${kind}"><i></i></b>`, "Stop", "A stop"],
  [`<b class="cap">${glyph("terminal", 16)}</b>`, "Terminal", "The end of the line"],
  [`<b class="st ${kind} left"><i></i></b>`, "Just left", "The stop a bus has just left"],
  [`<b class="st ${kind} next"><i></i></b>`, "Next stop", "The stop a bus reaches next, with the minutes left"],
  [`<b class="tok"><span>${BUS}</span></b>`, "Bus", "A live bus. The pointer shows which way it is going"],
  [`<b class="tok at"><i class="rip"></i><span>${BUS}</span></b>`, "At a stop", "A bus standing at a stop or terminal"],
  ['<b class="flow"><b></b></b>', "On its way", "The stretch a bus is driving now, from its last stop to its next one"],
  [`<b class="tok"><span>${BUS}</span><em>2</em></b>`, "2 buses", "Buses too close together to draw apart, with how many"],
].map(([pic, text, title]) => `<li title="${title}"><span aria-hidden="true">${pic}</span>${text}</li>`).join("");

function draw() {
  const p = cur.p, one = !p.up, last = a => a.length - 1, n = Math.max(p.down.ids.length, p.up ? p.up.ids.length : 0);
  const H = Math.max(box.clientHeight - 2 * EDGE - 26, PITCH * (n - 1)), y0 = EDGE, y1 = EDGE + H;
  cur.y = (lane, k) => lane.down ? y0 + k * H / last(lane.ids) : y1 - k * H / last(lane.ids);
  cur.x = lane => one ? 0 : lane.down ? LANE : -LANE;
  const c = mapColour(p.r.color, dark), lanes = [p.down, p.up].filter(Boolean); cur.h = box.clientHeight; cur.y1 = y1;
  const cap = (y, id, below, keys) => `<button type="button" class="cap" data-stop="${esc(id)}" data-cap="${keys}" style="top:${y}px">${glyph("terminal", 24)}</button><div class="capname" style="top:${below ? y + CAP / 2 + 8 : y - CAP / 2 - 8}px;${below ? "" : "transform:translate(-50%,-100%)"}">${esc(nameOf(id).replace(/\s\d$/, ""))}<em></em></div>`;
  const isCap = (lane, i) => lane.down ? (i === 0 && p.top) || (i === last(lane.ids) && p.bottom) : (i === 0 && p.bottom) || (i === last(lane.ids) && p.top);
  box.parentElement.style.setProperty("--c", c); box.parentElement.style.setProperty("--on", p.r.text);
  legend.innerHTML = legendItems(lanes.flatMap(l => l.ids.slice(1, -1)).filter(id => stopKind(id, "") === "stop").length * 2 > lanes.reduce((s, l) => s + l.ids.length - 2, 0) ? "stop" : "station");
  box.innerHTML = `<div class="dia${one ? " one" : ""}" style="height:${y1 + EDGE + 26}px">
    ${lanes.map(l => `<i class="track" data-l="${l.down ? "d" : "u"}" style="left:calc(50% + ${cur.x(l)}px);top:${y0}px;height:${H}px"></i>` +
      l.ids.slice(0, -1).map((_, i) => i % 2 ? "" : `<i class="dir${l.down ? "" : " up"}" data-l="${l.down ? "d" : "u"}" style="left:calc(50% + ${cur.x(l)}px);top:${cur.y(l, i + .5)}px"></i>`).join("")).join("")}
    ${lanes.map(l => l.ids.map((id, i) => isCap(l, i) ? "" : `<button type="button" class="st ${l.down ? "r" : "l"} ${i && i < last(l.ids) ? stopKind(id, "") : "end"}" data-stop="${esc(id)}" data-k="${l.down ? "d" : "u"}${i}" style="top:${cur.y(l, i)}px"><span><span class="nm">${esc(nameOf(id))}</span><em></em></span><i>${i && i < last(l.ids) ? "" : glyph("terminal", 17)}</i></button>`).join("")).join("")}
    ${p.top ? cap(y0, p.down.ids[0], false, `u${last(p.up.ids)} d0`) : ""}${p.bottom ? cap(y1, p.down.ids[last(p.down.ids)], true, `d${last(p.down.ids)} u0`) : ""}
    <p class="note" hidden></p></div>`;
  cur.st = new Map([...box.querySelectorAll("[data-k]")].map(el => [el.dataset.k, el]));
  cur.caps = [...box.querySelectorAll("[data-cap]")].map(el => [el, el.nextElementSibling.querySelector("em"), el.dataset.cap.split(" ")]);
  cur.note = box.querySelector(".note"); cur.dia = box.firstElementChild;
  tokens = new Map(); cur.runs = new Map();
}

export const lineWidth = () => cur && !cur.p.up ? 384 : 416;
export function showLine(r) {
  if (cur?.p.r === r) return;
  const p = r && plan(r); cur = p ? { p } : null; box.scrollTop = 0; box.innerHTML = ""; tokens = new Map(); tipKey = null;
  if (cur) { draw(); updateLine(); }
}
export function redrawLine() { if (cur) { draw(); updateLine(cur.sel); } }

// Once a second: move every bus to where it is now. Between updates the browser glides it there.
export function updateLine(selected = null) {
  if (!cur || !box.clientHeight) return;
  if (box.clientHeight !== cur.h) draw();
  const p = cur.p, list = [], jump = cur.sel !== selected && selected; let silent = 0, odd = 0;
  cur.sel = selected;
  // A selected bus that we can place on this line is drawn alone, with its arrival time at every stop ahead
  const sel = selected && fleet.get(selected), mine = sel && sel.b.route === p.r.id && isLive(sel.b);
  let solo = mine ? place(p, sel) : null;
  if (mine && !solo) {                                   // it can't be placed on the line: still show its times, along whichever way fits its own list best
    const fits = [p.down, p.up].filter(Boolean).map(lane => ({ lane, next: 0 })).map(w => [w, timesAhead(p, w, sel, selected).size]).sort((a, b) => b[1] - a[1])[0];
    if (fits && fits[1]) solo = fits[0];
  }
  fleet.forEach((e, id) => {
    if (e.b.route !== p.r.id || !isLive(e.b) || (solo && id !== selected)) return;
    const w = place(p, e); if (!w) { upcoming(e.b).length ? odd++ : silent++; return; }
    list.push({ id, ...w, recv: e.b.recv, y: cur.y(w.lane, w.k), yn: cur.y(w.lane, w.next), yp: w.prev == null ? null : cur.y(w.lane, w.prev) });
  });
  // Buses closer together than a token share one, with a count
  list.sort((a, b) => a.lane.down - b.lane.down || a.y - b.y);
  let lead = null;
  list.forEach(b => {
    if (lead && lead.lane === b.lane && b.y - lead.y0 < 23) { lead.group.push(b); b.lead = lead; } else { b.group = [b]; b.y0 = b.y; lead = b; }
  });
  const here = new Set(), next = new Map(), left = new Set(), seen = new Set(), runs = new Map();
  list.forEach(b => {
    const key = (b.lane.down ? "d" : "u") + b.next;
    if (!b.at && b.yp != null) { if (Math.abs(b.y - b.yp) > 22) left.add((b.lane.down ? "d" : "u") + b.prev); runs.set(key + "<" + b.prev, b); }
    if (b.at) here.add(key); else (next.get(key) || next.set(key, []).get(key)).push({ id: b.id, eta: b.eta, recv: b.recv });
  });
  next.forEach(a => a.sort(soonest)); cur.next = next;          // every bus whose next stop this is, soonest first
  const ahead = solo ? timesAhead(p, solo, sel, selected) : null, lk = solo && (solo.lane.down ? "d" : "u");
  cur.dia.dataset.solo = solo && ![...ahead.keys()].some(k => k[0] !== lk) ? lk : "";      // fade the other way, unless this trip goes on along it
  list.filter(b => b.group).forEach(g => {
    const b = g.group.find(x => x.id === selected) || g.group.find(x => tokens.has(x.id)) || g;     // keep the same token on top of a group
    seen.add(b.id);
    let k = tokens.get(b.id);
    if (!k) {
      const el = document.createElement("button"); el.type = "button"; el.className = "tok"; el.dataset.bus = b.id;
      el.innerHTML = `<i class="rip"></i><span>${BUS}</span><em></em>`;
      k = { el, y: null }; tokens.set(b.id, k); cur.dia.append(el);
    }
    const x = cur.x(b.lane), far = k.y == null || k.lane !== b.lane || Math.abs(k.y - b.y) > 160;
    k.el.classList.toggle("glide", !far);
    k.el.style.transform = `translate3d(${x}px,${b.y.toFixed(1)}px,0)`;
    k.y = b.y; k.lane = b.lane;
    k.el.className = `tok${far ? "" : " glide"}${b.lane.down ? "" : " up"}${b.at ? " at" : ""}${Math.min(b.y - EDGE, cur.y1 - b.y) < 24 ? " edge" : ""}${b.id === selected ? " sel" : ""}`;
    const count = g.group.length, em = k.el.querySelector("em"); em.textContent = count > 1 ? count : ""; em.hidden = count < 2;
    const when = b.done ? `finished at ${nameOf(b.lane.ids[b.next])}` : b.at ? `at ${nameOf(b.lane.ids[b.next])}` : `next ${nameOf(b.lane.ids[b.next])}${b.eta == null ? "" : b.eta < 1 ? ", now" : `, ${b.eta} min`}`;
    k.el.title = count > 1 ? `${count} buses here: ${g.group.map(x => x.id).join(", ")}` : `${b.id}, ${when}`;
    k.el.setAttribute("aria-label", k.el.title); k.ids = g.group.map(x => x.id);
  });
  tokens.forEach((k, id) => { if (!seen.has(id)) { k.el.remove(); tokens.delete(id); } });
  // The stretch of line a bus is on lights up and runs from its last stop to its next one
  runs.forEach((b, key) => {
    if (cur.runs.has(key)) return;
    const el = document.createElement("i"), y = Math.min(b.yp, b.yn); el.className = "flow" + (b.lane.down ? "" : " up"); el.innerHTML = "<b></b>";
    el.style.cssText = `left:calc(50% + ${cur.x(b.lane)}px);top:${y}px;height:${Math.abs(b.yn - b.yp)}px`;
    cur.runs.set(key, el); cur.dia.prepend(el);
  });
  cur.runs.forEach((el, key) => { if (!runs.has(key)) { cur.runs.delete(key); el.classList.add("off"); setTimeout(() => el.remove(), 500); } });
  const label = (h, t) => h ? "Here" : !t ? "" : t.eta == null ? "Next" : when(t.eta, t.recv);
  const set = (em, txt) => { if (em._h !== txt) { em._h = txt; em.innerHTML = txt; } };
  const more = a => a && a.length > 1 ? ` <span class="plus" title="${a.length} buses on their way">+${a.length - 1}</span>` : "";      // more buses coming: listed on hover
  cur.st.forEach((el, key) => {
    const h = here.has(key), nx = !h && next.has(key), a = ahead && !h && !nx && ahead.get(key);
    el.classList.toggle("here", h); el.classList.toggle("next", nx); el.classList.toggle("left", !h && !nx && left.has(key)); el.classList.toggle("timed", !!a);
    el.classList.toggle("past", !!solo && key[0] === lk && +key.slice(1) < solo.next && !left.has(key) && !ahead.has(key));
    el.classList.toggle("dim", !!solo && key[0] !== lk && !ahead.has(key));
    set(el.querySelector("em"), label(h, nx ? next.get(key)[0] : a) + (nx ? more(next.get(key)) : ""));
  });
  cur.caps.forEach(([el, em, keys]) => {                 // a terminal is the end of one lane and the start of the other
    const h = keys.some(k => here.has(k)), nx = keys.flatMap(k => next.get(k) || []).sort(soonest), a = ahead && keys.map(k => ahead.get(k)).find(Boolean);
    el.classList.toggle("here", h); el.classList.toggle("next", !!nx.length);
    set(em, label(h, nx[0] || a) + (h ? "" : more(nx)));
  });
  const lost = silent + odd, buses = n => n + (n === 1 ? " bus" : " buses"), why = [silent && `${buses(silent)} with no next stop reported`, odd && `${buses(odd)} whose data doesn’t match this line`].filter(Boolean).join(", ");
  cur.note.hidden = !lost; cur.note.textContent = `Not shown: ${why}.`;
  cur.stats = { drawn: list.length, lost, silent, odd };
  renderTip();
  if (jump && tokens.has(selected)) box.scrollTo({ top: tokens.get(selected).y - box.clientHeight / 2, behavior: "smooth" });
}
// ============================== the buses on their way to one stop (hover a "+1") ==============================
const soonest = (a, b) => (a.eta ?? 99) - (b.eta ?? 99);
const coming = key => key.split(" ").flatMap(k => cur.next?.get(k) || []).sort(soonest);       // a terminal has two keys
function renderTip() {
  let el = cur?.dia.querySelector("#stoptip");
  const list = cur && tipKey ? coming(tipKey) : [], cap = tipKey?.includes(" "), anchor = list.length > 1 && (cap ? cur.dia.querySelector(`[data-cap="${tipKey}"]`) : cur.st.get(tipKey));
  if (!anchor) { el?.remove(); tipKey = null; return; }
  if (!el) { el = document.createElement("div"); el.id = "stoptip"; cur.dia.append(el); }
  const lane = tipKey[0] === "d" ? cur.p.down : cur.p.up, to = !cap && nameOf(lane.ids[lane.ids.length - 1]);
  const html = `<div class="band">${glyph(cap ? "terminal" : stopKind(anchor.dataset.stop, ""), 15)}<span>${esc(nameOf(anchor.dataset.stop))}</span>${to ? `<small>to ${esc(to)}</small>` : ""}</div>` +
    list.map(b => { const e = fleet.get(b.id), m = e && MODELS[e.kind];
      return `<button type="button" data-pick="${esc(b.id)}">${m ? `<i class="veh" style="background-image:url(buses/${m}.webp)"></i>` : ""}<span><b>${esc(b.id)}</b><small>${m ? VEHICLE[m] : ""}</small></span>` +
        `<span class="t"><b>${b.eta == null ? "Next" : b.eta < 1 ? "Now" : clock(b.recv, b.eta)}</b><small>${b.eta >= 1 ? b.eta + " min" : ""}</small></span></button>`; }).join("") +
    `<p>Click a bus to select it</p>`;
  if (el._h !== html) { el._h = html; el.innerHTML = html; }
  const y = parseFloat(anchor.style.top), h = el.offsetHeight, below = y + 24 + h - box.scrollTop < box.clientHeight - 8 || y - 24 - h - box.scrollTop < 0;      // below the stop, unless it would run out of view
  el.style.top = (below ? y + 24 : y - 24 - h) + "px";
  el.className = cap ? "mid" : tipKey[0] === "d" ? "right" : "left";
}
const hostOf = t => t.closest("[data-k],[data-cap]") || t.closest(".capname")?.previousElementSibling;
const keyOf = s => s && (s.dataset.k || s.dataset.cap);
function showTip(key) { clearTimeout(tipTimer); if (tipKey !== key) { tipKey = key; renderTip(); } }
function hideTip(ms) { clearTimeout(tipTimer); tipTimer = setTimeout(() => { tipKey = null; renderTip(); }, ms); }
box.addEventListener("pointerover", e => {
  if (!cur || e.pointerType === "touch") return;
  if (e.target.closest("#stoptip")) { clearTimeout(tipTimer); return; }
  const k = keyOf(hostOf(e.target));
  if (k && coming(k).length > 1) showTip(k); else if (tipKey) hideTip(250);
});
box.addEventListener("pointerleave", () => { if (tipKey) hideTip(250); });

// Arrival time at every stop ahead of the selected bus. The bus's own list (to the end of its trip, which on a round trip
// includes the way back) is lined up with the rest of its lane and then the other lane: the longest run of stops the two
// share, in order (a trip can skip stops of the line or add its own).
function timesAhead(p, w, e, id) {
  const f = full && full.id === id ? full : { ups: e.b.ups || [], recv: e.b.recv }, ups = f.ups.filter(u => u && u[0]);
  const memo = `${id} ${f.recv} ${ups.length} ${w.lane.down} ${w.next}`; if (cur.ahead?.memo === memo) return cur.ahead.out;
  // the rest of this lane, then round the loop: the other lane, this lane again, the other again (a terminal box is shared, so skip it)
  const L = l => l.down ? "d" : "u", other = w.lane === p.down ? p.up : p.down, into = l => l.down ? p.top : p.bottom;
  const segs = other ? [[w.lane, w.next], [other, into(other) ? 1 : 0], [w.lane, into(w.lane) ? 1 : 0], [other, into(other) ? 1 : 0]] : [[w.lane, w.next]];
  const slots = segs.flatMap(([l, from]) => l.ids.map((s, i) => [L(l) + i, s]).slice(from));
  const n = slots.length, m = ups.length, T = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)), out = new Map();
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    T[i][j] = samePlace(slots[i][1], ups[j][0]) ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (samePlace(slots[i][1], ups[j][0]) && T[i][j] === T[i + 1][j + 1] + 1) { if (ups[j][2] != null && !out.has(slots[i][0])) out.set(slots[i][0], { eta: ups[j][2], recv: f.recv }); i++; j++; }
    else if (T[i + 1][j] >= T[i][j + 1]) i++; else j++;
  }
  cur.ahead = { memo, out };
  return out;
}
export const lineInfo = () => cur && { ...cur.stats, plan: cur.p, place: e => place(cur.p, e), legsOf, geo };

// `pickBus(id)` is called when a bus is clicked; clicking a shared token again goes through its buses. A stop moves the map there.
export function onLineClick(pickBus, pickStop) {
  box.addEventListener("click", e => {
    const pk = e.target.closest("[data-pick]"), plus = e.target.closest(".plus");
    if (pk) { tipKey = null; renderTip(); pickBus(pk.dataset.pick); return; }
    if (plus) { showTip(keyOf(hostOf(plus))); return; }      // tapping "+1" opens the list without a mouse
    if (e.target.closest("#stoptip")) return;
    if (tipKey) { tipKey = null; renderTip(); }                // any other click closes it
    const t = e.target.closest("[data-bus]"), s = e.target.closest("[data-stop]");
    if (e.detail) (t || s)?.blur();                      // a mouse click leaves no focus outline behind; the keyboard still gets one
    if (t) { const ids = tokens.get(t.dataset.bus).ids; pickBus(ids[(ids.indexOf(cur.sel) + 1) % ids.length]); }
    else if (s) { const d = D.stops[s.dataset.stop]; if (d) pickStop([d[2], d[1]]); }
  });
}
new ResizeObserver(() => { if (cur && box.clientHeight && Math.abs(box.clientHeight - cur.h) > 2) redrawLine(); }).observe(box);
