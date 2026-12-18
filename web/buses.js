// Live buses: where each one is, and drawing them.
// All ~3,000 buses are drawn by the GPU on their own transparent canvas above the map, each as the kind of vehicle it is. The glide from one
// reported position to the next follows the trip's road. JavaScript works out where every bus is four times a second and hands the
// GPU the next quarter second of movement; per frame it only says what time it is and where the camera is.
import { map, dark, tilted, lens, through, mercX, mercY } from "./map.js";
import { ORIGIN, onRoad, pointAt } from "./road.js";
import { MODELS, vehicleOf, pxPerMetre } from "./vehicles.js";

const LIVE_AGE = 240;            // a bus counts as "live" if we heard from it within this many seconds (buses off screen are
                                 // refreshed by a ~2 min sweep of the city, so their last report can be that old)
// id -> { b, kind (which model, a number), t0, dur, gap, rgb, look..., and one of two ways to move:
//   on its road:  g (the road), s0m -> s1m (metres along it), way (1, or -1 if it is driving its trip's road the other way), off (a small leftover offset that fades away)
//   off its road: g null, from -> to in a straight line, pointing at h1 }
const fleet = new Map();
let serverClock = { ts: 0, local: 0 };
const setServerTime = ts => { serverClock = { ts, local: performance.now() }; };
const redrawBuses = () => { lastDraw = 0; };
const serverNow = () => serverClock.ts + (performance.now() - serverClock.local) / 1000;
const ageOf = b => Math.max(0, serverNow() - b.recv);
const isLive = b => ageOf(b) <= LIVE_AGE;

// Progress towards the latest report. If the next one is late the bus keeps drifting at its last speed, slowing to a stop.
function progress(e, now) {
  const p = Math.max(0, (now - e.t0) / e.dur);
  if (p <= 1 || e.hold) return Math.min(p, 1);           // hold: easing back or parked, so no drifting
  const q = Math.min(p - 1, 1);
  return 1 + q - q * q / 2;
}
const alongAt = (e, now) => e.s0m + (e.s1m - e.s0m) * progress(e, now);
const fade = (e, now) => { const t = Math.min(1, Math.max(0, (now - e.t0) / Math.min(e.dur, 2500))); return 1 - t * t * (3 - 2 * t); };
function posAt(e, now = performance.now()) {
  if (!e.g) { const f = progress(e, now); return [e.from[0] + (e.to[0] - e.from[0]) * f, e.from[1] + (e.to[1] - e.from[1]) * f]; }
  const p = pointAt(e.g, alongAt(e, now)), k = fade(e, now);
  return [p[0] + e.off[0] * k, p[1] + e.off[1] * k];
}
// Which way it points, in radians clockwise from north. On its road: from the road under its back to the road under its front, `half`
// metres either way, so it swings through corners like a real bus. Elsewhere: the way it moves, or what the feed says. NONE = unknown.
const NONE = -100, turnBy = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));      // the short way round
function headingAt(e, now = performance.now(), half = 8) {
  let h = e.h1;
  if (e.g) {
    const s = Math.min(e.g.s[e.g.n - 1] - 1, Math.max(1, alongAt(e, now)));
    let a = pointAt(e.g, s - half), b = pointAt(e.g, s + half);
    if (apart(a, b) < half * .35) { a = pointAt(e.g, s - 3); b = pointAt(e.g, s); }      // right where the road turns back on itself both ends meet: keep the way it came in
    h = Math.atan2(b[0] - a[0], a[1] - b[1]) + (e.way < 0 ? Math.PI : 0);
  }
  return h === NONE ? h : h - e.lag * fade(e, now);      // lag: how far it still has to turn since the last report
}
const lngLatOf = e => { const p = posAt(e); return new maplibregl.MercatorCoordinate(p[0] + ORIGIN[0], p[1] + ORIGIN[1]).toLngLat(); };

