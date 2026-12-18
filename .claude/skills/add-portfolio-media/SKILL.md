---
name: add-portfolio-media
description: Use when new photos or videos (DJI .mov/.mp4/.JPG/.DNG, iPhone .HEIC/.MOV) need to go into the Jonathan Cohen drone portfolio, when files appear in data/, when an upload is stuck "Processing" or "Failed" in the admin, or when asked to rename, sort, encode, convert, transcode, import or publish portfolio media.
---

# Add Portfolio Media

## Overview

Originals are never served. Every photo or video becomes an **item** in the database (D1) plus a folder of web-ready files in storage (R2) under `media/<type>s/<slug>/`. The site Worker lists ready, visible items at `/api/media` and streams the files from `/media/*`.

There are two ways in, and both run the same engine (`tools/build_media.py`):

- **Jonathan (normal path):** the admin dashboard. He drops files in, and they upload straight to R2. GitHub Actions runs `tools/encode_job.py`, and the item turns **Live**. He edits titles, order, visibility and About/Contact there. The ★ marks an item **Featured** (a taller row, most of its width); **Crop** sets a non-destructive frame `{x,y,w,h}` (fractions of the original, never re-encoded). No developer is needed.
- **Developer (bulk or backfill):** `tools/encode_job.py --import <files>` from this machine, against the local or deployed site.

Rules the engine applies:

- **Naming:** the slug is `YYYY-MM-DD-HHMMSS-<kind>`, from the capture time. The sources are, in order: photo EXIF, the DJI filename, video metadata, the file date. The server reserves the slug before any upload (`POST /api/job/claim/:id`), so a same-second clash gets `-2`.
- **Photos:** widths 480…3200 plus the original width, each as AVIF, WebP and JPEG, with the colour profile kept.
- **Videos:** H.264 HLS. The rungs are source size, 1080, 720 and 480 (never upscaled), capped at 14 / 7 / 4 / 1.8 Mbit/s. Segments are 6 s with a keyframe every 2 s, there is no audio, and posters are made. The player picks the rung the tile or screen needs.
- **Storage guard:** 9.5 GB, the most R2 holds for free. Uploads beyond it are refused (`storage_full`).

## Steps (developer bulk import)

1. **Drop originals anywhere in `data/`**, then sort and rename them:
   ```bash
   python3 tools/organize_media.py --dry-run   # preview
   python3 tools/organize_media.py
   ```
2. **Run the dev server** (one process, both Workers, shared local D1/R2):
   ```bash
   npm run dev        # site http://localhost:8787 · admin http://admin.localhost:8787
   ```
   On a fresh checkout, run `npm install --legacy-peer-deps && npm run db:migrate:local` first.
3. **Import**, in the background when there are videos (a 25 s 4K clip takes about 4 min):
   ```bash
   JOB_TOKEN=$(grep ^JOB_TOKEN .dev.vars | cut -d= -f2) \
     python3 tools/encode_job.py --api http://localhost:8787 --import data/photos/<files> data/videos/<files>
   ```
   - Each file prints `ok <id> -> <slug> (N MB)` or `FAIL <file>: <reason>`. The exit code is 1 if any failed.
   - To import into production, use `--api https://<site>.workers.dev` with the production `JOB_TOKEN`. Never paste the token into chat or commit it.
4. **Titles, locations and order:** ask the user, or let Jonathan set them in the admin. Never invent them.
5. **Verify:**
   ```bash
   node tests/browser/gallery.check.mjs   # rows, centre-only autoplay, levels, lightbox
   node tests/browser/site.check.mjs      # about/contact from settings
   ```

## When an upload is stuck or failed (production)

- **"Processing…" for more than about 15 min:** check the GitHub Actions run of `encode.yml`. To re-run every pending item, use **Run workflow** with an empty item id, or run locally with `encode_job.py --api <site> --pending`.
- **"Failed":** the card shows the reason, and the raw file is already deleted, so no storage is wasted. Fix the source and upload again. See the table below.

## Quick reference

| Input | Result |
|---|---|
| `.HEIC` / `.JPG` / `.JPEG` / `.PNG` / `.TIF` | AVIF/WebP/JPEG set |
| `.MOV` / `.MP4` (HEVC or H.264, SDR 8-bit) | HLS ladder + posters |
| HLG / D-Log / any 10-bit video | **Failed**: "HDR/10-bit source…". Export an SDR Rec.709 version first |
| `.DNG` (raw) | may fail: export a JPEG from the editor first |
| black-and-white photo | fine (greyscale is handled) |
| video with audio | audio dropped on purpose; the site is silent |
| phone video with a rotation flag | encoded upright; record shows portrait size |
| two shots in the same second | second gets the `-2` slug |

## Common mistakes

- **Editing `data/media.json`.** It is a legacy snapshot and the site no longer reads it. The database is the source of truth; edit through the admin.
- **Running two `wrangler dev` processes.** They share `.wrangler/state` and crash with `SQLITE_BUSY`. Use `npm run dev`.
- **Committing originals, `media/`, `.dev.vars` or tokens.** All are gitignored and stay that way.
- **Encoding HEVC for the web.** Firefox and many Windows Chrome setups can't play it, so the ladder stays H.264.
- **Hand-editing generated files.** Change the script, delete the item in the admin, and import again.
- **Graded footage that looks flat.** That is log footage that got past the check, for example 8-bit D-Log. Ask for the graded export.
