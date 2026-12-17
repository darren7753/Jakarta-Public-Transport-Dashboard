// Traffic cameras on the routes (web/cctv.json, made by build_cctv.py), where they are along a bus's road, and the one video player.
// Three ways to play a camera, fastest first: Molecool/Bali Tower cameras (ids "balitower-m-…") play Molecool's own low-latency
// MPEG-TS (mpegts.js, ~1-2 s) with a token the server fetches for us (/api/cctv-token, needs a saved Molecool login); DKI's open
// Flussonic origins play low-latency HLS directly (~5 s); everything else falls back to cctvnusantara's proxy (unofficial, ~10-20 s).
// One stream at a time, and only while it is on screen.
import { X, Y, tripOf, routeTrips, geo, nearest } from "./road.js";
import { alongAt, ageOf, headingAt } from "./buses.js";

const STREAM = id => "https://cctvnusantara.com/api/stream?id=" + encodeURIComponent(id);
const isMol = id => typeof id === "string" && id.startsWith("balitower-m-");   // a Molecool / Bali Tower camera (play it direct)
const NEAR = 35;               // metres: a camera this close to a bus's road is on it (the build keeps cameras within 30 m of the GTFS shape)
const SPEED = 5;               // metres a second, about 18 km/h, when the bus's own stop times can't tell
let spots = [];
const byRoute = new Map();
const direct = new Map();        // camera id -> open operator origin base (DKI's Flussonic), for the ones that play without the proxy
export function initCams(c) {
  spots = (c?.spots || []).map((s, i) => ({ ...s, i, x: X(s.p[1]), y: Y(s.p[0]) }));
  spots.forEach(s => s.r.forEach(r => byRoute.has(r) ? byRoute.get(r).push(s) : byRoute.set(r, [s])));
  spots.forEach(s => (s.d || []).forEach((u, k) => { if (u) direct.set(s.v[k], u); }));
  return spots;
}
export const spotAt = i => spots[i];

// Where along a road the cameras of a route are: [{ spot, s: metres from the start }], in order. An out-and-back road passes a camera twice.
const passCache = new WeakMap();
function passes(g, rid) {
  let byRid = passCache.get(g); if (!byRid) passCache.set(g, byRid = new Map());
  if (byRid.has(rid)) return byRid.get(rid);
  const out = [];
  for (const sp of byRoute.get(rid) || []) {
    let run = null;                                      // the stretch of road that is within NEAR of the camera
    for (let i = 1; i < g.n; i++) {
      const ax = g.x[i - 1], ay = g.y[i - 1], dx = g.x[i] - ax, dy = g.y[i] - ay, L = g.s[i] - g.s[i - 1];
      if (!L || Math.abs(sp.x - ax) > L + NEAR || Math.abs(sp.y - ay) > L + NEAR) { if (run) { out.push(run); run = null; } continue; }
      const t = Math.min(1, Math.max(0, ((sp.x - ax) * dx + (sp.y - ay) * dy) / (L * L))), d = Math.hypot(ax + t * dx - sp.x, ay + t * dy - sp.y), s = g.s[i - 1] + t * L;
      if (d > NEAR) { if (run) { out.push(run); run = null; } continue; }
      if (!run) run = { spot: sp, s, d }; else if (d < run.d) { run.s = s; run.d = d; }
    }
    if (run) out.push(run);
  }
  // the same camera twice within 150 m is one pass (a road that wiggles past it)
  out.sort((a, b) => a.s - b.s);
  const list = out.filter((p, k) => !out.slice(0, k).some(q => q.spot === p.spot && p.s - q.s < 150));
  byRid.set(rid, list);
  return list;
}

