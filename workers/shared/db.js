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