const METRE = 1 / (40075017 * Math.cos(6.2 * Math.PI / 180)), apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) / METRE;
// A standing bus's GPS wanders 15 m and more, which looks like driving backwards. So a bus only turns round (or changes to the other leg of
// a road it drives out and back) once it is TURN metres from e.mark: the furthest it got the way it was going. Less (GUESS) while its
// direction is only a first guess, not yet driven. A leg its next stop points to needs no proof.
const TURN = 60, GUESS = 25, bearing = (a, b) => Math.atan2(b[0] - a[0], a[1] - b[1]), against = (a, b) => a !== NONE && b !== NONE && Math.cos(a - b) < -.3;
function ingest(b) {
  const raw = [mercX(b.lon) - ORIGIN[0], mercY(b.lat) - ORIGIN[1]], now = performance.now(), said = b.brg ? b.brg * Math.PI / 180 : NONE;
  let e = fleet.get(b.id);
  if (e && b.recv <= e.b.recv) return;                   // duplicate from the overlap window
  const sameTrip = e && e.g && e.b.trip === b.trip, step = e ? apart(e.raw, raw) : 0, soon = e && b.recv - e.b.recv < 60, sure = e && apart(e.mark, raw) >= (e.known ? TURN : GUESS),
    moved = step > 15 && soon ? bearing(e.raw, raw) : null, at = sameTrip ? e.seen : null;
  let road = onRoad(b, at, moved), way = wayOf(e, road, moved, said);
  if (!e) {
    e = { b, kind: MODELS.indexOf(vehicleOf(b.id, b.type)), t0: now, dur: 1, gap: 3000, a0: 0, a1: 0, s0: .4, s1: .4, rgb: [.6, .6, .6] }; fleet.set(b.id, e);
    rest(e, road, raw, said, way); mark(e, road, raw, true); return;
  }
  if (sameTrip && soon && road) {
    const other = (r, w) => w !== e.way || Math.abs(r.s - e.seen) > step + TURN;      // that would be turning round, or the other leg
    if (!sure && moved != null && other(road, way)) {      // only wandering: stay
      road = onRoad(b, at, null); way = e.way;
      if (!road || other(road, way)) road = { g: e.g, s: e.seen };
    } else if (sure && moved == null) {                  // turned round, but too slowly for `moved`
      const m = bearing(e.mark, raw), r = onRoad(b, at, m), w = wayOf(e, r, m, said); if (r && other(r, w)) { road = r; way = w; }
    }
  }
  const gap = (b.recv - e.b.recv) * 1000, still = raw[0] === e.raw[0] && raw[1] === e.raw[1];      // gap: time between this bus's last two reports
  measure(e, b, road, raw);
  e.gap = e.gap * .6 + Math.min(gap, 20000) * .4; e.b = b;
  const cur = posAt(e, now), was = headingAt(e, now), along = e.g && alongAt(e, now), to = road ? pointAt(road.g, road.s) : raw, far = apart(cur, to);
  const gone = bearing(e.mark, raw);                      // which way it went since the mark; the mark moves along with it, and stays put while it wanders back
  if (road ? !sameTrip || way !== e.way || (road.s - e.markS) * way >= 0 || Math.abs(road.s - e.markS) > 500 : e.g || sure || !against(gone, was)) mark(e, road, raw, !soon);
  const turnFrom = () => { const h = headingAt(e, now); e.lag = 0; if (was !== NONE && h !== NONE) e.lag = turnBy(was, h); };
  if (gap > 20000 || far > 150 + gap * .035) { rest(e, road, raw, road || was === NONE ? said : !sure ? was : said === NONE || against(gone, said) ? gone : said, way); return; }                 // long silence, or faster than 35 m/s: jump, don't streak across the map
  if (still && far < 1 && !!road === !!e.g && (!road || road.g === e.g)) { e.raw = raw; return; }
  let back = false;
  if (road) {
    e.way = way;
    const onSame = e.g === road.g && Math.abs(road.s - along) < far * 2.5 + 60;      // much longer by road than straight across: it was on the other side, don't race around
    e.s0m = onSame ? along : Math.max(0, road.s - far * e.way);      // joining a road: start as far back as it has to travel
    back = (road.s - e.s0m) * e.way < 0;
    e.g = road.g; e.from = e.to = to;
  } else {
    back = !e.g && (e.to[0] - e.from[0]) * (to[0] - cur[0]) + (e.to[1] - e.from[1]) * (to[1] - cur[1]) < 0;
    e.g = null; e.from = cur; e.to = to;
    const go = bearing(cur, to);
    e.h1 = was === NONE ? far > 12 ? go : said : far <= 12 || against(go, was) && !sure ? was : against(go, was) ? gone : go;
  }
  e.hold = still || back; e.t0 = now; e.dur = still ? 1500 : Math.min(Math.max(e.gap * 1.1, 1500), 16000) * (back ? 2.5 : 1);  // it had drifted too far: ease back slowly
  if (road) { e.seen = road.s; e.s1m = back && Math.abs(e.s0m - road.s) < 35 ? e.s0m : road.s;      // a little too far ahead: wait there, don't reverse up the road
    const p = pointAt(e.g, e.s0m); e.off = [cur[0] - p[0], cur[1] - p[1]]; }
  e.raw = raw; e.lag = 0; turnFrom();
}
function mark(e, road, raw, anew) {                      // anew: first seen, or after a long silence: its direction is a guess until it has driven 40 m
  e.mark = raw; e.markS = road ? road.s : 0;
  if (anew) { e.known = false; e.start = raw; } else e.known ||= apart(e.start, raw) >= 40;
}
// Speed: the feed has none (the TiJe API's `speed` is always 0), so it is how far the bus moved over its last ~10 s of reports,
// along its road when it stayed on one (straight across otherwise). The bus being looked at reports every ~3 s, and over 3 s the
// GPS jitter is a big part of the distance, so we measure from the newest report at least SPEED_SPAN s old. Buses only seen by the
// 2-minute sweep get the average since their last report (dt says which).
const SPEED_SPAN = 10;
function measure(e, b, road, raw) {
  const now = b.recv, h = e.hist && e.b.trip === b.trip && now - e.b.recv <= 150 ? e.hist : (e.speed = null, []);
  h.push({ t: now, g: road ? road.g : null, s: road ? road.s : 0, raw });
  while (h.length > 2 && now - h[1].t >= SPEED_SPAN) h.shift();      // h[0]: the newest report at least SPEED_SPAN s back, if any
  e.hist = h;
  const a = h[0], dt = now - a.t;
  if (h.length < 2 || dt < 3) return;
  const d = road && a.g === road.g ? Math.abs(road.s - a.s) : apart(a.raw, raw);      // how far, either way along the road
  const kmh = d / dt * 3.6;
  if (kmh > 80) return;                                    // a jump in the GPS (city buses here don't go faster)
  e.speed = { kmh, at: now, dt };
}
// Which way along its road the bus drives: 1 with its trip, -1 against it (some buses run their listed trip backwards, e.g. just
// after turning round, and the TiJe API gives the same trip id both ways). From its movement since a recent report; after a long gap
// (the 2-minute sweep) from which way it went along the road; else keep what we knew; for a bus new to this road, from its GPS
// heading when that says so clearly (it is rough, and useless when the bus stands still, so it never overrides what we know).
function wayOf(e, road, moved, said) {
  if (!road) return e?.way || 1;
  if (moved != null) return Math.cos(moved - road.dir) < -.5 ? -1 : 1;
  if (e && e.g === road.g && e.seen != null && Math.abs(road.s - e.seen) > 80) return Math.sign(road.s - e.seen);
  if (e && e.g === road.g && e.way) return e.way;
  if (said !== NONE) { const c = Math.cos(said - road.dir); if (c < -.6) return -1; if (c > .6) return 1; }
  return 1;
}
function rest(e, road, raw, said, way = 1) {             // put it there at once, no gliding
  e.t0 = performance.now(); e.dur = 1; e.raw = raw; e.lag = 0; e.off = [0, 0]; e.h1 = said; e.seen = road?.s; e.way = way;
  e.g = road ? road.g : null; e.s0m = e.s1m = road ? road.s : 0; e.from = e.to = road ? pointAt(road.g, road.s) : raw;
}

