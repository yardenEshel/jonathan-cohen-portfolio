// GET /media/* from R2: correct type, Range support, long cache for immutable files.
const TYPES = {
  m3u8: "application/vnd.apple.mpegurl",
  ts: "video/mp2t",
  mp4: "video/mp4",
  webp: "image/webp",
  avif: "image/avif",
  jpg: "image/jpeg",
  png: "image/png",
};

// Edge copies live in Cloudflare's per-datacenter cache so a first-time visitor gets photos and
// video segments from a nearby server instead of R2. Kept 7 days (not the browser's year) so a
// reused slug can never be stuck behind a stale copy for long.
const EDGE_TTL = 7 * 24 * 3600;

// With ctx (public site): whole-file GETs go through the edge cache. Range requests and the admin
// (no ctx) read R2 directly. x-media-cache says HIT or MISS for measuring.
export async function serveMedia(request, env, key, ctx) {
  const url = new URL(request.url);
  if (key.endsWith("master.m3u8") && url.searchParams.has("bw")) {
    const res = await serveMedia(new Request(url.origin + url.pathname, { headers: { accept: "*/*" } }), env, key, ctx);
    if (res.status !== 200) return res;
    const headers = new Headers(res.headers);
    headers.delete("etag");
    headers.delete("content-length");
    return new Response(startFirst(await res.text(), Number(url.searchParams.get("bw")), Number(url.searchParams.get("px"))), { headers });
  }
  return serveMediaPlain(request, env, key, ctx);
}

// Players that start on the first variant of a master playlist (iOS) start on the best one this
// visitor can stream: the largest whose bitrate fits `bw` (measured bits/s) and whose long side
// fits the screen's `px`. The other variants keep their order, so the player can still switch.
export function startFirst(master, bw, px) {
  const lines = master.split("\n");
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].startsWith("#"))) j++;
    if (j >= lines.length) break;
    const rate = Number(/[:,]BANDWIDTH=(\d+)/.exec(lines[i])?.[1] || 0);
    const [w, h] = (/RESOLUTION=(\d+)x(\d+)/.exec(lines[i]) || [0, 0, 0]).slice(1).map(Number);
    variants.push({ inf: lines[i], uri: lines[j], rate, long: Math.max(w, h) });
    i = j;
  }
  if (variants.length < 2 || !(bw > 0)) return master;
  const fits = variants.filter((v) => v.rate <= bw * 0.8 && (!(px > 0) || v.long <= px * 1.15));
  const best = (fits.length ? fits : [variants.reduce((a, b) => (a.rate <= b.rate ? a : b))])
    .reduce((a, b) => (a.rate >= b.rate ? a : b));
  const header = lines.filter((l) => l.startsWith("#") && !l.startsWith("#EXT-X-STREAM-INF:") && l.trim());
  const ordered = [best, ...variants.filter((v) => v !== best)];
  return [...header, ...ordered.flatMap((v) => [v.inf, v.uri])].join("\n") + "\n";
}

async function serveMediaPlain(request, env, key, ctx) {
  if (!ctx || request.headers.has("range")) return serveFromR2(request, env, key);
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).origin + "/" + key);
  const hit = await cache.match(cacheKey);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set("x-media-cache", "HIT");
    headers.set("cache-control", browserCacheControl(key));
    const tag = request.headers.get("if-none-match");
    if (tag && tag === headers.get("etag")) return new Response(null, { status: 304, headers });
    return new Response(hit.body, { status: 200, headers });
  }
  const res = await serveFromR2(new Request(request.url), env, key);
  if (res.status !== 200) return res;
  const edge = res.clone();
  const edgeHeaders = new Headers(edge.headers);
  edgeHeaders.set("cache-control", `public, max-age=${Math.min(EDGE_TTL, maxAge(res))}`);
  ctx.waitUntil(cache.put(cacheKey, new Response(edge.body, { headers: edgeHeaders })));
  const headers = new Headers(res.headers);
  headers.set("x-media-cache", "MISS");
  return new Response(res.body, { status: 200, headers });
}

const maxAge = (res) => Number(/max-age=(\d+)/.exec(res.headers.get("cache-control"))?.[1] || 0);

// Edge copies carry the edge TTL; visitors still get the browser cache-control below.
function browserCacheControl(key) {
  return key.endsWith(".m3u8") ? "public, max-age=300" : "public, max-age=31536000, immutable";
}

// Streams media/<key> from R2. Playlists are short-cached (they could be replaced);
// everything else is content-addressed by item slug and never changes.
async function serveFromR2(request, env, key) {
  const obj = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
  if (!obj) return new Response("not found", { status: 404 });
  const ext = key.split(".").pop().toLowerCase();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("content-type", TYPES[ext] || "application/octet-stream");
  headers.set("cache-control", browserCacheControl(key));
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  if (!("body" in obj)) return new Response(null, { status: 304, headers }); // onlyIf not met
  if (obj.range && request.headers.has("range")) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { headers });
}
