import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { toPublic } from "../../workers/shared/db.js";
import { startFirst } from "../../workers/shared/media.js";
import { insertItem } from "./helpers.js";

describe("site worker", () => {
  it("GET /api/media returns only ready+visible items in position order", async () => {
    await insertItem({ id: "p-b", slug: "b", position: 2 });
    await insertItem({ id: "p-a", slug: "a", position: 1 });
    await insertItem({ id: "p-hidden", slug: "h", position: 0, visible: 0 });
    await insertItem({ id: "p-proc", slug: "p", position: 0, status: "processing" });
    const res = await SELF.fetch("https://x/api/media");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const { items } = await res.json();
    expect(items.map((i) => i.id)).toEqual(["p-a", "p-b"]);
  });

  it("GET /api/media item shape matches media.json", async () => {
    const row = await insertItem({ id: "v-clip", type: "video", slug: "clip", width: 1466, height: 2156, title: "Lagoon", location: "Krabi",
      paths: JSON.stringify({ video: { hls: "media/videos/clip/master.m3u8", poster: "media/videos/clip/poster-1600.webp", posterSmall: "media/videos/clip/poster-800.webp" } }) });
    expect(toPublic(row)).toEqual({
      id: "v-clip", type: "video", title: "Lagoon", location: "Krabi", width: 1466, height: 2156, color: "#123456",
      featured: false, crop: null,
      video: { hls: "media/videos/clip/master.m3u8", poster: "media/videos/clip/poster-1600.webp", posterSmall: "media/videos/clip/poster-800.webp" },
    });
    const { items } = await (await SELF.fetch("https://x/api/media")).json();
    expect(items.find((i) => i.id === "v-clip")).toEqual(toPublic(row));
  });

  it("GET /media serves bytes with immutable cache and content-type", async () => {
    await env.MEDIA.put("media/photos/a/800.webp", new Uint8Array([1, 2, 3]));
    const res = await SELF.fetch("https://x/media/photos/a/800.webp");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("GET /media playlist is short-cached with HLS type", async () => {
    await env.MEDIA.put("media/videos/c/master.m3u8", "#EXTM3U");
    const res = await SELF.fetch("https://x/media/videos/c/master.m3u8");
    expect(res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    await res.arrayBuffer();
  });

  it("GET /media serves the grid preview loop as video/mp4 with Range (Safari needs both)", async () => {
    await env.MEDIA.put("media/videos/c/preview.mp4", new Uint8Array([0, 1, 2, 3, 4, 5]));
    const res = await SELF.fetch("https://x/media/videos/c/preview.mp4", { headers: { range: "bytes=0-1" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0, 1]));
  });

  it("GET /media honours Range", async () => {
    await env.MEDIA.put("media/videos/c/1080p/seg_000.ts", new Uint8Array(100).map((_, i) => i));
    const res = await SELF.fetch("https://x/media/videos/c/1080p/seg_000.ts", { headers: { Range: "bytes=10-19" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(10).map((_, i) => i + 10));
  });

  it("GET /media is served from the edge cache after the first request", async () => {
    await env.MEDIA.put("media/photos/edge/800.avif", new Uint8Array([7, 8, 9]));
    const first = await SELF.fetch("https://x/media/photos/edge/800.avif");
    expect(first.headers.get("x-media-cache")).toBe("MISS");
    await first.arrayBuffer();
    await env.MEDIA.delete("media/photos/edge/800.avif"); // a hit must not need R2
    const second = await SELF.fetch("https://x/media/photos/edge/800.avif");
    expect(second.status).toBe(200);
    expect(second.headers.get("x-media-cache")).toBe("HIT");
    expect(second.headers.get("content-type")).toBe("image/avif");
    expect(second.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));
  });

  it("GET /media edge hit answers a matching If-None-Match with 304", async () => {
    await env.MEDIA.put("media/photos/etag/800.webp", new Uint8Array([1]));
    const first = await SELF.fetch("https://x/media/photos/etag/800.webp");
    const tag = first.headers.get("etag");
    await first.arrayBuffer();
    const again = await SELF.fetch("https://x/media/photos/etag/800.webp", { headers: { "If-None-Match": tag } });
    expect(again.status).toBe(304);
    await again.arrayBuffer();
  });

  it("POST /api/log accepts a small client report and rejects big ones", async () => {
    const ok = await SELF.fetch("https://x/api/log", { method: "POST", body: JSON.stringify({ event: "video-error", id: "v-1" }) });
    expect(ok.status).toBe(204);
    const big = await SELF.fetch("https://x/api/log", { method: "POST", body: "x".repeat(5000) });
    expect(big.status).toBe(413);
    await big.arrayBuffer();
  });

  it("GET /media missing key is 404", async () => {
    const res = await SELF.fetch("https://x/media/photos/nope/1.jpg");
    expect(res.status).toBe(404);
    await res.arrayBuffer();
  });

  it("GET /api/site returns settings", async () => {
    await env.DB.prepare("INSERT INTO site (key, value) VALUES ('contact_email', 'j@example.com')").run();
    const res = await SELF.fetch("https://x/api/site");
    expect(await res.json()).toEqual({ contact_email: "j@example.com" });
  });

  it("public api exposes featured and crop", async () => {
    const a = await insertItem({ id: "p-feat", slug: "feat", featured: 1, crop: JSON.stringify({ x: 0, y: 0.25, w: 1, h: 0.5 }) });
    const b = await insertItem({ id: "p-plain", slug: "plain" });
    expect(toPublic(a)).toMatchObject({ featured: true, crop: { x: 0, y: 0.25, w: 1, h: 0.5 } });
    expect(toPublic(b)).toMatchObject({ featured: false, crop: null });
  });

  const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=480x706
480p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=720x1058
720p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=7700000,RESOLUTION=1080x1588
1080p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=15400000,RESOLUTION=1466x2156
1466p/index.m3u8
`;
  const first = (m) => m.split("\n").find((l) => l && !l.startsWith("#"));

  it("master playlist lists the best variant for speed and screen first", () => {
    expect(first(startFirst(MASTER, 20e6, 1600))).toBe("1080p/index.m3u8"); // screen caps it
    expect(first(startFirst(MASTER, 8e6, 2556))).toBe("720p/index.m3u8"); // speed caps it
    expect(first(startFirst(MASTER, 50e6, 3000))).toBe("1466p/index.m3u8");
    expect(first(startFirst(MASTER, 1e6, 2556))).toBe("480p/index.m3u8"); // slow: lowest
    const out = startFirst(MASTER, 20e6, 2556);
    for (const r of ["480p", "720p", "1080p", "1466p"]) expect(out).toContain(`${r}/index.m3u8`);
    expect(out.startsWith("#EXTM3U\n#EXT-X-VERSION:6\n")).toBe(true);
  });

  it("serves a reordered master playlist for ?bw", async () => {
    await env.MEDIA.put("media/videos/t/master.m3u8", MASTER);
    const res = await SELF.fetch("https://site/media/videos/t/master.m3u8?bw=20000000&px=1600");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(first(await res.text())).toBe("1080p/index.m3u8");
    const plain = await SELF.fetch("https://site/media/videos/t/master.m3u8");
    expect(first(await plain.text())).toBe("480p/index.m3u8");
  });
});
