// Mobile viewer checks against a running local site. Run with node tests/browser/viewer-mobile.check.mjs.
import { launch, sleep, assert, run } from "./cdp.mjs";

const page = await launch({ width: 390, height: 844 });
const metrics = (width, height) => page.send("Emulation.setDeviceMetricsOverride", {
  width, height, deviceScaleFactor: 3, mobile: true,
});
const touch = (type, points) => page.send("Input.dispatchTouchEvent", {
  type, touchPoints: points.map(([x, y, id]) => ({ x, y, id })),
});
try {
  await metrics(390, 844);
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  // Supply a crop without changing the site's database.
  const data = await (await fetch("http://localhost:8787/api/media")).json();
  const photo = data.items.find((i) => i.type === "photo");
  photo.crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  page.on("Fetch.requestPaused", (p) => {
    page.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: Buffer.from(JSON.stringify(data)).toString("base64") });
  });
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/media" }] });
  await page.goto("http://localhost:8787/");
  await page.waitFor("document.querySelectorAll('.tile').length > 0", 30000);
  const failed = await run([
    ["cropped photo opens and fits in both orientations", async () => {
      await page.ev(`document.querySelector('[data-id="${photo.id}"]').click()`);
      await page.waitFor("!!document.querySelector('.is-selected .lb-photo[src]')");
      const frame = "document.querySelector('.is-selected .lb-frame').getBoundingClientRect().toJSON()";
      const portrait = await page.ev(frame);
      await metrics(844, 390);
      await sleep(400);
      const landscape = await page.ev(frame);
      assert(landscape.width <= 844 && landscape.height <= 390 && landscape.width !== portrait.width, "frame failed to refit");
      await metrics(390, 844);
      await sleep(400);
    }],
    ["pinch zooms the cropped photo", async () => {
      const r = await page.ev("document.querySelector('.is-selected .lb-frame').getBoundingClientRect().toJSON()");
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      await touch("touchStart", [[x-25,y,1],[x+25,y,2]]);
      await touch("touchMove", [[x-65,y,1],[x+65,y,2]]);
      await touch("touchEnd", []);
      const transform = await page.ev("document.querySelector('.is-selected .lb-photo-content').style.transform");
      assert(transform.includes("scale(") && !transform.includes("scale(1)"), "pinch did not zoom: " + transform);
    }],
    ["only selected video plays and poster hands off", async () => {
      await page.ev("Fancybox.close()");
      await sleep(700);
      await page.ev("document.querySelector('.tile:has(video)').click()");
      await page.waitFor("!!document.querySelector('.is-selected .lb-poster[hidden]')", 30000);
      const state = await page.ev("({playing: !document.querySelector('.is-selected .lb-video').paused, attached: document.querySelectorAll('.lb-video[data-attached]').length, grid: document.querySelectorAll('.tile video[data-attached]').length})");
      assert(state.playing && state.attached === 1 && state.grid === 0, JSON.stringify(state));
    }],
    ["slide change releases the previous video", async () => {
      await page.ev("Fancybox.getInstance().next()");
      await sleep(1000);
      const n = await page.ev("document.querySelectorAll('.lb-video[data-attached]').length");
      assert(n <= 1, "previous stream remains attached");
    }],
    ["no browser exceptions", async () => assert(!page.errors.length, page.errors.join(" | "))],
  ]);
  process.exitCode = failed ? 1 : 0;
} finally {
  await page.close();
}