// ============================== drawing ==============================
// A bus is drawn in one of three ways:
//   pictures  the model photographed from 48 directions (bus_models/ makes them); the flat map, and the 3D view when zoomed out
//   solids    the model itself, turning and tilting with the map; the 3D view up close
//   dots      a dot with a nose in the route's colour; only until the pictures have loaded, or if they can't be
const CAMERA = `
attribute vec4 aPath; attribute vec3 aRgb; attribute vec4 aLook; attribute vec2 aTurn; attribute float aKind;
uniform vec2 uCentre, uAnchor, uSize; uniform vec4 uTurn; uniform float uWorld, uStep, uMix, uD;
vec2 ground() { return (mix(aPath.xy, aPath.zw, uStep) - uCentre) * uWorld; }      // where the bus is, in px from the map's centre
float heading() { return mix(aTurn.x, aTurn.y, uStep); }
vec3 through(vec3 g) {                                   // same sum as through() in map.js; z is the distance from the camera
  vec2 r = vec2(g.x * uTurn.y + g.y * uTurn.x, g.y * uTurn.y - g.x * uTurn.x);
  return vec3(r.x, r.y * uTurn.w - g.z * uTurn.z, uD - r.y * uTurn.z - g.z * uTurn.w);
}
vec4 clip(vec3 c) {
  float n = uD * .05, f = uD * 12.;
  return vec4((uAnchor.x / uSize.x * 2. - 1.) * c.z + 2. * c.x * uD / uSize.x, (1. - uAnchor.y / uSize.y * 2.) * c.z - 2. * c.y * uD / uSize.y, (c.z * (f + n) - 2. * f * n) / (f - n), c.z);
}
float onScreen(vec2 g, vec3 c) {                         // the heading as it looks on screen
  float h = heading(); vec3 c2 = through(vec3(g + vec2(sin(h), -cos(h)) * 6., 0.)); vec2 a = c.xy / c.z, b = c2.xy / c2.z;
  return atan(b.x - a.x, a.y - b.y);
}`;
const VS = CAMERA + `
uniform float uR, uDpr, uDir;
varying vec3 vRgb; varying float vA, vR, vBox, vBrg, vDir;
void main() {
  vec2 g = ground(); vec3 c = through(vec3(g, 0.));
  float s = mix(aLook.z, aLook.w, uMix);
  vA = mix(aLook.x, aLook.y, uMix);
  vR = uR * s * clamp(uD / c.z, .62, 1.3);               // further away is smaller, within reason
  vDir = aTurn.y > -50. ? uDir * step(.9, s) : 0.;
  vBox = vR * 1.9 + 4.; vRgb = aRgb; vBrg = onScreen(g, c);
  gl_Position = vA < .01 || c.z < uD * .05 ? vec4(2., 2., 0., 1.) : clip(c);
  gl_PointSize = 2. * vBox * uDpr;
}`;
const FS = `
precision highp float;
varying vec3 vRgb; varying float vA, vR, vBox, vBrg, vDir; uniform float uDpr; uniform vec3 uRing;
void main() {
  vec2 p = (gl_PointCoord - .5) * 2. * vBox;
  float s = sin(vBrg), c = cos(vBrg);
  vec2 h = vec2(p.x * c + p.y * s, -p.x * s + p.y * c);              // heading points to -y
  float ring = min(1.6, .25 + vR * .22), R = vR + ring, tip = R * mix(1., 1.62, vDir);
  float sn = R / tip, cs = sqrt(max(0., 1. - sn * sn));
  float d = length(p) - R;                                           // circle ...
  if (vDir > .01 && h.y < -R * sn) d = abs(h.x) * cs - (tip + h.y) * sn;   // ... with a nose showing where it is heading
  float aa = .75 / uDpr;
  float body = 1. - smoothstep(-aa, aa, d), fill = 1. - smoothstep(-aa, aa, d + ring);
  float shade = .2 * smoothstep(2.6, 4.5, vR) * (1. - smoothstep(0., 2.5, d)) * (1. - body);
  vec3 col = mix(uRing, vRgb, fill);
  float a = vA * (body + shade);
  gl_FragColor = vec4(col * body * vA, a);
}`;

