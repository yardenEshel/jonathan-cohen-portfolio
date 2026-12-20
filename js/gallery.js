// Gallery: justified rows of photos + videos, rendered from MEDIA_URL (the site Worker's API,
// which lists ready + visible items in the order set in the admin). Media paths are served from /media/*.
const MEDIA_URL = "/api/media";

const FORMATS = [
  { ext: "avif", type: "image/avif" },
  { ext: "webp", type: "image/webp" },
];

// ---------- helpers ----------

// Escape DB-provided text before it goes into HTML.
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const { ratio, cropStyle, drawnWidth, fitCrop, justify } = GalleryLayout;

// Photo URL for a given width + format (files written by tools/build_media.py).
function photoUrl(item, w, ext) {
  return `${item.photo.base}/${w}.${ext}`;
}

function photoWidths(item) {
  return item.photo.widths;
}

function srcset(item, ext) {
  return photoWidths(item).map((w) => `${photoUrl(item, w, ext)} ${w}w`).join(", ");
}

// ---------- justified layout ----------

function caption(item) {
  if (!item.title) return "";
  return `
    <figcaption class="tile-caption">
      <span class="font-signika font-bold">${esc(item.title)}</span>
      <span class="opacity-75 text-sm">${esc(item.location)}</span>
    </figcaption>`;
}

function photoTile(item, box, eager) {
  const sizes = `${drawnWidth(box.crop, box.w)}px`;
  const loading = eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"';
  const sources = FORMATS.map(
    (f) => `<source type="${f.type}" srcset="${esc(srcset(item, f.ext))}" sizes="${sizes}">`
  ).join("");
  return `
    <picture>
      ${sources}
      <img src="${esc(photoUrl(item, 1200, "jpg"))}" srcset="${esc(srcset(item, "jpg"))}" sizes="${sizes}"
           alt="${esc(item.title || "Aerial photo")}" ${loading} decoding="async" class="tile-media"
           style="${cropStyle(box.crop)}">
    </picture>`;
}

function videoTile(item, box) {
  const v = item.video;
  return `
    <video class="tile-media" muted loop playsinline preload="none" disablepictureinpicture
           poster="${esc(v.posterSmall || v.poster)}" style="${cropStyle(box.crop)}"></video>
    <img class="tile-poster" loading="lazy" alt="" src="${esc(v.posterSmall || v.poster)}" style="${cropStyle(box.crop)}">`;
}

// ---------- diagnostics ----------

// Playback problems on visitors' phones go to the site Worker's log (wrangler tail), so failures
// that only happen on a real device can be seen. No personal data: event name, item id, browser.
function report(event, data = {}) {
  try {
    const body = JSON.stringify({ event, ...data, ua: navigator.userAgent, vw: innerWidth, vh: innerHeight });
    if (!navigator.sendBeacon?.("/api/log", body)) fetch("/api/log", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {}
}

// ---------- video playback (HLS adaptive or plain MP4) ----------

const hlsInstances = new Map();

// Attach a source. HLS + capLevelToPlayerSize = highest resolution the element
// actually needs on this screen (device pixel ratio included), adjusted for bandwidth.
function attachVideo(video, item, { grid = true } = {}) {
  if (video.dataset.attached) return;
  video.dataset.attached = "1";
  const v = item.video;
  if (v.hls && window.Hls && Hls.isSupported()) {
    const hls = new Hls({
      capLevelToPlayerSize: true,
      // Play the lowest rendition's first segment instead of discarding it as a speed test;
      // ABR steps up once frames are showing. Avoids a long blank start on phone connections.
      startLevel: 0,
      testBandwidth: false,
      maxBufferLength: grid ? 8 : 30, // grid loops buffer less to save data
    });
    let recoveries = 0;
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (!d.fatal) return;
      report("hls-fatal", { id: item.id, type: d.type, details: d.details, recoveries });
      if (recoveries++ < 2) {
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else hls.startLoad();
        return;
      }
      // hls.js gave up: hand the stream to the browser's own HLS player where there is one (Safari).
      hls.destroy();
      hlsInstances.delete(video);
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = v.hls;
        video.play().catch(() => {});
      }
    });
    hls.loadSource(v.hls);
    hls.attachMedia(video);
    hlsInstances.set(video, hls);
  } else if (v.hls && video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = v.hls; // Safari / iOS: native HLS, adapts on its own
  }
}

