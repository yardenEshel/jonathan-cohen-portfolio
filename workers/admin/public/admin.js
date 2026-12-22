// Admin dashboard. Talks only to /api/admin/*. Server text is always set via textContent / .value.
"use strict";

const API = "/api/admin/";
const POLL_MS = 10000;
const $ = (s, el = document) => el.querySelector(s);
let items = [];
let pollTimer = null;
let dragId = null;
let orderRevision = 0;

async function call(path, { method = "GET", body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.message || `Something went wrong (${res.status}).`);
    err.code = data?.error;
    throw err;
  }
  return data;
}

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c) n.append(c);
  return n;
}

const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(0, Math.round(b / 1e6))} MB`);
const STUCK_MS = 30 * 60 * 1000;
const ageMs = (it) => Date.now() - Date.parse(`${it.created_at.replace(" ", "T")}Z`);
const itemName = (it) => it.title || (it.type === "video" ? "this video" : "this photo");

// ---------- storage ----------
let storageFull = false;

async function loadUsage() {
  const { usedBytes, limitBytes } = await call("usage");
  const pct = Math.min(100, (usedBytes / limitBytes) * 100);
  const box = $("#storage");
  storageFull = usedBytes >= limitBytes;
  box.classList.toggle("warn", pct >= 80 && !storageFull);
  box.classList.toggle("full", storageFull);
  box.setAttribute("aria-valuenow", String(usedBytes));
  box.setAttribute("aria-valuemax", String(limitBytes));
  $(".meter-bar span", box).style.width = `${pct}%`;
  $(".meter-text", box).textContent = storageFull
    ? "Storage is full — delete something before uploading."
    : `${fmtBytes(usedBytes)} of ${fmtBytes(limitBytes)} used`;
  $("#drop").classList.toggle("blocked", storageFull);
}

// ---------- uploads ----------
function showUploadMsg(text) {
  const m = $("#upload-msg");
  m.textContent = text;
  m.hidden = !text;
  m.classList.toggle("error", !!text);
}

function putWithProgress(url, file, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries(headers || {})) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status}).`)));
    xhr.onerror = () => reject(new Error("Upload failed — check your connection and try again."));
    xhr.send(file);
  });
}

const NOT_STARTED = "Uploaded, but processing couldn't start. Press Retry on the card in a few minutes; if it keeps happening, tell your developer.";
// The upload is safe either way; say why processing didn't start when the server knows.
const notStarted = (why) => (why ? `Uploaded, but processing couldn't start. ${why} Then press Retry on the card.` : NOT_STARTED);

// "Check setup": runs the server's checks and lists each result in plain words.
async function runSetupCheck() {
  const button = $("#setup-check"), list = $("#setup-results");
  button.disabled = true;
  button.textContent = "Checking…";
  list.hidden = false;
  list.replaceChildren();
  try {
    const { ok, checks } = await call("setup-check");
    for (const c of checks) {
      list.append(el("li", { class: c.ok ? "ok" : "bad" },
        el("strong", { text: `${c.ok ? "✓" : "✗"} ${c.area}: ${c.name}` }), el("span", { text: ` ${c.detail}` })));
    }
    list.prepend(el("li", { class: ok ? "ok" : "bad" }, el("strong", { text: ok ? "Everything uploads need is working." : "Found a problem (see ✗ below)." })));
  } catch (e) {
    list.append(el("li", { class: "bad", text: `The check itself failed: ${e.message}` }));
  } finally {
    button.disabled = false;
    button.textContent = "Check setup";
  }
}

const UPLOAD_EXTENSIONS = new Set(["jpg", "jpeg", "heic", "heif", "png", "tif", "tiff", "dng", "mov", "mp4", "m4v", "mkv"]);

function refreshUploadDetails() {
  // A dashboard refresh must never interrupt a transfer.
  Promise.allSettled([refreshItems(), loadUsage()]);
}

