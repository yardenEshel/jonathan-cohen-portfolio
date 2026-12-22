// Admin dashboard API. In production the hostname sits behind Cloudflare Access (email one-time code).
// REQUIRE_ACCESS=1 (the deployed default) makes the Worker verify the Access JWT on every request
// and refuse to serve anything if Access isn't configured.
import { cleanCrop, deletePrefix, getSite, purgeStale, toPublic, usage } from "../shared/db.js";
import { error, json } from "../shared/http.js";
import { serveMedia } from "../shared/media.js";
import { verifyAccessJwt } from "./access.js";
import { checkSetup, dispatchReason } from "./diagnose.js";
import { presignPut } from "./r2presign.js";

const PHOTO_EXT = ["jpg", "jpeg", "heic", "heif", "png", "tif", "tiff", "dng"];
const VIDEO_EXT = ["mov", "mp4", "m4v", "mkv"];
const SITE_KEYS = ["about_text", "about_photo", "contact_email", "instagram", "facebook", "linkedin", "behance", "twitter"];
const BUCKET = "portfolio-media";
const MAX_TEXT = 120;
const MAX_UPLOAD_BYTES = 5_000_000_000; // R2 single PUT limit is 5 GiB; stay safely under it

const row = (env, id) => env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first();
const newId = (type) => `${type === "video" ? "v" : "p"}-u${Date.now().toString(36)}${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
const safeName = (name) => name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(-100) || "upload";

function adminItem(r) {
  const pub = r.paths ? toPublic(r) : {};
  return {
    ...pub, id: r.id, type: r.type, slug: r.slug, title: r.title, location: r.location, width: r.width, height: r.height,
    color: r.color, position: r.position, visible: !!r.visible, featured: !!r.featured, crop: r.crop ? JSON.parse(r.crop) : null, status: r.status, error: r.error,
    bytes: r.bytes + r.raw_bytes, created_at: r.created_at,
  };
}

async function createUpload(request, env) {
  const { filename = "", size, contentType = "" } = await request.json();
  const ext = filename.split(".").pop().toLowerCase();
  const type = PHOTO_EXT.includes(ext) ? "photo" : VIDEO_EXT.includes(ext) ? "video" : null;
  if (!type || !filename.includes(".")) return error(415, "unsupported_type", "Only photos (JPG, HEIC, PNG, TIFF, DNG) and videos (MOV, MP4, M4V, MKV).");
  if (!Number.isSafeInteger(size) || size <= 0) return error(400, "bad_size");
  if (size > MAX_UPLOAD_BYTES) return error(413, "too_big", "This file is too big (over 5 GB). Export a shorter or smaller version.");
  const { usedBytes, limitBytes } = await usage(env);
  if (usedBytes + size > limitBytes) return error(409, "storage_full", "Not enough free storage. Delete something first.");

  const id = newId(type);
  const rawKey = `raw/${id}/${safeName(filename)}`;
  const { max } = await env.DB.prepare("SELECT COALESCE(MAX(position), -1) AS max FROM items").first();
  await env.DB.prepare(
    "INSERT INTO items (id, type, slug, status, raw_key, raw_bytes, position) VALUES (?, ?, ?, 'uploading', ?, ?, ?)"
  ).bind(id, type, `pending-${id}`, rawKey, size, max + 1).run();

  return json({ id, upload: await uploadTarget(env, id, rawKey, contentType) }, 201);
}

async function uploadTarget(env, id, rawKey, contentType) {
  const headers = contentType ? { "content-type": contentType } : {};
  const url = env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY
    ? await presignPut({ accountId: env.R2_ACCOUNT_ID, accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, bucket: BUCKET, key: rawKey })
    : `/api/admin/raw/${id}`;
  return { url, method: "PUT", headers };
}

async function renewUpload(request, env, id) {
  const item = await row(env, id);
  if (!item || item.status !== "uploading") return error(409, "not_uploading", "This upload is no longer available.");
  const { contentType = "" } = await request.json();
  return json({ upload: await uploadTarget(env, id, item.raw_key, contentType) });
}

// Dev-only stand-in for the presigned URL: stores the body as the item's raw object.
async function localRawPut(request, env, id) {
  if (env.R2_ACCOUNT_ID) return error(404, "not_found");
  const item = await row(env, id);
  if (!item || item.status !== "uploading") return error(404, "not_found");
  await env.MEDIA.put(item.raw_key, request.body);
  return new Response(null, { status: 204 });
}

// Starts the GitHub encode workflow. true = started, false = tried and failed, null = not configured (local dev).
// Starts the encode workflow. Returns { dispatched: null } when GitHub isn't configured (local dev),
// { dispatched: true }, or { dispatched: false, dispatchError: "<why, in plain words>" }.
async function dispatch(env, id) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return { dispatched: null };
  try {
    const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO.trim()}/dispatches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN.trim()}`, accept: "application/vnd.github+json",
        "user-agent": "portfolio-admin", "content-type": "application/json",
      },
      body: JSON.stringify({ event_type: "encode", client_payload: { item_id: id } }),
    });
    if (res.ok) return { dispatched: true };
    let message = "";
    try { message = (await res.json()).message || ""; } catch {}
    const reason = dispatchReason(res.status, message, env.GITHUB_REPO.trim());
    console.error("dispatch failed", res.status, message);
    return { dispatched: false, dispatchError: reason };
  } catch (e) {
    console.error("dispatch error", String(e));
    return { dispatched: false, dispatchError: `Couldn't reach GitHub: ${String(e)}` };
  }
}

