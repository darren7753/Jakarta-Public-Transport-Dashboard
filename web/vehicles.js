// Which vehicle is this bus, and how big to draw it. The models themselves are made in bus_models/ and drawn by buses.js.

// From the hull number where we know it, otherwise the usual vehicle of its service type. Ranges from
// id.wikipedia.org/wiki/Armada_Transjakarta, checked bus by bus on 17 Dec 2026 against en.wikipedia "Transjakarta" and
// "Perum DAMRI", older versions of both articles, Wikimedia Commons photos that name the hull number, and Damri's and the
// news's delivery counts. Where they disagree the majority wins: DMR 705-763 (not -760), TJ 872-881 (not 871-880),
// MYS 22334-22363 (not -22385), double-decker TJ 884 (not 888). TJ 532-631 = Royaltrans is from en.wikipedia.
const RANGES = {
  "artic-blue": "DMR 705-763, TJ 188-238, MB 1601-1656",                                   // 18 m, bendy (bus gandeng)
  "maxi-blue": "TJ 355-380, MYS 17001-17110, MYS 18111-18150, SAF 1-119",                  // 14-15 m, three axles
  "single-blue": "TJ 247-346, TJ 388-482, TJ 872-881, PKT 101-115, MYS 18151-18202, MYS 19203-19223, MYS 21224-21333, " +
    "BMP 242-251, BMP 220252-220299, BHL 220508-220515, SJM 240001-240020, DMR 240125-240214, BMP 240322-240411, DMR 250155-250354",
  "single-red": "TJ 483-531, TJ 632-871, MYS 23364-23385, DMR 230099-230124, BMP 230300-230321",   // low-floor Metrotrans
  "single-orange": "MYS 22334-22363",                                                      // the first electric Metrotrans (orange in the photo we have)
  "medium-red": "TSW 1-100, KBM 220001-220036, JDM 230001-230074, JDM 240075-240094, MBT 240601-240628, " +
    "PSU 240001-240018, BMP 240412-240431, SGI 240001-240015",                             // 7 m Minitrans
  "royal-purple": "TJ 532-631",
  "double-decker": "TJ 347-354, TJ 381-387, TJ 884",
};
const BY_SERVICE = { "Mikrotrans": "van", "BRT": "single-blue", "Angkutan Umum Integrasi": "single-red",
                     "Transjabodetabek": "single-red", "Royaltrans": "royal-purple", "Bus Wisata": "double-decker" };
const VAN_OPERATORS = new Set(["KWK", "KMJ", "KPM", "BDL", "PUS", "LSG", "KMK", "PRM", "KJG", "KLM", "KST"]);   // small-bus operators (they also run some Rusun routes)
const VEHICLE = { "artic-blue": "Articulated bus, 18 m", "maxi-blue": "Extra-long bus, 14 m", "single-blue": "Single bus, 12 m",
  "single-red": "Metrotrans, 12 m", "single-orange": "Metrotrans, 12 m", "medium-red": "Minitrans, 7 m",
  "royal-purple": "Royaltrans", "double-decker": "Double-decker", "van": "Mikrotrans van" };
const MODELS = Object.keys(VEHICLE);

const ranges = {};                                        // operator -> [[from, to, model]]
for (const [model, txt] of Object.entries(RANGES)) txt.split(", ").forEach(s => {
  const [, op, a, b] = s.match(/^(\w+) (\d+)(?:-(\d+))?$/);
  (ranges[op] ||= []).push([+a, +(b || a), model]);
});
function vehicleOf(id, service) {
  const m = /^([A-Z]+)-?(\d+)/.exec(id || "");
  if (m) {
    const hit = (ranges[m[1]] || []).find(r => +m[2] >= r[0] && +m[2] <= r[1]);
    if (hit) return hit[2];
    if (VAN_OPERATORS.has(m[1])) return "van";
  }
  return BY_SERVICE[service] || "medium-red";
}

// How long a 12 m bus is on screen, in px, at map zoom z. Much larger than life when zoomed out, or you would not see it.
const PX = [[9, 13], [10, 17], [12, 28], [14, 42], [16, 60], [17, 72], [18, 84]];
function px12(z) {
  const i = PX.findIndex(p => z <= p[0]);
  if (i < 1) return PX[i ? PX.length - 1 : 0][1];
  const [[z0, p0], [z1, p1]] = [PX[i - 1], PX[i]];
  return p0 + (p1 - p0) * (z - z0) / (z1 - z0);
}
// px per metre for a vehicle `len` metres long. Length differences are close to real up close and softened when zoomed out, or a 4 m van would be a speck.
const pxPerMetre = (len, z) => { const p = px12(z); return p * (len / 12) ** (.55 + .35 * Math.min(1, Math.max(0, (p - 17) / 45))) / len; };

export { MODELS, VEHICLE, vehicleOf, pxPerMetre };
