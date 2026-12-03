// The 3D bus models. Low-detail shapes with painted liveries that mimic the real Transjakarta fleet (not exact replicas;
// the reference photos are in bus_refs/). bake.html turns each one into pictures from every direction (the flat map) and a
// light mesh with its livery (the 3D view), in web/buses/.
//
// Axes: +X = front of the bus, +Y = up, +Z = the bus's right side. Units are metres. y = 0 is the road.
import * as THREE from "three";

const BLUE = "#1763d6", SKY = "#58bdf5", LIGHT = "#2f9bea", RED = "#ee2f24", ORANGE = "#f9692a", GOLD = "#ffb03a",
      PURPLE = "#8a1a58", WHITE = "#f6f7f8", GLASS = "#15191f", LOGO = "#1350b4";

// L/W/H = size, axles = distance of each axle from the front, doors = [from, to] distances from the front,
// low = doors reach the floor (low-floor / street boarding) instead of stopping at BRT platform height.
export const MODELS = {
  "artic-blue":    { kind: "bus", L: 18,   W: 2.55, H: 3.2, axles: [2.7, 8.7, 15.3], joint: [10.2, 11.3], main: LIGHT, a: "#bfe6ff", b: BLUE,
                     doorsR: [[3.9, 5.2], [7.0, 8.1], [13, 14.2]], doorsL: [[.5, 1.3], [4.2, 5.4], [12.8, 14]], ac: [[3.6, 3], [13.2, 2.6]], text: "transjakarta" },
  "maxi-blue":     { kind: "bus", L: 14,   W: 2.55, H: 3.2, axles: [2.7, 9.7, 11.0], main: BLUE, a: SKY, b: BLUE,
                     doorsR: [[4.6, 5.9], [8, 9.1]], doorsL: [[.5, 1.3], [4.8, 6]], ac: [[4.2, 3], [9.2, 2]], text: "transjakarta" },
  "single-blue":   { kind: "bus", L: 12,   W: 2.55, H: 3.2, axles: [2.7, 8.8], main: BLUE, a: SKY, b: BLUE,
                     doorsR: [[4.8, 6.1], [10, 10.8]], doorsL: [[.5, 1.3], [5, 6.2]], ac: [[5, 3]], text: "transjakarta" },
  "single-red":    { kind: "bus", L: 12,   W: 2.55, H: 3.05, axles: [2.7, 8.8], main: RED, a: ORANGE, b: RED, low: true,
                     doorsR: [], doorsL: [[.4, 1.6], [5, 6.4]], ac: [[5, 3]], text: "metrotrans" },
  "single-orange": { kind: "bus", L: 12,   W: 2.55, H: 3.2, axles: [2.7, 8.8], main: "#fb6414", a: "#ffe3c8", b: "#fb6414", low: true,
                     doorsR: [], doorsL: [[.4, 1.6], [5, 6.4]], ac: [[3.2, 2], [6.6, 3]], text: "metrotrans" },
  "medium-red":    { kind: "bus", L: 7.4,  W: 2.25, H: 2.95, axles: [1.75, 5.5], main: RED, a: GOLD, b: RED, low: true,
                     doorsR: [], doorsL: [[2.7, 3.7]], ac: [[3.2, 1.9]], text: "minitrans" },
  "royal-purple":  { kind: "bus", L: 8.6,  W: 2.3,  H: 3.0, axles: [1.9, 6.4], main: PURPLE, a: GOLD, b: "#b5622f", low: true, royal: true,
                     doorsR: [], doorsL: [[.4, 1.2], [4.4, 5.5]], ac: [[3.8, 2.2]], text: "Royaltrans" },
  "double-decker": { kind: "bus", L: 13.5, W: 2.55, H: 4.15, axles: [2.7, 9.3, 10.7], main: "#1c62b4", a: SKY, b: "#57b947", low: true, deck: true,
                     doorsR: [], doorsL: [[.5, 1.5], [5.6, 6.8]], ac: [], text: "transjakarta" },
  "van":           { kind: "van", L: 4.3,  W: 1.72, H: 2.05, axles: [.75, 3.35], main: "#1b7fe6" },
};

