// Gallery: justified rows of photos + videos, rendered from MEDIA_URL (the site Worker's API,
// which lists ready + visible items in the order set in the admin). Media paths are served from /media/*.
//
// Loading order: the grid is still images only, top rows first (eager + high priority), the rest
// lazy as they come near the screen. A video tile shows its first-frame still and, once on screen,
// a ~3 s silent preview loop. No streaming happens until a video is opened.
//
// Viewer: PhotoSwipe (MIT). Photos open instantly from the tile's image, then the sharp version loads.
// On iPhone a video opens in iOS's own full-screen player; elsewhere it plays inside the viewer.
import PhotoSwipeLightbox from "./vendor/photoswipe/photoswipe-lightbox.esm.min.js";

const MEDIA_URL = "/api/media";
const HLS_JS = "https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js";

const FORMATS = [
  { ext: "avif", type: "image/avif" },
  { ext: "webp", type: "image/webp" },
];

const { ratio, cropStyle, drawnWidth, justify } = globalThis.GalleryLayout;

// ---------- helpers ----------

// Escape DB-provided text before it goes into HTML.
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Photo URL for a given width + format (files written by tools/build_media.py).
const photoUrl = (item, w, ext) => `${item.photo.base}/${w}.${ext}`;
const srcset = (item, ext) => item.photo.widths.map((w) => `${photoUrl(item, w, ext)} ${w}w`).join(", ");