// Pictures and solids need WebGL 2 (a stack of textures, and drawing one shape many times).
const V2 = "#version 300 es\n#define attribute in\n#define varying out\nprecision highp float;\n", F2 = "#version 300 es\n#define varying in\nprecision highp float;\nprecision highp sampler2DArray;\nout vec4 colour;\n";
const N = MODELS.length;
const BIG = `
uniform float uPx[${N}], uSpan[${N}], uHigh[${N}]; uniform float uSolid;
float grown() { return 1. + (mix(aLook.z, aLook.w, uMix) - 1.) * .6; }
`;
const VSP = V2 + CAMERA + BIG + `
uniform vec3 uSheet; attribute vec2 aPos; varying vec3 vAt; varying vec2 vCell; varying float vA;
void main() {
  int k = int(aKind + .5); vec2 g = ground(); vec3 c = through(vec3(g, uHigh[k] * .5 * uPx[k] * uTurn.z));
  vA = mix(aLook.x, aLook.y, uMix) * (1. - smoothstep(.5, 1., uSolid));
  // which way it points on screen, measured on the ground (from the raised centre it would lean on a tilted map)
  float brg = aTurn.y > -50. ? onScreen(g, through(vec3(g, 0.))) : 1.5708, turn = 6.2831853 / uSheet.z, n = floor(brg / turn + .5), off = brg - n * turn;
  n = mod(n, uSheet.z);                                  // nearest picture, then turned the last few degrees
  vCell = aPos + .5; vAt = vec3(mod(n, uSheet.x), floor(n / uSheet.x), aKind);
  vec2 p = vec2(aPos.x * cos(off) - aPos.y * sin(off), aPos.x * sin(off) + aPos.y * cos(off)) * uSpan[k] * uPx[k] * grown() * clamp(uD / c.z, .62, 1.3);
  gl_Position = clip(c); gl_Position.xy += p * vec2(2., -2.) / uSize * gl_Position.w;
  if (vA < .01 || c.z < uD * .05) gl_Position = vec4(2., 2., 0., 1.);
}`;
const FSP = F2 + `
uniform sampler2DArray uPics; uniform vec3 uSheet; varying vec3 vAt; varying vec2 vCell; varying float vA;
void main() { colour = texture(uPics, vec3((vAt.xy + clamp(vCell, .01, .99)) / uSheet.xy, vAt.z), -.4) * vA; }`;
const VSS = V2 + CAMERA + BIG + `
attribute vec4 aPos; attribute vec3 aNor; attribute vec2 aUv; varying vec2 vUv, vRoad; varying float vA, vLight, vShade, vShine;
void main() {
  int i = int(aKind + .5); vec3 q = aPos.xyz * .001;
  float h = aTurn.y > -50. ? heading() : 1.5708, k = uPx[i] * grown();
  vec2 f = vec2(sin(h), -cos(h)), r = vec2(cos(h), sin(h));
  vA = mix(aLook.x, aLook.y, uMix) * smoothstep(0., .5, uSolid); vShade = aPos.w; vRoad = q.xy; vUv = aUv;
  vec2 n = f * aNor.x + r * aNor.y, v = vec2(n.x * uTurn.y + n.y * uTurn.x, n.y * uTurn.y - n.x * uTurn.x);      // the light comes from the upper left of the screen, however the map is turned
  vLight = .8 + .2 * max(aNor.z, 0.) + .16 * dot(v, vec2(-.75, .5)); vShine = max(0., dot(normalize(vec3(v, aNor.z)), normalize(vec3(-.35, .55, .75))));
  gl_Position = vA < .01 ? vec4(2., 2., 0., 1.) : clip(through(vec3(ground() + (f * q.x + r * q.y) * k, q.z * k)));
}`;
const FSS = F2 + `
uniform sampler2D uSkin; uniform vec2 uHalf; varying vec2 vUv, vRoad; varying float vA, vLight, vShade, vShine;
void main() {
  if (vShade > .5) {                                     // the soft shadow on the road
    float d = length(max(abs(vRoad) - uHalf + .7, 0.));
    colour = vec4(0., 0., 0., vA * .4 * (1. - smoothstep(.2, 2.1, d))); return;
  }
  vec3 c = texture(uSkin, vUv, -.5).rgb * vLight + .1 * pow(vShine, 12.);
  colour = vec4(min(c, 1.) * vA, vA);
}`;