const PX = 72;                                            // texture pixels per metre
function canvasTex(w, h, paint) {                         // paint(ctx) works in metres with y pointing UP from the road
  const c = document.createElement("canvas");
  c.width = Math.round(w * PX); c.height = Math.round(h * PX);
  const ctx = c.getContext("2d");
  ctx.setTransform(c.width / w, 0, 0, -c.height / h, 0, c.height);
  paint(ctx);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}
const rect = (g, x, y, w, h, col) => { g.fillStyle = col; g.fillRect(x, y, w, h); };
const poly = (g, col, pts) => { g.fillStyle = col; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(...p) : g.moveTo(...p)); g.closePath(); g.fill(); };
const line = (g, col, w, pts) => { g.strokeStyle = col; g.lineWidth = w; g.lineJoin = "miter"; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(...p) : g.moveTo(...p)); g.stroke(); };
const disc = (g, col, x, y, r) => { g.fillStyle = col; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); };
function text(g, s, x, y, size, col, font = "600", flip = false) {   // flip: undo the mirroring of the left-hand side
  g.save(); g.translate(x, y); g.scale(flip ? -1 : 1, -1);
  g.font = `${font} ${size}px "Helvetica Neue", Arial, sans-serif`; g.fillStyle = col; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(s, 0, 0); g.restore();
}
function glass(g, x, y, w, h) {                           // dark window with a soft sky reflection near its top
  const k = g.createLinearGradient(0, y, 0, y + h);
  k.addColorStop(0, "#10141a"); k.addColorStop(.55, "#1d2630"); k.addColorStop(1, "#4b6072");
  g.fillStyle = k; g.fillRect(x, y, w, h);
}

