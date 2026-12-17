import { getSite, listPublic } from "../shared/db.js";
import { error, json } from "../shared/http.js";
import { handleJob } from "./job.js";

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
async function serveMedia(request, env, key) {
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/api/media") {
      return json({ items: await listPublic(env) }, 200, { "cache-control": "public, max-age=60" });
    }
    if (request.method === "GET" && path === "/api/site") {
      return json(await getSite(env), 200, { "cache-control": "public, max-age=60" });
    }
    if (request.method === "GET" && path.startsWith("/media/")) {
      return serveMedia(request, env, decodeURIComponent(path.slice(1)));
    }
    if (path.startsWith("/api/job/")) return handleJob(request, env, decodeURIComponent(path.slice(9)));
    if (path.startsWith("/api/")) return error(404, "not_found");
    return env.ASSETS.fetch(request);
  },
};