const busCanvas = document.getElementById("buses"), halo = document.getElementById("halo");
const asked = { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: "high-performance" };
const gl2 = busCanvas.getContext("webgl2", asked), gl = gl2 || busCanvas.getContext("webgl", asked);
const STRIDE = 14, SPAN = 300, EVERY = 250;                // ms: how much movement each upload covers, and how often to upload
let dots, pics, solid, quad, shapes, busBuffer, busCount = 0, rounds = [], busData = new Float32Array(0), busesReady = false, modelsReady = false;
let uploadAt = 0, uploadView = null, lookAt = 0, lastDraw = 0;
const busLayer = { show: true, halo: null, beforeFrame: null };   // set by app.js: buses on/off, which bus has the halo, per-frame hook
const LOOK_MS = 320;

const INSTANCE = [["aPath", 4], ["aRgb", 3], ["aLook", 4], ["aTurn", 2], ["aKind", 1]], SHAPE = 5;      // attribute slots: 0-4 describe a bus, 5-7 a corner of its shape
function program(vs, fs) {
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) console.error(gl.getShaderInfoLog(o)); return o; };
  const id = gl.createProgram(), u = {};
  gl.attachShader(id, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(id, sh(gl.FRAGMENT_SHADER, fs));
  [...INSTANCE.map(x => x[0]), "aPos", "aNor", "aUv"].forEach((n, i) => gl.bindAttribLocation(id, i, n));      // same slots in every program
  gl.linkProgram(id);
  for (let i = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) { const n = gl.getActiveUniform(id, i).name.replace("[0]", ""); u[n] = gl.getUniformLocation(id, n); }
  return { id, u };
}
function initGl() {
  dots = program(VS, FS); busBuffer = gl.createBuffer(); modelsReady = false;
  INSTANCE.forEach((_, i) => gl.enableVertexAttribArray(i));
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  busesReady = true;
  if (gl2) loadModels().then(m => {
    if (gl.isContextLost()) return;
    pics = program(VSP, FSP); solid = program(VSS, FSS);
    quad = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5, -.5, .5, -.5, -.5, .5, .5, .5]), gl.STATIC_DRAW);
    shapes = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, shapes); gl.bufferData(gl.ARRAY_BUFFER, m.bin, gl.STATIC_DRAW);
    const tex = (type, unit) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(type, gl.createTexture()); }, smooth = type => {
      gl.generateMipmap(type); gl.texParameteri(type, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(w => gl.texParameteri(type, w, gl.CLAMP_TO_EDGE));
    };
    const { size, cols, frames } = m.sheet, w = size * cols, h = size * frames / cols;
    tex(gl.TEXTURE_2D_ARRAY, 0); gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 5, gl.RGBA8, w, h, N);
    m.pics.forEach((img, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, img));
    smooth(gl.TEXTURE_2D_ARRAY);
    m.skins.forEach((img, i) => { tex(gl.TEXTURE_2D, 1 + i); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img); smooth(gl.TEXTURE_2D); });
    modelsReady = true; uploadBuses();
  }).catch(err => console.warn("No bus models, drawing dots instead:", err));
}
let models = null, loading = null;                         // models: per kind { span, len, wid, high, first, count }
function loadModels() {                                    // kept in memory: needed again if the graphics card resets
  const get = (f, as) => fetch("buses/" + f, { cache: "no-cache" }).then(r => { if (!r.ok) throw new Error(f + " " + r.status); return r[as](); });
  const picture = f => get(f, "blob").then(b => createImageBitmap(b, { premultiplyAlpha: "premultiply" }));
  return loading ||= Promise.all([get("buses.json", "json"), get("models.bin", "arrayBuffer"), Promise.all(MODELS.map(id => picture(id + ".webp"))), Promise.all(MODELS.map(id => picture(id + "-skin.webp")))])
    .then(([meta, bin, pics, skins]) => { models = MODELS.map(id => meta.models[id]); return { sheet: sheet = meta.sheet, bin, pics, skins }; });
}
let sheet = null;
busCanvas.addEventListener("webglcontextlost", e => { e.preventDefault(); busesReady = modelsReady = false; });
busCanvas.addEventListener("webglcontextrestored", () => { initGl(); sizeBuses(); uploadBuses(); });

