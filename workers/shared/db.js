// Row <-> public JSON, shared queries. Public shape = data/media.json items.

export function toPublic(row) {
  const paths = row.paths ? JSON.parse(row.paths) : {};
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    location: row.location,
    width: row.width,
    height: row.height,
    color: row.color,
    featured: !!row.featured,
    crop: row.crop ? JSON.parse(row.crop) : null,
    ...(row.type === "video" ? { video: paths.video } : { photo: paths.photo }),
  };
}

// A crop frame in fractions of the original: inside the frame and at least 5% each way. Returns null if invalid.
export function cleanCrop(c) {
  if (!c || typeof c !== "object") return null;
  const v = ["x", "y", "w", "h"].map((k) => c[k]);
  if (!v.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [x, y, w, h] = v.map((n) => Math.round(n * 1e4) / 1e4);
  if (x < 0 || y < 0 || w < 0.05 || h < 0.05 || x + w > 1 || y + h > 1) return null;
  return { x, y, w, h };
}

export async function listPublic(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM items WHERE status = 'ready' AND visible = 1 ORDER BY position, created_at"
  ).all();
  return results.map(toPublic);
}

export async function getSite(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM site").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

// Deletes every R2 object under `prefix` (paginated). Returns the count removed.
export async function deletePrefix(env, prefix) {
  let cursor;
  let n = 0;
  do {
    const page = await env.MEDIA.list({ prefix, cursor });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) await env.MEDIA.delete(keys);
    n += keys.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return n;
}

// `slug`, or `slug-2`, `slug-3`, ... — the first one no item uses.
export async function uniqueSlug(env, slug) {
  const { results } = await env.DB.prepare("SELECT slug FROM items WHERE slug = ? OR slug LIKE ?")
    .bind(slug, `${slug}-%`).all();
  const taken = new Set(results.map((r) => r.slug));
  let candidate = slug;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${slug}-${n}`;
  return candidate;
}

export const itemId = (type, slug) => `${type === "video" ? "v" : "p"}-${slug}`;

export const STORAGE_LIMIT_BYTES = 9_500_000_000;
const STALE = "datetime('now', '-6 hours')";

// Bytes stored in R2 (finished media + originals still waiting). Abandoned uploads (> 6 h) don't count.
export async function usage(env) {
  const { used } = await env.DB.prepare(
    `SELECT COALESCE(SUM(bytes + raw_bytes), 0) AS used FROM items
     WHERE status != 'uploading' OR created_at >= ${STALE}`
  ).first();
  return { usedBytes: used, limitBytes: STORAGE_LIMIT_BYTES };
}

// Drops uploads that were started but never finished (> 6 h), with any partial raw object.
export async function purgeStale(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, raw_key FROM items WHERE status = 'uploading' AND created_at < ${STALE}`
  ).all();
  for (const r of results) {
    if (r.raw_key) await env.MEDIA.delete(r.raw_key);
    await env.DB.prepare("DELETE FROM items WHERE id = ?").bind(r.id).run();
  }
  return results.length;
}
