// The little 3D buses on the map. Loaded before app.js.
// Each model was rendered once from 72 compass directions into web/buses/<model>.webp (see bus_models/), so drawing a
// bus is just copying the right small picture: fast enough for thousands of buses per frame.

// ---------- which model is this bus? ----------
// From the hull number where we know it (ranges from id.wikipedia.org/wiki/Armada_Transjakarta, plus TJ 532-631 =
// Royaltrans from an older version of the Transjakarta article), otherwise the usual vehicle of its service type.
const BUS_RANGES = {
  "artic-blue": "DMR 705-760, TJ 188-238, MB 1601-1656",                                   // 18 m, bendy (bus gandeng)
  "maxi-blue": "TJ 355-380, MYS 17001-17110, MYS 18111-18150, SAF 1-119",                  // 14-15 m, three axles
  "single-blue": "TJ 247-346, TJ 388-482, TJ 872-880, PKT 101-115, MYS 18151-18202, MYS 19203-19223, MYS 21224-21333, " +
    "BMP 242-251, BMP 220252-220299, BHL 220508-220515, SJM 240001-240020, DMR 240125-240214, BMP 240322-240411, DMR 250155-250354",
  "single-red": "TJ 483-531, TJ 632-871, MYS 23364-23385, DMR 230099-230124, BMP 230300-230321",   // low-floor Metrotrans
  "single-orange": "MYS 22334-22385",                                                      // the first electric Metrotrans (orange in the photo we have)
  "medium-red": "TSW 1-100, KBM 220001-220036, JDM 230001-230074, JDM 240075-240094, MBT 240601-240628, " +
    "PSU 240001-240018, BMP 240412-240431, SGI 240001-240015",                             // 7 m Minitrans
  "royal-purple": "TJ 532-631",
  "double-decker": "TJ 347-354, TJ 381-387, TJ 884, TJ 888",
};
const BUS_BY_TYPE = { "Mikrotrans": "van", "BRT": "single-blue", "Angkutan Umum Integrasi": "single-red",
                      "Transjabodetabek": "single-red", "Royaltrans": "royal-purple", "Bus Wisata": "double-decker" };
const VAN_OPERATORS = new Set(["KWK", "KMJ", "KPM", "BDL", "PUS", "LSG", "KMK", "PRM", "KJG", "KLM", "KST"]);   // small-bus operators (they also run some Rusun routes)
const BUS_LABEL = { "artic-blue": "Articulated bus, 18 m", "maxi-blue": "Extra-long bus, 14 m", "single-blue": "Single bus, 12 m",
  "single-red": "Metrotrans, 12 m", "single-orange": "Metrotrans, 12 m", "medium-red": "Minitrans, 7 m",
  "royal-purple": "Royaltrans", "double-decker": "Double-decker", "van": "Mikrotrans van" };
const busRanges = {};                                     // operator -> [[from, to, model]]
for (const [model, txt] of Object.entries(BUS_RANGES)) txt.split(", ").forEach(s => {
  const [, op, a, b] = s.match(/^(\w+) (\d+)(?:-(\d+))?$/);
  (busRanges[op] ||= []).push([+a, +(b || a), model]);
});
function busModel(id, type) {
  const m = /^([A-Z]+)-?(\d+)/.exec(id || "");
  if (m) {
    const hit = (busRanges[m[1]] || []).find(r => +m[2] >= r[0] && +m[2] <= r[1]);
    if (hit) return hit[2];
    if (VAN_OPERATORS.has(m[1])) return "van";
  }
  return BUS_BY_TYPE[type] || "medium-red";
}

// ---------- the pictures ----------
const busSheets = {};                                     // model -> { size, cols, frames, span, len, wid, levels: [canvas, half size, quarter...] }
fetch("buses/buses.json", { cache: "no-cache" }).then(r => r.json()).then(meta => {
  for (const [id, m] of Object.entries(meta)) {
    const img = new Image();
    img.onload = () => {                                  // keep smaller copies too: shrinking a big picture a lot in one go looks jagged
      m.levels = [];
      for (let k = 1, src = img; m.size / k >= 20; k *= 2) {
        const c = document.createElement("canvas");
        c.width = img.width / k; c.height = img.height / k;
        const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(src, 0, 0, c.width, c.height);
        m.levels.push(c); src = c;
      }
      busSheets[id] = m;
    };
    img.src = `buses/${id}.webp`;
  }
}).catch(() => {});                                       // no pictures: app.js falls back to plain dots

// On-screen length in px of a 12 m bus at zoom z (much larger than life when zoomed out, or you would not see it).
const BUS_PX = [[10, 13], [11, 17], [13, 28], [15, 42], [17, 60], [18, 72]];
function busPx(z) {
  if (z <= BUS_PX[0][0]) return BUS_PX[0][1];
  for (let i = 1; i < BUS_PX.length; i++) if (z <= BUS_PX[i][0]) {
    const [z0, p0] = BUS_PX[i - 1], [z1, p1] = BUS_PX[i];
    return p0 + (p1 - p0) * (z - z0) / (z1 - z0);
  }
  return BUS_PX[BUS_PX.length - 1][1];
}
// Length differences: close to real when zoomed in, softened when zoomed out (or a 4 m van would be a speck).
const busLen = (m, px12) => px12 * (m.len / 12) ** (0.55 + 0.35 * Math.min(1, Math.max(0, (px12 - 17) / 45)));

// Draws one bus centred on (x, y), pointing along compass bearing `deg`. False if its picture has not loaded yet.
function drawBusSprite(ctx, dpr, model, x, y, deg, px12) {
  const m = busSheets[model]; if (!m) return false;
  const step = 360 / m.frames, i = Math.round(deg / step), turn = (deg - i * step) * Math.PI / 180;   // nearest picture + the last 0-2.5 degrees
  const f = ((i % m.frames) + m.frames) % m.frames, w = busLen(m, px12) * m.span / m.len;
  let k = 0; while (k < m.levels.length - 1 && m.size / 2 ** (k + 1) >= w * dpr) k++;
  const s = m.size / 2 ** k, cos = Math.cos(turn) * dpr, sin = Math.sin(turn) * dpr;
  ctx.setTransform(cos, sin, -sin, cos, x * dpr, y * dpr);
  ctx.drawImage(m.levels[k], (f % m.cols) * s, Math.floor(f / m.cols) * s, s, s, -w / 2, -w / 2, w, w);
  return true;
}