const mixNow = () => { const t = Math.min(1, (performance.now() - lookAt) / LOOK_MS); return t * (2 - t); };

// Decide how every bus should look; `lookOf(e)` returns [opacity, scale]. Any change is a short cross-fade.
function styleBuses(lookOf) {
  const m = mixNow(); let any = false;
  fleet.forEach(e => {
    const [a, s] = lookOf(e);
    if (a !== e.a1 || s !== e.s1) any = true;
    e.next = [a, s];
  });
  if (any) {
    fleet.forEach(e => {
      e.a0 += (e.a1 - e.a0) * m; e.s0 += (e.s1 - e.s0) * m;
      [e.a1, e.s1] = e.next;
    });
    lookAt = performance.now();
  }
  uploadBuses();
}

const metresPerPx = z => 78271.5 * Math.cos(6.2 * Math.PI / 180) / 2 ** z;
const tier = e => e.s1 < 1 ? 0 : e.s1 === 1 ? 1 : 2;       // faded buses underneath, highlighted ones on top
function uploadBuses() {
  if (!busesReady) return;
  const now = uploadAt = performance.now(), then = now + SPAN, v = uploadView = viewNow(), pointing = modelsReady || v.z > 12.4, list = [];
  const half = v.px.map((px, i) => Math.min(24, Math.max(8, .35 * (models ? models[i].len : 12) * px * metresPerPx(v.z))));      // where the wheels are on the bus as drawn
  fleet.forEach(e => {
    if (!e.a0 && !e.a1) return;
    const p = posAt(e, now), x = (p[0] - v.cx) * v.world, y = (p[1] - v.cy) * v.world;
    list.push({ e, p, x, y, order: tier(e) * 1e9 + y * v.cb - x * v.sb });      // nearer buses in front of those behind
  });
  list.sort((a, b) => a.order - b.order);
  if (busData.length < list.length * STRIDE * 2) busData = new Float32Array((list.length + 500) * STRIDE * 2);
  const d = busData; let i = 0;
  const put = o => {
    if (o.at != null) { d.copyWithin(i, o.at, o.at + STRIDE); i += STRIDE; return; }
    const { e, p } = o, q = posAt(e, then), h = pointing ? headingAt(e, now, half[e.kind]) : NONE, k = h === NONE ? NONE : h + turnBy(h, headingAt(e, then, half[e.kind])); o.at = i;
    d[i] = p[0]; d[i + 1] = p[1]; d[i + 2] = q[0]; d[i + 3] = q[1]; d[i + 4] = e.rgb[0]; d[i + 5] = e.rgb[1]; d[i + 6] = e.rgb[2];
    d[i + 7] = e.a0; d[i + 8] = e.a1; d[i + 9] = e.s0; d[i + 10] = e.s1; d[i + 11] = h; d[i + 12] = k; d[i + 13] = e.kind;
    i += STRIDE;
  };
  list.forEach(put); busCount = list.length; rounds = [];
  if (tilted && modelsReady && v.z > 14) {                 // solids: one group per model, only what is on screen or could be soon
    const c = map.getContainer(), W = c.clientWidth, H = c.clientHeight, groups = new Map();
    list.forEach(o => {
      const s = through(v, o.x, o.y); if (!s || Math.abs(s[0] + v.ax - W / 2) > W || Math.abs(s[1] + v.ay - H / 2) > H) return;
      const k = (o.e.s1 < 1 ? 0 : N) + o.e.kind; groups.has(k) ? groups.get(k).push(o) : groups.set(k, [o]);
    });
    rounds = [0, N].map(r => MODELS.map((_, kind) => ({ kind, at: i, n: (groups.get(r + kind) || []).map(put).length })).filter(g => g.n));
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, busBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, busData.subarray(0, i), gl.DYNAMIC_DRAW);
  lastDraw = 0;
}