// ---------- liveries ----------
// Side panels are painted with x = distance from the FRONT; the right side is mirrored afterwards (its front is on the right).
function paintBusSide(g, m, right) {
  const { L, H, main, a, b } = m, belt = m.deck ? 1.25 : 1.5, top = H - .34, t = right;
  rect(g, 0, 0, L, H, WHITE);
  if (m.deck) {
    poly(g, main, [[L - 8.6, .2], [L, .2], [L, H], [L - 2.6, H], [L - 2.2, 2.5], [L - 7.6, 2.5]]);
    rect(g, 0, H - .16, L, .16, WHITE); rect(g, L - 4, H - .2, 4, .2, main);
    glass(g, 1.2, 1.3, 7.3, 1.05); glass(g, .5, 2.75, L - 1.1, 1.0);
    line(g, "#c9ced4", .16, [[3.4, 3.9], [2.1, .9], [.8, .75]]);
    text(g, "transjakarta", 5.2, 2.56, .36, LOGO, "700", t);
    disc(g, b, 7.4, 1.0, .42); disc(g, WHITE, 7.4, 1.0, .2); disc(g, a, 8.3, .95, .36);
  } else {
    poly(g, main, [[0, 0], [1.0, 0], [2.35, belt], [0, belt]]);                  // coloured nose, slanting back
    const r = m.joint ? L - 5.2 : L - Math.min(3.1, L * .3);                     // coloured tail starts here
    poly(g, main, [[r - .1, 0], [L, 0], [L, H], [L - .3, H], [r + .25, belt], [r + .45, .8]]);
    if (m.joint) poly(g, main, [[6.6, 0], [L, 0], [L, .95], [12.5, 1.25], [10, .95], [7.2, .8]]);   // the older light-blue "wave" livery
    glass(g, .12, belt, L - .3, top - belt);
    rect(g, 0, top, L, H - top, main);
    rect(g, L * .34, top + .1, L * .36, H - top, WHITE);
    const s = Math.min(1, L / 11);                                               // the V on the windows and the ">" stripes below it
    if (!m.royal) {
      const vx = r - .35 * s;
      line(g, a, .15 * s + .02, [[vx - 1.15 * s, top], [vx, belt + .02], [vx + 1.0 * s, top]]);
      line(g, m.a === GOLD ? ORANGE : a, .13 * s + .02, [[vx - 1.6 * s, top], [vx - .3 * s, belt - .15], [vx + .0, belt - .25]]);
      [[0, WHITE], [.26, b], [.5, WHITE]].forEach(([d, c]) => line(g, c, .16 * s, [[r - .75 + d * s, belt], [r - .28 + d * s, .88], [r - .75 + d * s, 0]]));
    } else [[0, GOLD], [.26, "#c98a2a"], [.52, "#b5622f"]].forEach(([d, c]) => line(g, c, .14, [[r - 1.0 + d, 0], [r - .45 + d, belt]]));
    const gaps = [1.9, ...m.axles.flatMap(x => [x - .66, x + .66]), ...(right ? m.doorsR : m.doorsL).flat(), ...(m.joint || []), r - .8].sort((p, q) => p - q);
    const blocked = x => m.axles.some(q => Math.abs(q - x) < .65) || (right ? m.doorsR : m.doorsL).some(d => x > d[0] && x < d[1]) || (m.joint && x > 6.9) || x < 1.9 || x > r - .7;
    let best = [0, 0];                                                           // the logo goes in the widest clear stretch of white panel
    for (let i = 1; i < gaps.length; i++) if (!blocked((gaps[i] + gaps[i - 1]) / 2) && gaps[i] - gaps[i - 1] > best[1] - best[0]) best = [gaps[i - 1], gaps[i]];
    const room = best[1] - best[0] - .2, size = Math.min(.62, room / (m.text.length * .54));
    if (size > .12) text(g, m.text, (best[0] + best[1]) / 2, belt - .4, size, m.royal ? "#6b1c7a" : LOGO, m.royal ? "italic 700" : "700", t);
  }
  for (let x = 1.7; x < L - .6; x += 1.45) rect(g, x, belt, .035, (m.deck ? 1.05 : top - belt), "#05070a");   // window joints
  (right ? m.doorsR : m.doorsL).forEach(([x0, x1]) => {
    const y0 = m.low ? .34 : .95, y1 = m.deck ? 2.3 : top - .1;
    rect(g, x0 - .05, y0 - .05, x1 - x0 + .1, y1 - y0 + .1, "#2c3238");
    glass(g, x0, y0, (x1 - x0) / 2 - .03, y1 - y0); glass(g, (x0 + x1) / 2 + .03, y0, (x1 - x0) / 2 - .03, y1 - y0);
  });
  rect(g, 0, .2, L, .13, "#3b4046");
  m.axles.forEach(x => { disc(g, "#111417", x, .48, .64); });
  rect(g, 1.0, .8, .1, .08, "#ffa41b"); rect(g, L - .35, .8, .1, .08, "#e01b1b");
}
function paintBusFront(g, m) {
  const { W, H, main } = m, c = W / 2, low = m.deck ? WHITE : main;
  rect(g, 0, 0, W, H, low);
  if (m.deck) { glass(g, .18, 2.75, W - .36, 1.05); glass(g, .15, 1.15, W - .3, 1.4); rect(g, .5, 2.2, W - 1, .3, "#08090b"); text(g, "BW4 JAKARTA", c, 2.35, .24, "#ffb020"); }
  else {
    poly(g, "#0b0e12", [[.1, 1.2], [W - .1, 1.2], [W - .06, H - .12], [.06, H - .12]]);
    glass(g, .16, 1.3, W - .32, H - 2.05);
    g.globalAlpha = .16; poly(g, "#fff", [[.5, 1.3], [1.0, 1.3], [1.6, H - .78], [1.1, H - .78]]); g.globalAlpha = 1;
    text(g, m.royal ? "ROYALTRANS" : m.text === "minitrans" ? "BLOK M" : "BLOK M - KOTA", c, H - .42, m.royal ? .28 : .3, "#ffab1f", "700");
    poly(g, m.main === BLUE || m.joint ? "#3c4249" : "#23262b", [[.45, .72], [W - .45, .72], [W - .3, 1.12], [.3, 1.12]]);
  }
  [[.1, 1], [W - .1, -1]].forEach(([x, s]) => {
    poly(g, "#0d0f12", [[x, 1.0], [x + s * .5, .62], [x + s * .42, .56], [x, .62]]);
    disc(g, "#fdfdf0", x + s * .13, .78, .075); disc(g, "#fdfdf0", x + s * .3, .69, .065);
  });
  rect(g, c - .28, .42, .56, .17, "#f2b705"); rect(g, 0, .2, W, .1, "#2a2e33");
}
function paintBusBack(g, m) {
  const { W, H, main } = m;
  rect(g, 0, 0, W, H, main);
  if (m.deck) glass(g, .3, 2.8, W - .6, .8); else glass(g, .3, 1.75, W - .6, H - 2.2);
  rect(g, .45, .6, W - .9, .7, "#20242a"); for (let y = .68; y < 1.25; y += .13) rect(g, .5, y, W - 1, .05, "#434a52");
  [.1, W - .28].forEach(x => { rect(g, x, .65, .18, .55, "#d81818"); rect(g, x, 1.25, .18, .16, "#ffa41b"); });
  rect(g, W / 2 - .26, .4, .52, .15, "#f2b705");
}
function paintBusRoof(g, m) {                             // x = distance from the front, y across. Seen a lot from above, so it carries the livery
  const { L, W, main } = m;
  rect(g, 0, 0, L, W, m.deck ? "#f3f5f7" : "#eef1f4");
  if (m.deck) { rect(g, L - 4, 0, 4, W, main); }
  else {
    const e = .3; rect(g, 0, 0, L, e, main); rect(g, 0, W - e, L, e, main);
    poly(g, main, [[0, 0], [L * .13, 0], [L * .17, W / 2], [L * .13, W], [0, W]]);
    poly(g, main, [[L, 0], [L - L * .16, 0], [L - L * .2, W / 2], [L - L * .16, W], [L, W]]);
    if (!m.joint) [[.04, m.a], [.075, WHITE]].forEach(([d, c]) => line(g, c, .16, [[L - L * (.16 + d), e], [L - L * (.2 + d), W / 2], [L - L * (.16 + d), W - e]]));
  }
  for (let x = 1; x < L; x += 1.5) rect(g, x, .3, .03, W - .6, "rgba(90,100,110,.28)");
}