function uploadOne(file) {
  const bar = el("progress", { max: "1", value: "0", "aria-label": `Upload progress for ${file.name}` });
  const chip = el("span", { class: "status uploading", text: "Waiting" });
  const message = el("span", { class: "upload-error", role: "alert" });
  const retryButton = el("button", { class: "ghost", type: "button", text: "Retry", hidden: true });
  const li = el("li", {}, el("span", { class: "upload-name", text: file.name }), bar, chip, retryButton, message);
  $("#uploads").append(li);
  let created = null;
  let attemptedPut = false;
  let busy = false;

  async function run() {
    if (busy) return;
    busy = true;
    retryButton.hidden = true;
    message.textContent = "";
    chip.className = "status uploading";
    chip.textContent = "Uploading";
    try {
      if (!UPLOAD_EXTENSIONS.has(file.name.split(".").pop().toLowerCase()) || !file.name.includes(".")) {
        const err = new Error("Choose a supported photo or video format.");
        err.code = "unsupported_type";
        throw err;
      }
      if (!created) {
        created = await call("uploads", {
          method: "POST", body: { filename: file.name, size: file.size, contentType: file.type },
        });
      }
      let result;
      if (attemptedPut) {
        // The PUT or completion response may have been lost after succeeding.
        try { result = await call(`uploads/${created.id}/complete`, { method: "POST" }); }
        catch (err) {
          if (err.code !== "upload_missing") throw err;
          const renewed = await call(`uploads/${created.id}/renew`, { method: "POST", body: { contentType: file.type } });
          created.upload = renewed.upload;
        }
      }
      if (!result) {
        bar.value = 0;
        attemptedPut = true;
        await putWithProgress(created.upload.url, file, created.upload.headers, (p) => (bar.value = p));
        chip.textContent = "Finishing…";
        result = await call(`uploads/${created.id}/complete`, { method: "POST" });
      }
      bar.value = 1;
      chip.className = "status processing";
      chip.textContent = "Processing…";
      if (result.dispatched === false) message.textContent = notStarted(result.dispatchError);
      else setTimeout(() => li.remove(), 4000);
      refreshUploadDetails();
    } catch (err) {
      chip.className = "status failed";
      chip.textContent = "Failed";
      message.textContent = err.code === "storage_full" ? "Not enough free storage. Delete something first." : err.message || "Check your connection and retry.";
      retryButton.hidden = err.code === "unsupported_type" || err.code === "too_big" || err.code === "bad_size";
    } finally { busy = false; }
  }
  retryButton.addEventListener("click", run);
  return run;
}

async function uploadFiles(files) {
  showUploadMsg("");
  if (storageFull) return showUploadMsg("Storage is full — delete something before uploading.");
  const jobs = files.map(uploadOne);
  for (const run of jobs) await run();
}

function setupDrop() {
  const drop = $("#drop");
  const input = $("#file-input");
  input.addEventListener("change", () => { uploadFiles([...input.files]); input.value = ""; });
  drop.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); drop.classList.add("over"); } });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    drop.classList.remove("over");
    uploadFiles([...e.dataTransfer.files]);
  });
}

// ---------- items ----------
function statusOf(it) {
  if (it.status === "ready") return it.visible ? ["ready", "Live"] : ["hidden", "Hidden"];
  if (it.status === "processing") return ["processing", "Processing…"];
  if (it.status === "uploading") return ["uploading", "Uploading"];
  return ["failed", "Failed"];
}

// Same clipping as the public gallery (js/gallery.js cropStyle), applied to the card thumbnail.
function applyCrop(img, crop) {
  if (!crop) return;
  const pct = (n) => `${n * 100}%`;
  img.classList.add("cropped");
  Object.assign(img.style, { width: pct(1 / crop.w), height: pct(1 / crop.h), left: pct(-crop.x / crop.w), top: pct(-crop.y / crop.h) });
}

function largeImage(it) {
  if (it.type === "photo" && it.photo) {
    const w = it.photo.widths.find((x) => x >= 1600) || it.photo.widths.at(-1);
    return `/${it.photo.base}/${w}.webp`;
  }
  return it.video ? `/${it.video.poster}` : null;
}

function thumbUrl(it) {
  if (it.status !== "ready") return null;
  if (it.type === "photo" && it.photo) return `/${it.photo.base}/${it.photo.widths[0]}.webp`;
  if (it.type === "video" && it.video) return `/${it.video.posterSmall}`;
  return null;
}

