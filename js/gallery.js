// Gallery: justified rows of photos + videos, rendered from MEDIA_URL (the site Worker's API,
// which lists ready + visible items in the order set in the admin). Media paths are served from /media/*.
const MEDIA_URL = "/api/media";

const GAP = 12; // px between tiles (matches CSS)
const FORMATS = [
  { ext: "avif", type: "image/avif" },
  { ext: "webp", type: "image/webp" },
];

// ---------- helpers ----------

// Escape DB-provided text before it goes into HTML.
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function ratio(item) {
  return item.width / item.height;
}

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

// Target row height: ~3 landscape items per row on desktop, ~2 on tablet.
function targetRowHeight(width) {
  if (width >= 1024) return width / 4.2;
  if (width >= 640) return width / 3;
  return width / 2.6;
}

// Picks all row breaks at once (smallest total deviation from the target height),
// so every row - including the last - spans the full width and rows stay even.
// Never puts a single item alone in a row unless there is only one item.
const MAX_PER_ROW = 6;

function justify(ratios, width) {
  const n = ratios.length;
  if (!n) return [];
  const target = targetRowHeight(width);
  const rowHeight = (i, j) => {
    let sum = 0;
    for (let k = i; k < j; k++) sum += ratios[k];
    return (width - GAP * (j - i - 1)) / sum;
  };

  if (n === 1) {
    const h = Math.min(rowHeight(0, 1), target * 1.5);
    return [{ index: 0, w: Math.floor(ratios[0] * h), h: Math.round(h) }];
  }

  // best[j] = lowest cost to lay out items [0, j)
  const best = new Array(n + 1).fill(Infinity);
  const cut = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = Math.max(0, j - MAX_PER_ROW); i <= j - 2; i++) {
      // log deviation: 2x too tall costs the same as 2x too short; cramped rows count double
      const dev = Math.log(rowHeight(i, j) / target);
      const cost = best[i] + dev * dev * (dev < 0 ? 2 : 1);
      if (cost < best[j]) {
        best[j] = cost;
        cut[j] = i;
      }
    }
  }

  const rows = [];
  for (let j = n; j > 0; j = cut[j]) rows.unshift([cut[j], j]);

  const boxes = [];
  rows.forEach(([i, j]) => {
    const h = rowHeight(i, j);
    const row = [];
    for (let k = i; k < j; k++) row.push({ index: k, w: Math.floor(ratios[k] * h), h: Math.round(h) });
    // rounding leftovers go to the last tile so the row ends exactly at the edge
    const used = row.reduce((s, b) => s + b.w, 0) + GAP * (row.length - 1);
    row[row.length - 1].w += width - used;
    boxes.push(...row);
  });
  return boxes;
}

// ---------- markup ----------

function caption(item) {
  if (!item.title) return "";
  return `
    <figcaption class="tile-caption">
      <span class="font-signika font-bold">${esc(item.title)}</span>
      <span class="opacity-75 text-sm">${esc(item.location)}</span>
    </figcaption>`;
}

function photoTile(item, box, eager) {
  const sizes = `${box.w}px`;
  const loading = eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"';
  const sources = FORMATS.map(
    (f) => `<source type="${f.type}" srcset="${esc(srcset(item, f.ext))}" sizes="${sizes}">`
  ).join("");
  return `
    <picture>
      ${sources}
      <img src="${esc(photoUrl(item, 1200, "jpg"))}" srcset="${esc(srcset(item, "jpg"))}" sizes="${sizes}"
           alt="${esc(item.title || "Aerial photo")}" ${loading} decoding="async" class="tile-media">
    </picture>`;
}

function videoTile(item) {
  const v = item.video;
  return `
    <video class="tile-media" muted loop playsinline preload="none" disablepictureinpicture
           poster="${esc(v.posterSmall || v.poster)}"></video>`;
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
      startLevel: -1,
      maxBufferLength: grid ? 8 : 30, // grid loops buffer less to save data
    });
    hls.loadSource(v.hls);
    hls.attachMedia(video);
    hlsInstances.set(video, hls);
  } else if (v.hls && video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = v.hls; // Safari / iOS: native HLS, adapts on its own
  }
}