// The road a bus is on: { g, s: metres along it, w: 1, or -1 if it drives it backwards, t: the trip }, or null.
// Normally its own trip's road (buses.js keeps it on it). A trip missing from our schedule (the saved GTFS is older than the feed) has none:
// then take the road of one of the route's other trips that the bus is on, the one running the way the bus moves. Worked out once per report.
// "Blok M" and "Blok M Jalur 1" are the same destination; the feed's headsign is the best clue which way a trip runs
const sameHead = (a, b) => { a = (a || "").toLowerCase(); b = (b || "").toLowerCase(); return !!a && !!b && (a.includes(b) || b.includes(a)); };
function roadOf(e, now) {
  if (e.g) return { g: e.g, s: alongAt(e, now), w: e.way || 1, t: tripOf(e.b.trip) };
  if (e.alt?.recv === e.b.recv) return e.alt.road;
  const b = e.b, p = [X(b.lon), Y(b.lat)], h = headingAt(e);
  let best = null, top = Infinity;
  for (const t of routeTrips(b.route)) {
    const g = geo(t); if (g.n < 2) continue;
    const hit = nearest(g, p, 0, g.s[g.n - 1]); if (hit.d > 40) continue;
    let i = 1; while (i < g.n - 1 && g.s[i] < hit.s) i++;
    const dir = Math.atan2(g.x[i] - g.x[i - 1], g.y[i] - g.y[i - 1]), cost = hit.d + (h < -50 ? 0 : 35 * (1 - Math.cos(h - dir))) - (sameHead(t.head, b.head) ? 30 : 0);
    if (cost < top) { top = cost; best = { g, s: hit.s, w: 1, t }; }
  }
  e.alt = { recv: b.recv, road: best };
  return best;
}

// The cameras on this bus's road from where it is now: [{ spot, s, d: metres ahead (negative: passed) }], nearest ahead first.
// null when the bus is not on any road of its route.
export function camsAhead(e, now = performance.now()) {
  const r = e && roadOf(e, now); if (!r) return null;
  return passes(r.g, e.b.route).map(p => ({ ...p, d: (p.s - r.s) * r.w })).sort((a, b) => a.d - b.d);
}

