// Admin dashboard end-to-end check. Needs the dev server:
//   npm run dev   (site: http://localhost:8787, admin: http://admin.localhost:8787)
// Run: node tests/browser/admin.check.mjs [screenshot-dir]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, launch, run, sleep } from "./cdp.mjs";

const ADMIN = "http://admin.localhost:8787";
const SITE = "http://localhost:8787";
const token = readFileSync(".dev.vars", "utf8").match(/^JOB_TOKEN=(.+)$/m)[1].trim();
const shots = process.argv[2];

const dir = mkdtempSync(join(tmpdir(), "admin-check-"));
const stamp = new Date(Date.now() - Math.floor(Math.random() * 1e9)).toISOString().replace(/\D/g, "").slice(0, 14);
const jpg = join(dir, `dji_fly_${stamp.slice(0, 8)}_${stamp.slice(8, 14)}_0001_1_photo.jpg`);
const jpg2 = join(dir, `dji_fly_${stamp.slice(0, 8)}_${stamp.slice(8, 14)}_0002_1_photo.jpg`);
execFileSync("vips", ["black", jpg, "320", "200", "--bands", "3"]);
execFileSync("vips", ["black", jpg2, "200", "320", "--bands", "3"]);

const page = await launch();
const card = (id) => `document.querySelector('[data-id="${id}"]')`;
let id;
let ids = [];