// Keep the still over the player until a frame reaches the compositor.
function afterVideoFrame(video, callback) {
  let id;
  const onPlaying = () => {
    if (video.requestVideoFrameCallback) id = video.requestVideoFrameCallback(callback);
    else requestAnimationFrame(() => requestAnimationFrame(callback));
  };
  video.addEventListener("playing", onPlaying, { once: true });
  return () => {
    video.removeEventListener("playing", onPlaying);
    if (id != null) video.cancelVideoFrameCallback(id);
  };
}

function playGridVideo(video, item) {
  const poster = video.parentElement.querySelector(".tile-poster");
  if (video.dataset.playPending || !video.paused) return;
  video.dataset.playPending = "1";
  video._cancelFrame = afterVideoFrame(video, () => { poster.hidden = true; });
  attachVideo(video, item);
  video.play().catch(() => {}).finally(() => { delete video.dataset.playPending; });
}

function setupGridVideos(grid, items) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const videos = [...grid.querySelectorAll("video")];
  const itemOf = (el) => items[Number(el.closest(".tile").dataset.index)];

  // Load + play only while crossing the middle band (central 30%) of the screen; no preloading,
  // so off-screen clips never compete with the one being watched on a phone connection.
  const player = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ isIntersecting, target }) => {
        if (isIntersecting && !reduceMotion && !document.hidden && !document.body.classList.contains("lb-open")) {
          playGridVideo(target, itemOf(target));
        } else {
          target.pause();
        }
      }),
    { rootMargin: "-35% 0px -35% 0px", threshold: 0 }
  );

  videos.forEach((v) => player.observe(v));
  return videos;
}

// ---------- lightbox ----------

// The area the viewer can use. visualViewport is correct right after an iPhone rotation,
// when innerWidth/innerHeight can still report the old orientation.
function viewport() {
  const v = window.visualViewport;
  return { w: v ? v.width : innerWidth, h: v ? v.height : innerHeight };
}

// A phone held sideways: every pixel goes to the picture and the controls float over it.
function compact() {
  const { w, h } = viewport();
  return w > h && h < 520;
}

// Fit the complete saved composition inside the available viewport.
function frameSize(item) {
  const r = ratio(item);
  const { w: vw, h: vh } = viewport();
  const tight = compact();
  const w = Math.min(Math.max(1, vw - (tight ? 0 : 16)), Math.max(1, vh - (tight ? 0 : 112)) * r);
  return { w, h: w / r };
}

function sizeFrame(frame, item) {
  const { w, h } = frameSize(item);
  frame.style.width = w + "px";
  frame.style.height = h + "px";
}

function slidesFor(items) {
  return items.map((item) => {
    const video = item.type === "video";
    const media = video
      ? `<video class="lb-video" muted loop playsinline preload="none" style="${cropStyle(item.crop)}"></video>
         <img class="lb-poster" alt="" style="${cropStyle(item.crop)}">`
      : `<div class="lb-photo-content"><img class="lb-photo" alt="${esc(item.title || "Aerial photo")}" style="${cropStyle(item.crop)}"></div>`;
    return {
      type: "html",
      html: `<div class="crop-frame lb-frame">${media}${video ? '<span class="lb-status" hidden></span>' : ""}</div>${video
        ? '<div class="lb-controls"><button class="lb-play" hidden>Play</button><button class="lb-toggle" hidden>Pause</button><button class="lb-vfs" hidden>Full screen</button></div>'
        : ""}`,
      caption: esc(item.title),
      itemRef: item,
    };
  });
}

