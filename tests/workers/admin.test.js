import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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
    const e = { ...env, REQUIRE_ACCESS: "1" };
    const no = await worker.fetch(new Request("https://admin/api/admin/usage"), e);
    expect(no.status).toBe(401);
    const page = await worker.fetch(new Request("https://admin/"), e);
    expect(page.status).toBe(401);
    const yes = await worker.fetch(new Request("https://admin/api/admin/usage", { headers: { "Cf-Access-Jwt-Assertion": "x.y.z" } }), e);
    expect(yes.status).toBe(200);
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
});