function sizeBuses() {
  const c = map.getContainer(), d = Math.min(devicePixelRatio || 1, 2);
  busCanvas.width = Math.round(c.clientWidth * d); busCanvas.height = Math.round(c.clientHeight * d);
  gl.viewport(0, 0, busCanvas.width, busCanvas.height); lastDraw = 0;
}
const busRadius = z => Math.min(6.5, Math.max(1.75, 1.75 + (z - 9.3) * .72));

// The camera right now: where the map's centre is on screen, the scale there, and the lens (tilt and turn). See map.js.
const solidAt = z => tilted && modelsReady ? Math.min(1, Math.max(0, (z - 14.4) / .6)) : 0;       // 0 = pictures, 1 = solids
function viewNow() {
  const c = map.getCenter(), a = map.project(c), z = map.getZoom(), world = 512 * 2 ** z;
  return { cx: mercX(c.lng) - ORIGIN[0], cy: mercY(c.lat) - ORIGIN[1], ax: a.x, ay: a.y, world, z, ...lens(), solid: solidAt(z),
           px: MODELS.map((_, i) => pxPerMetre(models ? models[i].len : 12, z)) };       // px per metre of bus, per model
}
function screenOf(e, v, now, up = 0) {
  const p = posAt(e, now), s = through(v, (p[0] - v.cx) * v.world, (p[1] - v.cy) * v.world, up);
  return s ? [v.ax + s[0], v.ay + s[1]] : [-1e4, -1e4];
}
const grown = e => 1 + (e.s1 - 1) * .6;                    // as grown() in the shaders
const lengthOf = (e, v) => modelsReady ? models[e.kind].len * v.px[e.kind] * grown(e) : busRadius(v.z) * 2;      // px on screen

function drawBuses() {
  if (!busesReady) return;
  const v = viewNow(), u0 = uploadView;
  if (busLayer.show && (performance.now() - uploadAt >= EVERY || rounds.length && Math.hypot(v.cx - u0.cx, v.cy - u0.cy) * v.world + Math.abs(v.z - u0.z) * 600 > 250)) uploadBuses();
  const now = performance.now(), d = Math.min(devicePixelRatio || 1, 2);
  gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  lastDraw = now;
  const use = ({ id, u }) => {
    gl.useProgram(id);
    gl.uniform2f(u.uCentre, v.cx, v.cy); gl.uniform2f(u.uAnchor, v.ax, v.ay); gl.uniform2f(u.uSize, busCanvas.width / d, busCanvas.height / d);
    gl.uniform4f(u.uTurn, v.sb, v.cb, v.sp, v.cp); gl.uniform1f(u.uD, v.d); gl.uniform1f(u.uWorld, v.world);
    gl.uniform1f(u.uStep, Math.min(1.5, (now - uploadAt) / SPAN)); gl.uniform1f(u.uMix, mixNow());
    if (u.uPx) { gl.uniform1fv(u.uPx, v.px); gl.uniform1fv(u.uSpan, models.map(m => m.span)); gl.uniform1fv(u.uHigh, models.map(m => m.high)); gl.uniform1f(u.uSolid, v.solid); }
    return u;
  };
  const buses = (at, each) => { gl.bindBuffer(gl.ARRAY_BUFFER, busBuffer); let off = at * 4; INSTANCE.forEach(([, k], i) => { gl.vertexAttribPointer(i, k, gl.FLOAT, false, STRIDE * 4, off); if (gl2) gl.vertexAttribDivisor(i, each); off += k * 4; }); };
  const shape = (...on) => [0, 1, 2].forEach(i => on.includes(i) ? gl.enableVertexAttribArray(SHAPE + i) : gl.disableVertexAttribArray(SHAPE + i));
  if (busLayer.show && busCount && !modelsReady) {
    const u = use(dots); buses(0, 0); if (gl2) shape();
    gl.uniform1f(u.uR, busRadius(v.z)); gl.uniform1f(u.uDpr, d); gl.uniform1f(u.uDir, Math.min(1, Math.max(0, v.z - 12.5)));
    dark ? gl.uniform3f(u.uRing, .08, .08, .09) : gl.uniform3f(u.uRing, 1, 1, 1);
    gl.drawArrays(gl.POINTS, 0, busCount);
  }
  if (busLayer.show && busCount && modelsReady && v.solid < 1) {
    const u = use(pics); buses(0, 1); shape(0);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.vertexAttribPointer(SHAPE, 2, gl.FLOAT, false, 8, 0);
    gl.uniform1i(u.uPics, 0); gl.uniform3f(u.uSheet, sheet.cols, sheet.frames / sheet.cols, sheet.frames);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, busCount);
  }
  if (busLayer.show && modelsReady && v.solid > 0) {
    const u = use(solid); shape(0, 1, 2); gl.bindBuffer(gl.ARRAY_BUFFER, shapes);
    gl.vertexAttribPointer(SHAPE, 4, gl.SHORT, false, 16, 0); gl.vertexAttribPointer(SHAPE + 1, 3, gl.BYTE, true, 16, 8); gl.vertexAttribPointer(SHAPE + 2, 2, gl.UNSIGNED_SHORT, true, 16, 12);
    const draw = (g, from, n) => { const m = models[g.kind]; buses(g.at, 1); gl.uniform1i(u.uSkin, 1 + g.kind); gl.uniform2f(u.uHalf, m.len / 2, m.wid / 2); gl.drawArraysInstanced(gl.TRIANGLES, m.first + from, n, g.n); };
    rounds.forEach(round => {                              // faded ones first; in each round shadows, then the buses, nearest in front
      round.forEach(g => draw(g, 0, 6));
      gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST); round.forEach(g => draw(g, 6, models[g.kind].count - 6)); gl.disable(gl.DEPTH_TEST);
    });
  }
  const h = busLayer.show && busLayer.halo && fleet.get(busLayer.halo);
  halo.classList.toggle("on", !!h);
  if (h) { const [x, y] = screenOf(h, v, now), k = Math.max(.8, lengthOf(h, v) * 1.3 / 76); halo.style.transform = `translate3d(${x}px,${y}px,0) scale(${k},${k * v.cp})`; }      // lies on the road
}