function openLightbox(items, startIndex, gridVideos, grid) {
  document.body.classList.add("lb-open");
  gridVideos.forEach(releaseVideo);
  let active = null;
  let cleanup = () => {};
  const fit = () => {
    document.body.classList.toggle("lb-compact", compact());
    if (active) { sizeFrame(active.frame, active.item); active.upgrade?.(active.scale || 1); }
  };
  // iOS reports the new size in steps after a rotation: fit now and once more when it settles.
  let settle = 0;
  const resize = () => { fit(); clearTimeout(settle); settle = setTimeout(fit, 350); };
  fit();
  window.addEventListener("resize", resize);
  window.addEventListener("orientationchange", resize);
  window.visualViewport?.addEventListener("resize", resize);

  function stop() {
    cleanup();
    cleanup = () => {};
    if (active?.video) releaseVideo(active.video);
    active = null;
  }

  function select(fb, slide) {
    // Fancybox rebuilds slide elements when the screen size changes (rotation, Safari's toolbar
    // sliding in/out). A rebuilt slide is empty, so it is set up again, resuming the video.
    if (!slide || !slide.el || (active?.slide === slide && active.frame.isConnected)) return;
    const resumeAt = active?.slide === slide && active.video ? active.video.currentTime : 0;
    stop();
    const frame = slide.el.querySelector(".lb-frame");
    if (!frame) return;
    const item = slide.itemRef;
    const tile = grid.querySelector(`[data-index="${items.indexOf(item)}"]`);
    const video = frame.querySelector("video");
    active = { frame, item, slide, video };
    sizeFrame(frame, item);
    if (video) {
      const poster = frame.querySelector(".lb-poster");
      const play = slide.el.querySelector(".lb-play");
      const toggle = slide.el.querySelector(".lb-toggle");
      poster.hidden = false;
      play.hidden = true;
      toggle.hidden = true;
      toggle.textContent = "Pause";
      poster.src = tile?.querySelector(".tile-poster")?.currentSrc || item.video.posterSmall || item.video.poster;
      const status = frame.querySelector(".lb-status");
      const vfs = slide.el.querySelector(".lb-vfs");
      let alive = true;
      let shown = false;
      const opened = performance.now();
      const say = (text) => { status.textContent = text; status.hidden = !text; };
      say("");
      // iPhone has no page fullscreen; its own video player does fullscreen with rotation.
      vfs.hidden = !(video.webkitEnterFullscreen && !document.fullscreenEnabled);
      vfs.onclick = () => { try { video.webkitEnterFullscreen(); } catch (e) { report("vfs-failed", { id: item.id, error: String(e) }); } };
      const presented = () => {
        if (!alive) return;
        shown = true;
        say("");
        poster.hidden = true;
        play.hidden = true;
        toggle.hidden = false;
        const ms = Math.round(performance.now() - opened);
        if (ms > 4000) report("slow-start", { id: item.id, ms });
      };
      const cancelFrame = afterVideoFrame(video, presented);
      // Only after a real wait: a quick start should not flash any text.
      const slowTimer = setTimeout(() => { if (alive && !shown && play.hidden) say("Loading video…"); }, 2500);
      const giveUpTimer = setTimeout(() => {
        if (alive && !shown) report("no-frame-15s", { id: item.id, rs: video.readyState, ns: video.networkState, paused: video.paused, hls: hlsInstances.has(video) });
      }, 15000);
      const onError = () => {
        if (!alive || !video.getAttribute("src") && !hlsInstances.has(video)) return;
        report("video-error", { id: item.id, code: video.error?.code, message: video.error?.message });
        say("This video couldn't play.");
        play.textContent = "Try again";
        play.hidden = false;
        toggle.hidden = true;
      };
      video.addEventListener("error", onError);
      const start = () => {
        say("");
        play.textContent = "Play";
        if (video.error) releaseVideo(video);
        attachVideo(video, item, { grid: false });
        video.play().catch((e) => {
          if (!alive) return;
          report("play-rejected", { id: item.id, name: e?.name });
          say("");
          play.hidden = false;
          toggle.hidden = true;
        });
      };
      const onTouchStart = (e) => { video._touchStart = e.touches[0].clientX; };
      const onTouchEnd = (e) => {
        const dx = e.changedTouches[0].clientX - video._touchStart;
        if (Math.abs(dx) > 65) dx < 0 ? fb.next() : fb.prev();
      };
      frame.addEventListener("touchstart", onTouchStart, { passive: true });
      frame.addEventListener("touchend", onTouchEnd, { passive: true });
      cleanup = () => {
        alive = false;
        clearTimeout(slowTimer);
        clearTimeout(giveUpTimer);
        video.removeEventListener("error", onError);
        cancelFrame();
        frame.removeEventListener("touchstart", onTouchStart);
        frame.removeEventListener("touchend", onTouchEnd);
      };
      play.onclick = start;
      toggle.onclick = () => {
        if (video.paused) { video.play().catch(() => {}); toggle.textContent = "Pause"; }
        else { video.pause(); toggle.textContent = "Play"; }
      };
      if (resumeAt > 0) video.addEventListener("loadedmetadata", () => { video.currentTime = resumeAt; }, { once: true });
      start();
      return;
    }
    const img = frame.querySelector(".lb-photo");
    const tileImg = tile?.querySelector("img");
    const widths = photoWidths(item);
    const upgrade = (scale) => {
      if (active?.slide === slide) active.scale = scale;
      const need = drawnWidth(item.crop, frameSize(item).w) * (window.devicePixelRatio || 1) * scale;
      const width = widths.find((w) => w >= need) || widths.at(-1);
      if (Number(img.dataset.width || 0) >= width) return;
      const next = new Image();
      next.onload = () => {
        if (Number(img.dataset.width || 0) < width) {
          img.src = next.src;
          img.dataset.width = width;
        }
      };
      next.src = photoUrl(item, width, "webp");
    };
    img.src = tileImg?.currentSrc || photoUrl(item, widths[0], "webp");
    const match = img.src.match(/\/(\d+)\.\w+(?:\?|$)/);
    img.dataset.width = match?.[1] || 0;
    active.upgrade = upgrade;
    upgrade(1);
    cleanup = setupPhotoZoom(frame, img, upgrade, fb);
  }

  const sync = (fb) => {
    const slide = fb.getSlide?.();
    if (slide?.el?.querySelector(".lb-frame")) select(fb, slide);
  };

  Fancybox.show(slidesFor(items), {
    startIndex,
    Carousel: { touch: false },
    on: {
      // Set up whichever slide is current; every event that might be the first moment it exists asks.
      done: (fb) => sync(fb),
      reveal: (fb) => sync(fb),
      "Carousel.settle": (fb) => sync(fb),
      'Carousel.change': (fb) => {
        const slide = fb.getSlide();
        if (slide?.el?.querySelector(".lb-frame")) select(fb, slide);
        else stop();
      },
      ready: (fb) => {
        requestAnimationFrame(() => sync(fb));
        setTimeout(() => sync(fb), 500);
        if (document.fullscreenEnabled && document.documentElement.requestFullscreen) {
          const button = document.createElement("button");
          button.className = "lb-fullscreen";
          button.textContent = "Fullscreen";
          button.onclick = () => {
            if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
            else fb.container.requestFullscreen().catch(() => {});
          };
          fb.container.append(button);
        }
      },
      close: () => {
        stop();
        clearTimeout(settle);
        window.removeEventListener("resize", resize);
        window.removeEventListener("orientationchange", resize);
        window.visualViewport?.removeEventListener("resize", resize);
        document.body.classList.remove("lb-compact");
        document.body.classList.remove("lb-open");
        gridVideos.forEach((v) => {
          const rect = v.getBoundingClientRect();
          if (!document.hidden && rect.top < innerHeight * 0.65 && rect.bottom > innerHeight * 0.35 &&
              !matchMedia("(prefers-reduced-motion: reduce)").matches) {
            playGridVideo(v, items[Number(v.closest(".tile").dataset.index)]);
          }
        });
      },
    },
  });
}

