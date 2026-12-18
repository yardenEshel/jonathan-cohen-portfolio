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

// Display shape: the original shape, narrowed/widened by the admin's crop (if any).
function ratio(item) {
  const c = item.crop;
  return c ? (item.width * c.w) / (item.height * c.h) : item.width / item.height;
}

// Inline style that shows only the crop frame of a media element inside a clipping box.
function cropStyle(c) {
  if (!c) return "";
  const pct = (n) => `${+(n * 100).toFixed(4)}%`;
  return `position:absolute;max-width:none;max-height:none;width:${pct(1 / c.w)};height:${pct(1 / c.h)};left:${pct(-c.x / c.w)};top:${pct(-c.y / c.h)}`;
}

// CSS px the full (uncropped) image is drawn at when the visible frame is `w` px wide.
const drawnWidth = (crop, w) => Math.ceil(w / (crop ? crop.w : 1));

// The frame actually shown in a slot of shape `slot` (w/h): the item's own crop (or the full frame),
// trimmed evenly on two sides to fit. Neighbours of a featured item are trimmed this way.
function fitCrop(item, slot) {
  const c = item.crop || { x: 0, y: 0, w: 1, h: 1 };
  const shape = ratio(item);
  if (Math.abs(slot - shape) / shape < 0.005) return item.crop || null;
  if (slot < shape) {
    const w = c.w * (slot / shape);
    return { x: c.x + (c.w - w) / 2, y: c.y, w, h: c.h };
  }
  const h = c.h * (shape / slot);
  return { x: c.x, y: c.y + (c.h - h) / 2, w: c.w, h };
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
const MAX_PER_FEATURED_ROW = 3;
const FEATURED_SHARE = 0.65; // a featured item takes this much of its row; its neighbours are trimmed to fit
const FEATURED_MAX_H = 1.3; // ... but its row is never taller than this times the featured target height
// Breaking a featured-row rule costs this much: high enough that it only happens when the order
// leaves no other choice (e.g. the first two items both featured), but finite, so a layout always exists.
const RULE_BREAK = 1e6;

function justify(items, width) {
  const n = items.length;
  if (!n) return [];
  const ratios = items.map(ratio);
  const target = targetRowHeight(width);
  const featuredBoost = width >= 640 ? 1.6 : 1.3;
  const rowHeight = (i, j) => {
    let sum = 0;
    for (let k = i; k < j; k++) sum += ratios[k];
    return (width - GAP * (j - i - 1)) / sum;
  };

  if (n === 1) {
    const h = Math.min(rowHeight(0, 1), target * (items[0].featured ? featuredBoost : 1) * 1.5);
    return [{ index: 0, w: Math.floor(ratios[0] * h), h: Math.round(h) }];
  }

  // Cost of one row [i, j): squared log deviation from its target height (cramped rows count
  // double). Rows with a featured item aim taller, hold at most 3 items and only one featured item,
  // and are penalised when the featured item gets less than 60% of the width.
  // Geometry of row [i, j): height and each tile's (unrounded) width. A plain row keeps every
  // tile's shape. In a featured row the featured item gets FEATURED_SHARE of the width (row height
  // capped), never trimmed itself; its neighbours split the rest and are trimmed to fit.
  const geometry = (i, j) => {
    let featured = -1;
    let broken = 0;
    for (let k = i; k < j; k++) {
      if (!items[k].featured) continue;
      if (featured >= 0) broken++;
      else featured = k;
    }
    if (featured >= 0 && j - i > MAX_PER_FEATURED_ROW) broken++;
    const natural = rowHeight(i, j);
    const plain = { featured, broken, h: natural, widths: ratios.slice(i, j).map((r) => r * natural) };
    if (featured < 0 || (ratios[featured] * natural) / width >= FEATURED_SHARE) return plain;
    const avail = width - GAP * (j - i - 1);
    const h = Math.min((FEATURED_SHARE * avail) / ratios[featured], target * featuredBoost * FEATURED_MAX_H);
    const fw = ratios[featured] * h;
    let rest = 0;
    for (let k = i; k < j; k++) if (k !== featured) rest += ratios[k];
    const widths = [];
    for (let k = i; k < j; k++) widths.push(k === featured ? fw : ((avail - fw) * ratios[k]) / rest);
    return { featured, broken, h, widths };
  };

  const rowCost = (i, j) => {
    const g = geometry(i, j);
    const dev = Math.log(g.h / (g.featured >= 0 ? target * featuredBoost : target));
    let cost = dev * dev * (dev < 0 ? 2 : 1) + g.broken * RULE_BREAK;
    // trimming a neighbour costs by how far its shape is changed
    for (let k = i; k < j; k++) {
      const t = Math.log(g.widths[k - i] / g.h / ratios[k]);
      cost += t * t;
    }
    if (g.featured >= 0) {
      const share = g.widths[g.featured - i] / width;
      if (share < FEATURED_SHARE - 0.05) cost += (FEATURED_SHARE - share) * 4;
    }
    return cost;
  };

  // best[j] = lowest cost to lay out items [0, j); every row has at least 2 items
  const best = new Array(n + 1).fill(Infinity);
  const cut = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = Math.max(0, j - MAX_PER_ROW); i <= j - 2; i++) {
      const cost = best[i] + rowCost(i, j);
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
    const g = geometry(i, j);
    const h = Math.round(g.h);
    const row = [];
    for (let k = i; k < j; k++) row.push({ index: k, w: Math.floor(g.widths[k - i]), h });
    // rounding leftovers go to the last tile so the row ends exactly at the edge
    const used = row.reduce((s, b) => s + b.w, 0) + GAP * (row.length - 1);
    row[row.length - 1].w += width - used;
    // the frame each tile shows: the item's crop, trimmed if its box changed the shape
    row.forEach((b) => {
      b.crop = fitCrop(items[b.index], b.w / b.h);
      b.trimmed = b.crop !== (items[b.index].crop || null);
    });
    boxes.push(...row);
  });
  return boxes;
}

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
           poster="${esc(v.posterSmall || v.poster)}" style="${cropStyle(box.crop)}"></video>`;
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

// Size of a cropped frame that fits the lightbox (leaves room for toolbar/caption).
function frameSize(item) {
  const r = ratio(item);
  const w = Math.min(window.innerWidth * 0.94, window.innerHeight * 0.86 * r);
  return { w: Math.round(w), h: Math.round(w / r) };
}

function slidesFor(items) {
  return items.map((item) => {
    const dpr = window.devicePixelRatio || 1;
    if (item.type === "video") {
      const video = `<video class="lb-video" muted loop playsinline controls autoplay poster="${esc(item.video.poster)}" style="${cropStyle(item.crop)}"></video>`;
      const f = item.crop && frameSize(item);
      return {
        type: "html",
        html: item.crop ? `<div class="crop-frame" style="width:${f.w}px;height:${f.h}px">${video}</div>` : video,
        caption: esc(item.title),
        thumbSrc: item.video.posterSmall || item.video.poster,
        itemRef: item,
      };
    }
    // Full-screen photo: smallest stored width that covers this screen at its pixel density
    // (original size only on very large / high-DPI screens).
    const widths = photoWidths(item);
    const pick = (need) => widths.find((x) => x >= need) || widths.at(-1);
    const thumbSrc = photoUrl(item, widths[0], "webp");
    if (item.crop) {
      const f = frameSize(item);
      const src = photoUrl(item, pick(drawnWidth(item.crop, f.w) * dpr), "webp");
      return {
        type: "html",
        html: `<div class="crop-frame" style="width:${f.w}px;height:${f.h}px"><img src="${esc(src)}" alt="${esc(item.title || "Aerial photo")}" style="${cropStyle(item.crop)}"></div>`,
        thumbSrc, caption: esc(item.title),
      };
    }
    const need = Math.max(window.innerWidth, window.innerHeight * ratio(item)) * dpr;
    return { src: photoUrl(item, pick(need), "webp"), thumbSrc, caption: esc(item.title) };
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