function setupGridVideos(grid, items) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const videos = [...grid.querySelectorAll("video")];
  const itemOf = (el) => items[Number(el.closest(".tile").dataset.index)];

  // Load when within ~1 screen of view.
  const loader = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ isIntersecting, target }) => {
        if (!isIntersecting) return;
        attachVideo(target, itemOf(target));
        loader.unobserve(target);
      }),
    { rootMargin: "100% 0px" }
  );

  // Play only while crossing the middle band (central 30%) of the screen.
  const player = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ isIntersecting, target }) => {
        if (isIntersecting && !reduceMotion && !document.hidden && !document.body.classList.contains("lb-open")) {
          attachVideo(target, itemOf(target));
          target.play().catch(() => {});
        } else {
          target.pause();
        }
      }),
    { rootMargin: "-35% 0px -35% 0px", threshold: 0 }
  );

  videos.forEach((v) => {
    v.classList.add("is-loaded"); // poster shows immediately
    loader.observe(v);
    player.observe(v);
  });
  return videos;
}

// ---------- lightbox ----------

function slidesFor(items) {
  return items.map((item) => {
    if (item.type === "video") {
      return {
        type: "html",
        html: `<video class="lb-video" muted loop playsinline controls autoplay poster="${esc(item.video.poster)}"></video>`,
        caption: esc(item.title),
        thumbSrc: item.video.posterSmall || item.video.poster,
        itemRef: item,
      };
    }
    // Full-screen photo: smallest stored width that covers this screen at its pixel density
    // (original size only on very large / high-DPI screens).
    const need = Math.max(window.innerWidth, window.innerHeight * ratio(item)) * (window.devicePixelRatio || 1);
    const widths = photoWidths(item);
    const w = widths.find((x) => x >= need) || widths.at(-1);
    return { src: photoUrl(item, w, "webp"), thumbSrc: photoUrl(item, widths[0], "webp"), caption: esc(item.title) };
  });
}

function openLightbox(items, startIndex, gridVideos) {
  gridVideos.forEach((v) => v.pause());
  document.body.classList.add("lb-open");
  const lbHls = [];
  Fancybox.show(slidesFor(items), {
    startIndex,
    on: {
      done: (_fb, slide) => {
        const video = slide.el && slide.el.querySelector("video.lb-video");
        if (!video || video.dataset.attached) return;
        attachVideo(video, slide.itemRef, { grid: false });
        const h = hlsInstances.get(video);
        if (h) lbHls.push([video, h]);
        video.play().catch(() => {});
      },
      close: () => {
        lbHls.forEach(([video, h]) => {
          h.destroy();
          hlsInstances.delete(video);
        });
        document.body.classList.remove("lb-open");
      },
    },
  });
}

// ---------- render ----------

function render(items) {
  const grid = document.getElementById("gallery");
  const ratios = items.map(ratio);

  const layout = () => {
    const boxes = justify(ratios, grid.clientWidth);
    return boxes;
  };

  const boxes = layout();
  grid.innerHTML = items
    .map((item, i) => {
      const b = boxes[i];
      const body = item.type === "video" ? videoTile(item) : photoTile(item, b, i < 3);
      return `<figure class="tile" data-index="${i}" tabindex="0" role="button"
                style="width:${b.w}px;height:${b.h}px;background-color:${/^#[0-9a-f]{3,8}$/i.test(item.color) ? item.color : "#1a1a1a"}">
                ${body}${caption(item)}
              </figure>`;
    })
    .join("");

  // Fade images in once decoded (colored box shows until then).
  grid.querySelectorAll("img").forEach((img) => {
    const show = () => img.classList.add("is-loaded");
    img.complete ? show() : img.addEventListener("load", show, { once: true });
  });

  const gridVideos = setupGridVideos(grid, items);

  const open = (e) => {
    const tile = e.target.closest(".tile");
    if (!tile) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    openLightbox(items, Number(tile.dataset.index), gridVideos);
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
        tile.querySelectorAll("source, img").forEach((el) => el.setAttribute("sizes", `${b.w}px`));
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