// ---------- the Mikrotrans van ----------
function paintVanSide(g, m, right) {
  const { L, H, main } = m;
  rect(g, 0, 0, L, H, WHITE);
  g.fillStyle = main; g.beginPath(); g.moveTo(2.15, 0); g.lineTo(2.15, 1.2); g.quadraticCurveTo(2.5, 1.95, 3.1, H); g.lineTo(L, H); g.lineTo(L, 0); g.fill();
  line(g, "#39d0e8", .05, [[2.5, .35], [2.7, .35], [2.7, .7], [2.85, .7], [2.85, 1.0], [2.95, .55], [3.5, .75], [3.5, .95], [3.8, .95], [3.8, .5]]);
  poly(g, GLASS, [[.62, 1.08], [1.5, 1.08], [1.5, 1.66], [1.02, 1.66]]);
  if (right) glass(g, 1.68, 1.1, .85, .56);
  else { rect(g, 1.62, .3, .78, 1.42, "#e02020"); rect(g, 1.69, .42, .62, 1.24, "#1a1c20"); }          // the kerb-side door is usually open
  glass(g, 2.62, 1.1, .78, .56); glass(g, 3.5, 1.1, .5, .56);
  disc(g, LOGO, 1.15, .82, .17); line(g, WHITE, .05, [[1.06, .78], [1.13, .86], [1.18, .78], [1.25, .86]]);
  text(g, "transjakarta", 1.3, .55, .14, LOGO, "700", right);
  m.axles.forEach(x => disc(g, "#15181b", x, .3, .37));
  rect(g, L - .1, .8, .1, .35, "#d81818");
}
function paintVanFront(g, m) {
  const { W, H, main } = m;
  rect(g, 0, 0, W, H, WHITE);
  poly(g, "#0e1216", [[.1, 1.08], [W - .1, 1.08], [W - .22, 1.8], [.22, 1.8]]); glass(g, .24, 1.12, W - .48, .5); rect(g, .24, 1.62, W - .48, .14, "#2aa7d8");
  poly(g, main, [[0, .84], [.75, .84], [.55, 1.06], [0, 1.06]]); poly(g, "#35c8e6", [[.75, .84], [.87, .84], [.67, 1.06], [.55, 1.06]]); poly(g, "#2fbf6b", [[.87, .84], [1.05, .84], [.85, 1.06], [.67, 1.06]]);
  rect(g, .4, .62, W - .8, .18, "#1c2024"); [.07, W - .4].forEach(x => rect(g, x, .6, .33, .22, "#e9eef2"));
  rect(g, W / 2 - .25, .33, .5, .15, "#f2b705"); rect(g, 0, .14, W, .08, "#50565c");
}
function paintVanBack(g, m) { const { W, H, main } = m; rect(g, 0, 0, W, H, main); glass(g, .22, 1.12, W - .44, .55); [.05, W - .2].forEach(x => rect(g, x, .62, .15, .4, "#d81818")); rect(g, W / 2 - .25, .45, .5, .15, "#f2b705"); }
function paintVanRoof(g, m) {
  const { L, W, main } = m; rect(g, 0, 0, L, W, WHITE);
  g.fillStyle = main; g.beginPath(); g.moveTo(L, 0); g.lineTo(2.9, 0); g.quadraticCurveTo(3.7, W / 2, 2.9, W); g.lineTo(L, W); g.fill();
  for (let y = .3; y < W - .2; y += .22) rect(g, 1.3, y, 1.6, .03, "rgba(90,100,110,.3)");
  poly(g, "#0e1216", [[.28, .12], [.28, W - .12], [.95, W - .2], [.95, .2]]);                          // windscreen, as seen from above
  poly(g, main, [[0, 0], [.28, 0], [.28, W * .45], [0, W * .55]]); poly(g, "#2fbf6b", [[0, W * .55], [.28, W * .45], [.28, W * .58], [0, W * .68]]);
}