// Seconds until the bus is `d` metres further along. From the bus's own stop times where it has them: each stop it reports
// (with minutes) is placed on its road, and the camera is timed between the two stops around it.
export function secondsTo(e, d, now = performance.now()) {
  const b = e.b, r = roadOf(e, now), pts = [[0, 0]], age = ageOf(b);
  if (!r) return d / SPEED;
  const { g, s, w, t } = r;
  if (t && g?.stop) for (const u of b.ups || []) {
    if (!u || u[2] == null) continue;
    const last = pts[pts.length - 1]; let at = null;
    t.stops.forEach((id, i) => { if (id !== u[0]) return; const x = (g.stop[i] - s) * w; if (x > last[0] + 20 && (at == null || x < at)) at = x; });
    if (at != null) pts.push([at, Math.max(last[1] + 1, u[2] * 60 - age)]);
  }
  for (let k = 1; k < pts.length; k++) if (d <= pts[k][0]) { const [a, b2] = [pts[k - 1], pts[k]]; return a[1] + (b2[1] - a[1]) * (d - a[0]) / (b2[0] - a[0]); }
  const end = pts[pts.length - 1], v = end[1] > 60 && end[0] / end[1] > 1.5 && end[0] / end[1] < 15 ? end[0] / end[1] : SPEED;
  return end[1] + (d - end[0]) / v;
}
export const far = m => m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(m < 9950 ? 1 : 0)} km`;
export const soon = sec => sec < 45 ? "<1 min" : `~${Math.round(sec / 60)} min`;

// ============================== the player ==============================
// Two <video> slots in the card: the one on screen, and one the next camera loads into while the old picture stays. The next camera
// is not loaded ahead any more (owner, 2026-12-17: lighter over instant): a camera with a still picture (the open DKI ones) shows it at once; otherwise the old picture
// stays (paused, dimmed) until the new one plays. hls.js (vendor/) plays the streams; browsers that play HLS themselves do it directly.
// Light: video downloads only while the card can be seen (tab visible, panel open, card scrolled into view). Out of sight a stream
// stops downloading; back in sight it jumps to the live edge. One stream at a time (two only for the moment of a switch).
// Latency, proxy streams: 8 s pieces whose newest picture is already 1-12 s old at the source. A player can't sit less than one piece
// behind the newest without freezing every piece, so we sit exactly one behind, catch up at 1.25x after a stall: 10-20 s, this source's floor.
// Latency, open origins (DKI's Flussonic): low-latency HLS in 1 s parts, ~3.5-5 s behind.
const LIVE = { liveSyncDurationCount: 1, liveMaxLatencyDurationCount: 3, maxLiveSyncPlaybackRate: 1.25, maxBufferLength: 16, backBufferLength: 0, capLevelToPlayerSize: true, startFragPrefetch: true };
const LL = { lowLatencyMode: true, liveSyncDuration: 3.5, liveMaxLatencyDuration: 12, maxLiveSyncPlaybackRate: 1.5, maxBufferLength: 8, backBufferLength: 0, capLevelToPlayerSize: true, startFragPrefetch: true };
// Molecool MPEG-TS (mpegts.js): keep close to the live edge, catch up by nudging playback when the buffer grows.
const MOL = { enableWorker: true, liveBufferLatencyChasing: true, liveBufferLatencyMaxLatency: 2.2, liveBufferLatencyMinRemain: 0.4, lazyLoad: false, autoCleanupSourceBuffer: true, stashInitialSize: 128 };
const srcOf = id => {
  if (isMol(id)) return { url: null, still: null, cfg: null, mol: true };     // the url (with a token) is fetched in load()
  const b = direct.get(id);
  return b ? { url: b + "/index.ll.m3u8", still: b + "/preview.jpg", cfg: LL } : { url: STREAM(id), still: null, cfg: LIVE };
};
let lib = null, mlib = null, A = null, B = null, front = null, want = null, onchange = null;
let held = false, off = false, was = false, seen = null;  // held: the app says hidden (tab, panel); off: the card is scrolled out of view
const quiet = () => held || off || document.hidden;
const loadLib = () => lib ||= window.Hls ? Promise.resolve() : new Promise((ok, no) => {
  const el = document.createElement("script"); el.src = "vendor/hls.light.min.js"; el.onload = ok; el.onerror = () => { lib = null; no(new Error("hls.js did not load")); }; document.head.append(el);
});
const loadMpegts = () => mlib ||= window.mpegts ? Promise.resolve() : new Promise((ok, no) => {
  const el = document.createElement("script"); el.src = "vendor/mpegts.js"; el.onload = ok; el.onerror = () => { mlib = null; no(new Error("mpegts.js did not load")); }; document.head.append(el);
});
export const warm = () => loadLib().catch(() => {});      // fetch hls.js early, so the first camera doesn't wait for it
// A camera's current still picture, shown before the video is asked for (tap to play). DKI's open origins have one; Molecool's comes
// with its token from the server; the cctvnusantara relay has none (null). Remembered for 2 minutes, so going back costs nothing.
// Resolves to { url, at: when it was taken (ms) } or null. The url is unique per fetch, so the browser never shows an older copy.
const stills = new Map();
export function stillOf(id) {
  const had = stills.get(id);
  if (had && Date.now() - had.at < (had.none ? 20000 : 120000)) return had.p;
  const at = Date.now(), b = direct.get(id), fresh = u => u && { url: u + (u.includes("?") ? "&" : "?") + "t=" + at, at };
  const p = (b ? Promise.resolve(b + "/preview.jpg") : isMol(id)
    ? fetch("/api/cctv-token?cam=" + encodeURIComponent(id)).then(r => r.ok ? r.json() : null).then(j => j?.still || null).catch(() => null)
    : Promise.resolve(null)).then(fresh);
  const rec = { p, at }; stills.set(id, rec); p.then(x => { if (!x) rec.none = true; });
  return p;
}
const emit = () => onchange?.();
const back = () => front === A ? B : A;
const slot = v => ({ v, hls: null, mpegts: null, molPending: false, cam: null, state: "off", tries: 0, retry: 0 });

async function load(s, id) {
  unload(s); s.cam = id; s.state = "loading"; const v = s.v, gen = s.gen;      // gen: this load; any unload since cancels it
  const { url, still, cfg } = srcOf(id);
  if (still) v.poster = still; else v.removeAttribute("poster");
  v.muted = true; v.playsInline = true;
  v.onplaying = () => { if (s.cam !== id) return; s.tries = 0; s.state = "playing"; if (s !== front && want === id) show(s); emit(); };
  v.onwaiting = () => { if (s.cam === id && s.state === "playing") { s.state = "loading"; emit(); } };
  const fail = () => { if (s.cam !== id) return; s.state = "error"; if (s !== front && want === id) show(s); emit(); };
  if (isMol(id)) { loadMol(s, id, fail, gen); return; }
  playHls(s, id, url, cfg, fail, gen);
}
// hls.js (or the browser's own HLS): the DKI open origins and the cctvnusantara relay.
async function playHls(s, id, url, cfg, fail, gen) {
  const v = s.v;
  try { await loadLib(); } catch (err) { fail(); return; }
  if (s.cam !== id || s.gen !== gen) return;             // stopped or replaced meanwhile
  if (window.Hls?.isSupported()) {
    const h = s.hls = new Hls({ ...cfg, autoStartLoad: !quiet() });      // out of sight: attach, but download nothing until it's seen
    h.on(Hls.Events.ERROR, (ev, d) => {
      if (!d.fatal || s.hls !== h) return;
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { h.recoverMediaError(); return; }
      if (++s.tries > 3) { fail(); return; }
      clearTimeout(s.retry); s.retry = setTimeout(() => { if (s.hls === h && !quiet()) h.startLoad(-1); }, 4000);
    });
    h.loadSource(url); h.attachMedia(v);
  } else if (v.canPlayType("application/vnd.apple.mpegurl")) { v.src = url; v.onerror = fail; }
  else { fail(); return; }
  if (!quiet()) v.play().catch(() => {});
}
// Molecool cameras: ask the server for a fresh stream url (it holds the account and the token), then play it with mpegts.js.
// No token (not logged in, session expired, or an offline camera) -> fall back to the cctvnusantara relay, as before.
async function loadMol(s, id, fail, gen) {
  const v = s.v;
  let url = null;
  try { const r = await fetch("/api/cctv-token?cam=" + encodeURIComponent(id)); if (r.ok) url = new URL((await r.json()).url, location.href).href; } catch (e) {}   // absolute: mpegts.js reads it in a worker
  if (s.cam !== id || s.gen !== gen) return;              // stopped or replaced while we waited
  if (!url) { playHls(s, id, STREAM(id), LIVE, fail, gen); return; }
  try { await loadMpegts(); } catch (e) { fail(); return; }
  if (s.cam !== id || s.gen !== gen) return;
  const mp = s.mpegts = window.mpegts.createPlayer({ type: "mpegts", isLive: true, url }, MOL);
  mp.on(window.mpegts.Events.ERROR, () => {
    if (s.mpegts !== mp) return;
    if (++s.tries > 3) { fail(); return; }
    clearTimeout(s.retry); s.retry = setTimeout(() => { if (s.mpegts === mp && !quiet()) { try { mp.unload(); mp.load(); } catch (e) {} } }, 4000);
  });
  mp.attachMediaElement(v);
  if (quiet()) s.molPending = true;                       // out of sight: attached but not downloading until seen
  else { mp.load(); v.play().catch(() => {}); }
}
function unload(s) {
  if (!s) return;
  s.gen = (s.gen || 0) + 1;
  clearTimeout(s.retry);
  if (s.hls) { s.hls.destroy(); s.hls = null; }
  if (s.mpegts) { try { s.mpegts.destroy(); } catch (e) {} s.mpegts = null; }
  s.molPending = false;
  const v = s.v; v.onplaying = v.onwaiting = v.onerror = null;
  v.removeAttribute("poster");
  if (s.cam) { v.removeAttribute("src"); v.load(); }
  s.cam = null; s.state = "off"; s.tries = 0;
}
function show(s) {                                       // bring a slot to the front; the old picture fades out, then stops loading
  const old = front; front = s;
  s.v.classList.add("on"); old.v.classList.remove("on");
  setTimeout(() => { if (old !== front && old.cam !== want) unload(old); }, 400);
}
function apply() {                                       // out of sight: stop downloading; back: jump to the live edge and play
  const p = quiet(); if (p === was) return; was = p;
  for (const s of [A, B]) {
    if (!s?.cam) continue;
    if (p) { s.hls?.stopLoad(); if (s.mpegts) { try { s.mpegts.unload(); } catch (e) {} s.molPending = true; } s.v.pause(); continue; }
    if (s.hls) { s.hls.startLoad(-1); if (s.hls.liveSyncPosition) s.v.currentTime = s.hls.liveSyncPosition; }
    if (s.mpegts && s.molPending) { s.molPending = false; try { s.mpegts.load(); } catch (e) {} }
    if (s === front || s.cam === want) s.v.play().catch(() => {});
  }
}

export const player = {
  set onchange(f) { onchange = f; },
  get cam() { return want; },
  // what the card should say: "playing" / "loading" (nothing to show yet) / "switching" (the old picture stays meanwhile) / "error" / "off"
  get state() {
    if (!want || !front) return "off";
    if (front.cam === want) return front.state;
    const s = back(); return s.cam === want && s.state === "error" ? "error" : front.cam && front.state !== "off" ? "switching" : "loading";
  },
  // seconds the picture is behind real time, from the clock time the stream gives each piece (null until it is known)
  lag() {
    if (front?.cam === want && front.mpegts) return front.state === "playing" ? 2 : null;   // mpegts chases the live edge, ~1-2 s
    const v = front?.v, t = front?.cam === want && (front.hls?.playingDate || (v.getStartDate && !isNaN(v.getStartDate()) ? new Date(v.getStartDate().getTime() + v.currentTime * 1000) : null));
    return t ? Math.max(0, (Date.now() - t.getTime()) / 1000) : null;
  },
  bind(v1, v2) {                                         // the card's two video elements
    if (A?.v === v1) return;
    this.stop(); A = slot(v1); B = slot(v2); front = A; v1.classList.add("on"); v2.classList.remove("on");
    seen?.disconnect(); off = false; was = quiet();
    const obs = seen = new IntersectionObserver(([en]) => { if (seen !== obs) return; off = !en.isIntersecting; apply(); });
    obs.observe(v1.parentElement);
  },
  play(id) {                                             // show this camera
    if (!front) return;
    if (want === id && front.cam === id && front.state !== "error") return;
    want = id;
    if (front.cam === id) { load(front, id); emit(); return; }              // it had failed: try again
    const s = back(), still = srcOf(id).still;
    if (s.cam === id) { if (s.state === "playing" || still) show(s); else front.v.pause(); emit(); return; }      // loaded in advance
    if (!front.cam || front.state === "error" || front.state === "off") load(front, id);
    else if (still) { load(s, id); show(s); }            // its still picture shows at once while the video starts
    else { front.v.pause(); load(s, id); }                // keep the old picture while the new one comes
    emit();
  },
  stop() { unload(A); unload(B); want = null; emit(); },
  pause(p) { held = p; apply(); },                       // the tab or the panel is hidden (or back)
};
