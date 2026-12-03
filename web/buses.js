// Live buses: where each one is, and drawing them.
// All ~3,000 buses are drawn by the GPU in one call on their own transparent canvas above the map. The glide from one
// reported position to the next follows the trip's road. JavaScript works out where every bus is four times a second and hands the
// GPU the next quarter second of movement; per frame it only says what time it is and where the camera is.
import { map, dark, tilted, lens, through, mercX, mercY } from "./map.js";
import { ORIGIN, onRoad, pointAt } from "./road.js";

const LIVE_AGE = 120;            // a bus counts as "live" if we heard from it within this many seconds
// id -> { b, t0, dur, gap, rgb, look..., and one of two ways to move:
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
function ingest(b) {
  const raw = [mercX(b.lon) - ORIGIN[0], mercY(b.lat) - ORIGIN[1]], now = performance.now(), said = b.brg ? b.brg * Math.PI / 180 : NONE;
  let e = fleet.get(b.id);
  if (e && b.recv <= e.b.recv) return;                   // duplicate from the overlap window
  const sameTrip = e && e.g && e.b.trip === b.trip, step = e ? apart(e.raw, raw) : 0,
    moved = step > 15 && b.recv - e.b.recv < 60 ? Math.atan2(raw[0] - e.raw[0], e.raw[1] - raw[1]) : null, road = onRoad(b, sameTrip ? e.seen : null, moved);
  if (!e) {
    e = { b, t0: now, dur: 1, gap: 3000, a0: 0, a1: 0, s0: .4, s1: .4, rgb: [.6, .6, .6] }; fleet.set(b.id, e);
    rest(e, road, raw, said); return;
  }
  const gap = (b.recv - e.b.recv) * 1000, still = raw[0] === e.raw[0] && raw[1] === e.raw[1];      // gap: time between this bus's last two reports
  e.gap = e.gap * .6 + Math.min(gap, 20000) * .4; e.b = b;
  const cur = posAt(e, now), was = headingAt(e, now), along = e.g && alongAt(e, now), to = road ? pointAt(road.g, road.s) : raw, far = apart(cur, to);
  const turnFrom = () => { const h = headingAt(e, now); e.lag = 0; if (was !== NONE && h !== NONE) e.lag = turnBy(was, h); };
  if (gap > 20000 || far > 150 + gap * .035) { rest(e, road, raw, said); return; }                 // long silence, or faster than 35 m/s: jump, don't streak across the map
  if (still && far < 1 && !!road === !!e.g && (!road || road.g === e.g)) { e.raw = raw; return; }
  let back = false;
  if (road) {
    if (moved != null) e.way = Math.cos(moved - road.dir) < -.5 ? -1 : 1;      // some buses drive against their listed trip, e.g. just after turning round
    const onSame = e.g === road.g && Math.abs(road.s - along) < far * 2.5 + 60;      // much longer by road than straight across: it was on the other side, don't race around
    e.s0m = onSame ? along : Math.max(0, road.s - far * e.way);      // joining a road: start as far back as it has to travel
    back = (road.s - e.s0m) * e.way < 0;
    e.g = road.g; e.from = e.to = to;
  } else {
    const ahead = e.g ? 0 : (e.to[0] - e.from[0]) * (to[0] - cur[0]) + (e.to[1] - e.from[1]) * (to[1] - cur[1]); back = ahead < 0;
    e.g = null; e.from = cur; e.to = to;
    e.h1 = far > 12 && !back ? Math.atan2(to[0] - cur[0], cur[1] - to[1]) : far > 12 || was === NONE ? said === NONE ? was : said : was;
  }
  e.hold = still || back; e.t0 = now; e.dur = still ? 1500 : Math.min(Math.max(e.gap * 1.1, 1500), 16000) * (back ? 2.5 : 1);  // it had drifted too far: ease back slowly
  if (road) { e.seen = road.s; e.s1m = back && Math.abs(e.s0m - road.s) < 35 ? e.s0m : road.s;      // a little too far ahead: wait there, don't reverse up the road
    const p = pointAt(e.g, e.s0m); e.off = [cur[0] - p[0], cur[1] - p[1]]; }
  e.raw = raw; e.lag = 0; turnFrom();
}
function rest(e, road, raw, said) {                      // put it there at once, no gliding
  e.t0 = performance.now(); e.dur = 1; e.raw = raw; e.lag = 0; e.off = [0, 0]; e.h1 = said; e.seen = road?.s; e.way = 1;
  e.g = road ? road.g : null; e.s0m = e.s1m = road ? road.s : 0; e.from = e.to = road ? pointAt(road.g, road.s) : raw;
}

