// Run against a disposable admin instance with at least two live items.
// ADMIN_URL=http://localhost:18947 node tests/browser/arrange.check.mjs
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { launch, assert, run, sleep } from "./cdp.mjs";
const admin = process.env.ADMIN_URL;
if (!admin) throw new Error("Set ADMIN_URL to a disposable admin instance.");
const api = async (path, method = "GET", body) => {
  const r = await fetch(admin + "/api/admin/" + path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
};
const original = await api("items");
const site = await api("site");
const live = original.items.filter((it) => it.status === "ready" && it.visible);
if (live.length < 2) throw new Error("Two live items required.");
// Serve the real public pages against the disposable settings endpoint.
// This avoids changing the deployed site or waiting for its shared cache.
const files = new Set(["/index.html", "/dist/about_me.html", "/dist/contact.html", "/js/site.js"]);
const publicServer = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/api/site") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(await api("site")));
  }
  if (path === "/api/media") {
    res.setHeader("content-type", "application/json");
    return res.end('{"items":[]}');
  }
  const file = path === "/" ? "/index.html" : path;
  if (!files.has(file)) { res.writeHead(404); return res.end(); }
  res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html");
  res.end(await readFile("." + file));
});
await new Promise((resolve) => publicServer.listen(0, "127.0.0.1", resolve));
const publicUrl = process.env.SITE_URL || "http://127.0.0.1:" + publicServer.address().port;
const page = await launch({ width: 390, height: 844 });
const touch = (type, x, y) => page.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
const center = (selector) => page.ev(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); n.scrollIntoView({block:'center'}); const r = n.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
let failed = 0;
try {
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  failed = await run([
    ["touch drag to end preserves other slots and survives reload", async () => {
      await page.goto(admin);
      await page.waitFor("!!document.querySelector('#arrange-toggle')");
      await page.ev("document.querySelector('#arrange-toggle').click()");
      await page.waitFor("document.querySelectorAll('.preview-tile').length >= 2");
      if (process.env.SITE_URL) {
        // Prime the browser cache before the move.
        await page.goto(publicUrl);
        await page.ev("fetch('/api/media').then(r => r.json())");
        await page.goto(admin);
        await page.waitFor("!!document.querySelector('#arrange-toggle')");
        await page.ev("document.querySelector('#arrange-toggle').click()");
      }
      const first = live[0].id;
      const p = await center(`[data-preview-id="${first}"] .move-handle`);
      await touch("touchStart", p.x, p.y);
      // Scroll while the pointer remains captured, as edge scrolling would do.
      await page.ev("document.querySelector('.preview-end').scrollIntoView({block:'center'})");
      await sleep(200);
      const q = await center(".preview-end");
      await touch("touchMove", q.x, q.y);
      await touch("touchEnd");
      await page.waitFor("document.querySelector('#order-msg').textContent === 'Order saved.'");
      await page.goto(admin);
      await page.waitFor("!!document.querySelector('#arrange-toggle')");
      await page.ev("document.querySelector('#arrange-toggle').click()");
      await page.waitFor("document.querySelectorAll('.preview-tile').length >= 2");
      const after = await api("items");
      const expected = [...live.slice(1), live[0]];
      let i = 0;
      const slots = original.items.map((it) => it.status === "ready" && it.visible ? expected[i++].id : it.id);
      assert(after.items.map((it) => it.id).join() === slots.join(), "complete order differs");
      assert(await page.ev("[...document.querySelectorAll('.preview-tile')].at(-1).dataset.previewId") === first, "preview order not persisted");
      if (process.env.SITE_URL) {
        await sleep(61000); // Public API caches responses for 60 seconds.
        await page.goto(publicUrl);
        const ids = await page.ev("fetch('/api/media').then(r => r.json()).then(d => d.items.map(i => i.id))");
        assert(ids.join() === expected.map((it) => it.id).join(), "public order did not update after cache expiry");
      }
    }],
    ["move buttons and social removal save", async () => {
      await page.ev("document.querySelector('.preview-tile .preview-actions button:last-child').click()");
      await page.waitFor("document.querySelector('#order-msg').textContent === 'Order saved.'");
      const key = ["instagram", "facebook", "linkedin", "behance", "twitter"].find((k) => site[k]);
      if (!key) throw new Error("A configured social link is required.");
      await page.ev(`document.querySelector('[data-field="${key}"]').click(); document.querySelector('#site-form button[type=submit]').click()`);
      await page.waitFor("document.querySelector('#site-msg').textContent === 'Saved.'");
      const next = await api("site");
      assert(!next[key], "removed link still present");
      for (const k of ["instagram", "facebook", "linkedin", "behance", "twitter"].filter((k) => k !== key)) assert(next[k] === site[k], "other link changed");
      const checkIcons = async (removed) => {
        for (const path of ["/", "/dist/about_me.html", "/dist/contact.html"]) {
          await page.goto(publicUrl + path);
          await page.waitFor(`document.querySelector('[data-site-link="${key}"]')?.hidden === ${removed}`, 15000);
          for (const other of ["instagram", "facebook", "linkedin", "behance", "twitter"].filter((k) => k !== key && site[k])) {
            assert(await page.ev(`!document.querySelector('[data-site-link="${other}"]').hidden`), path + " hid " + other);
          }
        }
      };
      await checkIcons(true);
      await api("site", "PUT", { [key]: site[key] });
      await checkIcons(false);
      assert((await api("site"))[key] === site[key], "link not restored");
    }],
  ]);
} finally {
  await api("order", "PUT", { ids: original.items.map((it) => it.id) });
  if (Object.keys(site).length) await api("site", "PUT", site);
  await page.close();
  await new Promise((resolve) => publicServer.close(resolve));
}
process.exitCode = failed ? 1 : 0;