// ---------- geometry ----------
let lite = false;                                         // fewer triangles, for the mesh the 3D view draws hundreds of times
// Splits a body into right / left / front / back / roof / underside by which way each triangle faces, and gives every
// part flat (projected) texture coordinates, so the painted panels line up with the shape.
function skin(geo, m, mats) {
  const src = geo.index ? geo.toNonIndexed() : geo, p = src.attributes.position, nrm = src.attributes.normal;
  const parts = [[], [], [], [], [], []], { L, W, H } = m;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i); b.fromBufferAttribute(p, i + 1); c.fromBufferAttribute(p, i + 2);
    n.copy(b).sub(a).cross(c.clone().sub(a)).normalize();
    const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
    const k = az >= ax && az >= ay ? (n.z > 0 ? 0 : 1) : ax >= ay * (m.kind === "van" ? 1.3 : .7) ? (n.x > 0 ? 2 : 3) : n.y > 0 ? 4 : 5;
    parts[k].push(i, i + 1, i + 2);
  }
  const pos = [], nor = [], uv = [], out = new THREE.BufferGeometry(); let at = 0;
  parts.forEach((idx, k) => {
    idx.forEach(i => {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i), f = (L / 2 - x) / L;        // f: 0 = front, 1 = back
      pos.push(x, y, z); nor.push(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
      uv.push(...[[1 - f, y / H], [f, y / H], [(W / 2 - z) / W, y / H], [(W / 2 + z) / W, y / H], [f, (W / 2 - z) / W], [0, 0]][k]);
    });
    out.addGroup(at, idx.length, k); at += idx.length;
  });
  out.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  const mesh = new THREE.Mesh(out, mats); mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}
function profile(pts) {                                   // closed outline with rounded corners: [x, y, corner radius]
  const s = new THREE.Shape(), n = pts.length, v = i => new THREE.Vector2(pts[(i + n) % n][0], pts[(i + n) % n][1]);
  for (let i = 0; i < n; i++) {
    const p = v(i), r = pts[i][2], a = v(i - 1).sub(p).setLength(r).add(p), b = v(i + 1).sub(p).setLength(r).add(p);
    i ? s.lineTo(a.x, a.y) : s.moveTo(a.x, a.y);
    s.quadraticCurveTo(p.x, p.y, b.x, b.y);
  }
  s.closePath(); return s;
}
function extrude(shape, W, bevel) {
  const g = new THREE.ExtrudeGeometry(shape, { depth: W - 2 * bevel, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelOffset: -bevel, bevelSegments: lite ? 2 : 5, curveSegments: lite ? 3 : 8 });
  g.translate(0, 0, -(W - 2 * bevel) / 2); return g;
}
function box(w, h, d, col, x, y, z, rough = .6) {
  const r = Math.min(w, h, d) * .3, g = lite ? new THREE.BoxGeometry(w, h, d) : extrude(profile([[-w / 2, -h / 2, r], [w / 2, -h / 2, r], [w / 2, h / 2, r], [-w / 2, h / 2, r]]), d, r * .8);
  const b = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: col, roughness: rough })); b.position.set(x, y, z); b.castShadow = b.receiveShadow = true; return b;
}
function wheel(x, z, r, w) {
  const g = new THREE.Group(), side = Math.sign(z);
  const t = new THREE.Mesh(new THREE.CylinderGeometry(r, r, w, lite ? 14 : 28), new THREE.MeshStandardMaterial({ color: "#17191c", roughness: .9 }));
  const h = new THREE.Mesh(new THREE.CylinderGeometry(r * .56, r * .5, w + .03, lite ? 8 : 20), new THREE.MeshStandardMaterial({ color: "#b9c0c7", roughness: .35, metalness: .4 }));
  [t, h].forEach(k => { k.rotation.x = Math.PI / 2; k.castShadow = true; g.add(k); });
  g.position.set(x, r, z - side * w * .42); return g;
}

