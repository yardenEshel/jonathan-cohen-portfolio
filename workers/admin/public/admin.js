// Admin dashboard. Talks only to /api/admin/*. Server text is always set via textContent / .value.
"use strict";

const API = "/api/admin/";
const POLL_MS = 10000;
const $ = (s, el = document) => el.querySelector(s);
let items = [];
let pollTimer = null;
let dragId = null;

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

async function uploadOne(file) {
  const bar = el("progress", { max: "1", value: "0" });
  const chip = el("span", { class: "status uploading", text: "Uploading" });
  const li = el("li", {}, el("span", { text: file.name }), bar, chip);
  $("#uploads").append(li);
  let id = null;
  let uploaded = false;
  try {
    const created = await call("uploads", {
      method: "POST", body: { filename: file.name, size: file.size, contentType: file.type },
    });
    id = created.id;
    await refreshItems();
    await putWithProgress(created.upload.url, file, created.upload.headers, (p) => (bar.value = p));
    uploaded = true;
    const { dispatched } = await call(`uploads/${id}/complete`, { method: "POST" });
    bar.value = 1;
    chip.className = "status processing";
    chip.textContent = "Processing…";
    if (dispatched === false) showUploadMsg(NOT_STARTED);
    setTimeout(() => li.remove(), 4000);
  } catch (e) {
    chip.className = "status failed";
    chip.textContent = "Failed";
    showUploadMsg(e.code === "storage_full" ? "Storage is full — delete something before uploading." : `${file.name}: ${e.message}`);
    // Don't leave a half-made item holding storage: remove it (the file never fully arrived).
    if (id && !uploaded) await call(`items/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
  }
  await Promise.all([refreshItems(), loadUsage()]);
}

async function uploadFiles(files) {
  showUploadMsg("");
  if (storageFull) return showUploadMsg("Storage is full — delete something before uploading.");
  for (const f of files) await uploadOne(f); // one at a time keeps progress readable on slow connections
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

function thumbUrl(it) {
  if (it.status !== "ready") return null;
  if (it.type === "photo" && it.photo) return `/${it.photo.base}/${it.photo.widths[0]}.webp`;
  if (it.type === "video" && it.video) return `/${it.video.posterSmall}`;
  return null;
}

async function save(it, patch, input) {
  try {
    Object.assign(it, await call(`items/${encodeURIComponent(it.id)}`, { method: "PATCH", body: patch }));
    if (input) input.setCustomValidity("");
  } catch (e) {
    if (input) { input.setCustomValidity(e.message); input.reportValidity(); }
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
  const thumb = el("div", { class: "thumb" }, src ? el("img", { src, alt: "", loading: "lazy" }) : null,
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
    const { dispatched } = await call(`items/${encodeURIComponent(it.id)}/retry`, { method: "POST" });
    showUploadMsg(dispatched === false ? NOT_STARTED : "");
  } catch (e) {
    showUploadMsg(e.message);
  }
  await refreshItems();
}

async function moveBefore(fromId, toId) {
  const from = items.findIndex((i) => i.id === fromId);
  const [moved] = items.splice(from, 1);
  items.splice(items.findIndex((i) => i.id === toId), 0, moved);
  renderItems();
  try { await call("order", { method: "PUT", body: { ids: items.map((i) => i.id) } }); }
  catch (e) { showUploadMsg(e.message); await refreshItems(); }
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
}

const editing = () => document.activeElement?.closest?.("#items") && document.activeElement.matches("input");

async function refreshItems() {
  ({ items } = await call("items"));
  if (!editing()) renderItems();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (items.some((i) => i.status === "processing" || i.status === "uploading")) {
    pollTimer = setTimeout(() => Promise.all([refreshItems(), loadUsage()]).catch(() => schedulePoll()), POLL_MS);
  }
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
}

function setupSiteForm() {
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
setupSiteForm();
Promise.all([loadUsage(), refreshItems()]).then(loadSite).catch((e) => showUploadMsg(e.message));
