// Preview uses the same geometry as the public gallery.
"use strict";
let arrangeDrag = null;
let orderSaving = false;
const liveItems = () => items.filter((it) => it.status === "ready" && it.visible);

function moveLive(fromId, insertion) {
  const live = liveItems();
  const from = live.findIndex((it) => it.id === fromId);
  if (from < 0) return;
  const [moved] = live.splice(from, 1);
  live.splice(Math.max(0, Math.min(insertion, live.length)), 0, moved);
  let i = 0;
  // Keep hidden and unfinished items in their existing slots.
  const next = items.map((it) => it.status === "ready" && it.visible ? live[i++] : it);
  saveOrder(next);
}

function renderArrange() {
  const panel = $("#arrange");
  if (panel.hidden || arrangeDrag) return;
  const grid = $("#arrange-grid");
  const live = liveItems();
  if (!live.length) {
    grid.replaceChildren(el("p", { class: "hint", text: "No live items to arrange." }));
    return;
  }
  const width = grid.clientWidth;
  if (!width) return;
  const boxes = GalleryLayout.justify(live, width);
  grid.replaceChildren(...live.map((it, i) => {
    const b = boxes[i];
    const img = el("img", { src: thumbUrl(it), alt: "", loading: "lazy" });
    img.style.cssText = GalleryLayout.cropStyle(b.crop);
    const frame = el("div", { class: "preview-frame" }, img);
    Object.assign(frame.style, { width: b.w + "px", height: b.h + "px" });
    const handle = el("button", { type: "button", class: "ghost move-handle", text: "↕", "aria-label": "Drag " + itemName(it) });
    handle.addEventListener("pointerdown", (e) => startArrangeDrag(e, it.id));
    const earlier = el("button", { type: "button", class: "ghost", text: "Move earlier", disabled: i === 0, onclick: () => moveLive(it.id, i - 1) });
    const later = el("button", { type: "button", class: "ghost", text: "Move later", disabled: i === live.length - 1, onclick: () => moveLive(it.id, i + 1) });
    const tile = el("div", { class: "preview-tile", "data-preview-id": it.id }, frame,
      el("div", { class: "preview-actions" }, handle, earlier, later));
    tile.style.width = b.w + "px";
    return tile;
  }), el("div", { class: "preview-end", text: "Drop at end" }));
}

function startArrangeDrag(e, id) {
  if (e.button !== 0 || arrangeDrag || orderSaving) return;
  e.preventDefault();
  const grid = $("#arrange-grid");
  const handle = e.currentTarget;
  const tile = handle.closest(".preview-tile");
  const drag = arrangeDrag = { id, pointer: e.pointerId, x: e.clientX, y: e.clientY, insertion: liveItems().findIndex((it) => it.id === id), frame: 0 };
  tile.classList.add("dragging");
  handle.setPointerCapture(e.pointerId);
  const update = () => {
    const others = [...grid.querySelectorAll(".preview-tile")].filter((n) => n !== tile);
    const end = $(".preview-end", grid);
    const er = end.getBoundingClientRect();
    let index = others.length;
    let mark = end;
    if (!(drag.y >= er.top && drag.x >= er.left && drag.x <= er.right)) {
      let distance = Infinity;
      others.forEach((n, j) => {
        const r = n.getBoundingClientRect();
        const d = Math.hypot(Math.max(r.left - drag.x, 0, drag.x - r.right), Math.max(r.top - drag.y, 0, drag.y - r.bottom));
        if (d < distance) {
          distance = d;
          const after = drag.x > r.left + r.width / 2;
          index = j + (after ? 1 : 0);
          mark = after ? (others[j + 1] || end) : n;
        }
      });
    }
    drag.insertion = index;
    grid.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target"));
    mark.classList.add("drop-target");
  };
  const tick = () => {
    if (arrangeDrag !== drag) return;
    const margin = 75;
    const speed = drag.y < margin ? -Math.ceil((margin - drag.y) / 5) : drag.y > innerHeight - margin ? Math.ceil((drag.y - innerHeight + margin) / 5) : 0;
    if (speed) { window.scrollBy(0, speed); update(); }
    drag.frame = requestAnimationFrame(tick);
  };
  const move = (ev) => {
    if (ev.pointerId !== drag.pointer) return;
    drag.x = ev.clientX; drag.y = ev.clientY;
    update();
  };
  const end = (ev) => {
    if (ev.pointerId !== drag.pointer) return;
    cancelAnimationFrame(drag.frame);
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    handle.removeEventListener("lostpointercapture", end);
    arrangeDrag = null;
    tile.classList.remove("dragging");
    grid.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target"));
    if (ev.type === "pointerup") moveLive(id, drag.insertion);
    renderArrange();
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("lostpointercapture", end);
  drag.frame = requestAnimationFrame(tick);
}

function setupArrange() {
  const toggle = $("#arrange-toggle");
  const panel = $("#arrange");
  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    toggle.textContent = panel.hidden ? "Preview and arrange" : "Close preview";
    renderArrange();
  });
  let width = 0;
  new ResizeObserver(() => {
    const next = $("#arrange-grid").clientWidth;
    if (next !== width) { width = next; renderArrange(); }
  }).observe($("#arrange-grid"));
}
