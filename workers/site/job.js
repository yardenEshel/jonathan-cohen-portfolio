// Job API: used by the encoder (GitHub Actions or tools/encode_job.py). Bearer JOB_TOKEN.
import { deletePrefix, itemId, uniqueSlug } from "../shared/db.js";
import { error, json } from "../shared/http.js";

function authorized(request, env) {
  const got = request.headers.get("authorization") || "";
  const want = `Bearer ${env.JOB_TOKEN}`;
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const row = (env, id) => env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first();

async function dropRaw(env, item) {
  if (item.raw_key) await env.MEDIA.delete(item.raw_key);
}

export async function handleJob(request, env, path) {
  if (!env.JOB_TOKEN) return error(503, "job_api_disabled");
  if (!authorized(request, env)) return error(401, "unauthorized");
  const m = request.method;

  if (m === "GET" && path === "pending") {
    const { results } = await env.DB.prepare(
      "SELECT id, type, raw_key FROM items WHERE status = 'processing' ORDER BY created_at"
    ).all();
    return json({ items: results });
  }

  if (m === "GET" && path.startsWith("raw/")) {
    const item = await row(env, path.slice(4));
    const obj = item?.raw_key && (await env.MEDIA.get(item.raw_key));
    if (!obj) return error(404, "not_found");
    return new Response(obj.body, { headers: { "content-length": String(obj.size) } });
  }

  if (m === "PUT" && path.startsWith("media/")) {
    const key = path;
    if (key.includes("..") || !/^media\/(photos|videos)\/[a-z0-9-]+\/[A-Za-z0-9_.\/-]+$/.test(key)) {
      return error(400, "bad_key");
    }
    await env.MEDIA.put(key, request.body);
    return new Response(null, { status: 204 });
  }

  if (m === "POST" && path === "items") {
    const body = await request.json();
    if (!["photo", "video"].includes(body.type) || !SLUG_RE.test(body.slug || "")) return error(400, "bad_request");
    const slug = await uniqueSlug(env, body.slug);
    const id = itemId(body.type, slug);
    const { max } = await env.DB.prepare("SELECT COALESCE(MAX(position), -1) AS max FROM items").first();
    await env.DB.prepare(
      "INSERT INTO items (id, type, slug, status, position, captured_at) VALUES (?, ?, ?, 'processing', ?, ?)"
    ).bind(id, body.type, slug, max + 1, body.captured_at ?? null).run();
    return json({ id, slug }, 201);
  }

  // Reserve the item's final slug before any file is uploaded, so two shots from the same second
  // never write into the same media folder. Idempotent for retries of the same item.
  if (m === "POST" && path.startsWith("claim/")) {
    const id = path.slice(6);
    const { slug } = await request.json();
    if (!SLUG_RE.test(slug || "")) return error(400, "bad_request");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const item = await row(env, id);
      if (!item) return error(410, "item_deleted");
      if (item.slug === slug || new RegExp(`^${slug}-\\d+$`).test(item.slug)) return json({ slug: item.slug });
      const unique = await uniqueSlug(env, slug);
      try {
        await env.DB.prepare("UPDATE items SET slug = ? WHERE id = ?").bind(unique, id).run();
        return json({ slug: unique });
      } catch (e) {
        if (!String(e).includes("UNIQUE")) throw e; // lost a race for this slug; pick the next one
      }
    }
    return error(409, "slug_conflict");
  }

  if (m === "POST" && path.startsWith("complete/")) {
    const id = path.slice(9);
    const b = await request.json();
    if (!SLUG_RE.test(b.slug || "")) return error(400, "bad_request");
    const item = await row(env, id);
    if (!item) {
      const kind = id.startsWith("v-") ? "videos" : "photos";
      await deletePrefix(env, `media/${kind}/${b.slug}/`);
      return error(410, "item_deleted");
    }
    await env.DB.prepare(
      `UPDATE items SET status='ready', error=NULL, slug=?, width=?, height=?, color=?, paths=?, bytes=?,
       captured_at=COALESCE(?, captured_at), raw_key=NULL, raw_bytes=0 WHERE id=?`
    ).bind(b.slug, b.width, b.height, b.color, JSON.stringify(b.paths), b.bytes, b.captured_at ?? null, id).run();
    await dropRaw(env, item);
    return json({ ok: true });
  }

  if (m === "POST" && path.startsWith("fail/")) {
    const id = path.slice(5);
    const { error: msg = "encoding failed" } = await request.json();
    const item = await row(env, id);
    if (!item) return error(410, "item_deleted");
    await env.DB.prepare("UPDATE items SET status='failed', error=?, raw_key=NULL, raw_bytes=0 WHERE id=?")
      .bind(String(msg).slice(0, 500), id).run();
    await dropRaw(env, item);
    return json({ ok: true });
  }

  return error(404, "not_found");
}
