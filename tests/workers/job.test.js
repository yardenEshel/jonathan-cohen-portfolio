import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../workers/site/index.js";
import { insertItem } from "./helpers.js";

const AUTH = { Authorization: "Bearer test-job-token" };
const job = (path, init = {}) => SELF.fetch(`https://x/api/job/${path}`, { ...init, headers: { ...AUTH, ...(init.headers || {}) } });
const row = (id) => env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first();

describe("job API", () => {
  it("job routes reject missing or wrong token", async () => {
    expect((await SELF.fetch("https://x/api/job/pending")).status).toBe(401);
    expect((await SELF.fetch("https://x/api/job/pending", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("job routes 503 when JOB_TOKEN unset", async () => {
    const res = await worker.fetch(new Request("https://x/api/job/pending", { headers: AUTH }), { ...env, JOB_TOKEN: undefined });
    expect(res.status).toBe(503);
  });

  it("pending lists processing items only", async () => {
    await insertItem({ id: "v-p1", type: "video", slug: "pending-v-p1", status: "processing", raw_key: "raw/v-p1.mov", raw_bytes: 5 });
    await insertItem({ id: "p-r1", slug: "r1", status: "ready" });
    const { items } = await (await job("pending")).json();
    expect(items).toEqual([{ id: "v-p1", type: "video", raw_key: "raw/v-p1.mov" }]);
  });

  it("raw streams the uploaded original", async () => {
    await insertItem({ id: "v-raw", type: "video", slug: "pending-v-raw", status: "processing", raw_key: "raw/v-raw.mov", raw_bytes: 3 });
    await env.MEDIA.put("raw/v-raw.mov", new Uint8Array([7, 8, 9]));
    const res = await job("raw/v-raw");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));
  });

  it("PUT media writes object readable via GET /media", async () => {
    await insertItem({ id: "v-s1", type: "video", slug: "s1", status: "processing" });
    const put = await job("media/videos/s1/master.m3u8", { method: "PUT", body: "#EXTM3U", headers: { "X-Item-Id": "v-s1" } });
    expect(put.status).toBe(204);
    const res = await SELF.fetch("https://x/media/videos/s1/master.m3u8");
    expect(await res.text()).toBe("#EXTM3U");
  });

  it("complete marks ready, stores paths, deletes raw", async () => {
    await insertItem({ id: "v-c1", type: "video", slug: "2025-04-04-131334-video", status: "processing", raw_key: "raw/v-c1.mov", raw_bytes: 500 });
    await env.MEDIA.put("raw/v-c1.mov", "raw");
    const paths = { video: { hls: "media/videos/2025-04-04-131334-video/master.m3u8", poster: "p", posterSmall: "ps" } };
    const res = await job("complete/v-c1", { method: "POST", body: JSON.stringify({
      slug: "2025-04-04-131334-video", width: 3840, height: 2160, color: "#547776", paths, bytes: 1234, captured_at: "2025-04-04T13:13:34" }) });
    expect(res.status).toBe(200);
    const r = await row("v-c1");
    expect(r).toMatchObject({ status: "ready", slug: "2025-04-04-131334-video", width: 3840, height: 2160, color: "#547776", bytes: 1234, raw_bytes: 0, raw_key: null });
    expect(JSON.parse(r.paths)).toEqual(paths);
    expect(await env.MEDIA.head("raw/v-c1.mov")).toBeNull();
  });

  it("complete on deleted item returns 410 and cleans media", async () => {
    await env.MEDIA.put("media/videos/gone-slug/master.m3u8", "x");
    await env.MEDIA.put("media/videos/gone-slug/1080p/seg_000.ts", "y");
    await env.MEDIA.put("media/videos/gone-slug-2/master.m3u8", "keep");
    const res = await job("complete/v-gone", { method: "POST", body: JSON.stringify({
      slug: "gone-slug", width: 1, height: 1, color: "#000000", paths: {}, bytes: 1 }) });
    expect(res.status).toBe(410);
    expect(await env.MEDIA.head("media/videos/gone-slug/master.m3u8")).toBeNull();
    expect(await env.MEDIA.head("media/videos/gone-slug/1080p/seg_000.ts")).toBeNull();
    expect(await env.MEDIA.head("media/videos/gone-slug-2/master.m3u8")).not.toBeNull();
  });

  it("fail removes raw and frees usage", async () => {
    await insertItem({ id: "v-f1", type: "video", slug: "pending-v-f1", status: "processing", raw_key: "raw/v-f1.mov", raw_bytes: 900 });
    await env.MEDIA.put("raw/v-f1.mov", "raw");
    const res = await job("fail/v-f1", { method: "POST", body: JSON.stringify({ error: "HDR/10-bit source" }) });
    expect(res.status).toBe(200);
    expect(await row("v-f1")).toMatchObject({ status: "failed", error: "HDR/10-bit source", raw_bytes: 0, raw_key: null });
    expect(await env.MEDIA.head("raw/v-f1.mov")).toBeNull();
  });

  it("import with existing slug gets suffix", async () => {
    await insertItem({ id: "p-2025-04-03-142941-photo", slug: "2025-04-03-142941-photo" });
    const res = await job("items", { method: "POST", body: JSON.stringify({ type: "photo", slug: "2025-04-03-142941-photo", captured_at: "2025-04-03T14:29:41" }) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ id: "p-2025-04-03-142941-photo-2", slug: "2025-04-03-142941-photo-2" });
    expect(await row(body.id)).toMatchObject({ status: "processing", type: "photo" });
  });

  it("claim reserves a unique slug before any upload (same-second clash)", async () => {
    await insertItem({ id: "p-first", slug: "2025-06-01-101010-photo" });
    await insertItem({ id: "p-u2", slug: "pending-p-u2", status: "processing", raw_key: "raw/p-u2/a.jpg", raw_bytes: 1 });
    const res = await job("claim/p-u2", { method: "POST", body: JSON.stringify({ slug: "2025-06-01-101010-photo" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: "2025-06-01-101010-photo-2" });
    expect((await row("p-u2")).slug).toBe("2025-06-01-101010-photo-2");
    const again = await job("claim/p-u2", { method: "POST", body: JSON.stringify({ slug: "2025-06-01-101010-photo" }) });
    expect(await again.json()).toEqual({ slug: "2025-06-01-101010-photo-2" });
  });

  it("claim on deleted item is 410", async () => {
    const res = await job("claim/p-nope", { method: "POST", body: JSON.stringify({ slug: "x" }) });
    expect(res.status).toBe(410);
    await res.arrayBuffer();
  });

  it("PUT media refused unless the item owns the folder and is processing", async () => {
    await insertItem({ id: "v-own", type: "video", slug: "own-slug", status: "processing" });
    await insertItem({ id: "v-done", type: "video", slug: "done-slug", status: "ready" });
    const put = (key, id) => job(`media/videos/${key}`, { method: "PUT", body: "x", headers: id ? { "X-Item-Id": id } : {} });
    for (const [key, id] of [["own-slug/a.ts", undefined], ["own-slug/a.ts", "v-gone"], ["done-slug/a.ts", "v-done"], ["done-slug/a.ts", "v-own"]]) {
      const res = await put(key, id);
      expect([409, 410]).toContain(res.status);
      await res.arrayBuffer();
    }
    expect(await env.MEDIA.head("media/videos/own-slug/a.ts")).toBeNull();
    expect(await env.MEDIA.head("media/videos/done-slug/a.ts")).toBeNull();
  });

  it("deleted item's late complete does not wipe a newer item that reused the slug", async () => {
    await insertItem({ id: "v-new", type: "video", slug: "reused-slug", status: "ready" });
    await env.MEDIA.put("media/videos/reused-slug/master.m3u8", "new item");
    const res = await job("complete/v-old", { method: "POST", body: JSON.stringify({ slug: "reused-slug", width: 1, height: 1, color: "#000000", paths: {}, bytes: 1 }) });
    expect(res.status).toBe(410);
    await res.arrayBuffer();
    expect(await env.MEDIA.head("media/videos/reused-slug/master.m3u8")).not.toBeNull();
  });

  it("fail on a ready item is 409 and it stays ready", async () => {
    await insertItem({ id: "p-live", slug: "live" });
    const res = await job("fail/p-live", { method: "POST", body: JSON.stringify({ error: "x" }) });
    expect(res.status).toBe(409);
    await res.arrayBuffer();
    expect((await row("p-live")).status).toBe("ready");
  });

  it("complete on a ready item is 409", async () => {
    await insertItem({ id: "p-live2", slug: "live2", width: 5 });
    const res = await job("complete/p-live2", { method: "POST", body: JSON.stringify({ slug: "live2", width: 9, height: 9, color: "#000000", paths: {}, bytes: 1 }) });
    expect(res.status).toBe(409);
    await res.arrayBuffer();
    expect((await row("p-live2")).width).toBe(5);
  });

  it("fail removes media the job already uploaded", async () => {
    await insertItem({ id: "v-half", type: "video", slug: "half-slug", status: "processing", raw_key: "raw/v-half/a.mov", raw_bytes: 5 });
    await env.MEDIA.put("media/videos/half-slug/480p/seg_000.ts", "partial");
    const res = await job("fail/v-half", { method: "POST", body: JSON.stringify({ error: "x" }) });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(await env.MEDIA.head("media/videos/half-slug/480p/seg_000.ts")).toBeNull();
  });
});