// ============================== drawing ==============================
const CAMERA = `
attribute vec4 aPath; attribute vec3 aRgb; attribute vec4 aLook; attribute vec2 aTurn;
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
}`;
const VS = CAMERA + `
uniform float uR, uDpr, uDir, uModel;
varying vec3 vRgb; varying float vA, vR, vBox, vBrg, vDir;
void main() {
  vec2 g = ground(); vec3 c = through(vec3(g, 0.));
  float s = mix(aLook.z, aLook.w, uMix), h = heading();
  vA = mix(aLook.x, aLook.y, uMix) * (1. - uModel);
  vR = uR * s * clamp(uD / c.z, .62, 1.3);               // further away is smaller, within reason
  vDir = aTurn.y > -50. ? uDir * step(.9, s) : 0.;
  vBox = vR * 1.9 + 4.;
  vec3 c2 = through(vec3(g + vec2(sin(h), -cos(h)) * 6., 0.)); vec2 a = c.xy / c.z, b = c2.xy / c2.z;
  vRgb = aRgb; vBrg = atan(b.x - a.x, a.y - b.y);        // the heading as it looks on screen
  gl_Position = vA < .01 || c.z < uD * .05 ? vec4(2., 2., 0., 1.) : clip(c);
  gl_PointSize = 2. * vBox * uDpr;
}`;
// Up close in the 3D view a bus is a small solid model: 12 units long, built once and drawn for every bus (instancing).
const VS3 = CAMERA + `
attribute vec3 aPos, aNor; uniform float uUnit, uModel; varying vec3 vRgb, vPos, vNor; varying float vA, vLight;
void main() {
  float s = mix(aLook.z, aLook.w, uMix), h = aTurn.y > -50. ? heading() : 0., k = uUnit * mix(.5, 1., uModel) * (1. + (s - 1.) * .7);
  vec2 f = vec2(sin(h), -cos(h)), r = vec2(cos(h), sin(h));
  vA = mix(aLook.x, aLook.y, uMix) * uModel; vRgb = aRgb; vPos = aPos; vNor = aNor;
  vec2 n = f * aNor.x + r * aNor.y, v = vec2(n.x * uTurn.y + n.y * uTurn.x, n.y * uTurn.y - n.x * uTurn.x);
  vLight = .86 + .14 * aNor.z + .13 * dot(v, vec2(-.75, .5));
  gl_Position = vA < .01 ? vec4(2., 2., 0., 1.) : clip(through(vec3(ground() + (f * aPos.x + r * aPos.y) * k, aPos.z * k)));
}`;
const FS3 = `
precision highp float;
varying vec3 vRgb, vPos, vNor; varying float vA, vLight;
void main() {
  if (vNor.z < -.5) {                                    // the soft shadow on the road
    vec2 q = abs(vPos.xy) - vec2(5.2, 1.); float d = length(max(q, 0.));
    gl_FragColor = vec4(0., 0., 0., vA * .34 * (1. - smoothstep(.2, 2.2, d))); return;
  }
  vec3 white = vec3(.98, .98, .99), col = white;             // white body, route colour on the roof and along the side: stands out on a line of the same colour
  float side = step(vNor.z, .3), front = side * step(.8, vNor.x), back = side * step(vNor.x, -.8), flank = side - front - back;
  float glass = flank * step(1.6, vPos.z) * step(vPos.z, 2.75) * step(abs(vPos.x), 5.2) * step(.12, abs(fract(vPos.x / 1.9) - .5))
    + front * step(1.25, vPos.z) * step(vPos.z, 2.85) * step(abs(vPos.y), 1.3) + back * step(1.8, vPos.z) * step(vPos.z, 2.7) * step(abs(vPos.y), 1.1);
  vec2 roof = abs(vPos.xy) - vec2(4.9, .5); float edge = length(max(roof, 0.)) + min(max(roof.x, roof.y), 0.);
  col = mix(col, vRgb, step(.95, vNor.z) * (1. - smoothstep(.45, .6, edge)));
  col = mix(col, vRgb, side * step(.75, vPos.z) * step(vPos.z, 1.35) * (1. - front));
  col = mix(col, vec3(.16, .18, .22), glass);
  col = mix(col, vec3(1., .95, .8), front * step(.75, vPos.z) * step(vPos.z, 1.1) * step(.8, abs(vPos.y)) * step(abs(vPos.y), 1.35));
  col = mix(col, vec3(.1), side * step(vPos.z, .45));    // wheels and skirt
  gl_FragColor = vec4(min(col * vLight, 1.) * vA, vA);
}`;
function busMesh() {                                     // [x forward, y right, z up, normal x, y, z] per corner
  const v = [], tri = (...p) => p.forEach(q => v.push(...q)), rim = [], L = 6, W = 1.6, R = .7, N = 4;
  [[-.5, -.5], [.5, -.5], [.5, .5], [-.5, .5]].forEach(([a, b], i) => { for (let j = 0; j <= N; j++) {
    const t = Math.PI * (1 + i / 2 + j / N / 2), c = Math.cos(t), s = Math.sin(t); rim.push([2 * a * (L - R) + c * R, 2 * b * (W - R) + s * R, c, s]);
  } });
  const S = (x, y) => [x, y, 0, 0, 0, -1]; tri(S(-8, -4), S(8, -4), S(8, 4), S(-8, -4), S(8, 4), S(-8, 4));      // shadow
  rim.forEach((a, i) => {
    const b = rim[(i + 1) % rim.length], q = (p, z, inset, up) => [p[0] - p[2] * inset, p[1] - p[3] * inset, z, p[2] * (1 - up), p[3] * (1 - up), up];
    const band = (z0, i0, z1, i1, up) => tri(q(a, z0, i0, up), q(b, z0, i0, up), q(b, z1, i1, up), q(a, z0, i0, up), q(b, z1, i1, up), q(a, z1, i1, up));
    band(0, 0, 3, 0, 0); band(3, 0, 3.35, .34, .6); tri([0, 0, 3.35, 0, 0, 1], q(a, 3.35, .34, 1), q(b, 3.35, .34, 1));
  });
  return new Float32Array(v);
}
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
const busCanvas = document.getElementById("buses"), halo = document.getElementById("halo");
const gl = busCanvas.getContext("webgl", { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: "high-performance" });
const STRIDE = 13, SPAN = 300, EVERY = 250;                // ms: how much movement each upload covers, and how often to upload
let flat, solid, inst, meshBuffer, meshCount, busBuffer, busCount = 0, busData = new Float32Array(0), busesReady = false;
let uploadAt = 0, lookAt = 0, lastDraw = 0;
const busLayer = { show: true, halo: null, beforeFrame: null };   // set by app.js: buses on/off, which bus has the halo, per-frame hook
const LOOK_MS = 320;