// Problems on visitors' phones go to the site Worker's log (`wrangler tail`), so failures that only
// happen on a real device can be seen. No personal data: event name, item id, browser, screen size.
function report(event, data = {}) {
  try {
    const body = JSON.stringify({ event, ...data, ua: navigator.userAgent, vw: innerWidth, vh: innerHeight });
    if (!navigator.sendBeacon?.("/api/log", body)) fetch("/api/log", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {}
}

// iPhone: no full-screen API for page elements, but every <video> can open iOS's own player.
const IOS_NATIVE_PLAYER = !document.fullscreenEnabled && !document.webkitFullscreenEnabled &&
  typeof HTMLVideoElement.prototype.webkitEnterFullscreen === "function";

const NATIVE_HLS = !!document.createElement("video").canPlayType("application/vnd.apple.mpegurl");

// ---------- grid ----------

function caption(item) {
  if (!item.title) return "";
  return `
    <figcaption class="tile-caption">
      <span class="font-signika font-bold">${esc(item.title)}</span>
      <span class="opacity-75 text-sm">${esc(item.location)}</span>
    </figcaption>`;
}

const loadingAttrs = (eager) => (eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"');

function photoTile(item, box, eager) {
  const sizes = `${drawnWidth(box.crop, box.w)}px`;
  const sources = FORMATS.map(
    (f) => `<source type="${f.type}" srcset="${esc(srcset(item, f.ext))}" sizes="${sizes}">`
  ).join("");
  return `
    <picture>
      ${sources}
      <img src="${esc(photoUrl(item, 1200, "jpg"))}" srcset="${esc(srcset(item, "jpg"))}" sizes="${sizes}"
           alt="${esc(item.title || "Aerial photo")}" ${loadingAttrs(eager)} decoding="async" class="tile-media"
           style="${cropStyle(box.crop)}">
    </picture>`;
}

function videoTile(item, box, eager) {
  const v = item.video;
  const still = v.posterSmall || v.poster;
  // The preview (if this video has one) sits under the still and is only revealed once it shows frames.
  const preview = v.preview
    ? `<video class="tile-preview" muted loop playsinline preload="none" disablepictureinpicture disableremoteplayback
              aria-hidden="true" data-src="${esc(v.preview)}"${v.previewHd ? ` data-src-hd="${esc(v.previewHd)}"` : ""} style="${cropStyle(box.crop)}"></video>`
    : "";
  return `
    ${preview}
    <img class="tile-media tile-still" alt="${esc(item.title || "Aerial video")}" src="${esc(still)}" ${loadingAttrs(eager)}
         decoding="async" style="${cropStyle(box.crop)}">`;
}

// Silent previews: fetched and played only while the tile is on screen, never on Save-Data or
// reduced motion. All loops run in step on one page-wide clock (same length, same phase) so the
// grid moves as one: a loop that becomes ready is first shown at the start of the next cycle, and
// any loop that drifts more than a few frames is nudged back.
const LOOP_SECONDS = 3; // tools/build_media.py PREVIEW_SECONDS
const HD_LOOP_BPS = 6e6; // 6 Mb/s: a ~2 MB loop arrives in under 3 s, before its first cycle start
const loopClock = () => (performance.now() / 1000) % LOOP_SECONDS;

function inStep(video) {
  const period = Math.min(video.duration || LOOP_SECONDS, LOOP_SECONDS);
  const want = loopClock() % period;
  let drift = video.currentTime - want;
  if (drift > period / 2) drift -= period; // across the loop point
  if (drift < -period / 2) drift += period;
  if (Math.abs(drift) > 0.08) video.currentTime = want;
}

function setupPreviews(grid) {
  const videos = [...grid.querySelectorAll(".tile-preview")];
  if (!videos.length || matchMedia("(prefers-reduced-motion: reduce)").matches || navigator.connection?.saveData) return;
  const io = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target: video } of entries) {
      if (!isIntersecting || document.hidden || viewerOpen) { video.pause(); continue; }
      // Sharp 1080 px loop (~1.5-2.5 MB) unless the connection is measured slow; then the light one (~0.4 MB).
      if (!video.src) video.src = video.dataset.srcHd && loopBandwidth() >= HD_LOOP_BPS ? video.dataset.srcHd : video.dataset.src;
      video.play().then(() => {
        inStep(video);
        const tile = video.closest(".tile");
        if (tile.classList.contains("is-previewing")) return;
        // First appearance waits for the next cycle start, so loops start together.
        setTimeout(() => { inStep(video); tile.classList.add("is-previewing"); }, (LOOP_SECONDS - loopClock()) * 1000);
      }).catch(() => {});
    }
  }, { threshold: 0.2 });
  videos.forEach((v) => io.observe(v));
  setInterval(() => {
    for (const v of videos) if (!v.paused && v.readyState >= 2) inStep(v);
  }, 1000);
  previewObserver = { pauseAll: () => videos.forEach((v) => v.pause()), resume: () => videos.forEach((v) => { io.unobserve(v); io.observe(v); }) };
}

let previewObserver = { pauseAll() {}, resume() {} };
let viewerOpen = false;

// ---------- video playback ----------

let hlsLoader = null;
function loadHls() {
  hlsLoader ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = HLS_JS;
    s.onload = () => resolve(window.Hls);
    s.onerror = () => { hlsLoader = null; reject(new Error("hls.js failed to load")); };
    document.head.append(s);
  });
  return hlsLoader;
}