async function retryItem(env, id) {
  const item = await row(env, id);
  if (!item) return error(404, "not_found");
  if (item.status !== "processing") return error(409, "not_processing", "Only items that are processing can be retried.");
  return json({ ok: true, ...(await dispatch(env, id)) });
}

async function completeUpload(env, id) {
  const item = await row(env, id);
  if (!item) return error(404, "not_found");
  if (item.status !== "uploading") return json({ ok: true, dispatched: null });
  const obj = await env.MEDIA.head(item.raw_key);
  if (!obj) return error(409, "upload_missing", "The file didn't finish uploading. Try again.");
  if (obj.size !== item.raw_bytes) return error(409, "upload_missing", "The file didn't finish uploading. Try again.");
  const changed = await env.DB.prepare("UPDATE items SET status='processing', raw_bytes=? WHERE id=? AND status='uploading'").bind(obj.size, id).run();
  return json({ ok: true, ...(changed.meta.changes ? await dispatch(env, id) : { dispatched: null }) });
}

async function patchItem(request, env, id) {
  const b = await request.json();
  const sets = [];
  const vals = [];
  for (const k of ["title", "location"]) {
    if (typeof b[k] === "string") { sets.push(`${k} = ?`); vals.push(b[k].trim().slice(0, MAX_TEXT)); }
  }
  if (typeof b.visible === "boolean") { sets.push("visible = ?"); vals.push(b.visible ? 1 : 0); }
  if (typeof b.featured === "boolean") { sets.push("featured = ?"); vals.push(b.featured ? 1 : 0); }
  if ("crop" in b) {
    const crop = b.crop === null ? null : cleanCrop(b.crop);
    if (b.crop !== null && !crop) return error(400, "bad_crop", "That crop isn't valid. Try again or press Reset.");
    sets.push("crop = ?");
    vals.push(crop && JSON.stringify(crop));
  }
  if (!sets.length) return error(400, "nothing_to_update");
  const res = await env.DB.prepare(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  if (!res.meta.changes) return error(404, "not_found");
  return json(adminItem(await row(env, id)));
}

async function putOrder(request, env) {
  const { ids } = await request.json();
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return error(400, "bad_order", "Couldn't save the order. Reload the page and try again.");
  const { results } = await env.DB.prepare("SELECT id FROM items").all(); // no IN (...): D1 allows 100 bound params
  const known = new Set(results.map((r) => r.id));
  if (!ids.every((id) => known.has(id))) return error(400, "unknown_id", "Couldn't save the order. Reload the page and try again.");
  await env.DB.batch(ids.map((id, i) => env.DB.prepare("UPDATE items SET position = ? WHERE id = ?").bind(i, id)));
  return json({ ok: true });
}

async function deleteItem(env, id) {
  const item = await row(env, id);
  if (!item) return error(404, "not_found");
  await env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id).run();
  if (!item.slug.startsWith("pending-")) await deletePrefix(env, `media/${item.type}s/${item.slug}/`);
  if (item.raw_key) await env.MEDIA.delete(item.raw_key);
  const site = await getSite(env);
  if (site.about_photo === id) await env.DB.prepare("DELETE FROM site WHERE key = 'about_photo'").run();
  return json({ ok: true });
}