export function buildModel(id, light = false) {
  lite = light;
  const m = MODELS[id], { L, W, H } = m, g = new THREE.Group(), van = m.kind === "van";
  const P = van ? [paintVanSide, paintVanFront, paintVanBack, paintVanRoof] : [paintBusSide, paintBusFront, paintBusBack, paintBusRoof];
  const side = right => canvasTex(L, H, c => { if (right) { c.translate(L, 0); c.scale(-1, 1); } P[0](c, m, right); });
  const mat = (map, rough = .42) => new THREE.MeshStandardMaterial({ map, roughness: rough, metalness: 0 });
  const mats = [mat(side(true)), mat(side(false)), mat(canvasTex(W, H, c => P[1](c, m))), mat(canvasTex(W, H, c => P[2](c, m))),
                mat(canvasTex(L, W, c => P[3](c, m)), .55), new THREE.MeshStandardMaterial({ color: "#1a1c1f", roughness: 1 })];
  const X = f => L / 2 - f;                               // distance from the front -> x
  if (van) {
    const out = profile([[X(L), .2, .12], [X(0), .2, .1], [X(0), .84, .12], [X(.28), 1.06, .08], [X(.95), 1.84, .2], [X(1.35), H, .3], [X(L - .1), H - .04, .3]]);
    g.add(skin(extrude(out, W, .14), m, mats));
    g.add(box(.2, .2, .75, "#f4f1e8", X(1.2), H + .08, 0), box(.1, .24, .16, "#17191c", X(.72), 1.2, W / 2 + .1), box(.1, .24, .16, "#17191c", X(.72), 1.2, -W / 2 - .1));
  } else {
    const body = (f0, f1, nose, tail) => skin(extrude(profile([
      [X(f1), .22, .12], [X(f0), .22, .12], [X(f0), 1.15, .3], [X(f0 + (nose ? (m.deck ? .45 : .2) : 0)), H, nose ? .42 : .08], [X(f1 - (tail ? .08 : 0)), H, tail ? .3 : .08]]), W, .17), m, mats);
    if (m.joint) {
      g.add(body(0, m.joint[0], true, false), body(m.joint[1], L, false, true));
      const [j0, j1] = m.joint, n = 7, w = (j1 - j0) / n;                          // the concertina
      for (let i = 0; i < n; i++) g.add(box(w * 1.05, H - .5, W - (i % 2 ? .34 : .16), i % 2 ? "#6d737a" : "#9aa0a6", X(j0 + w * (i + .5)), .28 + (H - .5) / 2, 0, .9));
    } else g.add(body(0, L, true, true));
    m.ac.forEach(([f, len]) => { g.add(box(len, .26, W * .62, "#e4e7ea", X(f + len / 2), H + .08, 0), box(len * .7, .06, W * .34, "#8d959d", X(f + len / 2), H + .23, 0)); });
    [1, -1].forEach(s => {                                                         // mirrors on their curved arms
      const my = m.deck ? 2.3 : H - .55;
      const arm = box(.5, .1, .1, "#1a1d21", X(.06), my + .2, s * (W / 2 - .02)), glassBox = box(.15, .5, .22, m.main === RED && L < 10 ? RED : "#1a1d21", X(-.2), my - .06, s * (W / 2 + .02));
      arm.castShadow = glassBox.castShadow = false; g.add(arm, glassBox);
    });
  }
  const r = van ? .29 : L < 10 ? .42 : .5;
  m.axles.forEach(f => [1, -1].forEach(s => g.add(wheel(X(f), s * W / 2 + s * .02, r, van ? .2 : .3))));
  return g;
}
