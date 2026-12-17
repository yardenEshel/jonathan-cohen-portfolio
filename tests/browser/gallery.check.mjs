// Public gallery behaviour against real media. Needs `npm run dev` and imported items with videos.
// Run: node tests/browser/gallery.check.mjs [screenshot-dir]
import { join } from "node:path";
import { assert, launch, run, sleep } from "./cdp.mjs";

const SITE = "http://localhost:8787";
const shots = process.argv[2];
const page = await launch({ width: 1440, height: 900 });

const videos = `[...document.querySelectorAll('#gallery video')].map((v) => {
  const r = v.getBoundingClientRect();
  return { paused: v.paused, mid: r.top < innerHeight * 0.65 && r.bottom > innerHeight * 0.35,
           onScreen: r.bottom > 0 && r.top < innerHeight, w: Math.round(r.width), vw: v.videoWidth, vh: v.videoHeight };
})`;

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
  ["only videos in the middle band play", async () => {
    const H = await page.ev(`document.documentElement.scrollHeight`);
    let sawMidPlaying = false;
    for (let y = 0; y < H; y += 600) {
      await page.ev(`scrollTo(0, ${y})`);
      await sleep(3500);
      const vs = await page.ev(videos);
      for (const v of vs) {
        assert(!(!v.mid && !v.paused), `video outside the middle is playing at y=${y}`);
        if (v.mid && !v.paused) sawMidPlaying = true;
      }
      if (shots && y === 0) await page.screenshot(join(shots, "gallery.jpg"));
    }
    assert(sawMidPlaying, "no video ever played in the middle band");
  }],
  ["grid videos load a level sized to the tile", async () => {
    const vs = (await page.ev(videos)).filter((v) => v.vw);
    assert(vs.length > 0, "no decoded grid video");
    for (const v of vs) assert(Math.min(v.vw, v.vh) <= 1080, `grid tile ${v.w}px decoded ${v.vw}x${v.vh}`);
  }],
  ["lightbox video plays at full-screen quality", async () => {
    await page.ev(`scrollTo(0, 0)`);
    await sleep(800);
    await page.ev(`[...document.querySelectorAll('#gallery .tile')].find((t) => t.querySelector('video')).click()`);
    await page.waitFor(`(() => { const v = document.querySelector('.lb-video'); if (!v || v.paused || !v.videoWidth) return false;
      const r = v.getBoundingClientRect(), dpr = devicePixelRatio;
      return v.videoWidth >= r.width * dpr * 0.95 && v.videoHeight >= r.height * dpr * 0.95; })()`, 30000, 500); // level covers the shown size
    await page.ev(`Fancybox.close()`);
    await sleep(800);
  }],
  ["lightbox photo loads a width matched to the screen", async () => {
    await page.ev(`[...document.querySelectorAll('#gallery .tile')].find((t) => t.querySelector('img') && !t.querySelector('video')).click()`);
    await page.waitFor(`!!document.querySelector('.fancybox__slide.is-selected img')?.complete`, 10000);
    const w = await page.ev(`+document.querySelector('.fancybox__slide.is-selected img').currentSrc.match(/\\/(\\d+)\\.webp/)?.[1]`);
    assert(w >= 1200 && w <= 2400, `lightbox photo width ${w}`);
    await page.ev(`Fancybox.close()`);
  }],
  ["no console errors", async () => {
    assert(page.errors.length === 0, page.errors.join(" | "));
  }],
]);

await page.close();
process.exit(failed ? 1 : 0);