async function putSite(request, env) {
  const b = await request.json();
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !SITE_KEYS.includes(k) || typeof b[k] !== "string")) return error(400, "unknown_key");
  if (b.about_photo) {
    const p = await row(env, b.about_photo);
    if (!p || p.type !== "photo" || p.status !== "ready") return error(400, "about_photo_not_ready_photo");
  }
  await env.DB.batch(keys.map((k) => {
    const v = b[k].trim().slice(0, k === "about_text" ? 4000 : 300);
    return v
      ? env.DB.prepare("INSERT INTO site (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(k, v)
      : env.DB.prepare("DELETE FROM site WHERE key = ?").bind(k);
  }));
  return json(await getSite(env));
}

async function route(request, env, path) {
  const m = request.method;
  let id;
  if (m === "GET" && path === "usage") return json(await usage(env));
  if (m === "GET" && path === "setup-check") return json(await checkSetup(env));
  if (m === "GET" && path === "items") {
    await purgeStale(env);
    const { results } = await env.DB.prepare("SELECT * FROM items ORDER BY position, created_at").all();
    return json({ items: results.map(adminItem) });
  }
  if (m === "POST" && path === "uploads") return createUpload(request, env);
  if (m === "POST" && (id = path.match(/^uploads\/([\w-]+)\/renew$/)?.[1])) return renewUpload(request, env, id);
  if (m === "POST" && (id = path.match(/^uploads\/([\w-]+)\/complete$/)?.[1])) return completeUpload(env, id);
  if (m === "PUT" && (id = path.match(/^raw\/([\w-]+)$/)?.[1])) return localRawPut(request, env, id);
  if (m === "PATCH" && (id = path.match(/^items\/([\w-]+)$/)?.[1])) return patchItem(request, env, id);
  if (m === "DELETE" && (id = path.match(/^items\/([\w-]+)$/)?.[1])) return deleteItem(env, id);
  if (m === "POST" && (id = path.match(/^items\/([\w-]+)\/retry$/)?.[1])) return retryItem(env, id);
  if (m === "PUT" && path === "order") return putOrder(request, env);
  if (m === "GET" && path === "site") return json(await getSite(env));
  if (m === "PUT" && path === "site") return putSite(request, env);
  return error(404, "not_found");
}

export default {
  async fetch(request, env) {
    if (env.REQUIRE_ACCESS !== "0") {
      if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return error(500, "access_not_configured");
      const token = request.headers.get("cf-access-jwt-assertion");
      try {
        if (!token) throw new Error("missing");
        await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD });
      } catch {
        return error(401, "access_required", "Sign in through Cloudflare Access.");
      }
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/admin/")) {
      try {
        return await route(request, env, url.pathname.slice(11));
      } catch (e) {
        if (e instanceof SyntaxError) return error(400, "bad_json");
        throw e;
      }
    }
    if (request.method === "GET" && url.pathname.startsWith("/media/")) {
      return serveMedia(request, env, decodeURIComponent(url.pathname.slice(1)));
    }
    if (url.pathname.startsWith("/api/")) return error(404, "not_found");
    return env.ASSETS.fetch(request);
  },
};
