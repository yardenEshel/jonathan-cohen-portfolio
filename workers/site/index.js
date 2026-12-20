import { getSite, listPublic } from "../shared/db.js";
import { error, json } from "../shared/http.js";
import { serveMedia } from "../shared/media.js";
import { handleJob } from "./job.js";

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
    if (path.startsWith("/api/job/")) return handleJob(request, env, decodeURIComponent(path.slice(9)));
    if (path.startsWith("/api/")) return error(404, "not_found");
    return env.ASSETS.fetch(request);
  },
};