// While the map moves, buses are redrawn in the same frame as the map, so they can never slide off it. While it is still,
// redraw only as often as a bus could visibly move: a few times a second zoomed out, every frame up close. Saves battery.
map.on("render", drawBuses);
map.on("resize", sizeBuses);
function busLoop(now) {
  if (busLayer.beforeFrame) busLayer.beforeFrame();      // app.js keeps a followed bus centred here
  const mpp = 78271 / 2 ** map.getZoom(), every = Math.min(250, 20 * mpp);
  if (now - lookAt < LOOK_MS + 40 || now - lastDraw >= every) drawBuses();
  requestAnimationFrame(busLoop);
}
initGl(); sizeBuses(); requestAnimationFrame(busLoop);

// The bus under the pointer: the one whose body (a line from its back to its front, as it looks on screen) is nearest.
function busAt(pt) {
  if (!busLayer.show) return null;
  const v = viewNow(), now = performance.now(); let best = null, bestD = 1e9;
  fleet.forEach((e, id) => {
    if (e.a1 < .05) return;
    const len = lengthOf(e, v), up = modelsReady ? models[e.kind].high * v.px[e.kind] * grown(e) * .5 * v.sp : 0, [x, y] = screenOf(e, v, now, up);
    let dx = pt.x - x, dy = pt.y - y;
    if (Math.abs(dx) > len + 12 || Math.abs(dy) > len + 12) return;
    const wide = modelsReady ? models[e.kind].wid / models[e.kind].len : 1, h = headingAt(e, now), p = posAt(e, now);
    if (modelsReady && h !== NONE) {
      const s = Math.max(0, len * (1 - wide) / 2) / v.world, q = through(v, (p[0] + Math.sin(h) * s - v.cx) * v.world, (p[1] - Math.cos(h) * s - v.cy) * v.world, up);
      if (q) { const fx = q[0] + v.ax - x, fy = q[1] + v.ay - y, t = Math.min(1, Math.max(-1, (dx * fx + dy * fy) / (fx * fx + fy * fy || 1))); dx -= fx * t; dy -= fy * t; }
    }
    const r = Math.max(9, len * wide / 2 + 5), dd = Math.hypot(dx, dy) / r + (e.s1 < 1 ? .3 : 0);
    if (dd < Math.min(bestD, e.s1 < 1 ? 1.3 : 1)) { bestD = dd; best = id; }
  });
  return best;
}

export { LIVE_AGE, alongAt, fleet, busLayer, headingAt, posAt, ageOf, isLive, lngLatOf, ingest, styleBuses, uploadBuses, redrawBuses, setServerTime, busAt, viewNow, screenOf };
