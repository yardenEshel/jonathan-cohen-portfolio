import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../../workers/admin/index.js";
import { insertItem } from "./helpers.js";

const api = (path, init = {}) =>
  SELF.fetch(`https://admin/api/admin/${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers || {}) },
    body: init.body && typeof init.body !== "string" && !(init.body instanceof Uint8Array) ? JSON.stringify(init.body) : init.body,
  });
const row = (id) => env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first();
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString().replace("T", " ").slice(0, 19);

describe("admin API", () => {
  it("upload refused over 9.5 GB with storage_full", async () => {
    await insertItem({ id: "v-big", type: "video", slug: "big", bytes: 9_400_000_000 });
    const res = await api("uploads", { method: "POST", body: { filename: "clip.mov", size: 200_000_000, contentType: "video/quicktime" } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("storage_full");
  });

  it("upload refused for unsupported extension (415)", async () => {
    const res = await api("uploads", { method: "POST", body: { filename: "notes.pdf", size: 10, contentType: "application/pdf" } });
    expect(res.status).toBe(415);
    await res.arrayBuffer();
  });

  it("upload then local PUT then complete -> processing", async () => {
    const res = await api("uploads", { method: "POST", body: { filename: "DJI_20250404_131334_0029_D.MOV", size: 4, contentType: "video/quicktime" } });
    expect(res.status).toBe(201);
    const { id, upload } = await res.json();
    expect(id).toMatch(/^v-/);
    expect(upload.method).toBe("PUT");
    const r = await row(id);
    expect(r).toMatchObject({ status: "uploading", raw_bytes: 4 });
    expect(r.raw_key).toBe(`raw/${id}/DJI_20250404_131334_0029_D.MOV`);
    const put = await SELF.fetch(new URL(upload.url, "https://admin").href, { method: "PUT", body: new Uint8Array([1, 2, 3, 4]) });
    expect(put.status).toBe(204);
    const done = await api(`uploads/${id}/complete`, { method: "POST" });
    expect(done.status).toBe(200);
    await done.arrayBuffer();
    expect((await row(id)).status).toBe("processing");
  });

  it("completion is repeatable and rejects a partial object", async () => {
    const { id, upload } = await (await api("uploads", { method: "POST", body: { filename: "phone.HEIC", size: 4 } })).json();
    const put = (body) => SELF.fetch(new URL(upload.url, "https://admin").href, { method: "PUT", body });
    await put(new Uint8Array([1, 2]));
    expect((await api(`uploads/${id}/complete`, { method: "POST" })).status).toBe(409);
    await put(new Uint8Array([1, 2, 3, 4]));
    expect((await api(`uploads/${id}/complete`, { method: "POST" })).status).toBe(200);
    const repeated = await api(`uploads/${id}/complete`, { method: "POST" });
    expect(await repeated.json()).toEqual({ ok: true, dispatched: null });
    expect((await row(id)).status).toBe("processing");
  });

  it.each(["jpg", "heic", "heif", "png", "tif", "tiff", "dng", "mov", "mp4", "m4v", "mkv"])("accepts %s", async (ext) => {
    const res = await api("uploads", { method: "POST", body: { filename: `phone.${ext}`, size: 1 } });
    expect(res.status).toBe(201);
  });

  it("complete without raw object -> 409 upload_missing", async () => {
    const { id } = await (await api("uploads", { method: "POST", body: { filename: "a.jpg", size: 1, contentType: "image/jpeg" } })).json();
    const res = await api(`uploads/${id}/complete`, { method: "POST" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("upload_missing");
  });

  it("stale uploading items are purged and not counted", async () => {
    const before = (await (await api("usage")).json()).usedBytes;
    await insertItem({ id: "v-stale", type: "video", slug: "pending-stale", status: "uploading", raw_bytes: 9e9, raw_key: "raw/v-stale/a.mov", created_at: hoursAgo(7) });
    await env.MEDIA.put("raw/v-stale/a.mov", "x");
    await insertItem({ id: "v-fresh", type: "video", slug: "pending-fresh", status: "uploading", raw_bytes: 1000, created_at: hoursAgo(1) });
    await insertItem({ id: "p-ready", slug: "ready", bytes: 500 });
    const usage = await (await api("usage")).json();
    expect(usage).toEqual({ usedBytes: before + 1500, limitBytes: 9_500_000_000 });
    const { items } = await (await api("items")).json();
    expect(items.map((i) => i.id)).not.toContain("v-stale");
    expect(items.map((i) => i.id)).toContain("v-fresh");
    expect(await row("v-stale")).toBeNull();
    expect(await env.MEDIA.head("raw/v-stale/a.mov")).toBeNull();
  });

  it("patch trims and caps title", async () => {
    await insertItem({ id: "p-t", slug: "t" });
    const res = await api("items/p-t", { method: "PATCH", body: { title: `  ${"x".repeat(200)}  `, location: " Krabi ", visible: false } });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(await row("p-t")).toMatchObject({ title: "x".repeat(120), location: "Krabi", visible: 0 });
  });

  it("order sets positions; unknown id 400", async () => {
    await insertItem({ id: "p-o1", slug: "o1", position: 0 });
    await insertItem({ id: "p-o2", slug: "o2", position: 1 });
    const ok = await api("order", { method: "PUT", body: { ids: ["p-o2", "p-o1"] } });
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
    expect((await row("p-o2")).position).toBe(0);
    expect((await row("p-o1")).position).toBe(1);
    const bad = await api("order", { method: "PUT", body: { ids: ["p-o1", "p-nope"] } });
    expect(bad.status).toBe(400);
    await bad.arrayBuffer();
  });

  it("delete removes media prefix and row", async () => {
    await insertItem({ id: "v-del", type: "video", slug: "del-slug" });
    await env.MEDIA.put("media/videos/del-slug/master.m3u8", "x");
    await env.MEDIA.put("media/videos/del-slug/480p/seg_000.ts", "y");
    await env.MEDIA.put("media/videos/del-slug-2/master.m3u8", "keep");
    const res = await api("items/v-del", { method: "DELETE" });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(await row("v-del")).toBeNull();
    expect((await env.MEDIA.list({ prefix: "media/videos/del-slug/" })).objects).toEqual([]);
    expect(await env.MEDIA.head("media/videos/del-slug-2/master.m3u8")).not.toBeNull();
  });

  it("site rejects unknown key; about_photo must be a ready photo", async () => {
    await insertItem({ id: "p-me", slug: "me" });
    await insertItem({ id: "v-clip", type: "video", slug: "clip" });
    const bad = await api("site", { method: "PUT", body: { secret: "x" } });
    expect(bad.status).toBe(400);
    await bad.arrayBuffer();
    const notPhoto = await api("site", { method: "PUT", body: { about_photo: "v-clip" } });
    expect(notPhoto.status).toBe(400);
    await notPhoto.arrayBuffer();
    const ok = await api("site", { method: "PUT", body: { about_photo: "p-me", contact_email: "j@example.com" } });
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
    expect(await (await api("site")).json()).toEqual({ about_photo: "p-me", contact_email: "j@example.com" });
  });

  it("REQUIRE_ACCESS rejects requests without access header", async () => {
    const e = { ...env, REQUIRE_ACCESS: "1", ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", ACCESS_AUD: "a" };
    const no = await worker.fetch(new Request("https://admin/api/admin/usage"), e);
    expect(no.status).toBe(401);
    const page = await worker.fetch(new Request("https://admin/"), e);
    expect(page.status).toBe(401);
  });

  it("presigned url used when R2 creds set", async () => {
    const e = { ...env, R2_ACCOUNT_ID: "abc123", R2_ACCESS_KEY_ID: "AKID", R2_SECRET_ACCESS_KEY: "secret" };
    const res = await worker.fetch(new Request("https://admin/api/admin/uploads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: "a.jpg", size: 10, contentType: "image/jpeg" }),
    }), e);
    expect(res.status).toBe(201);
    const { id, upload } = await res.json();
    const url = new URL(upload.url);
    expect(url.host).toBe("abc123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/portfolio-media/raw/${id}/a.jpg`);
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
  });

  it("order works with 150 items", async () => {
    const { items } = await (await api("items")).json();
    const ids = items.map((i) => i.id);
    for (let i = 0; i < 150; i += 1) {
      await insertItem({ id: `p-bulk-${i}`, slug: `bulk-${i}`, position: 1000 + i });
      ids.push(`p-bulk-${i}`);
    }
    ids.reverse();
    const res = await api("order", { method: "PUT", body: { ids } });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect((await row("p-bulk-149")).position).toBe(0);
  });

  it("upload over 5 GB refused with a plain message", async () => {
    const res = await api("uploads", { method: "POST", body: { filename: "long.mov", size: 5_400_000_000, contentType: "video/quicktime" } });
    expect(res.status).toBe(413);
    expect((await res.json()).message).toMatch(/too big/i);
  });

  it("dispatch network error still completes with dispatched:false", async () => {
    await env.MEDIA.put("raw/p-dsp/a.jpg", "x");
    await insertItem({ id: "p-dsp", slug: "pending-p-dsp", status: "uploading", raw_key: "raw/p-dsp/a.jpg", raw_bytes: 1 });
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    const res = await worker.fetch(new Request("https://admin/api/admin/uploads/p-dsp/complete", { method: "POST" }),
      { ...env, GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, dispatched: false, dispatchError: "Couldn't reach GitHub: TypeError: network down" });
    expect((await row("p-dsp")).status).toBe("processing");
  });

  for (const [status, message, want] of [
    [401, "Bad credentials", /doesn.t know this token/],
    [404, "Not Found", /can't see the repository "o\/r"/],
    [403, "Resource not accessible by personal access token", /Contents: Read and write/],
  ]) {
    it(`retry explains a GitHub ${status}`, async () => {
      await insertItem({ id: `p-gh${status}`, slug: `pending-${status}`, status: "processing", raw_key: "raw/x/a.jpg", raw_bytes: 1 });
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message }), { status }));
      const res = await worker.fetch(new Request(`https://admin/api/admin/items/p-gh${status}/retry`, { method: "POST" }),
        { ...env, GITHUB_TOKEN: "github_pat_x", GITHUB_REPO: "o/r" });
      spy.mockRestore();
      const body = await res.json();
      expect(body.dispatched).toBe(false);
      expect(body.dispatchError).toMatch(want);
    });
  }

  it("setup check names a bad GitHub token without revealing it", async () => {
    const secret = "github_pat_SECRETVALUE" + "x".repeat(93 - 22);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = url instanceof Request ? url.url : String(url);
      if (u.includes("r2.cloudflarestorage.com")) return new Response(null, { status: 200 });
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    });
    const e = { ...env, GITHUB_TOKEN: secret, GITHUB_REPO: "o/r",
      R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "b".repeat(32), R2_SECRET_ACCESS_KEY: "c".repeat(64) };
    const res = await worker.fetch(new Request("https://admin/api/admin/setup-check"), e);
    spy.mockRestore();
    const text = await res.text();
    expect(text).not.toContain("SECRETVALUE");
    const body = JSON.parse(text);
    expect(body.ok).toBe(false);
    expect(body.checks.find((c) => c.name === "Keys can write to the bucket").ok).toBe(true);
    const bad = body.checks.find((c) => !c.ok);
    expect(bad.name).toBe("Token can see the repository");
    expect(bad.detail).toMatch(/doesn.t know this token/);
  });

  it("setup check spots a pasted token with a line break and a wrong-shaped R2 key", async () => {
    const e = { ...env, GITHUB_TOKEN: "github_pat_abc\n", GITHUB_REPO: "o/r",
      R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "1f6f", R2_SECRET_ACCESS_KEY: "c".repeat(64) };
    const body = await (await worker.fetch(new Request("https://admin/api/admin/setup-check"), e)).json();
    expect(body.checks.find((c) => c.name === "GITHUB_TOKEN").detail).toMatch(/line break/);
    expect(body.checks.find((c) => c.name === "R2_ACCESS_KEY_ID").detail).toMatch(/expected shape/);
  });

  it("setup check spots a token cut off when copying", async () => {
    const e = { ...env, GITHUB_TOKEN: "github_pat_" + "a".repeat(60), GITHUB_REPO: "o/r" };
    const body = await (await worker.fetch(new Request("https://admin/api/admin/setup-check"), e)).json();
    expect(body.checks.find((c) => c.name === "GITHUB_TOKEN").detail).toMatch(/71 characters, but a complete one is 93/);
  });

  it("dispatch not configured reports dispatched:null (local dev)", async () => {
    await env.MEDIA.put("raw/p-dev/a.jpg", "x");
    await insertItem({ id: "p-dev", slug: "pending-p-dev", status: "uploading", raw_key: "raw/p-dev/a.jpg", raw_bytes: 1 });
    expect(await (await api("uploads/p-dev/complete", { method: "POST" })).json()).toEqual({ ok: true, dispatched: null });
  });

  it("retry re-dispatches a processing item; 409 for other states", async () => {
    await insertItem({ id: "p-stuck", slug: "pending-p-stuck", status: "processing", raw_key: "raw/p-stuck/a.jpg", raw_bytes: 1 });
    await insertItem({ id: "p-okay", slug: "okay" });
    const calls = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => { calls.push([String(url), JSON.parse(init.body)]); return new Response(null, { status: 204 }); });
    const e = { ...env, GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" };
    const ok = await worker.fetch(new Request("https://admin/api/admin/items/p-stuck/retry", { method: "POST" }), e);
    const bad = await worker.fetch(new Request("https://admin/api/admin/items/p-okay/retry", { method: "POST" }), e);
    spy.mockRestore();
    expect(await ok.json()).toEqual({ ok: true, dispatched: true });
    expect(calls).toEqual([["https://api.github.com/repos/o/r/dispatches", { event_type: "encode", client_payload: { item_id: "p-stuck" } }]]);
    expect(bad.status).toBe(409);
    await bad.arrayBuffer();
  });

  it("patch sets featured and crop", async () => {
    await insertItem({ id: "p-fc", slug: "fc" });
    const res = await api("items/p-fc", { method: "PATCH", body: { featured: true, crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 } } });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    const it = (await (await api("items")).json()).items.find((i) => i.id === "p-fc");
    expect(it.featured).toBe(true);
    expect(it.crop).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.6 });
  });

  it("patch crop null resets", async () => {
    await insertItem({ id: "p-fr", slug: "fr", crop: JSON.stringify({ x: 0, y: 0, w: 0.5, h: 0.5 }) });
    const res = await api("items/p-fr", { method: "PATCH", body: { crop: null } });
    expect(res.status).toBe(200);
    expect((await res.json()).crop).toBeNull();
  });

  it("patch rejects bad crop", async () => {
    await insertItem({ id: "p-fb", slug: "fb" });
    for (const crop of [{ x: 0.6, y: 0, w: 0.5, h: 1 }, { x: 0, y: 0, w: 0.01, h: 1 }, { x: -0.1, y: 0, w: 0.5, h: 1 }, { x: "a", y: 0, w: 0.5, h: 1 }, "0,0,1,1"]) {
      const res = await api("items/p-fb", { method: "PATCH", body: { crop } });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("bad_crop");
    }
  });
});
