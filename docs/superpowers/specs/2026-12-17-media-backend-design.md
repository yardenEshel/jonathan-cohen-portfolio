# Media backend: self-upload, free hosting — design

Date: 2026-12-17 (rev. 2: no domain, browser-encoding spike result, storage guard)

## Intent

Jonathan Cohen (drone photographer/videographer) runs his own portfolio as an **admin, not a developer**: he uploads photos and videos, edits text and order from a dashboard, and the site costs **$0/month**. Visitors get high quality at the fastest possible load: adaptive video (highest resolution the device needs) and right-sized modern image formats. The front end (justified gallery, centre-of-screen autoplay, lightbox) already exists and reads `data/media.json`; this design replaces that file with a real backend and adds the admin.

## Goals

- Dashboard where Jonathan can:
  - upload photos and videos by drag and drop, with progress;
  - see each item's status;
  - edit title and location;
  - drag to reorder;
  - hide or delete items;
  - edit the About text, profile photo, contact email and social links.
- Every upload goes through the existing pipeline (`tools/organize_media.py` naming + `tools/build_media.py` encoding). There is no second, lower-quality path.
- $0/month at the expected size: ~50 videos under 1 min each, plus photos. It must be impossible to accidentally exceed $0 (see the storage guard).
- No domain purchase.

## Non-goals

- Visitor accounts, comments, likes, shop.
- Live streaming; DRM.
- Keeping raw originals in the cloud (Jonathan keeps his own).
- Uploading from a phone (desktop browser is fine; encoding is server-side anyway).

## Anti-goals (failure even if it works)

- Any charge, ever.
- Jonathan has to touch a terminal, Git, GitHub or file naming.
- Visible quality loss versus today's local build.
- Passwords stored or handled by our code.

## Constraints (checked 2026-12)

| Service | Free allowance | Over the limit | Our use |
|---|---|---|---|
| Cloudflare Workers (free plan) | 100k requests/day; static assets free + unlimited; 20k asset files/version | requests fail until midnight UTC (Error 1027 / 429) — never billed | site, API, media delivery |
| Cloudflare D1 | 5M row reads/day, 100k writes/day, 500 MB/db | queries fail until midnight UTC — never billed | item + site-settings records |
| Cloudflare R2 | 10 GB-month storage, 1M writes, 10M reads/month, egress free | **billed** ($0.015/GB-month) | encoded media + temporary raw uploads |
| Cloudflare Access (Zero Trust free) | up to 50 users, one-click on workers.dev | — | admin login (email one-time code) |
| GitHub Actions | unlimited minutes on public repos | — | encoding jobs |

- **No domain:**
  - the site runs on `<name>.workers.dev`;
  - the `r2.dev` public bucket URL is rate-limited and not for production, so media is served from R2 *through the Worker* (R2 binding);
  - each media request counts against the 100k/day Worker limit.
