// Public gallery behaviour against real media. Needs `npm run dev` and imported items with videos.
// Run: node tests/browser/gallery.check.mjs [screenshot-dir]   (SITE=http://... to test another server)
import { join } from "node:path";
import { assert, launch, run, sleep } from "./cdp.mjs";

const SITE = process.env.SITE || "http://localhost:8787";
const ADMIN = "http://admin.localhost:8787";
// Keep test edits in the browser response fixture. The site database stays untouched.
const fixture = await (await fetch(`${SITE}/api/media`)).json();
const patch = async (id, body) => {
  const item = fixture.items.find((i) => i.id === id);
  if (!item) throw new Error("Missing fixture item: " + id);
  Object.assign(item, body);
};
const LAND_A = "p-2025-04-09-175331-photo", LAND_B = "p-2025-04-09-175901-photo", PORTRAIT = "p-2025-04-03-144801-photo";
const FIRST = "p-2025-04-03-142941-photo", SECOND = "v-2025-04-04-112242-video", LAND_C = "p-2025-05-07-104801-photo";
const WIDE_VIDEO = "v-2025-04-04-131334-video";
const TEST_IDS = [LAND_A, LAND_B, PORTRAIT, FIRST, SECOND, LAND_C, WIDE_VIDEO];
async function resetTestItems() { for (const id of TEST_IDS) await patch(id, { featured: false, crop: null }); }

// rows of tiles: [{ top, h, tiles: [{ id, w, h, left }] }], plus grid width
const ROWS = `(() => {
  const g = document.getElementById('gallery'), gl = g.getBoundingClientRect().left, rows = {};
  g.querySelectorAll('.tile').forEach((t) => { const r = t.getBoundingClientRect();
    (rows[Math.round(r.top + scrollY)] ||= []).push({ id: t.dataset.id, w: r.width, h: r.height, left: r.left - gl, right: r.right - gl }); });
  return { W: g.clientWidth, rows: Object.values(rows).map((tiles) => ({ h: tiles[0].h, tiles })) };
})()`;
const rowOf = (layout, id) => layout.rows.find((r) => r.tiles.some((t) => t.id === id));
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
async function layoutAfter(changes, viewport) {
  await resetTestItems();
  for (const [id, body] of changes) await patch(id, body);
  if (viewport) await page.send("Emulation.setDeviceMetricsOverride", viewport);
  await page.goto(`${SITE}/`);
  await page.waitFor(`document.querySelectorAll('#gallery .tile').length > 0`);
  await sleep(1200);
  return page.ev(ROWS);
}
function assertRowsValid(layout) {
  for (const r of layout.rows) {
    assert(r.tiles.length >= 2, `lone tile row: ${JSON.stringify(r.tiles.map((t) => t.id))}`);
    assert(Math.abs(Math.max(...r.tiles.map((t) => t.right)) - layout.W) <= 2, "row doesn't end on the edge");
  }
}
const shots = process.argv[2];
const page = await launch({ width: 1440, height: 900 });
await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/media" }] });
page.on("Fetch.requestPaused", (p) => page.send("Fetch.fulfillRequest", {
  requestId: p.requestId, responseCode: 200,
  responseHeaders: [{ name: "content-type", value: "application/json" }],
  body: Buffer.from(JSON.stringify(fixture)).toString("base64"),
}));
await page.send("Network.enable");
await page.send("Network.setCacheDisabled", { cacheDisabled: true }); // /api/media is cached 60 s

const previews = `[...document.querySelectorAll('#gallery .tile-preview')].map((v) => {
  const r = v.closest('.tile').getBoundingClientRect();
  return { paused: v.paused, onScreen: r.bottom > 0 && r.top < innerHeight, loaded: !!v.src };
})`;
const streamed = `performance.getEntriesByType('resource').filter((e) => /\\.(m3u8|ts)(\\?|$)/.test(e.name)).length`;
const pswp = `portfolioViewer.lightbox.pswp`;
const closeViewer = async () => { await page.ev(`${pswp}?.close()`); await page.waitFor(`!document.querySelector('.pswp')`, 5000); };

