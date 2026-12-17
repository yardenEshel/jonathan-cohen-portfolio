import { env } from "cloudflare:test";

let n = 0;

// Insert an item row; returns the row as inserted.
export async function insertItem(over = {}) {
  n += 1;
  const row = {
    id: `p-item-${n}`, type: "photo", slug: `item-${n}`, title: "", location: "", width: 4032, height: 2268,
    color: "#123456", position: 0, visible: 1, status: "ready", error: null, raw_key: null, raw_bytes: 0, bytes: 0,
    paths: JSON.stringify({ photo: { base: `media/photos/item-${n}`, widths: [480, 800], formats: ["avif", "webp", "jpg"] } }),
    captured_at: null, created_at: "2026-12-17 10:00:00",
    ...over,
  };
  const cols = Object.keys(row);
  await env.DB.prepare(`INSERT INTO items (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .bind(...cols.map((c) => row[c])).run();
  return row;
}