// Download speed in bits/s, measured from the photos, posters and loops this page already fetched
// (fresh downloads, measured together), so a video can start at the best quality the connection carries
// instead of starting blurry and stepping up. null until enough has been downloaded.
function measuredBandwidth() {
  // Downloads run in parallel and share the line, so measure them together: all bytes over the
  // span from the first request to the last byte. Needs ~300 KB of finished fresh downloads.
  const done = performance.getEntriesByType("resource")
    .filter((e) => /\/media\//.test(e.name) && e.transferSize > 20_000 && e.responseEnd > e.requestStart);
  const bytes = done.reduce((sum, e) => sum + e.transferSize, 0);
  if (bytes < 300_000) return null;
  const span = Math.max(...done.map((e) => e.responseEnd)) - Math.min(...done.map((e) => e.requestStart));
  return (bytes * 8) / (span / 1000);
}

function bandwidth() {
  const mbps = navigator.connection?.downlink;
  return measuredBandwidth() ?? (mbps ? mbps * 1e6 : 5e6);
}

// For grid loops, chosen as the page opens: the browser's own figure is unreliable that early
// (Chrome starts low), so until downloads are measured only a reported 2G/3G line gets the light loop.
function loopBandwidth() {
  return measuredBandwidth() ?? (/^(slow-2g|2g|3g)$/.test(navigator.connection?.effectiveType || "") ? 0 : Infinity);
}
const screenPx = () => Math.round(Math.max(screen.width, screen.height) * (devicePixelRatio || 1));

// Attach a stream for the in-viewer player (not iPhone, which uses iOS's own player).
async function attachStream(video, item) {
  const url = item.video.hls;
  // hls.js wherever the browser has Media Source (desktop Chrome/Edge/Firefox/Safari, Android).
  // Native HLS only as a fallback: recent Chrome claims native HLS but stalls on it.
  const MSE = !!(window.MediaSource || window.ManagedMediaSource);
  if (!MSE && NATIVE_HLS) { video.src = url; return null; }
  const Hls = await loadHls().catch(() => null);
  if (!Hls?.isSupported()) { video.src = url; return null; }
  // Start at the best level that fits the measured speed and the player size (not the lowest).
  const hls = new Hls({ capLevelToPlayerSize: true, startLevel: -1, testBandwidth: false, abrEwmaDefaultEstimate: bandwidth() });
  let recoveries = 0;
  hls.on(Hls.Events.ERROR, (_, d) => {
    if (!d.fatal) return;
    report("hls-fatal", { id: item.id, type: d.type, details: d.details, recoveries });
    if (recoveries++ < 2) return d.type === Hls.ErrorTypes.MEDIA_ERROR ? hls.recoverMediaError() : hls.startLoad();
  });
  hls.loadSource(url);
  hls.attachMedia(video);
  return hls;
}

function detachStream(video, hls) {
  video.pause();
  hls?.destroy();
  video.removeAttribute("src");
  video.load();
}

// iPhone: one shared <video> without `playsinline`. play() inside the tap opens iOS's full-screen
// player, which handles loading, rotation, scrubbing and closing itself. In-app browsers that play
// inline instead (some allow it) get the same video in a full-screen overlay with a close button.
let native = null;
function closeNative() {
  if (!native) return;
  detachStream(native.video, null);
  native.overlay.hidden = true;
}
function playNative(item) {
  if (!native) {
    const overlay = document.createElement("div");
    overlay.className = "native-overlay";
    overlay.hidden = true;
    const video = document.createElement("video");
    video.controls = true;
    video.preload = "auto";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "native-close";
    close.setAttribute("aria-label", "Close video");
    close.textContent = "×";
    close.onclick = closeNative;
    overlay.append(video, close);
    document.body.append(overlay);
    video.addEventListener("webkitendfullscreen", closeNative);
    // Close by itself at the end, back to the grid.
    video.addEventListener("ended", () => {
      if (video.webkitDisplayingFullscreen) try { video.webkitExitFullscreen(); return; } catch {}
      closeNative();
    });
    video.addEventListener("error", () => video.src && report("native-error", { id: video.dataset.id, code: video.error?.code }));
    native = { overlay, video };
  }
  const { overlay, video } = native;
  overlay.hidden = false;
  video.dataset.id = item.id;
  video.poster = item.video.posterSmall || item.video.poster; // already cached from the grid: no black while loading
  // iOS starts on the playlist's first variant: ask the site to list the best one for this phone first.
  video.src = `${item.video.hls}?bw=${Math.round(bandwidth())}&px=${screenPx()}`;
  video.play().catch((e) => report("native-play-rejected", { id: item.id, name: e?.name }));
}

// ---------- viewer ----------

function slideData(item, tile) {
  const thumb = tile?.querySelector(".tile-media");
  const msrc = thumb?.currentSrc || "";
  if (item.type === "video") {
    // Fit the video's own shape (its crop, if any, is applied inside the slide).
    const w = 1600, h = Math.round(1600 / ratio(item));
    return { type: "video", item, width: w, height: h, msrc: item.video.poster, alt: item.title || "Aerial video" };
  }
  const ext = photoFormat();
  // Every photo is shown as a frame onto the full image: its crop, or the whole photo. Data size is
  // that frame in source pixels, so fit and zoom limits are the photo's own, cropped or not.
  const crop = item.crop || FULL_FRAME;
  return { type: "photo", item, crop, ext, width: Math.round(item.width * crop.w), height: Math.round(item.height * crop.h), msrc, alt: item.title || "Aerial photo" };
}

const FULL_FRAME = { x: 0, y: 0, w: 1, h: 1 };

// The format the browser picked for the grid (AVIF where supported), so the viewer reuses its cache.
let format = null;
function photoFormat() {
  if (format) return format;
  const src = [...document.querySelectorAll("#gallery picture img")].map((i) => i.currentSrc).find(Boolean) || "";
  const ext = src.match(/\.(avif|webp|jpg)(\?|$)/)?.[1];
  if (ext) format = ext === "jpg" ? "webp" : ext;
  return ext === "avif" ? "avif" : "webp";
}

// Photo in the viewer: ask for the whole photo's drawn width (crop width / crop share) at
// the current zoom, so srcset picks a file at least that wide for the screen's pixel density - a crop
// is exactly as sharp as the uncropped photo at every zoom level. Only ever upgrades; the new file is
// decoded off-screen and swapped in, so the photo never blanks or blurs while zooming.
function sharpenCrop(box, d, cropWidth) {
  const want = Math.ceil(cropWidth / d.crop.w);
  if (want <= (box._sizes || 0)) return;
  box._sizes = want;
  const img = document.createElement("img");
  img.alt = "";
  img.className = "pswp-crop-full";
  img.sizes = `${want}px`;
  img.srcset = srcset(d.item, d.ext);
  img.style.cssText = cropStyle(d.crop);
  img.decode().then(() => {
    if (box._sizes !== want) return; // a bigger one was asked for meanwhile
    box.append(img);
    img.classList.add("is-loaded");
    box.querySelectorAll(".pswp-crop-full").forEach((old) => old !== img && old.remove());
  }).catch(() => {});
}

function setupViewer(items, grid) {
  // No buttons, no counter: the photo fills a black screen. Swipe for the next one, pinch or
  // double-tap to zoom, tap / swipe down / Escape to close (a tap while zoomed zooms back out first).
  function tapOrClose(point) {
    const slide = this.currSlide;
    if (slide && slide.currZoomLevel > slide.zoomLevels.initial + 0.01) slide.zoomTo(slide.zoomLevels.initial, point, 250);
    else this.close();
  }
  const lightbox = new PhotoSwipeLightbox({
    dataSource: [],
    pswpModule: () => import("./vendor/photoswipe/photoswipe.esm.min.js"),
    showHideAnimationType: "fade",
    showAnimationDuration: 150,
    hideAnimationDuration: 150,
    bgOpacity: 1,
    preload: [1, 1],
    zoom: false, close: false, counter: false, arrowPrev: false, arrowNext: false, preloader: false,
    tapAction: tapOrClose,
    imageClickAction: tapOrClose,
    bgClickAction: tapOrClose,
    doubleTapAction: "zoom",
    wheelToZoom: true,
    closeOnVerticalDrag: true,
    pinchToClose: true,
    escKey: true,
    arrowKeys: true,
    paddingFn: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  });
  lightbox.on("afterInit", () => {
    lightbox.pswp.element.setAttribute("aria-label", "Viewer: swipe for next, tap or press Escape to close");
  });

  // Cropped photos and videos are custom slides; cropped photos still zoom like any photo.
  lightbox.addFilter("isContentZoomable", (zoomable, content) => (content.data.type === "photo" ? true : zoomable));
  lightbox.addFilter("useContentPlaceholder", (use, content) => (content.data.type ? false : use));

  lightbox.on("contentLoad", (e) => {
    const { content } = e;
    const d = content.data;
    if (d.type === "photo") {
      e.preventDefault();
      const box = document.createElement("div");
      box.className = "pswp-crop";
      // The tile's image shows at once; the sharp one is laid over it once decoded (see sharpenCrop).
      const low = document.createElement("img");
      low.alt = d.alt;
      low.src = d.msrc || photoUrl(d.item, d.item.photo.widths[0], d.ext); // tile not loaded yet: smallest
      low.style.cssText = cropStyle(d.crop);
      box.append(low);
      const fit = Math.min(innerWidth, innerHeight * (d.width / d.height));
      sharpenCrop(box, d, fit);
      content.element = box;
      content.state = "loaded";
    } else if (d.type === "video") {
      e.preventDefault();
      const box = document.createElement("div");
      box.className = "pswp-video";
      const still = document.createElement("img");
      still.className = "pswp-video-still";
      still.alt = "";
      // The grid's still (cached) at once; the full-size first frame replaces it once decoded.
      still.src = d.item.video.posterSmall || d.msrc;
      const big = new Image();
      big.src = d.msrc;
      big.decode().then(() => { still.src = big.src; }).catch(() => {});
      const video = document.createElement("video");
      video.controls = false; // silent loop: a tap closes the viewer, nothing to press
      video.playsInline = true;
      video.muted = true;
      video.loop = true;
      video.preload = "none";
      video.poster = d.msrc;
      for (const el of [still, video]) el.style.cssText = cropStyle(d.item.crop);
      box.append(video, still);
      content.element = box;
      content.state = "loaded";
    }
  });

  lightbox.on("contentResize", ({ content, width }) => {
    if (content.data.type === "photo" && content.element) sharpenCrop(content.element, content.data, width);
  });

  lightbox.on("contentActivate", async ({ content }) => {
    if (content.data.type !== "video" || IOS_NATIVE_PLAYER) return;
    const video = content.element?.querySelector("video");
    if (!video || video.dataset.attached) return;
    video.dataset.attached = "1";
    const id = content.data.item.id;
    const still = content.element.querySelector(".pswp-video-still");
    const reveal = () => { still.hidden = true; };
    video.addEventListener("playing", () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(reveal) : requestAnimationFrame(reveal)), { once: true });
    video.addEventListener("error", () => report("video-error", { id, code: video.error?.code }));
    try {
      content.hls = await attachStream(video, content.data.item);
      await video.play();
    } catch (err) {
      // Closing or swiping away during start-up aborts play(): expected, not worth a report.
      if (!video.dataset.attached || !video.isConnected) return;
      report("viewer-play", { id, name: err?.name, message: String(err?.message || err) });
    }
  });

  const release = ({ content }) => {
    if (content.data.type !== "video") return;
    const video = content.element?.querySelector("video");
    if (!video?.dataset.attached) return;
    delete video.dataset.attached;
    detachStream(video, content.hls);
    content.hls = null;
    const still = content.element.querySelector(".pswp-video-still");
    if (still) still.hidden = false;
  };
  lightbox.on("contentDeactivate", release);
  lightbox.on("contentDestroy", release);

  // While open: previews pause, and the page behind is black (Safari's landscape side margins show it).
  lightbox.on("beforeOpen", () => { viewerOpen = true; previewObserver.pauseAll(); document.documentElement.classList.add("viewer-open"); });
  lightbox.on("destroy", () => { viewerOpen = false; previewObserver.resume(); document.documentElement.classList.remove("viewer-open"); });

  lightbox.init();

  // On iPhone videos never enter the viewer (a swipe can't start iOS's player; only a tap can),
  // so its slides are the photos only.
  const shown = items.map((item, i) => i).filter((i) => !(IOS_NATIVE_PLAYER && items[i].type === "video"));
  const open = (index) => {
    const tiles = grid.children;
    lightbox.options.dataSource = shown.map((i) => slideData(items[i], tiles[i]));
    lightbox.loadAndOpen(Math.max(0, shown.indexOf(index)));
  };
  return Object.assign(open, { open, lightbox });
}