function releaseVideo(video) {
  video.pause();
  video._cancelFrame?.();
  const poster = video.parentElement?.querySelector(".tile-poster");
  if (poster) poster.hidden = false;
  const hls = hlsInstances.get(video);
  if (hls) { hls.destroy(); hlsInstances.delete(video); }
  video.removeAttribute("src");
  delete video.dataset.attached;
  video.load();
}

// Pointer gestures work on both cropped and uncropped compositions.
function setupPhotoZoom(frame, img, upgrade, fb) {
  const content = frame.querySelector(".lb-photo-content");
  const points = new Map();
  let scale = 1, x = 0, y = 0, previous = null, lastTap = 0, down = null;
  const clamp = () => {
    const mx = frame.clientWidth * (scale - 1) / 2;
    const my = frame.clientHeight * (scale - 1) / 2;
    x = Math.max(-mx, Math.min(mx, x));
    y = Math.max(-my, Math.min(my, y));
    content.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    upgrade(scale);
  };
  const state = () => {
    const p = [...points.values()];
    return p.length > 1
      ? { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2, d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) }
      : p.length ? { ...p[0], d: 0 } : null;
  };
  const zoomAt = (next, px, py) => {
    const r = frame.getBoundingClientRect();
    const dx = px - r.left - r.width / 2, dy = py - r.top - r.height / 2;
    const n = Math.max(1, Math.min(5, next));
    x = dx - (dx - x) * n / scale;
    y = dy - (dy - y) * n / scale;
    scale = n;
  };
  const onDown = (e) => {
    if (e.target.closest("button")) return;
    frame.setPointerCapture(e.pointerId);
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size === 1) down = { x: e.clientX, y: e.clientY, time: Date.now() };
    else down = null;
    previous = state();
  };
  const onMove = (e) => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const current = state();
    if (current && previous) {
      if (current.d && previous.d) zoomAt(scale * current.d / previous.d, previous.x, previous.y);
      if (scale > 1) { x += current.x - previous.x; y += current.y - previous.y; }
      clamp();
    }
    previous = current;
  };
  const onUp = (e) => {
    if (!points.has(e.pointerId)) return;
    points.delete(e.pointerId);
    if (!points.size && down && e.type === "pointerup") {
      const dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (scale === 1 && Math.abs(dx) > 65 && Math.abs(dy) < 65) {
        dx < 0 ? fb.next() : fb.prev();
      } else if (Math.hypot(dx, dy) < 12 && Date.now() - down.time < 350) {
        if (Date.now() - lastTap < 320) {
          zoomAt(scale > 1 ? 1 : 2.5, e.clientX, e.clientY);
          clamp();
          lastTap = 0;
        } else lastTap = Date.now();
      }
    }
    previous = state();
  };
  frame.addEventListener("pointerdown", onDown);
  frame.addEventListener("pointermove", onMove);
  frame.addEventListener("pointerup", onUp);
  frame.addEventListener("pointercancel", onUp);
  return () => {
    frame.removeEventListener("pointerdown", onDown);
    frame.removeEventListener("pointermove", onMove);
    frame.removeEventListener("pointerup", onUp);
    frame.removeEventListener("pointercancel", onUp);
  };
}

// ---------- render ----------

function render(items) {
  const grid = document.getElementById("gallery");
  const layout = () => justify(items, grid.clientWidth);

  const boxes = layout();
  grid.innerHTML = items
    .map((item, i) => {
      const b = boxes[i];
      const body = item.type === "video" ? videoTile(item, b) : photoTile(item, b, i < 3);
      return `<figure class="tile${item.featured ? " is-featured" : ""}" data-index="${i}" data-id="${esc(item.id)}"${b.trimmed ? " data-trimmed" : ""} tabindex="0" role="button"
                style="width:${b.w}px;height:${b.h}px;background-color:${/^#[0-9a-f]{3,8}$/i.test(item.color) ? item.color : "#1a1a1a"}">
                ${body}${caption(item)}
              </figure>`;
    })
    .join("");

  const gridVideos = setupGridVideos(grid, items);

  const open = (e) => {
    const tile = e.target.closest(".tile");
    if (!tile) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    openLightbox(items, Number(tile.dataset.index), gridVideos, grid);
  };
  grid.addEventListener("click", open);
  grid.addEventListener("keydown", open);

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
        tile.querySelector(".tile-media").setAttribute("style", cropStyle(b.crop));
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
