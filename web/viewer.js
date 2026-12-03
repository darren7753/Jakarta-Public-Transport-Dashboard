// The official route-map image: fits the panel by default, zooms around the pointer, drags when zoomed.
// Zoom and drag only change a transform (no layout), eased towards a target, so they run on the compositor.
import { calm } from "./map.js";

export const viewer = (() => {
  const box = document.getElementById("imgbox"), img = document.getElementById("routeimg"), $ = id => document.getElementById(id);
  let nw = 0, nh = 0, raf = 0, last = 0, mode = "page";
  const cur = { s: 1, x: 0, y: 0 }, to = { s: 1, x: 0, y: 0 };
  const fitS = () => nw ? Math.min(box.clientWidth / nw, box.clientHeight / nh) : 1;
  const clampAxis = (p, size, room) => size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, p));
  const clamp = v => { v.x = clampAxis(v.x, nw * v.s, box.clientWidth); v.y = clampAxis(v.y, nh * v.s, box.clientHeight); };
  function paint() {
    img.style.transform = `translate3d(${cur.x}px,${cur.y}px,0) scale(${cur.s})`;
    $("imgpct").textContent = Math.round(cur.s * 100) + "%";
  }
  function step(now) {
    const k = 1 - Math.exp(-Math.min(50, now - last) / 70); last = now;
    let rest = true;
    for (const a of ["s", "x", "y"]) {
      const d = to[a] - cur[a];
      if (Math.abs(d) > (a === "s" ? .0004 : .2)) { cur[a] += d * k; rest = false; } else cur[a] = to[a];
    }
    paint();
    raf = rest ? 0 : requestAnimationFrame(step);
  }
  function go(instant) {
    clamp(to);
    box.classList.toggle("zoomed", to.s > fitS() * 1.01);
    $("imgfitpage").classList.toggle("on", mode === "page");
    if (instant || calm.matches) { Object.assign(cur, to); paint(); }
    else if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); }
  }
  function page(instant) { mode = "page"; to.s = fitS(); to.x = to.y = 0; go(instant); }
  function zoom(px, py, f) {                             // keep the image point under (px, py) where it is
    const min = fitS(), s = Math.min(3, Math.max(min, to.s * f)), k = s / to.s;
    to.x = px - (px - to.x) * k; to.y = py - (py - to.y) * k; to.s = s;
    mode = s <= min * 1.005 ? "page" : "custom"; go();
  }
  $("imgfitpage").onclick = () => page();
  $("imgzoomin").onclick = () => zoom(box.clientWidth / 2, box.clientHeight / 2, 1.4);
  $("imgzoomout").onclick = () => zoom(box.clientWidth / 2, box.clientHeight / 2, 1 / 1.4);
  box.addEventListener("wheel", e => { e.preventDefault(); const r = box.getBoundingClientRect(); zoom(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY / (e.ctrlKey ? 90 : 300))); }, { passive: false });
  let drag = null;
  box.addEventListener("pointerdown", e => { if (e.button || !box.classList.contains("zoomed")) return; drag = { x: e.clientX - to.x, y: e.clientY - to.y }; box.setPointerCapture(e.pointerId); box.classList.add("panning"); });
  box.addEventListener("pointermove", e => { if (!drag) return; to.x = e.clientX - drag.x; to.y = e.clientY - drag.y; clamp(to); cur.x = to.x; cur.y = to.y; cur.s = to.s; paint(); });
  const end = () => { drag = null; box.classList.remove("panning"); };
  box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
  new ResizeObserver(() => { if (nw) mode === "page" ? page(true) : go(true); }).observe(box);
  return {
    get ratio() { return nh ? nw / nh : 0; },
    show(image, alt) { nw = image.naturalWidth; nh = image.naturalHeight; img.src = image.src; img.alt = alt; img.style.width = nw + "px"; img.style.height = nh + "px"; page(true); },
  };
})();