// ---------- render ----------

function render(items) {
  const grid = document.getElementById("gallery");
  const layout = () => justify(items, grid.clientWidth);

  const boxes = layout();
  // Tiles that start inside the first screen load first and at high priority; the rest are lazy.
  let y = grid.getBoundingClientRect().top + scrollY, rowW = 0, rowH = 0;
  const firstScreen = boxes.map((b) => {
    if (rowW && rowW + b.w > grid.clientWidth + 1) { y += rowH + 8; rowW = 0; }
    rowW += b.w + 8;
    rowH = b.h;
    return y < innerHeight;
  });
  grid.innerHTML = items
    .map((item, i) => {
      const b = boxes[i];
      const eager = firstScreen[i];
      const body = item.type === "video" ? videoTile(item, b, eager) : photoTile(item, b, eager);
      return `<figure class="tile${item.type === "video" ? " is-video" : ""}${item.featured ? " is-featured" : ""}" data-index="${i}" data-id="${esc(item.id)}"${b.trimmed ? " data-trimmed" : ""} tabindex="0" role="button"
                style="width:${b.w}px;height:${b.h}px;background-color:${/^#[0-9a-f]{3,8}$/i.test(item.color) ? item.color : "#1a1a1a"}">
                ${body}${caption(item)}
              </figure>`;
    })
    .join("");

  setupPreviews(grid);
  const openViewer = setupViewer(items, grid);
  window.portfolioViewer = openViewer; // for tests: .open(i), .lightbox

  const open = (e) => {
    const tile = e.target.closest(".tile");
    if (!tile) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const index = Number(tile.dataset.index);
    const item = items[index];
    // iPhone: straight into iOS's player, inside the same tap (required for full screen).
    if (item.type === "video" && IOS_NATIVE_PLAYER) return playNative(item);
    openViewer(index);
  };
  grid.addEventListener("click", open);
  grid.addEventListener("keydown", open);
  // Desktop: hovering a video tile starts fetching hls.js, so it's usually ready by the click.
  if (!IOS_NATIVE_PLAYER) {
    grid.addEventListener("pointerover", (e) => {
      if (e.pointerType === "mouse" && e.target.closest(".tile.is-video")) loadHls().catch(() => {});
    });
  }

  // Re-flow on resize; update `sizes` so the browser can fetch a bigger image if needed.
  let lastWidth = grid.clientWidth;
  new ResizeObserver(() => {
    if (grid.clientWidth === lastWidth) return;
    lastWidth = grid.clientWidth;
    requestAnimationFrame(() => {
      layout().forEach((b, i) => {
        const tile = grid.children[i];
        tile.style.width = `${b.w}px`;
        tile.style.height = `${b.h}px`;
        tile.toggleAttribute("data-trimmed", b.trimmed);
        tile.querySelectorAll(".tile-media, .tile-preview").forEach((el) => el.setAttribute("style", cropStyle(b.crop)));
        tile.querySelectorAll("source, img").forEach((el) => el.setAttribute("sizes", `${drawnWidth(b.crop, b.w)}px`));
      });
    });
  }).observe(grid);
}

fetch(MEDIA_URL)
  .then((r) => r.json())
  .then((data) => render(data.items))
  .catch((err) => {
    console.error("Gallery failed to load", err);
    document.getElementById("gallery").textContent = "Gallery unavailable.";
  });
