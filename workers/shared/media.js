// GET /media/* from R2: correct type, Range support, long cache for immutable files.
const TYPES = {
  m3u8: "application/vnd.apple.mpegurl",
  ts: "video/mp2t",
  webp: "image/webp",
  avif: "image/avif",
  jpg: "image/jpeg",
  png: "image/png",
};

// Streams media/<key> from R2. Playlists are short-cached (they could be replaced);
// everything else is content-addressed by item slug and never changes.
export async function serveMedia(request, env, key) {
  const obj = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
  if (!obj) return new Response("not found", { status: 404 });
  const ext = key.split(".").pop().toLowerCase();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("content-type", TYPES[ext] || "application/octet-stream");
  headers.set("cache-control", ext === "m3u8" ? "public, max-age=300" : "public, max-age=31536000, immutable");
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
