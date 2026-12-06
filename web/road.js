// The road each trip drives: its GTFS shape with distances along it. Used to keep buses on the road and to place them on the diagram.
import { mercX, mercY } from "./map.js";

export const X = lon => (lon - 106.8) * 110600, Y = lat => (lat + 6.2) * 110900;      // metres around Jakarta, good enough for distances
export const ORIGIN = [mercX(106.83), mercY(-6.2)];      // map positions are stored relative to Jakarta so 32-bit floats stay exact
let D, trips = new Map();
export const initRoads = data => { D = data; trips = new Map(D.routes.flatMap(r => r.trips.map(t => [t.id, t]))); };
export const tripOf = id => trips.get(id);
export const routeTrips = rid => D.routes.find(r => r.id === rid)?.trips || [];
export const at = id => { const s = D.stops[id]; return s ? [X(s[2]), Y(s[1])] : null; };
export const dist = (a, b) => a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : Infinity;

// { n, x, y: metres, mx, my: map position, s: metres from the start at each point, stop: the same for each stop }
// Some GTFS shapes fold: up a road, back down it, and up again, which no bus drives. Cut the retraced part; real turn-backs stay.
function unfold(sh) {
  let p = sh.map(q => [X(q[1]), Y(q[0]), q]).filter((q, i, a) => !i || q[0] !== a[i - 1][0] || q[1] !== a[i - 1][1]);
  for (let round = 0; round < 20; round++) {
    const n = p.length, s = [0], tips = [];
    for (let i = 1; i < n; i++) s[i] = s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
    for (let i = 1; i < n - 1; i++) {
      const ax = p[i][0] - p[i - 1][0], ay = p[i][1] - p[i - 1][1], bx = p[i + 1][0] - p[i][0], by = p[i + 1][1] - p[i][1];
      if (ax * bx + ay * by < -.85 * Math.hypot(ax, ay) * Math.hypot(bx, by)) tips.push(i);
    }
    const along = d => { let i = 1; while (i < n - 1 && s[i] < d) i++; const f = Math.min(1, (d - s[i - 1]) / (s[i] - s[i - 1])); return [p[i - 1][0] + (p[i][0] - p[i - 1][0]) * f, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * f]; };
    let cut = null;
    for (let t = 1; t < tips.length && !cut; t++) {      // back from tip i to tip j, then over the same ground again to where it was at i
      const i = tips[t - 1], j = tips[t], L = s[j] - s[i]; if (L > 1500 || L > s[i] + 5 || s[j] + L > s[n - 1] + 5) continue;
      let same = true; for (let d = 0; d <= L && same; d += 10) same = dist(along(s[j] + d), along(s[j] - d)) < 10 && dist(along(s[i] - d), along(s[i] + d)) < 10;      // all three passes on the same ground
      if (same) { let k = j; while (k < n - 1 && s[k] <= s[j] + L + .5) k++; cut = [i + 1, k]; }
    }
    if (!cut) break;
    p = p.slice(0, cut[0]).concat(p.slice(cut[1]));
  }
  return p.map(q => q[2]);
}
const geoCache = new Map();
export function nearest(g, p, s0, s1) {                         // closest point of the road to p, between s0 and s1 metres from the start
  let best = { d: Infinity, s: s0 };
  for (let i = 1; i < g.n; i++) {
    const a = g.s[i - 1], b = g.s[i]; if (b < s0 || a > s1 || b === a) continue;
    const ax = g.x[i - 1], ay = g.y[i - 1], dx = g.x[i] - ax, dy = g.y[i] - ay, L = b - a;
    let t = ((p[0] - ax) * dx + (p[1] - ay) * dy) / (L * L);
    t = Math.min(Math.min(1, (s1 - a) / L), Math.max(Math.max(0, (s0 - a) / L), t));
    const d = Math.hypot(ax + t * dx - p[0], ay + t * dy - p[1]);
    if (d < best.d) best = { d, s: a + t * L };
  }
  return best;
}
export function geo(t) {
  let g = geoCache.get(t.id); if (g) return g;
  const sh = unfold(D.shapes[t.shape] || []);
  g = { n: sh.length, x: sh.map(p => X(p[1])), y: sh.map(p => Y(p[0])), s: [0], mx: sh.map(p => mercX(p[1]) - ORIGIN[0]), my: sh.map(p => mercY(p[0]) - ORIGIN[1]) };
  for (let i = 1; i < g.n; i++) g.s[i] = g.s[i - 1] + Math.hypot(g.x[i] - g.x[i - 1], g.y[i] - g.y[i - 1]);
  const end = g.s[g.n - 1] || 0; let from = 0;
  // Stops come in order along the road. A road used in both directions passes each stop twice, so take the first good match.
  g.stop = t.stops.map((id, i) => {
    const p = at(id); if (!p || g.n < 2) return from;
    if (i === t.stops.length - 1) return from = Math.max(from, nearest(g, p, Math.max(from, end - 400), end).s);
    const best = nearest(g, p, from, end); let hit = best;
    for (let a = from; a < best.s - 50; a += 250) { const c = nearest(g, p, a, Math.min(a + 250, best.s)); if (c.d < best.d + 30) { hit = c; break; } }
    return from = hit.s;
  });
  geoCache.set(t.id, g);
  return g;
}

export function pointAt(g, s) {                          // map position s metres along the road
  let a = 0, b = g.n - 1; s = Math.min(g.s[b], Math.max(0, s));
  while (b - a > 1) { const m = (a + b) >> 1; g.s[m] <= s ? a = m : b = m; }
  const f = (s - g.s[a]) / (g.s[b] - g.s[a] || 1);
  return [g.mx[a] + (g.mx[b] - g.mx[a]) * f, g.my[a] + (g.my[b] - g.my[a]) * f];
}

// Where on its road is this bus? -> { g, s, dir: the road's own direction there, radians } or null if its trip is unknown or it is more than 40 m away from the road.
// Many roads are driven out and back, so the nearest point alone can be on the wrong side. What decides: the stretch before its
// next stop, carrying on from where it was (`was`, if it is the same trip), and above all the way it really moved (`moved`, radians, or
// null if it hardly did). The direction the feed reports is often wrong, so that only breaks ties.
export function onRoad(b, was, moved) {
  const t = trips.get(b.trip); if (!t) return null;
  const g = geo(t); if (g.n < 2) return null;
  const px = X(b.lon), py = Y(b.lat), id = b.ups?.[0]?.[0], spans = [], h = moved ?? b.brg * Math.PI / 180, trust = moved != null ? 35 : b.brg ? 7 : 0, hx = Math.sin(h), hy = Math.cos(h);
  if (id) t.stops.forEach((x, i) => { if (x === id) spans.push([i ? g.stop[i - 1] - 40 : 0, g.stop[i] + 40]); });
  let best = null, top = 200;
  for (let i = 1; i < g.n; i++) {
    const ax = g.x[i - 1], ay = g.y[i - 1], dx = g.x[i] - ax, dy = g.y[i] - ay, len = g.s[i] - g.s[i - 1]; if (!len) continue;
    const f = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (len * len))), d = Math.hypot(ax + f * dx - px, ay + f * dy - py);
    if (d > 40 || d >= top) continue;
    const s = g.s[i - 1] + f * len; let cost = d;
    if (spans.length && !spans.some(q => s >= q[0] && s <= q[1])) cost += 40;
    if (was != null && (s < was - 120 || s > was + 600)) cost += 25;
    cost += trust * (1 - (dx * hx + dy * hy) / len);
    if (cost < top) { top = cost; best = { g, s, dir: Math.atan2(dx, dy) }; }
  }
  return best;
}
