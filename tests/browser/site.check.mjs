// Public pages read /api/site and /api/media. Needs `npm run dev`.
// Run: node tests/browser/site.check.mjs [screenshot-dir]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, launch, run, sleep } from "./cdp.mjs";

const SITE = "http://localhost:8787";
const ADMIN = "http://admin.localhost:8787";
const token = readFileSync(".dev.vars", "utf8").match(/^JOB_TOKEN=(.+)$/m)[1].trim();
const shots = process.argv[2];
const admin = (path, method = "GET", body) =>
  fetch(`${ADMIN}/api/admin/${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) }).then((r) => r.json());

// one real photo, imported through the job API like the migration does
const dir = mkdtempSync(join(tmpdir(), "site-check-"));
const jpg = join(dir, "dji_fly_20240101_090000_0001_1_photo.jpg");
execFileSync("vips", ["gaussnoise", jpg, "900", "600"]);
const before = new Set((await admin("items")).items.map((i) => i.id));
execFileSync("python3", ["tools/encode_job.py", "--api", SITE, "--import", jpg], { env: { ...process.env, JOB_TOKEN: token }, stdio: "ignore" });
const photo = (await admin("items")).items.find((i) => !before.has(i.id));
const saved = await admin("site");
await admin("site", "PUT", {
  about_text: "First paragraph about flying.\n\nSecond <b>paragraph</b>.",
  about_photo: photo.id, contact_email: "jonathan@example.com", instagram: "https://instagram.com/example", facebook: "",
});

const page = await launch();
const failed = await run([
  ["about page shows text from /api/site", async () => {
    await page.goto(`${SITE}/dist/about_me.html`);
    await page.waitFor(`document.querySelectorAll('[data-site="about_text"] p').length === 2`);
    assert(await page.ev(`document.querySelector('[data-site="about_text"] p:last-child').textContent === 'Second <b>paragraph</b>.'`), "text not kept as text");
    assert(await page.ev(`!document.querySelector('[data-site="about_text"] b')`), "HTML was rendered");
    assert(!(await page.ev(`document.body.textContent.includes('Sophia')`)), "template bio still there");
    await page.waitFor(`!!document.querySelector('[data-site-photo] img')?.currentSrc.includes(${JSON.stringify(photo.photo.base)})`);
    if (shots) await page.screenshot(join(shots, "about.jpg"));
  }],
  ["contact page mailto uses contact_email", async () => {
    await page.goto(`${SITE}/dist/contact.html`);
    await page.waitFor(`document.querySelector('[data-site="contact_email"]')?.getAttribute('href') === 'mailto:jonathan@example.com'`);
    assert(await page.ev(`!document.querySelector('form')`), "template form still there");
    if (shots) await page.screenshot(join(shots, "contact.jpg"));
  }],
  ["empty social link hidden", async () => {
    assert(await page.ev(`document.querySelector('[data-site-link="instagram"]').href === 'https://instagram.com/example'`), "instagram href");
    assert(await page.ev(`!document.querySelector('[data-site-link="instagram"]').hidden`), "instagram hidden");
    assert(await page.ev(`document.querySelector('[data-site-link="facebook"]').hidden`), "facebook shown though empty");
  }],
  ["footer has no hard-coded template links", async () => {
    for (const path of ["/", "/dist/about_me.html", "/dist/contact.html"]) {
      await page.goto(`${SITE}${path}`);
      await sleep(1000);
      const stray = await page.ev(`[...document.querySelectorAll('footer a')].filter((a) => !a.dataset.siteLink && !a.hidden).map((a) => a.href)`);
      assert(stray.length === 0, `${path}: ${stray.join(", ")}`);
    }
  }],
  ["gallery loads from /api/media", async () => {
    await page.goto(`${SITE}/`);
    await page.waitFor(`[...document.querySelectorAll('#gallery img')].some(i => i.currentSrc.includes(${JSON.stringify(photo.photo.base)}) && i.complete && i.naturalWidth > 0)`);
  }],
]);

// restore previous settings and remove the test photo
await admin("site", "PUT", Object.fromEntries(["about_text", "about_photo", "contact_email", "instagram", "facebook"].map((k) => [k, saved[k] || ""])));
await admin(`items/${photo.id}`, "DELETE");
if (page.errors.length) console.log("page errors:\n  " + page.errors.join("\n  "));
await page.close();
process.exit(failed || page.errors.length ? 1 : 0);