- **Request budget:** HLS segments are ~4–6 s, and media is served with long `Cache-Control: immutable` so repeat views come from the browser cache. That makes about 40 Worker requests per visit, or roughly 2,500 visits/day, before media pauses until midnight UTC. The pages themselves stay up because static assets are unlimited.
- **Card on file:** enabling R2 (and possibly Zero Trust) likely needs a card or PayPal on the account. This was not confirmed from public docs; it shows during setup. A card on file is not charged unless R2 goes over 10 GB, which the storage guard prevents.
- **Storage budget** (measured on Jonathan's footage): the full x264 ladder is about 330 MB per minute of 4K. With the 1440p rung dropped and 2160p capped at 14 Mbit/s, the estimate is about 200 MB/min. 50 × 60 s ≈ 10 GB worst case, and a typical ~30 s average is about 5 GB, plus ~25 MB per photo.

## Approaches considered

- **Encoding in Jonathan's browser** (Mediabunny + WebCodecs). This was tested on a real 23.5 s 4K DJI clip on this Mac:
  - very fast: 20.6 s for the whole ladder, in hardware;
  - visibly softer: SSIM vs source 0.82–0.84, against x264's 0.96 at 1080p and 4K;
  - 1.6× more bitrate didn't close the gap;
  - Chrome has no software H.264 encoder for 4K.
  
  **Rejected** under the quality anti-goal.
- **Encoding on GitHub Actions, public repo: chosen.** Same x264 pipeline and quality as today, free and unlimited on a public repo (code only; no media in the repo). Cost: a new item appears a few minutes after upload.
- **Encoding on Google Cloud Run or an Oracle free VM.** Free, x264 quality, but both need a card at signup and add a second cloud to manage. Not chosen.
- **YouTube for video.** Free and unlimited, but its player and branding take over the grid, muted autoplay loops are poor, and the footage gets re-compressed. Rejected.
- **Mux / Supabase / Cloudinary free plans.** Too small for 50 videos, or the free allowance gets used up by visitors' views. Rejected.

## Design

### Parts

1. **Public site Worker** (`<site>.workers.dev`):
   - Static assets: the existing site.
   - `GET /api/media`: ready, visible items ordered by `position`, in the same JSON shape as today's `media.json`.
   - `GET /api/site`: About text, profile photo, contact email, social links.
   - `GET /media/*`: streams objects from R2, supports HTTP Range (needed for single-file-per-rendition HLS), and sets long immutable cache headers.
   - `MEDIA_URL` in `js/gallery.js` changes to `/api/media`. The About and Contact pages read `/api/site`.
2. **Admin Worker** (`<admin>.workers.dev`): the whole hostname is protected by Cloudflare Access, with an email one-time code and an allowlist of Jonathan plus the user. It shares the R2 bucket and D1 database with the site Worker.
   - **Dashboard UI:** upload with progress; item list with status (processing / ready / failed with reason); inline edit of title and location; drag reorder; hide/show; delete; a site-settings form; and a storage meter.
   - **Admin API:**
     - presigned R2 multipart-upload URLs for raw files (raw 4K clips are 100–450 MB, too big for a Worker request body);
     - upload complete → create a `processing` item and trigger encoding;
     - edit, reorder, hide, delete;
     - site settings;
     - a storage-usage figure.
3. **Encoding job** (GitHub Actions in a public repo, triggered by `repository_dispatch` from the admin Worker):
   1. Download the raw file from R2.
   2. Name it with the `organize_media` rules.
   3. Run `build_media` on that one file.
   4. Upload `media/<type>s/<slug>/` to R2.
   5. Update the D1 row (dimensions, colour, paths, `ready`), or set `failed` with the error, e.g. the HDR/log rejection.
   6. Delete the raw file.
   
   Secrets (R2 keys, Cloudflare API token, Worker callback token) live in GitHub repo secrets.
4. **Storage (R2), one bucket:**
   - `raw/` — temporary, deleted after encoding;
   - `media/photos/<slug>/…`;
   - `media/videos/<slug>/…`.
5. **Storage guard:**
   - The admin shows used / 10 GB, counting raw files plus media.
   - Uploads are refused when used + incoming would pass **9.5 GB**, with a plain message telling Jonathan to delete something first.
   - The guard is enforced in the admin API, not only in the UI.

### Pipeline changes (in `tools/build_media.py`)

- Ladder: drop 1440p, cap 2160p at 14 Mbit/s.
- HLS: 4–6 s segments instead of 2 s, with keyframes every 2 s. This cuts the request count.
- Output paths stay `media/<type>s/<slug>/` so local dev and production share one layout.

### Data model (D1)

- `items(id TEXT PK, type TEXT, slug TEXT, title TEXT, location TEXT, width INT, height INT, color TEXT, position INT, visible INT, status TEXT, error TEXT, captured_at TEXT, created_at TEXT, bytes INT, paths JSON)`. `id` = `p-<slug>` / `v-<slug>`, the same as today.
- `site(key TEXT PK, value TEXT)`: `about_text`, `about_photo`, `contact_email`, `instagram`, `facebook`, `linkedin`, `behance`, `twitter`.

## Decided by the user

- Cloudflare free tier, with no domain (workers.dev).
- Encoding on GitHub in a public repo. Not GitHub was preferred, but quality came first after the browser-encoding test.
- Videos under a minute; 4K kept as top quality.
- Jonathan uploads and edits himself, as an admin.
- $0: a card on file is acceptable, with the storage guard so it's never charged.
- File naming `YYYY-MM-DD_HHMMSS_photo|video.<ext>`, applied to every new file.

## Decided by Claude (correct me)

- Ladder change (drop 1440p, 14 Mbit/s 4K cap) and 4–6 s segments, for storage and the request budget.
- Separate admin Worker, because Access protects a whole hostname.
- Site texts and links editable in the admin.
- Storage guard threshold 9.5 GB.
- No raw originals kept in the cloud.

## Open (resolve during setup)

- Whether Cloudflare actually asks for a card for R2 / Zero Trust. If Zero Trust refuses without a card, fall back to "Sign in with Google" in the admin Worker, which is free and needs no card.
- Admin allowlist emails (Jonathan's and the user's), entered during setup and never committed.
- The contact form: today it's the template's form with no backend. Options: a `mailto:` link, or storing messages in D1 for the admin. Decide when building the Contact page.

## Left to the builder

- Worker routing/framework.
- Admin UI details (match the site's style).
- Retry policy for failed jobs.
- Migrating the current 11 local items into R2/D1.
- Cache headers per file type.