const INSTANCE = [["aPath", 4], ["aRgb", 3], ["aLook", 4], ["aTurn", 2]];
function program(vs, fs) {
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) console.error(gl.getShaderInfoLog(o)); return o; };
  const id = gl.createProgram(), u = {};
  gl.attachShader(id, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(id, sh(gl.FRAGMENT_SHADER, fs));
  [...INSTANCE.map(x => x[0]), "aPos", "aNor"].forEach((n, i) => gl.bindAttribLocation(id, i, n));      // same slots in both programs
  gl.linkProgram(id);
  for (let i = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) { const n = gl.getActiveUniform(id, i).name; u[n] = gl.getUniformLocation(id, n); }
  return { id, u };
}
function initGl() {
  flat = program(VS, FS); solid = program(VS3, FS3); inst = gl.getExtension("ANGLE_instanced_arrays");
  const mesh = busMesh(); meshCount = mesh.length / 6; meshBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffer); gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
  [4, 5].forEach(i => gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, (i - 4) * 12));
  busBuffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, busBuffer);
  let off = 0;
  INSTANCE.forEach(([, k], i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, k, gl.FLOAT, false, STRIDE * 4, off); off += k * 4; });
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  busesReady = true;
}
busCanvas.addEventListener("webglcontextlost", e => { e.preventDefault(); busesReady = false; });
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
function uploadBuses() {
  if (!busesReady) return;
  if (busData.length < fleet.size * STRIDE) busData = new Float32Array((fleet.size + 500) * STRIDE);
  const now = uploadAt = performance.now(), then = now + SPAN, z = map.getZoom(), pointing = z > 12.4, v = busData; let i = 0;
  const half = Math.min(24, Math.max(8, 4.2 * unitAt(z) * metresPerPx(z)));      // where the wheels are on the bus as drawn
  const put = e => {
    if (!e.a0 && !e.a1) return;
    const p = posAt(e, now), q = posAt(e, then), h = pointing ? headingAt(e, now, half) : NONE, k = h === NONE ? NONE : h + turnBy(h, headingAt(e, then, half));
    v[i] = p[0]; v[i + 1] = p[1]; v[i + 2] = q[0]; v[i + 3] = q[1]; v[i + 4] = e.rgb[0]; v[i + 5] = e.rgb[1]; v[i + 6] = e.rgb[2];
    v[i + 7] = e.a0; v[i + 8] = e.a1; v[i + 9] = e.s0; v[i + 10] = e.s1; v[i + 11] = h; v[i + 12] = k;
    i += STRIDE;
  };
  fleet.forEach(e => { if (e.s1 < 1) put(e); });         // faded buses underneath, highlighted ones on top
  fleet.forEach(e => { if (e.s1 === 1) put(e); });
  fleet.forEach(e => { if (e.s1 > 1) put(e); });
  busCount = i / STRIDE;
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
const unitAt = z => Math.max(3.3, 1.25 / metresPerPx(z));     // px per metre of bus: true to scale up close, never tiny
const solidAt = z => tilted && inst ? Math.min(1, Math.max(0, (z - 14.6) / .6)) : 0;       // 0 = flat markers, 1 = solid buses
function viewNow() {
  const c = map.getCenter(), a = map.project(c), z = map.getZoom(), world = 512 * 2 ** z;
  return { cx: mercX(c.lng) - ORIGIN[0], cy: mercY(c.lat) - ORIGIN[1], ax: a.x, ay: a.y, world, z, ...lens(), solid: solidAt(z),
           unit: unitAt(z) };
}
function screenOf(e, v, now, up = 0) {
  const p = posAt(e, now), s = through(v, (p[0] - v.cx) * v.world, (p[1] - v.cy) * v.world, up);
  return s ? [v.ax + s[0], v.ay + s[1]] : [-1e4, -1e4];
}

function drawBuses() {
  if (!busesReady) return;
  if (busLayer.show && performance.now() - uploadAt >= EVERY) uploadBuses();
  const v = viewNow(), now = performance.now(), d = Math.min(devicePixelRatio || 1, 2);
  gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  lastDraw = now;
  const use = ({ id, u }) => {
    gl.useProgram(id);
    gl.uniform2f(u.uCentre, v.cx, v.cy); gl.uniform2f(u.uAnchor, v.ax, v.ay); gl.uniform2f(u.uSize, busCanvas.width / d, busCanvas.height / d);
    gl.uniform4f(u.uTurn, v.sb, v.cb, v.sp, v.cp); gl.uniform1f(u.uD, v.d); gl.uniform1f(u.uWorld, v.world);
    gl.uniform1f(u.uStep, Math.min(1.5, (now - uploadAt) / SPAN)); gl.uniform1f(u.uMix, mixNow()); gl.uniform1f(u.uModel, v.solid);
    dark ? gl.uniform3f(u.uRing, .08, .08, .09) : gl.uniform3f(u.uRing, 1, 1, 1);
    return u;
  };
  if (busLayer.show && busCount && v.solid < 1) {
    const u = use(flat);
    gl.uniform1f(u.uR, busRadius(v.z)); gl.uniform1f(u.uDpr, d); gl.uniform1f(u.uDir, Math.min(1, Math.max(0, v.z - 12.5)));
    gl.drawArrays(gl.POINTS, 0, busCount);
  }
  if (busLayer.show && busCount && v.solid > 0) {
    const u = use(solid), each = k => { for (let i = 0; i < 4; i++) inst.vertexAttribDivisorANGLE(i, k); [4, 5].forEach(i => k ? gl.enableVertexAttribArray(i) : gl.disableVertexAttribArray(i)); };
    gl.uniform1f(u.uUnit, v.unit); each(1);
    inst.drawArraysInstancedANGLE(gl.TRIANGLES, 0, 6, busCount);             // shadows first, then the buses, nearest in front
    gl.enable(gl.DEPTH_TEST); inst.drawArraysInstancedANGLE(gl.TRIANGLES, 6, meshCount - 6, busCount); gl.disable(gl.DEPTH_TEST);
    each(0);
  }
  const h = busLayer.show && busLayer.halo && fleet.get(busLayer.halo);
  halo.classList.toggle("on", !!h);
  if (h) { const [x, y] = screenOf(h, v, now); halo.style.transform = `translate3d(${x}px,${y}px,0) scale(${1 + .5 * v.solid},${(1 + .5 * v.solid) * v.cp})`; }      // lies on the road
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

function busAt(pt, reach = 10) {
  if (!busLayer.show) return null;
  const v = viewNow(), now = performance.now(), up = v.solid * v.unit * 1.6; reach += v.solid * v.unit * 2; let best = null, bestD = reach * reach;
  fleet.forEach((e, id) => {
    if (e.a1 < .05) return;
    const [x, y] = screenOf(e, v, now, up), dd = (x - pt.x) ** 2 + (y - pt.y) ** 2 + (e.s1 < 1 ? 30 : 0);
    if (dd < bestD) { bestD = dd; best = id; }
  });
  return best;
}

export { LIVE_AGE, fleet, busLayer, headingAt, posAt, ageOf, isLive, lngLatOf, ingest, styleBuses, uploadBuses, redrawBuses, setServerTime, busAt, viewNow, screenOf };
