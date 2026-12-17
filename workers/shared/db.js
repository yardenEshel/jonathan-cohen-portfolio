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
    ...(row.type === "video" ? { video: paths.video } : { photo: paths.photo }),
  };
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