let failed = await run([
  ["shows storage meter", async () => {
    await page.goto(ADMIN);
    await page.waitFor(`/of 9\\.5 GB used/.test(document.querySelector('#storage')?.textContent || '')`);
  }],
  ["uploads a jpg and shows processing", async () => {
    const before = await page.ev(`[...document.querySelectorAll('[data-id]')].map(e => e.dataset.id)`);
    await page.setFiles("#file-input", [jpg, jpg2]);
    await page.waitFor(`[...document.querySelectorAll('[data-id]')].length > ${before.length + 1}`, 15000);
    ids = await page.ev(`[...document.querySelectorAll('[data-id]')].map(e => e.dataset.id).filter(i => !${JSON.stringify(before)}.includes(i))`);
    id = ids[0];
    await page.waitFor(`/Processing/.test(${card(id)}?.querySelector('.status')?.textContent || '')`, 15000);
    await page.waitFor(`/Processing/.test(${card(ids[1])}?.querySelector('.status')?.textContent || '')`, 15000);
    execFileSync("python3", ["tools/encode_job.py", "--api", SITE, "--pending"], { env: { ...process.env, JOB_TOKEN: token }, stdio: "ignore" });
    await page.waitFor(`/Live/.test(${card(id)}?.querySelector('.status')?.textContent || '')`, 60000, 1000);
  }],
  ["edits title and it appears on the public /api/media", async () => {
    await page.ev(`(() => { const i = ${card(id)}.querySelector('input[name=title]'); i.focus(); i.value = 'Lagoon at dawn'; i.blur(); })()`);
    await sleep(1500);
    const { items } = await (await fetch(`${SITE}/api/media`)).json();
    assert(items.find((i) => i.id === id)?.title === "Lagoon at dawn", "title not public");
  }],
  ["escapes html in titles", async () => {
    await page.ev(`(() => { const i = ${card(id)}.querySelector('input[name=title]'); i.focus(); i.value = '<img src=x onerror=alert(1)>'; i.blur(); })()`);
    await sleep(1500);
    await page.goto(ADMIN);
    await page.waitFor(`!!${card(id)}`);
    assert(await page.ev(`!document.querySelector('img[src="x"]')`), "admin rendered raw HTML");
    assert(await page.ev(`${card(id)}.querySelector('input[name=title]').value === '<img src=x onerror=alert(1)>'`), "title not kept as text");
    await page.goto(SITE);
    await sleep(2500);
    assert(await page.ev(`!document.querySelector('img[src="x"]')`), "public gallery rendered raw HTML");
    assert(!page.errors.some((e) => e.includes("alert")), "alert fired");
  }],
  ["reorder persists after reload", async () => {
    await page.goto(ADMIN);
    await page.waitFor(`document.querySelectorAll('[data-id]').length >= 2`);
    const order = await page.ev(`[...document.querySelectorAll('[data-id]')].map(e => e.dataset.id)`);
    // drag the last card onto the first (HTML5 drag events, as a browser would fire them)
    await page.ev(`(() => {
      const cards = document.querySelectorAll('[data-id]'); const from = cards[cards.length - 1], to = cards[0];
      const dt = new DataTransfer();
      from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    await sleep(1500);
    await page.goto(ADMIN);
    await page.waitFor(`document.querySelectorAll('[data-id]').length >= 2`);
    const after = await page.ev(`[...document.querySelectorAll('[data-id]')].map(e => e.dataset.id)`);
    assert(after[0] === order[order.length - 1], `expected ${order[order.length - 1]} first, got ${after[0]}`);
  }],
  ["a dropped upload can be retried", async () => {
    await page.goto(ADMIN);
    await page.waitFor(`!!document.querySelector('#storage .meter-text')`);
    const before = await page.ev(`[...document.querySelectorAll('[data-id]')].map(n=>n.dataset.id)`);
    await page.failRequests("*/api/admin/raw/*");
    await page.setFiles("#file-input", [jpg]);
    await page.waitFor(`!!document.querySelector('#uploads button:not([hidden])')`, 15000);
    await page.stopFailing();
    await page.ev(`document.querySelector('#uploads button:not([hidden])').click()`);
    await page.waitFor(`/Processing/.test(document.querySelector('#uploads')?.textContent || '')`, 15000);
    await page.waitFor(`[...document.querySelectorAll('[data-id]')].some(n=>!${JSON.stringify(before)}.includes(n.dataset.id))`);
    const added = await page.ev(`[...document.querySelectorAll('[data-id]')].map(n=>n.dataset.id).filter(id=>!${JSON.stringify(before)}.includes(id))`);
    assert(added.length === 1, "retry created duplicate items");
    await fetch(`${ADMIN}/api/admin/items/${added[0]}`, {method:"DELETE"});
  }],
  ["delete removes item", async () => {
    if (shots) await page.screenshot(join(shots, "admin.jpg"));
    await page.ev(`${card(id)}.querySelector('.delete').click()`);
    await page.waitFor(`document.querySelector('#confirm[open]') && /delete/i.test(document.querySelector('#confirm').textContent)`);
    await page.ev(`document.querySelector('#confirm .yes').click()`);
    await page.waitFor(`!${card(id)}`);
    await page.goto(ADMIN);
    await sleep(1000);
    assert(await page.ev(`!${card(id)}`), "item came back after reload");
  }],
]);

// ---------- featured + crop (on an existing ready landscape photo) ----------
const PHOTO = "p-2025-04-09-175331-photo";
const PORTRAIT = "p-2025-04-03-144801-photo";
const adminItem = async (id = PHOTO) => (await (await fetch(`${ADMIN}/api/admin/items`)).json()).items.find((i) => i.id === id);
const resetOne = (id) => fetch(`${ADMIN}/api/admin/items/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ featured: false, crop: null }) });
const resetPhoto = async () => { await resetOne(PHOTO); await resetOne(PORTRAIT); };
const openCrop = async (id = PHOTO) => {
  await page.goto(ADMIN);
  await page.waitFor(`!!${card(id)}`);
  await page.ev(`${card(id)}.querySelector('.crop').click()`);
  await page.waitFor(`document.querySelector('#crop[open] img')?.complete && document.querySelector('#crop .crop-box').getBoundingClientRect().width > 0`);
};
const saveCrop = async () => {
  await page.ev(`document.querySelector('#crop .save').click()`);
  await page.waitFor(`!document.querySelector('#crop[open]')`);
  await sleep(800);
};
await resetPhoto();
failed += await run([
  ["feature toggle saves", async () => {
    await page.goto(ADMIN);
    await page.waitFor(`!!${card(PHOTO)}`);
    await page.ev(`${card(PHOTO)}.querySelector('.feature').click()`);
    await sleep(1000);
    await page.goto(ADMIN);
    await page.waitFor(`!!${card(PHOTO)}`);
    assert(await page.ev(`${card(PHOTO)}.querySelector('.feature').getAttribute('aria-pressed') === 'true'`), "star not on after reload");
    const { items } = await (await fetch(`${SITE}/api/media`)).json();
    assert(items.find((i) => i.id === PHOTO).featured === true, "not featured in public API");
  }],
  ["crop 1:1 saves", async () => {
    await openCrop();
    await page.ev(`document.querySelector('#crop [data-aspect="1:1"]').click()`);
    if (shots) await page.screenshot(join(shots, "crop-dialog.jpg"));
    // the frame is drawn over the visible picture: square on screen, and inside the picture
    const g = await page.ev(`(() => { const i = document.querySelector('#crop img'), b = document.querySelector('#crop .crop-box').getBoundingClientRect();
      const r = i.getBoundingClientRect(), shown = Math.min(r.width / i.naturalWidth, r.height / i.naturalHeight);
      const pw = i.naturalWidth * shown, ph = i.naturalHeight * shown, pl = r.left + (r.width - pw) / 2, pt = r.top + (r.height - ph) / 2;
      return { shape: b.width / b.height, inside: b.left >= pl - 1 && b.right <= pl + pw + 1 && b.top >= pt - 1 && b.bottom <= pt + ph + 1 }; })()`);
    assert(Math.abs(g.shape - 1) < 0.02, `1:1 frame drawn ${g.shape.toFixed(3)} on screen`);
    assert(g.inside, "frame drawn outside the picture");
    await saveCrop();
    const it = await adminItem();
    assert(it.crop, "no crop saved");
    const shape = (it.crop.w * it.width) / (it.crop.h * it.height);
    assert(Math.abs(shape - 1) < 0.01, `crop shape ${shape}`);
  }],
  ["crop drag moves frame", async () => {
    const before = (await adminItem()).crop;
    await openCrop();
    await page.ev(`(() => {
      const box = document.querySelector('#crop .crop-box'), r = box.getBoundingClientRect();
      const at = (type, dx) => box.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1, clientX: r.left + r.width / 2 + dx, clientY: r.top + r.height / 2 }));
      at('pointerdown', 0); at('pointermove', -60); at('pointermove', -120); at('pointerup', -120);
    })()`);
    await saveCrop();
    const after = (await adminItem()).crop;
    assert(after && Math.abs(after.x - before.x) > 0.02, `x unchanged: ${before.x} -> ${after?.x}`);
    assert(Math.abs(after.w - before.w) < 0.001, "drag changed the size");
  }],
  ["aspect lock never leaves the picture", async () => {
    await openCrop(PORTRAIT);
    await page.ev(`document.querySelector('#crop [data-aspect="16:9"]').click()`);
    await page.ev(`(() => {
      const box = document.querySelector('#crop .crop-box'), h = box.querySelector('[data-corner="nw"]'), r = h.getBoundingClientRect();
      const ev = (el, type, d) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1, clientX: r.left + d, clientY: r.top + d }));
      ev(h, 'pointerdown', 0); ev(box, 'pointermove', 400); ev(box, 'pointermove', 3000); ev(box, 'pointerup', 3000);
    })()`);
    await saveCrop();
    const c = (await adminItem(PORTRAIT)).crop;
    assert(c, "crop was not saved");
    assert(c.x >= 0 && c.y >= 0 && c.x + c.w <= 1 + 1e-9 && c.y + c.h <= 1 + 1e-9, `frame off the picture: ${JSON.stringify(c)}`);
  }],
  ["a failed crop save keeps the dialog open and says so", async () => {
    await openCrop();
    await page.failRequests(`*/api/admin/items/${PHOTO}`);
    await page.ev(`document.querySelector('#crop [data-aspect="1:1"]').click()`);
    await page.ev(`document.querySelector('#crop .save').click()`);
    await sleep(1000);
    await page.stopFailing();
    const st = await page.ev(`({ open: !!document.querySelector('#crop[open]'), msg: document.querySelector('#crop .crop-error')?.textContent || '' })`);
    assert(st.open, "dialog closed after a failed save");
    assert(st.msg.trim().length > 0, "no error message shown");
    await page.ev(`document.querySelector('#crop .cancel').click()`);
  }],
  ["reset clears crop", async () => {
    await openCrop();
    await page.ev(`document.querySelector('#crop .reset').click()`);
    await saveCrop();
    assert((await adminItem()).crop === null, "crop not cleared");
  }],
]);
await resetPhoto();

// clean up the second test upload
for (const extra of ids.slice(1)) await fetch(`${ADMIN}/api/admin/items/${extra}`, { method: "DELETE" });

if (page.errors.length) console.log("page errors:\n  " + page.errors.join("\n  "));
await page.close();
process.exit(failed || page.errors.length ? 1 : 0);
