---
name: add-portfolio-media
description: Use when new photos or videos (DJI .mov/.mp4/.JPG/.DNG, iPhone .HEIC/.MOV) need to go into the Jonathan Cohen drone portfolio, when files appear in data/, or when asked to rename, sort, encode, convert, transcode or publish portfolio media.
---

# Add Portfolio Media

## Overview

Originals are never served. One command organizes `data/`, builds anything new into `media/`, and registers new items in `data/media.json`. The record is what gets stored (today `data/media.json`, later the database); the files under `media/<type>s/<slug>/` are what gets hosted.

- **Naming:** `data/photos/YYYY-MM-DD_HHMMSS_photo.<ext>` and `data/videos/YYYY-MM-DD_HHMMSS_video.<ext>`. The time is the capture time, read in this order: photo EXIF, then the DJI filename, then video metadata, then the file's modified date. Extensions are lower-case, and a clash in the same second gets `-2`. Rule: `tools/organize_media.py`.
- **Photos:** widths 480…3200 plus the original width, each as AVIF, WebP and JPEG, with the colour profile kept.
- **Videos:** an H.264 HLS ladder at source resolution and below, never upscaled. 2 s segments, no audio, plus poster frames. The site's player picks the highest rung the tile or screen needs.

## Steps

1. **Drop originals anywhere in `data/`.** Any name and any sub-folder is fine.
2. **Run the build:**
   ```bash
   python3 tools/build_media.py
   ```
   - Run it in the background when videos are involved: a 25 s 4K clip takes about 4 min.
   - It prints each rename, then `build <file>` per file. Finished outputs are skipped.
   - At the end it prints `added N new item(s)`.
   - Read every `SKIPPED` / `FAILED` line on stderr; never ignore them.
   - `python3 tools/organize_media.py --dry-run` previews the renames without moving anything.
3. **Check the output:**
   ```bash
   grep -o 'RESOLUTION=[0-9x]*' media/videos/<slug>/master.m3u8   # top rung must equal source size
   ls media/photos/<slug>/                                       # every width × avif/webp/jpg
   ```
   For portrait media, width < height in the record. Look at the poster or one photo to confirm it is upright.
4. **Complete each new record** in `data/media.json`. New items are appended at the end with an empty title.
   - `title` and `location`: ask the user; don't invent them. An empty title shows no caption.
   - `color`: the dominant colour as a hex value, shown while the item loads. The default is `#1a1a1a`.
   - **Order:** array order is layout order. The page balances rows of about 3 on desktop, and a portrait takes about a third of a landscape slot. Mix orientations.
5. **Hosting and database** (design: `docs/superpowers/specs/2026-12-17-media-backend-design.md`). Until that's built, items are served locally from `media/`. Afterwards, Jonathan uploads through `/admin` and the GitHub encoding job runs this same pipeline. Update this step when it ships.
6. **Verify in the browser** at `python3 -m http.server 8080`:
   - rows are full width with no lone items;
   - the video plays when centred in the screen;
   - the lightbox opens at full quality.

## Quick reference

| Input | Result |
|---|---|
| `.HEIC` / `.JPG` / `.JPEG` / `.PNG` / `.TIF` | `data/photos/…_photo.<ext>` → AVIF/WebP/JPEG set |
| `.MOV` / `.MP4` (HEVC or H.264, SDR 8-bit) | `data/videos/…_video.<ext>` → HLS ladder + posters |
| HLG / D-Log / any 10-bit video | **SKIPPED**: export an SDR Rec.709 version first |
| `.DNG` (raw) | may fail to load: export a JPEG from the editor first |
| video with audio | audio dropped on purpose; the site is silent |
| phone video with a rotation flag | encoded upright; record shows portrait size |
| file already built under its old name | organize moves the `media/` folder and record; no re-encode |

## Common mistakes

- **Renaming by hand.** Let `organize_media.py` do it. Hand-made names break the record ↔ folder link.
- **Passing file paths to `build_media.py`.** That mode only prints JSON: no organizing, no registering. Use it for debugging only.
- **Committing originals or `media/`.** Both are gitignored and stay that way.
- **Encoding HEVC for the web.** Firefox and many Windows Chrome setups can't play it, so the ladder stays H.264.
- **Hand-editing generated files.** Change the script instead, delete the item's folder and rebuild.
- **Graded footage that looks flat.** That is log footage that got past the check, for example 8-bit D-Log. Ask for the graded export.