// Returns null on success, or a plain message saying why the change wasn't saved.
async function save(it, patch, input) {
  try {
    Object.assign(it, await call(`items/${encodeURIComponent(it.id)}`, { method: "PATCH", body: patch }));
    if (input) input.setCustomValidity("");
    return null;
  } catch (e) {
    const msg = e.code ? e.message : "Couldn't save. Check your connection and try again.";
    if (input) { input.setCustomValidity(msg); input.reportValidity(); }
    return msg;
  }
}

function textField(it, name, placeholder) {
  const input = el("input", { name, placeholder, maxlength: "120", "aria-label": placeholder });
  input.value = it[name] || "";
  input.addEventListener("blur", () => {
    if (input.value.trim() !== (it[name] || "")) save(it, { [name]: input.value }, input);
  });
  input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
  return input;
}

function card(it) {
  const [cls, label] = statusOf(it);
  const src = thumbUrl(it);
  const img = src ? el("img", { src, alt: "", loading: "lazy" }) : null;
  if (img) applyCrop(img, it.crop);
  const thumb = el("div", { class: "thumb" }, img,
    el("span", { class: "kind", text: it.type === "video" ? "Video" : "Photo" }));
  thumb.style.background = it.color || "#1a1a1a";

  const visible = el("input", { type: "checkbox", checked: it.visible, disabled: it.status !== "ready" });
  visible.addEventListener("change", async () => { await save(it, { visible: visible.checked }); renderItems(); });

  const body = el("div", { class: "card-body" },
    textField(it, "title", "Title"),
    textField(it, "location", "Location"),
    it.status === "failed" ? el("p", { class: "error-text", text: it.error || "Processing failed." }) : null,
    el("div", { class: "card-foot" },
      el("span", { class: `status ${cls}`, text: label }),
      el("label", { class: "toggle" }, visible, document.createTextNode("Show")),
      el("span", { class: "spacer" }),
      it.status === "ready" ? el("button", {
        class: "ghost feature", type: "button", text: "★", title: "Featured: show bigger in the gallery",
        "aria-label": "Featured", "aria-pressed": String(!!it.featured),
        onclick: async () => {
          const err = await save(it, { featured: !it.featured });
          renderItems();
          if (err) showUploadMsg(err);
        },
      }) : null,
      it.status === "ready" ? el("button", { class: "ghost crop", type: "button", text: "Crop", onclick: () => openCrop(it) }) : null,
      it.status === "processing" && ageMs(it) > STUCK_MS
        ? el("button", { class: "ghost retry", type: "button", text: "Retry", onclick: () => retry(it) }) : null,
      el("button", { class: "ghost delete", type: "button", text: "Delete", onclick: () => confirmDelete(it) })));

  const li = el("li", { class: "card", draggable: "true", "data-id": it.id }, thumb, body);
  li.addEventListener("dragstart", (e) => { dragId = it.id; li.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", it.id); });
  li.addEventListener("dragend", () => { dragId = null; li.classList.remove("dragging"); document.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target")); });
  li.addEventListener("dragover", (e) => { if (dragId && dragId !== it.id) { e.preventDefault(); li.classList.add("drop-target"); } });
  li.addEventListener("dragleave", () => li.classList.remove("drop-target"));
  li.addEventListener("drop", (e) => { e.preventDefault(); if (dragId && dragId !== it.id) moveBefore(dragId, it.id); });
  return li;
}

async function retry(it) {
  try {
    const { dispatched, dispatchError } = await call(`items/${encodeURIComponent(it.id)}/retry`, { method: "POST" });
    showUploadMsg(dispatched === false ? notStarted(dispatchError) : "");
  } catch (e) {
    showUploadMsg(e.message);
  }
  await refreshItems();
}

async function saveOrder(next) {
  if (orderSaving || next.every((it, i) => it.id === items[i]?.id)) return;
  const previous = items;
  orderRevision++;
  items = next;
  orderSaving = true;
  renderItems();
  $("#order-msg").textContent = "Saving order…";
  try {
    await call("order", { method: "PUT", body: { ids: items.map((i) => i.id) } });
    $("#order-msg").textContent = "Order saved.";
  } catch (e) {
    items = previous;
    renderItems();
    $("#order-msg").textContent = "Couldn't save order. " + e.message;
  } finally {
    orderSaving = false;
    orderRevision++;
  }
}

function moveBefore(fromId, toId) {
  const next = [...items];
  const from = next.findIndex((i) => i.id === fromId);
  if (from < 0 || !next.some((i) => i.id === toId) || fromId === toId) return;
  const [moved] = next.splice(from, 1);
  next.splice(next.findIndex((i) => i.id === toId), 0, moved);
  return saveOrder(next);
}

function confirmDelete(it) {
  const dlg = $("#confirm");
  $(".confirm-text", dlg).textContent = `Delete “${itemName(it)}”? It will be removed from the site for good.`;
  $(".yes", dlg).onclick = async () => {
    dlg.close();
    try { await call(`items/${encodeURIComponent(it.id)}`, { method: "DELETE" }); } catch (e) { showUploadMsg(e.message); }
    await Promise.all([refreshItems(), loadUsage(), loadSite()]);
  };
  $(".no", dlg).onclick = () => dlg.close();
  dlg.showModal();
}

function renderItems() {
  $("#items").replaceChildren(...items.map(card));
  $("#items-empty").hidden = items.length > 0;
  fillPhotoChoices();
  renderArrange();
}

const editing = () => document.activeElement?.closest?.("#items") && document.activeElement.matches("input");

async function refreshItems() {
  const revision = orderRevision;
  const result = await call("items");
  if (revision === orderRevision && !dragId && !arrangeDrag && !orderSaving && !editing()) {
    ({ items } = result);
    renderItems();
  }
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (items.some((i) => i.status === "processing" || i.status === "uploading")) {
    pollTimer = setTimeout(() => Promise.all([refreshItems(), loadUsage()]).catch(() => schedulePoll()), POLL_MS);
  }
}

// ---------- crop tool ----------
// The frame is kept in fractions of the full image {x, y, w, h}; `aspect` is a pixel shape (w/h) or null (free).
const MIN_CROP = 0.05;
const ASPECTS = { "16:9": 16 / 9, "4:3": 4 / 3, "1:1": 1, "4:5": 4 / 5, "9:16": 9 / 16 };
const cropState = { item: null, f: null, aspect: null };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function drawCrop() {
  const { f } = cropState;
  const img = $("#crop img");
  const box = $("#crop .crop-box");
  const W = img.clientWidth;
  const H = img.clientHeight;
  Object.assign(box.style, { left: `${f.x * W}px`, top: `${f.y * H}px`, width: `${f.w * W}px`, height: `${f.h * H}px` });
}

// Largest frame of pixel shape `a` that fits, centred on the current frame's centre.
function fitAspect(a) {
  const { item, f } = cropState;
  const imgShape = item.width / item.height;
  let w = 1;
  let h = imgShape / a;
  if (h > 1) { h = 1; w = a / imgShape; }
  const cx = f.x + f.w / 2;
  const cy = f.y + f.h / 2;
  cropState.f = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
}

function setAspect(key) {
  const { item } = cropState;
  cropState.aspect = key === "free" ? null : key === "original" ? item.width / item.height : ASPECTS[key];
  if (key === "original") cropState.f = { x: 0, y: 0, w: 1, h: 1 };
  else if (cropState.aspect) fitAspect(cropState.aspect);
  document.querySelectorAll("#crop [data-aspect]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.aspect === key)));
  drawCrop();
}

function setupCropDrag() {
  const box = $("#crop .crop-box");
  let drag = null;
  box.addEventListener("pointerdown", (e) => {
    const img = $("#crop img");
    drag = { corner: e.target.dataset.corner || null, x: e.clientX, y: e.clientY, f: { ...cropState.f }, W: img.clientWidth, H: img.clientHeight };
    try { box.setPointerCapture(e.pointerId); } catch { /* synthetic events have no capture target */ }
    e.preventDefault();
  });
  box.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x) / drag.W;
    const dy = (e.clientY - drag.y) / drag.H;
    const o = drag.f;
    if (!drag.corner) {
      cropState.f = { ...o, x: clamp(o.x + dx, 0, 1 - o.w), y: clamp(o.y + dy, 0, 1 - o.h) };
    } else {
      // resize keeping the opposite corner fixed
      const right = o.x + o.w;
      const bottom = o.y + o.h;
      const west = drag.corner.includes("w");
      const north = drag.corner.includes("n");
      let w = clamp(west ? o.w - dx : o.w + dx, MIN_CROP, west ? right : 1 - o.x);
      let h = clamp(north ? o.h - dy : o.h + dy, MIN_CROP, north ? bottom : 1 - o.y);
      if (cropState.aspect) {
        const shape = cropState.item.width / cropState.item.height; // fraction ratio -> pixel ratio
        h = (w * shape) / cropState.aspect;
        const maxH = north ? bottom : 1 - o.y;
        if (h > maxH) { h = maxH; w = (h * cropState.aspect) / shape; }
        if (h < MIN_CROP) { h = MIN_CROP; w = (h * cropState.aspect) / shape; }
      }
      cropState.f = { x: west ? right - w : o.x, y: north ? bottom - h : o.y, w, h };
    }
    drawCrop();
  });
  const end = () => { drag = null; };
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);
}

function openCrop(it) {
  const dlg = $("#crop");
  cropState.item = it;
  cropState.f = it.crop ? { ...it.crop } : { x: 0, y: 0, w: 1, h: 1 };
  cropState.aspect = null;
  $(".crop-error", dlg).textContent = "";
  document.querySelectorAll("#crop [data-aspect]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.aspect === "free")));
  const img = $("img", dlg);
  img.onload = () => drawCrop();
  img.src = largeImage(it);
  dlg.showModal();
  if (img.complete) drawCrop();
}

function setupCropDialog() {
  const dlg = $("#crop");
  setupCropDrag();
  document.querySelectorAll("#crop [data-aspect]").forEach((b) => b.addEventListener("click", () => setAspect(b.dataset.aspect)));
  $(".reset", dlg).addEventListener("click", () => setAspect("original"));
  $(".cancel", dlg).addEventListener("click", () => dlg.close());
  $(".save", dlg).addEventListener("click", async () => {
    const { item, f } = cropState;
    const full = f.x < 0.001 && f.y < 0.001 && f.w > 0.999 && f.h > 0.999;
    const err = await save(item, { crop: full ? null : f });
    $(".crop-error", dlg).textContent = err || "";
    if (err) return; // keep the dialog open so the frame isn't lost
    dlg.close();
    renderItems();
  });
  window.addEventListener("resize", () => dlg.open && drawCrop());
}

// ---------- site settings ----------
let site = {};

function fillPhotoChoices() {
  const select = $("#site-form select[name=about_photo]");
  const current = select.value || site.about_photo || "";
  const photos = items.filter((i) => i.type === "photo" && i.status === "ready");
  select.replaceChildren(el("option", { value: "", text: "— none —" }),
    ...photos.map((p) => el("option", { value: p.id, text: p.title || p.location || p.slug })));
  select.value = photos.some((p) => p.id === current) ? current : "";
}

async function loadSite() {
  site = await call("site");
  const form = $("#site-form");
  for (const f of form.elements) if (f.name) f.value = site[f.name] || "";
  fillPhotoChoices();
  document.querySelectorAll(".remove-social").forEach((b) => {
    b.hidden = !form.elements[b.dataset.field].value.trim();
  });
}

function setupSiteForm() {
  document.querySelectorAll(".remove-social").forEach((button) => {
    const input = $("#site-form [name=" + button.dataset.field + "]");
    const update = () => { button.hidden = !input.value.trim(); };
    input.addEventListener("input", update);
    button.addEventListener("click", () => {
      input.value = "";
      update();
      $("#site-msg").textContent = "Save to remove this link.";
    });
    update();

  });
  const form = $("#site-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#site-msg");
    const body = Object.fromEntries([...form.elements].filter((f) => f.name).map((f) => [f.name, f.value]));
    try {
      site = await call("site", { method: "PUT", body });
      msg.className = "msg";
      msg.textContent = "Saved.";
    } catch (err) {
      msg.className = "msg error";
      msg.textContent = err.message;
    }
  });
}

// ---------- start ----------
setupDrop();
setupArrange();
setupSiteForm();
setupCropDialog();
$("#setup-check").addEventListener("click", runSetupCheck);
Promise.all([loadUsage(), refreshItems()]).then(loadSite).catch((e) => showUploadMsg(e.message));
