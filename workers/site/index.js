import { getSite, listPublic } from "../shared/db.js";
import { error, json } from "../shared/http.js";
import { serveMedia } from "../shared/media.js";
import { handleJob } from "./job.js";

// Viewer diagnostics from visitors' browsers (see report() in js/gallery.js). Read with `wrangler tail`.
async function clientLog(request) {
  const text = await request.text();
  if (text.length > 2000) return new Response(null, { status: 413 });
  console.log("client", text.replace(/[\r\n]/g, " "));
  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/api/media") {
      return json({ items: await listPublic(env) }, 200, { "cache-control": "public, max-age=60" });
    }
    if (request.method === "GET" && path === "/api/site") {
      return json(await getSite(env), 200, { "cache-control": "public, max-age=60" });
    }
    if (request.method === "GET" && path.startsWith("/media/")) {
      return serveMedia(request, env, decodeURIComponent(path.slice(1)), ctx);
    }
    if (request.method === "POST" && path === "/api/log") return clientLog(request);
    if (path.startsWith("/api/job/")) return handleJob(request, env, decodeURIComponent(path.slice(9)));
    if (path.startsWith("/api/")) return error(404, "not_found");
    return env.ASSETS.fetch(request);
  },
};