const failed = await run([
  ["justified rows: 2+ per row, none full width, edges aligned", async () => {
    await page.goto(`${SITE}/`);
    await page.waitFor(`document.querySelectorAll('#gallery .tile').length > 0`);
    await sleep(1500);
    const rows = await page.ev(`(() => {
      const W = document.getElementById('gallery').clientWidth, rows = {};
      document.querySelectorAll('#gallery .tile').forEach((t) => { const r = t.getBoundingClientRect(); (rows[Math.round(r.top + scrollY)] ||= []).push(r); });
      const left = document.getElementById('gallery').getBoundingClientRect().left;
      return { W, n: document.querySelectorAll('#gallery .tile').length,
               rows: Object.values(rows).map((rs) => ({ count: rs.length, maxW: Math.max(...rs.map((r) => r.width)), right: Math.max(...rs.map((r) => r.right)) - left })) };
    })()`);
    if (rows.n > 1) assert(rows.rows.every((r) => r.count >= 2), `a row has one tile: ${JSON.stringify(rows.rows)}`);
    assert(rows.rows.every((r) => r.maxW < rows.W * 0.9), "a tile spans the row");
    assert(rows.rows.every((r) => Math.abs(r.right - rows.W) <= 2), `row edge off: ${JSON.stringify(rows.rows.map((r) => r.right))} vs ${rows.W}`);
  }],
  ["grid streams no video until one is opened", async () => {
    assert((await page.ev(streamed)) === 0, "grid fetched HLS");
  }],
  ["previews play only on screen", async () => {
    const H = await page.ev(`document.documentElement.scrollHeight`);
    let sawPlaying = false;
    for (let y = 0; y < H; y += 600) {
      await page.ev(`scrollTo(0, ${y})`);
      await sleep(2500);
      for (const v of await page.ev(previews)) {
        assert(v.onScreen || v.paused, `off-screen preview playing at y=${y}`);
        if (v.onScreen && !v.paused) sawPlaying = true;
      }
      if (shots && y === 0) await page.screenshot(join(shots, "gallery.jpg"));
    }
    const n = (await page.ev(previews)).length;
    assert(!n || sawPlaying, "no preview ever played");
  }],
  ["preview loops run in step", async () => {
    await page.ev(`scrollTo(0, 0)`);
    await sleep(7000); // past the first cycle start, so every ready loop is shown
    const times = await page.ev(`[...document.querySelectorAll('#gallery .tile.is-previewing .tile-preview')].filter((v) => !v.paused).map((v) => v.currentTime)`);
    if (times.length < 2) return; // nothing to compare (e.g. no preview clips locally)
    const spread = Math.max(...times.map((a) => Math.max(...times.map((b) => { const d = Math.abs(a - b) % 3; return Math.min(d, 3 - d); }))));
    assert(spread < 0.15, `loops out of step by ${spread.toFixed(2)} s: ${times.map((t) => t.toFixed(2)).join(", ")}`);
  }],
  ["viewer video plays at full-screen quality", async () => {
    await page.ev(`scrollTo(0, 0)`);
    await sleep(500);
    await page.ev(`document.querySelector('#gallery .tile.is-video').click()`);
    await page.waitFor(`(() => { const v = ${pswp}?.currSlide?.content.element?.querySelector('video'); if (!v || v.paused || !v.videoWidth) return false;
      const r = v.getBoundingClientRect(), dpr = devicePixelRatio;
      return v.videoWidth >= Math.min(r.width * dpr * 0.95, 1400) && v.videoHeight >= Math.min(r.height * dpr * 0.95, 1400); })()`, 30000, 500);
    if (shots) await page.screenshot(join(shots, "viewer-video.jpg"));
    await closeViewer();
  }],
  ["viewer photo loads a width matched to the screen", async () => {
    await page.ev(`[...document.querySelectorAll('#gallery .tile')].find((t) => !t.classList.contains('is-video') && !${JSON.stringify(fixture.items.filter((i) => i.crop).map((i) => i.id))}.includes(t.dataset.id)).click()`);
    const img = `${pswp}.currSlide.content.element.querySelector('.pswp-crop-full')`;
    await page.waitFor(`${pswp}?.currSlide?.content.element?.querySelector('.pswp-crop-full.is-loaded')?.getBoundingClientRect().width > 0`, 10000);
    const r = await page.ev(`({ src: +${img}.currentSrc.match(/\\/(\\d+)\\.\\w+$/)[1], shown: ${img}.getBoundingClientRect().width * devicePixelRatio })`);
    assert(r.src >= r.shown * 0.95 && r.src <= r.shown * 2.5, `loaded ${r.src}px for ${Math.round(r.shown)}px`);
    await closeViewer();
  }],
  ["featured row is taller and the featured tile dominates", async () => {
    const L = await layoutAfter([[LAND_A, { featured: true }]]);
    assertRowsValid(L);
    const row = rowOf(L, LAND_A);
    const others = L.rows.filter((r) => r !== row).map((r) => r.h);
    assert(row.h >= 1.4 * median(others), `featured row ${row.h} vs median ${median(others)}`);
    const t = row.tiles.find((x) => x.id === LAND_A);
    assert(t.w >= 0.55 * L.W, `featured tile only ${Math.round((t.w / L.W) * 100)}% of the row`);
    if (shots) await page.screenshot(join(shots, "featured.jpg"));
  }],
  ["featured landscape beside landscapes takes most of the row", async () => {
    const L = await layoutAfter([[LAND_B, { featured: true }]]);
    assertRowsValid(L);
    const row = rowOf(L, LAND_B);
    const t = row.tiles.find((x) => x.id === LAND_B);
    assert(t.w >= 0.6 * L.W, `featured tile only ${Math.round((t.w / L.W) * 100)}% of the row`);
    // every tile's media fills its box, undistorted (trimmed neighbours show a centred slice)
    const bad = await page.ev(`(() => { const out = [];
      document.querySelectorAll('#gallery .tile').forEach((tile) => {
        const m = tile.querySelector('.tile-media'), a = tile.getBoundingClientRect(), b = m.getBoundingClientRect();
        const nat = m.tagName === 'IMG' ? m.naturalWidth / m.naturalHeight : null;
        const covers = b.left <= a.left + 1 && b.right >= a.right - 1 && b.top <= a.top + 1 && b.bottom >= a.bottom - 1;
        const centred = Math.abs((b.left + b.right) / 2 - (a.left + a.right) / 2) < 2 && Math.abs((b.top + b.bottom) / 2 - (a.top + a.bottom) / 2) < 2;
        const shape = nat ? Math.abs(b.width / b.height - nat) / nat < 0.02 : true;
        if (!covers || !shape || (tile.dataset.trimmed && !centred)) out.push(tile.dataset.id + (covers ? '' : ' gap') + (shape ? '' : ' distorted') + (centred ? '' : ' off-centre'));
      }); return out; })()`);
    assert(!bad.length, `media problems: ${bad.join(", ")}`);
    if (shots) await page.screenshot(join(shots, "featured-trim.jpg"));
  }],
  ["two adjacent featured items get separate rows", async () => {
    const L = await layoutAfter([[LAND_A, { featured: true }], [LAND_B, { featured: true }]]);
    assertRowsValid(L);
    assert(rowOf(L, LAND_A) !== rowOf(L, LAND_B), "two featured items share a row");
  }],
  ["featured portrait row is valid", async () => {
    const L = await layoutAfter([[PORTRAIT, { featured: true }]]);
    assertRowsValid(L);
    const row = rowOf(L, PORTRAIT);
    const others = L.rows.filter((r) => r !== row).map((r) => r.h);
    assert(row.h >= 1.3 * median(others), `featured portrait row not taller: ${row.h} vs ${median(others)}`);
    assert(row.tiles.length <= 3, "featured row has more than 3 tiles");
  }],
  ["cropped tile has the crop's shape and shows the cropped area", async () => {
    const L = await layoutAfter([[LAND_A, { crop: { x: 0.5, y: 0, w: 0.5, h: 1 } }]]);
    assertRowsValid(L);
    const t = rowOf(L, LAND_A).tiles.find((x) => x.id === LAND_A);
    const want = (4032 * 0.5) / 2268;
    assert(Math.abs(t.w / t.h - want) / want < 0.03, `tile shape ${t.w / t.h} vs ${want}`);
    const off = await page.ev(`(() => { const tile = document.querySelector('[data-id="${LAND_A}"]'), img = tile.querySelector('img');
      const a = tile.getBoundingClientRect(), b = img.getBoundingClientRect(); return { left: (b.left - a.left) / a.width, w: b.width / a.width }; })()`);
    assert(Math.abs(off.left + 1) < 0.02 && Math.abs(off.w - 2) < 0.02, `image offset ${JSON.stringify(off)}`);
  }],
  ["cropped photo stays sharp", async () => {
    await page.waitFor(`(() => { const i = document.querySelector('[data-id="${LAND_A}"] img'); return i.complete && i.currentSrc; })()`);
    const r = await page.ev(`(() => { const i = document.querySelector('[data-id="${LAND_A}"] img');
      return { src: +i.currentSrc.match(/\\/(\\d+)\\.\\w+$/)[1], shown: i.getBoundingClientRect().width * devicePixelRatio }; })()`);
    assert(r.src >= r.shown * 0.95, `loaded ${r.src}px for ${Math.round(r.shown)}px`);
  }],
  ["viewer shows the crop, as sharp as the uncropped photo at every zoom", async () => {
    await page.ev(`document.querySelector('[data-id="${LAND_A}"]').click()`);
    const box = `${pswp}.currSlide.content.element`, full = `${box}.querySelector('.pswp-crop-full')`;
    await page.waitFor(`!!${pswp}?.currSlide?.content.element?.querySelector('.pswp-crop-full.is-loaded')`, 10000);
    await sleep(800);
    const shape = await page.ev(`(() => { const f = ${box}.getBoundingClientRect(); return f.width / f.height; })()`);
    const want = (4032 * 0.5) / 2268;
    assert(Math.abs(shape - want) / want < 0.03, `viewer crop shape ${shape} vs ${want}`);
    const sharp = `(() => { const f = ${full}; return { src: +f.currentSrc.match(/\\/(\\d+)\\.\\w+$/)[1], need: Math.min(4032, f.getBoundingClientRect().width * devicePixelRatio) }; })()`;
    await page.waitFor(`(() => { const r = ${sharp}; return r.src >= r.need * 0.95; })()`, 8000).catch(() => {});
    let r = await page.ev(sharp);
    assert(r.src >= r.need * 0.95, `fit: loaded ${r.src}px for ${Math.round(r.need)}px`);
    await page.ev(`${pswp}.currSlide.zoomTo(${pswp}.currSlide.zoomLevels.max, { x: innerWidth / 2, y: innerHeight / 2 }, 0)`);
    await page.waitFor(`(() => { const r = ${sharp}; return r.src >= r.need * 0.95; })()`, 15000).catch(() => {});
    r = await page.ev(sharp);
    assert(r.src >= r.need * 0.95, `max zoom: loaded ${r.src}px for ${Math.round(r.need)}px`);
    await closeViewer();
  }],
  ["first two items featured: gallery doesn't collapse", async () => {
    const L = await layoutAfter([[FIRST, { featured: true }], [SECOND, { featured: true }]]);
    assertRowsValid(L);
    assert(L.rows.length >= 3, `only ${L.rows.length} row(s)`);
    assert(Math.min(...L.rows.map((r) => r.h)) >= 150, `a row is ${Math.round(Math.min(...L.rows.map((r) => r.h)))}px tall`);
  }],
  ["three featured in a row: gallery doesn't collapse", async () => {
    const L = await layoutAfter([[LAND_A, { featured: true }], [LAND_B, { featured: true }], [LAND_C, { featured: true }]]);
    assertRowsValid(L);
    assert(L.rows.length >= 3, `only ${L.rows.length} row(s)`);
    assert(Math.min(...L.rows.map((r) => r.h)) >= 150, `a row is ${Math.round(Math.min(...L.rows.map((r) => r.h)))}px tall`);
  }],
  ["viewer cropped video shows the cropped area", async () => {
    await layoutAfter([[WIDE_VIDEO, { crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } }]]);
    await page.ev(`document.querySelector('[data-id="${WIDE_VIDEO}"]').click()`);
    await page.waitFor(`!!${pswp}?.currSlide?.content.element?.querySelector('video')`, 10000);
    await sleep(800);
    const r = await page.ev(`(() => { const f = ${pswp}.currSlide.content.element, v = f.querySelector('video');
      const a = f.getBoundingClientRect(), b = v.getBoundingClientRect(); return { h: b.height / a.height, w: b.width / a.width, top: (b.top - a.top) / a.height }; })()`);
    await closeViewer();
    assert(Math.abs(r.h - 2) < 0.03 && Math.abs(r.w - 2) < 0.03 && Math.abs(r.top + 0.5) < 0.03, `video box ${JSON.stringify(r)}`);
  }],
  ["phone viewport rows valid with a featured item", async () => {
    const L = await layoutAfter([[LAND_A, { featured: true }]], { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    assertRowsValid(L);
    if (shots) await page.screenshot(join(shots, "featured-phone.jpg"));
    await page.send("Emulation.clearDeviceMetricsOverride");
    await resetTestItems();
  }],
  ["no console errors", async () => {
    assert(page.errors.length === 0, page.errors.join(" | "));
  }],
]);

await page.close();
process.exit(failed ? 1 : 0);
