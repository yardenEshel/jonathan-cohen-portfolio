// Mobile viewer checks (PhotoSwipe) against a running local site, on an emulated Android-style phone.
// iPhone (iOS's own video player) is checked in the iOS Simulator; see docs/testing.md.
// Run: node tests/browser/viewer-mobile.check.mjs   (SITE=http://... to test another server)
import { launch, sleep, assert, run } from "./cdp.mjs";

const SITE = process.env.SITE || "http://localhost:8787";
const page = await launch({ width: 390, height: 844 });
const metrics = (width, height) => page.send("Emulation.setDeviceMetricsOverride", {
  width, height, deviceScaleFactor: 3, mobile: true,
});
const touch = (type, points) => page.send("Input.dispatchTouchEvent", {
  type, touchPoints: points.map(([x, y, id]) => ({ x, y, id })),
});
const pswp = "portfolioViewer.lightbox.pswp";
const slide = `${pswp}.currSlide.content.element`;
try {
  await metrics(390, 844);
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  // Supply a crop without changing the site's database.
  const data = await (await fetch(`${SITE}/api/media`)).json();
  const photo = data.items.find((i) => i.type === "photo");
  photo.crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  page.on("Fetch.requestPaused", (p) => {
    page.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: Buffer.from(JSON.stringify(data)).toString("base64") });
  });
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/media" }] });
  await page.goto(`${SITE}/`);
  await page.waitFor("document.querySelectorAll('.tile').length > 0", 30000);
  const failed = await run([
    ["cropped photo opens and refits in both orientations", async () => {
      await page.ev(`document.querySelector('[data-id="${photo.id}"]').click()`);
      // Loaded *and* attached: the slide can finish loading just before PhotoSwipe puts it on screen.
      await page.waitFor(`${pswp}?.currSlide?.content.element?.querySelector('.pswp-crop-full.is-loaded')?.getBoundingClientRect().width > 0`, 15000);
      const box = `${slide}.getBoundingClientRect().toJSON()`;
      const portrait = await page.ev(box);
      assert(Math.abs(portrait.width - 390) < 2, `portrait width ${portrait.width}`);
      await metrics(844, 390);
      await sleep(600);
      const landscape = await page.ev(box);
      assert(Math.abs(landscape.height - 390) < 2 && landscape.width <= 844, `landscape box ${JSON.stringify(landscape)}`);
      // Rotation must not lose the image (the old viewer rebuilt slides and went blank).
      assert(await page.ev(`!!${slide}.querySelector('.pswp-crop-full.is-loaded')`), "image lost on rotate");
      await metrics(390, 844);
      await sleep(600);
    }],
    ["pinch zooms the cropped photo and loads a sharper file", async () => {
      const r = await page.ev(`${slide}.getBoundingClientRect().toJSON()`);
      const before = await page.ev(`${slide}.querySelector('.pswp-crop-full').currentSrc`);
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      await touch("touchStart", [[x - 25, y, 1], [x + 25, y, 2]]);
      for (let d = 35; d <= 145; d += 10) await touch("touchMove", [[x - d, y, 1], [x + d, y, 2]]);
      await touch("touchEnd", []);
      await sleep(600);
      const zoom = await page.ev(`${pswp}.currSlide.currZoomLevel / ${pswp}.currSlide.zoomLevels.initial`);
      assert(zoom > 1.5, `pinch zoom ${zoom}`);
      const largest = `${photo.photo.base}/${photo.photo.widths.at(-1)}.`;
      if (!before.includes(largest)) await page.waitFor(`${slide}.querySelector('.pswp-crop-full').currentSrc !== ${JSON.stringify(before)}`, 15000);
    }],
    ["viewer has no buttons; a tap while zoomed zooms out, a tap at fit closes", async () => {
      const buttons = await page.ev("[...document.querySelectorAll('.pswp button, .pswp .pswp__counter')].filter((b) => b.offsetParent).length");
      assert(buttons === 0, `${buttons} visible buttons`);
      const zoomed = await page.ev(`${pswp}.currSlide.currZoomLevel > ${pswp}.currSlide.zoomLevels.initial`);
      assert(zoomed, "expected to still be zoomed from the pinch check");
      const tap = async () => { await touch("touchStart", [[195, 422, 1]]); await touch("touchEnd", []); await sleep(800); };
      await tap();
      assert(await page.ev(`!!document.querySelector('.pswp') && Math.abs(${pswp}.currSlide.currZoomLevel - ${pswp}.currSlide.zoomLevels.initial) < 0.01`), "tap while zoomed did not zoom out");
      await tap();
      await page.waitFor("!document.querySelector('.pswp')", 3000);
      await page.ev(`document.querySelector('[data-id="${photo.id}"]').click()`); // reopen for the next check
      await page.waitFor(`!!${pswp}?.opener.isOpen`, 5000);
    }],
    ["video opens in the viewer, plays, and only one stream is attached", async () => {
      await page.ev(`${pswp}.close()`);
      await page.waitFor("!document.querySelector('.pswp')", 5000);
      await page.ev("document.querySelector('.tile.is-video').click()");
      await page.waitFor(`(() => { const v = ${pswp}?.currSlide?.content.element?.querySelector('video'); return v && !v.paused && v.videoWidth > 0 && ${slide}.querySelector('.pswp-video-still').hidden; })()`, 30000);
      const state = await page.ev(`({ still: ${slide}.querySelector('.pswp-video-still').hidden, controls: ${slide}.querySelector('video').controls,
        attached: document.querySelectorAll('.pswp video[data-attached]').length,
        previewsPlaying: [...document.querySelectorAll('.tile-preview')].filter((v) => !v.paused).length })`);
      assert(state.still && !state.controls && state.attached === 1 && state.previewsPlaying === 0, JSON.stringify(state));
    }],
    ["video keeps playing through rotation", async () => {
      await metrics(844, 390);
      await sleep(1500);
      const s = await page.ev(`(() => { const v = ${slide}.querySelector('video'), r = ${slide}.getBoundingClientRect(); return { playing: !v.paused, t: v.currentTime, h: r.height }; })()`);
      assert(s.playing && Math.abs(s.h - 390) < 2, JSON.stringify(s));
      await metrics(390, 844);
      await sleep(600);
    }],
    ["swiping away releases the video stream", async () => {
      await page.ev(`${pswp}.next()`);
      await sleep(1200);
      const n = await page.ev("document.querySelectorAll('.pswp video[data-attached]').length");
      assert(n === 0 || (await page.ev(`!!${slide}.querySelector('video')`)), "previous stream remains attached");
    }],
    ["closing resumes the grid previews", async () => {
      await page.ev(`${pswp}.close()`);
      await page.waitFor("!document.querySelector('.pswp')", 5000);
      await page.ev("scrollTo(0, 0)");
      await page.waitFor("[...document.querySelectorAll('.tile-preview')].some((v) => !v.paused)", 8000).catch(() => {});
      const n = await page.ev("document.querySelectorAll('.tile-preview').length");
      if (n) assert(await page.ev("[...document.querySelectorAll('.tile-preview')].some((v) => !v.paused)"), "previews stayed paused");
    }],
    ["no browser exceptions", async () => assert(!page.errors.length, page.errors.join(" | "))],
  ]);
  process.exitCode = failed ? 1 : 0;
} finally {
  await page.close();
}
