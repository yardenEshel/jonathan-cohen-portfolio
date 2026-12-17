# Media Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jonathan uploads and edits his portfolio from a login-protected admin while the public site serves his media from Cloudflare's free tier, with encoding by the existing x264 pipeline on GitHub Actions. Everything runs locally first and is deployed later.

**Architecture:** There are two Cloudflare Workers sharing one R2 bucket (`MEDIA`) and one D1 database (`DB`).
- **Site Worker** (`workers/site`): the existing static site as assets, plus a public read API, `/media/*` streamed from R2, and a token-protected job API used by the encoder.
- **Admin Worker** (`workers/admin`): the dashboard plus admin API. In production the whole hostname sits behind Cloudflare Access.
- **Encoder** (`tools/encode_job.py`): talks only to the job API, so the same script runs locally and in GitHub Actions.

**Tech Stack:**
- Cloudflare Workers (ES modules, plain JS), D1, R2, Wrangler (local mode persists to `.wrangler/state`).
- Tests: Vitest + `@cloudflare/vitest-pool-workers` for the Workers; Python 3.12 stdlib `unittest` for `tools/`.
- Media: ffmpeg + libvips. Player: hls.js.

**Spec:** `docs/superpowers/specs/2026-12-17-media-backend-design.md`

## Global Constraints

- $0: no paid plans. Uploads are refused when used + incoming > **9.5 GB** (`STORAGE_LIMIT_BYTES = 9_500_000_000`), enforced in the admin API.
- Video ladder: short side source, then 1080, 720 and 480 below it. **No 1440.** The 2160 rung is capped at **14000 kbit/s**. Keyframes every **2 s**, HLS `hls_time` **6**, H.264 High, `yuv420p`, no audio.
- Ladder caps (kbit/s): 2160 → 14000, 1080 → 7000, 720 → 4000, 480 → 1800. The top rung takes the cap of the nearest ladder entry ≥ the source's short side. Skip rungs ≥ 0.9 × short side.
- File naming: `YYYY-MM-DD_HHMMSS_photo|video.<ext>`, lower-case ext, `.jpeg` → `.jpg`, same-second clash → `-2`, `-3`… The slug is the name stem with non-alphanumerics replaced by `-`. Item id is `p-<slug>` / `v-<slug>`.
- R2 keys: `raw/<itemId>.<ext>` (temporary); `media/photos/<slug>/…` and `media/videos/<slug>/…`.
- Public JSON shape stays as today's `data/media.json` items. Fields: `id, type, title, location, width, height, color, photo{base,widths,formats} | video{hls,poster,posterSmall}`. Paths are relative (`media/...`).
- Admin login: Cloudflare Access on the admin hostname in production. No passwords in our code. Allowlisted emails are never committed.
- Secrets live only in `.dev.vars` (gitignored) locally and in Wrangler/GitHub secrets in production: `JOB_TOKEN`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`, `GITHUB_TOKEN`, `GITHUB_REPO`.
- All user-entered text is escaped before being inserted as HTML, both in the site and in the admin.
- Originals and generated media are never committed (`data/*` except `data/media.json`, `media/`, `spikes/`, `.wrangler/`, `.dev.vars`).

## Review Focus

1. **Unsupported or HDR upload** (a `.txt`, a 10-bit D-Log clip): the item ends `failed` with a plain reason shown in the admin, the raw file is deleted, and its bytes stop counting toward storage. *Test: Task 4 `fail removes raw and frees usage`; Task 5 `test_hdr_reports_failure`.*
2. **Item deleted while encoding**: the job's complete call must not resurrect it. The API returns 410, and the media the job uploaded is removed. *Test: Task 4 `complete on deleted item returns 410 and cleans media`.*
3. **Abandoned upload** (browser closed mid-upload): `uploading` items older than 6 h stop counting toward storage and are purged when the list loads. *Test: Task 6 `stale uploading items are purged and not counted`.*
4. **Two files shot in the same second**: unique slugs `…-2`, with no overwrite in R2. *Test: Task 1 `test_same_second_gets_suffix`; Task 4 `import with existing slug gets suffix`.*
5. **Title or location containing HTML** (`<img onerror>`): shown as text on the site and in the admin. *Test: Task 7 headless check `escapes html in titles`.*

---

## File Structure

```
data/                     (rename from Data/ — case matters on Linux)
tools/
  organize_media.py       naming rule: final_name(), capture_time() (modify)
  build_media.py          ladder/HLS changes; ladder_for() pure fn (modify)
  encode_job.py           job-API client: --pending | --item ID | --import FILE (create)
tests/python/
  test_naming.py, test_ladder.py, test_encode_job.py
workers/
  shared/db.js            row <-> public JSON, usage(), purgeStale()
  shared/http.js          json(), error(), escape-free helpers
  site/index.js           public API, /media/*, job API
  admin/index.js          admin API
  admin/public/           index.html, admin.js, admin.css (dashboard)
  migrations/0001_init.sql
wrangler.site.jsonc, wrangler.admin.jsonc, package.json, vitest.config.js
tests/workers/site.test.js, job.test.js, admin.test.js
js/gallery.js, dist/about_me.html, dist/contact.html, js/site.js (create)
.github/workflows/encode.yml
docs/setup.md             deploy checklist for the user
.claude/skills/add-portfolio-media/SKILL.md (modify)
```

---

### Task 1: Pipeline update (naming function, ladder, 6 s segments, data/ rename)

**Files:**
- Modify: `tools/organize_media.py`, `tools/build_media.py`, `.gitignore`
- Rename: `Data/` → `data/`. Use two `git mv` steps or `mv Data data_tmp && mv data_tmp data`, because the filesystem is case-insensitive.
- Test: `tests/python/test_naming.py`, `tests/python/test_ladder.py`

**Interfaces:**
- Produces:
  - `organize_media.final_name(path: Path, kind: str, taken: set[str]) -> str`: file name only, no folder.
  - `organize_media.kind(path) -> 'photo'|'video'|None`
  - `organize_media.slug(name) -> str`
  - `build_media.ladder_for(width: int, height: int) -> list[tuple[int, int]]`: `(short_side, kbps)` pairs.
  - `build_media.build_photo(src: Path, slug: str, out_root: Path = OUT) -> dict`, `build_media.build_video(src: Path, slug: str, out_root: Path = OUT) -> dict`: the explicit `slug` overrides the default derived from `src`; `out_root` replaces `media/` as the output folder, while record paths stay `media/...`.

- [ ] **Step 1: Write failing tests**

```python
# tests/python/test_naming.py
class TestNaming(unittest.TestCase):
    def test_dji_filename_time(self):          # no EXIF readable -> DJI name used
        p = make_empty_file("dji_fly_20250404_131334_0029_1743920878158_video.mov")
        self.assertEqual(final_name(p, "video", set()), "2025-04-04_131334_video.mov")
    def test_ext_lowercased_and_jpeg(self):
        p = make_empty_file("dji_fly_20250403_142942_0012_1_photo.JPEG")
        self.assertEqual(final_name(p, "photo", set()), "2025-04-03_142942_photo.jpg")
    def test_same_second_gets_suffix(self):
        p = make_empty_file("dji_fly_20250404_131334_0029_1_video.mov")
        self.assertEqual(final_name(p, "video", {"2025-04-04_131334_video.mov"}), "2025-04-04_131334_video-2.mov")
    def test_slug(self):
        self.assertEqual(slug("2025-04-04_131334_video-2.mov"), "2025-04-04-131334-video-2")

# tests/python/test_ladder.py
class TestLadder(unittest.TestCase):
    def test_4k_landscape(self):
        self.assertEqual(ladder_for(3840, 2160), [(2160, 14000), (1080, 7000), (720, 4000), (480, 1800)])
    def test_portrait_1466(self):
        self.assertEqual(ladder_for(1466, 2156), [(1466, 14000), (1080, 7000), (720, 4000), (480, 1800)])
    def test_1080_source_no_upscale(self):
        self.assertEqual(ladder_for(1920, 1080), [(1080, 7000), (720, 4000), (480, 1800)])
```

`make_empty_file` writes an empty file into a `tempfile.TemporaryDirectory`. Its mtime is irrelevant because the DJI name wins.

- [ ] **Step 2:** Run `python3 -m unittest discover -s tests/python -v`. Expected: FAIL (ImportError / NameError for `final_name`, `ladder_for`).
- [ ] **Step 3: Refactor `organize_media.py` and `build_media.py`.**
  - Extract `final_name(path, kind, taken)` from `target_for` (`taken` is a set of names already used in the destination folder). `target_for` keeps working by calling it with the folder's existing names.
  - Extract `ladder_for` from `build_video` and apply the Global Constraints ladder.
  - In the ffmpeg call: `-hls_time 6`, keep the GOP at `round(fps*2)`.
  - Add the `slug` and `out_root` parameters to `build_photo` and `build_video`.
  - Point `.gitignore` at lower-case `data/`.
- [ ] **Step 4:** Run the tests. Expected: 7 passed.
- [ ] **Step 5: Smoke-rebuild one video** with the new ladder:
  ```bash
  rm -rf media/videos/2025-04-04-112242-video
  python3 tools/build_media.py
  grep -o 'RESOLUTION=[0-9x]*' media/videos/2025-04-04-112242-video/master.m3u8
  ```
  Expected: `1466x2156 1080x1588 720x1058 480x706`, with `#EXT-X-TARGETDURATION:6` in a media playlist.
- [ ] **Step 6: Commit** — `feat(tools): shared naming fn, 4-rung ladder, 6s HLS segments`

### Task 2: Workers scaffold, D1 schema, test harness

**Files:**
- Create: `package.json`, `wrangler.site.jsonc`, `wrangler.admin.jsonc`, `vitest.config.js`, `workers/migrations/0001_init.sql`, `workers/shared/http.js`, `.dev.vars.example`
- Test: `tests/workers/schema.test.js`

**Interfaces:**
- Produces:
  - Bindings `DB` (D1, `database_name: "portfolio"`) and `MEDIA` (R2, `bucket_name: "portfolio-media"`) in both configs.
  - Both configs share `--persist-to .wrangler/state` so local dev sees the same data.
  - Site assets dir `.` with `assets.run_worker_first: ["/api/*", "/media/*"]`.
  - Admin assets dir `workers/admin/public`.
  - npm scripts:
    - `dev:site` — `wrangler dev -c wrangler.site.jsonc --port 8787 --persist-to .wrangler/state`
    - `dev:admin` — port 8788
    - `db:migrate:local`
    - `test`
  - `http.js`: `json(data, status=200, headers={})`, `error(status, code, message)`. The response body for `error` is `{error: code, message}`.

Schema (exact):

```sql
CREATE TABLE items (
  id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('photo','video')), slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', width INT, height INT,
  color TEXT NOT NULL DEFAULT '#1a1a1a', position INT NOT NULL DEFAULT 0, visible INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('uploading','processing','ready','failed')),
  error TEXT, raw_key TEXT, raw_bytes INT NOT NULL DEFAULT 0, bytes INT NOT NULL DEFAULT 0,
  paths TEXT, captured_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE site (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

`slug` is NULL-free. Items in `uploading` get a placeholder slug `pending-<id>` until encoding names them.

- [ ] **Step 1: Write a failing test.** `schema.test.js`: after applying migrations (`applyD1Migrations` from `cloudflare:test` in a setup file), `SELECT name FROM sqlite_master WHERE type='table'` includes `items` and `site`. Inserting an item with `status='done'` throws.
- [ ] **Step 2:** `npm test`. Expected: FAIL (no migrations / config).
- [ ] **Step 3:** Create the files above. Install `wrangler`, `vitest` and `@cloudflare/vitest-pool-workers` at current versions as devDependencies.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** — `chore(workers): scaffold site/admin workers, D1 schema, vitest`

### Task 3: Site Worker — public API and media delivery

**Files:**
- Create: `workers/site/index.js`, `workers/shared/db.js`
- Test: `tests/workers/site.test.js`

**Interfaces:**
- Consumes: the schema and `http.js` from Task 2.
- Produces:
  - `db.toPublic(row) -> object`: the Global Constraints JSON shape, built from `paths` JSON (`{photo:{base,widths,formats}}` or `{video:{hls,poster,posterSmall}}`).
  - `db.listPublic(env) -> object[]`: `status='ready' AND visible=1 ORDER BY position, created_at`.
  - `db.getSite(env) -> Record<string,string>`
  - Routes:
    - `GET /api/media` → `{items}`, with `Cache-Control: public, max-age=60`.
    - `GET /api/site` → settings object.
    - `GET /media/<key>`: streams the R2 object `media/<key>`. Honours `Range` (206 + `Content-Range`). Sets `Content-Type` from the extension (`.m3u8` → `application/vnd.apple.mpegurl`, `.ts` → `video/mp2t`, `.webp`, `.avif`, `.jpg`). Cache headers: `.m3u8` → `max-age=300`, everything else → `max-age=31536000, immutable`. Missing key → 404.

- [ ] **Step 1: Write failing tests:**
  - `GET /api/media returns only ready+visible items in position order`
  - `GET /api/media item shape matches media.json` (deep-equal against one fixture row converted by `toPublic`)
  - `GET /media serves bytes with immutable cache and content-type`
  - `GET /media honours Range` (put 100 bytes, request `bytes=10-19`, expect 206, length 10)
  - `GET /media missing key is 404`
  - `GET /api/site returns settings`
- [ ] **Step 2:** `npm test -- site`. Expected: FAIL.
- [ ] **Step 3:** Implement. Use `env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers })`, and `object.writeHttpMetadata(headers)` where present.
- [ ] **Step 4:** `npm test -- site`. Expected: 6 passed.
- [ ] **Step 5: Commit** — `feat(site-worker): public media/site API and R2 media delivery`

### Task 4: Job API (encoder ↔ Worker), on the site Worker

**Files:**
- Modify: `workers/site/index.js`, `workers/shared/db.js`
- Test: `tests/workers/job.test.js`

**Interfaces:**
- **Auth:** every `/api/job/*` request requires `Authorization: Bearer ${env.JOB_TOKEN}`. Otherwise it gets 401. If `JOB_TOKEN` is unset, the server returns 503 (never open).
- **Routes:**
  - `GET /api/job/pending` → `{items:[{id, type, raw_key}]}` with `status='processing'`.
  - `GET /api/job/raw/:id` → streams the R2 object at `raw_key`.
  - `PUT /api/job/media/<path>`: writes the R2 key `media/<path>` and returns 204. Each request body is ≤ 100 MB; segments are small.
  - `POST /api/job/items` with `{type, slug, captured_at}` → `{id, slug}`. This is import without a raw file, for migration and local runs. If the slug already exists, it gets `-2`, `-3`, …
  - `POST /api/job/complete/:id` with `{slug, width, height, color, paths, bytes, captured_at}`:
    - sets `status='ready'`, updates the fields, sets `raw_bytes=0`, deletes the raw file, and returns 200;
    - if the row is missing, it deletes every R2 key under `media/<type>s/<slug>/` and returns **410**.
  - `POST /api/job/fail/:id` with `{error}`: `status='failed'`, `error` stored, raw deleted, `raw_bytes=0`.
- **Produces:**
  - `db.deletePrefix(env, prefix) -> number`: paginates `env.MEDIA.list({prefix, cursor})` and deletes each page. Task 6 uses it too.
  - `db.uniqueSlug(env, slug) -> string`

- [ ] **Step 1: Write failing tests:**
  - `job routes reject missing or wrong token` (401)
  - `job routes 503 when JOB_TOKEN unset`
  - `pending lists processing items only`
  - `complete marks ready, stores paths, deletes raw`
  - `complete on deleted item returns 410 and cleans media` *(Review Focus 2)*
  - `fail removes raw and frees usage` *(Review Focus 1)*: after the fail, `raw_bytes` is 0 and the raw key is gone.
  - `import with existing slug gets suffix` *(Review Focus 4)*
  - `PUT media writes object readable via GET /media`
- [ ] **Step 2:** `npm test -- job`. Expected: FAIL.
- [ ] **Step 3:** Implement. Set the test `JOB_TOKEN` via `miniflare.bindings` in `vitest.config.js`.
- [ ] **Step 4:** `npm test -- job`. Expected: 8 passed.
- [ ] **Step 5: Commit** — `feat(site-worker): token-protected job API for the encoder`

### Task 5: Encoder job client (`tools/encode_job.py`)

**Files:**
- Create: `tools/encode_job.py`
- Test: `tests/python/test_encode_job.py`

**Interfaces:**
- Consumes:
  - the job API (Task 4);
  - `final_name`, `kind`, `slug` (Task 1);
  - `build_photo(src, slug, out_root)`, `build_video(src, slug, out_root)` (Task 1).
- CLI: `python3 tools/encode_job.py --api URL [--pending | --item ID | --import FILE...]`. The token comes from the env var `JOB_TOKEN`. Uses stdlib `urllib` only.
- Flow for one item:
  1. Download the raw file to a temp dir.
  2. `final_name(tmp, kind, set())` → capture-time name.
  3. Build with `out_root=<tmp>/media`.
  4. PUT every file under `media/<type>s/<slug>/`.
  5. POST complete with the record from build plus `bytes` (sum of the uploaded file sizes).
  6. On any exception, POST fail with `str(e)`.
- `--import FILE` calls `POST /api/job/items` first (slug from `final_name`), then runs steps 3–5 using the local file.
- Exit code is 0 when every item succeeded, otherwise 1.

- [ ] **Step 1: Write failing tests.** Use a fake job API built on `http.server` in a thread, recording requests.
  - `test_photo_item_uploads_all_files_then_completes`: uses a real 64×48 JPEG generated with `vips black`; expects PUTs for the 3 formats × widths, then one complete, with `bytes` > 0.
  - `test_hdr_reports_failure` *(Review Focus 1)*: a 1 s 10-bit `testsrc` clip made with ffmpeg; expects one `fail` whose body mentions `HDR/10-bit`, and no complete.
  - `test_exit_code_nonzero_on_failure`
- [ ] **Step 2:** `python3 -m unittest tests.python.test_encode_job -v`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: 3 passed.
- [ ] **Step 5: Commit** — `feat(tools): encode_job client for the job API`

### Task 6: Admin Worker API

**Files:**
- Create: `workers/admin/index.js`, `workers/admin/r2presign.js`
- Modify: `workers/shared/db.js`
- Test: `tests/workers/admin.test.js`

**Interfaces:**
- Consumes: `db.*` (Tasks 3–4), `http.js`.
- **Access check:** when `env.REQUIRE_ACCESS === "1"`, any request without a `Cf-Access-Jwt-Assertion` header gets 401. Locally and in tests this is unset.
- **Produces `db.usage(env) -> {usedBytes, limitBytes: 9_500_000_000}`:**
  - sums `bytes + raw_bytes` over every row whose status is not `uploading`;
  - also counts `uploading` rows created < 6 h ago, using their `raw_bytes`.
- **Produces `db.purgeStale(env)`:** deletes `uploading` rows older than 6 h, plus their raw keys.
- **Routes** (all under `/api/admin`):
  - `GET usage`
  - `GET items`: every item, any status, with `error`, ordered by position. Calls `purgeStale` first.
  - `POST uploads` with `{filename, size, contentType}`:
    - 415 unless the extension is in the photo/video sets from `organize_media`;
    - **409 `storage_full`** if `usedBytes + size > limitBytes`;
    - otherwise inserts an `uploading` row with `raw_bytes=size`, `raw_key=raw/<id>.<ext>`, and returns `{id, upload: {url, method: "PUT", headers}}`;
    - `url` is a presigned R2 S3 PUT (SigV4, 1 h expiry, via `r2presign.js`) when the R2 S3 credentials are set. Otherwise it is the local `/api/admin/raw/<id>`, which accepts the PUT body into R2 (dev only).
  - `POST uploads/:id/complete`: requires the raw object to exist, otherwise 409 `upload_missing`. Sets `processing`, then dispatches. If `GITHUB_TOKEN`/`GITHUB_REPO` are set, it POSTs `https://api.github.com/repos/${GITHUB_REPO}/dispatches` with `{event_type:"encode", client_payload:{item_id}}`. Otherwise it does nothing (locally you run `encode_job.py --pending`).
  - `PATCH items/:id` with any of `{title, location, visible}`: title and location trimmed, max 120 characters.
  - `PUT order` with `{ids:[…]}`: positions are set to the array index; unknown ids → 400.
  - `DELETE items/:id`: `deletePrefix` for `media/<type>s/<slug>/`, deletes the raw file if any, deletes the row.
  - `GET site` / `PUT site`: keys are limited to `about_text, about_photo, contact_email, instagram, facebook, linkedin, behance, twitter`; unknown keys → 400. `about_photo` must be the id of a ready photo.

- [ ] **Step 1: Write failing tests:**
  - `upload refused over 9.5 GB with storage_full`
  - `upload refused for unsupported extension (415)`
  - `upload then local PUT then complete -> processing`
  - `complete without raw object -> 409 upload_missing`
  - `stale uploading items are purged and not counted` *(Review Focus 3)*: insert an `uploading` row with `created_at` 7 h ago and `raw_bytes=9e9`; expect `usage.usedBytes` to exclude it and `items` not to list it.
  - `patch trims and caps title`
  - `order sets positions; unknown id 400`
  - `delete removes media prefix and row`
  - `site rejects unknown key; about_photo must be a ready photo`
  - `REQUIRE_ACCESS rejects requests without access header`
  - `presigned url used when R2 creds set`: assert the URL host is `<account>.r2.cloudflarestorage.com` and that it contains `X-Amz-Signature`.
- [ ] **Step 2:** `npm test -- admin`. Expected: FAIL.
- [ ] **Step 3:** Implement. `r2presign.js` exports `presignPut({accountId, accessKeyId, secretAccessKey, bucket, key, expires}) -> Promise<string>`, using the `aws4fetch` `AwsV4Signer` with `signQuery: true`.
- [ ] **Step 4:** `npm test -- admin`. Expected: 11 passed.
- [ ] **Step 5: Commit** — `feat(admin-worker): uploads with storage guard, item/site editing, dispatch`

### Task 7: Admin dashboard UI

**Files:**
- Create: `workers/admin/public/index.html`, `admin.js`, `admin.css`
- Test: `tests/browser/admin.check.mjs`, a headless-Chrome CDP script in the style of the existing checks. It runs against `npm run dev:admin` and `dev:site`.

**Interfaces:**
- Consumes: the admin API (Task 6) only.
- **Look:** the site's look (black background, Signika, white text). The copy is plain and non-technical.
- **Sections:**
  1. **Storage meter:** "3.1 GB of 9.5 GB used". It turns amber above 80% and is red/blocked at the limit, showing the 409 message "Storage is full — delete something before uploading."
  2. **Upload drop zone:** multiple files. Each file gets a progress bar (XHR `upload.onprogress`) and then a "Processing…" chip.
  3. **Item grid:** thumbnail, title and location inputs (saved on blur), visibility toggle, delete button (with a confirmation that names the item), drag-and-drop reorder (saved on drop), and a status badge. Failed items show the error text.
  4. **Site settings form:** about text, about photo (chosen from ready photos), contact email, social links.
- Polls `GET items` every 10 s while any item is `processing` or `uploading`.
- All server text is inserted via `textContent` or an escaping helper.

- [ ] **Step 1: Write the failing check script.**
  - `shows storage meter`
  - `uploads a jpg and shows processing`: the test runs `encode_job.py --pending` with the dev token, then expects `ready` within 60 s.
  - `edits title and it appears on the public /api/media`
  - `escapes html in titles` *(Review Focus 5)*: set the title `<img src=x onerror=alert(1)>`; expect the DOM to contain no `img[src="x"]` in the admin and on the public gallery.
  - `reorder persists after reload`
  - `delete removes item`
- [ ] **Step 2:** `node tests/browser/admin.check.mjs`. Expected: FAIL (no page).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the check. Expected: all 6 pass. Then take a screenshot and look at it.
- [ ] **Step 5: Commit** — `feat(admin): dashboard UI for uploads, editing, order and site settings`

### Task 8: Public site reads the API

**Files:**
- Modify: `js/gallery.js` (`MEDIA_URL = "/api/media"`), `dist/about_me.html`, `dist/contact.html`
- Create: `js/site.js`
- Test: extend `tests/browser/admin.check.mjs` or add `tests/browser/site.check.mjs`

**Interfaces:**
- Consumes: `GET /api/site` and `GET /api/media` (Task 3).
- `js/site.js` fills elements by attribute:
  - `[data-site="about_text"]` gets `textContent`, with paragraphs split on blank lines into `<p>` built through DOM nodes;
  - `[data-site-photo]` is the about photo, as a `<picture>` built from the item's `photo.base`;
  - `[data-site-link="instagram"]` etc. get their `href`, and are hidden when empty;
  - `[data-site="contact_email"]`.
- **Contact page (decision for the spec's open item):** the template form is replaced by a `mailto:` link to `contact_email` plus the social links. $0, nothing to store.
- The template bio ("I'm Sophia…") is removed from the HTML. Its slot is now empty until it is set in the admin.

- [ ] **Step 1: Failing check:**
  - `about page shows text from /api/site`
  - `contact page mailto uses contact_email`
  - `empty social link hidden`
  - `gallery loads from /api/media`
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it. Expected: pass. Rerun the earlier gallery check (`cdp-test2.mjs` logic, moved into `tests/browser/gallery.check.mjs`): centre-only autoplay, adaptive levels, lightbox, no console errors.
- [ ] **Step 5: Commit** — `feat(site): gallery, about and contact read from the API`

### Task 9: Migrate the 11 local items into local D1/R2

**Files:**
- Modify: `.claude/skills/add-portfolio-media/SKILL.md`. Rewrite it for the new flow: Jonathan uses the admin; developers use `encode_job.py --import` for bulk imports. `build_media.py` stays the engine.
- No new code. This exercises `encode_job.py --import`.

- [ ] **Step 1:** With `dev:site` running:
  ```bash
  JOB_TOKEN=$(grep JOB_TOKEN .dev.vars | cut -d= -f2) python3 tools/encode_job.py --api http://localhost:8787 --import data/photos/* data/videos/*
  ```
  Expected: exit 0, 11 items `ready`. Videos are re-encoded with the new ladder.
- [ ] **Step 2:** Copy the titles, order and visibility from `data/media.json` through `PATCH`/`PUT order`. This is a one-off; a curl loop in the step is fine.
- [ ] **Step 3:** Verify `curl localhost:8787/api/media | jq '.items | length'` → `11`. Run the gallery check from Task 8.
- [ ] **Step 4: Commit** — `chore: migrate local items; skill updated for admin flow`

### Task 10: GitHub encoding workflow and setup checklist

**Files:**
- Create: `.github/workflows/encode.yml`, `docs/setup.md`
- Delete: `.github/FUNDING.yml`, `.github/ISSUE_TEMPLATE/` (template author's)

**Interfaces:**
- Workflow:
  - trigger `repository_dispatch: types: [encode]`, plus `workflow_dispatch` (manual run, with input `item_id`);
  - `concurrency: encode-${{ github.event.client_payload.item_id || inputs.item_id }}`;
  - runs on `ubuntu-24.04`;
  - installs `ffmpeg libvips-tools libheif-plugin-aomenc libheif-plugin-libde265`;
  - runs `python3 tools/encode_job.py --api ${{ secrets.SITE_URL }} --item <id>`, with env `JOB_TOKEN` from secrets.
- `docs/setup.md`: the user's checklist in plain steps.
  1. Cloudflare account. Enable R2, adding a card if asked; note it is never charged thanks to the guard. Create the bucket `portfolio-media`. Set CORS on the bucket for PUT from the admin hostname. Create an R2 API token.
  2. `npx wrangler login`. `wrangler d1 create portfolio`, then put the id in both configs. Apply the migrations remotely.
  3. Deploy the site and the admin.
  4. Enable Access on the admin Worker (Settings → Domains & Routes → workers.dev → Enable Cloudflare Access), with Jonathan's email and the user's.
  5. GitHub: a new public repo; `git remote set-url origin <new>`; push. Add the secrets `SITE_URL` and `JOB_TOKEN`. Create a fine-grained token with Contents read/write on this repo → `wrangler secret put GITHUB_TOKEN` (admin).
  6. Set the `wrangler secret put` values for `JOB_TOKEN` (site) and the R2 credentials (admin).
  7. Run `encode_job.py --import` against production to upload the 11 items.
  8. Fallback if Access asks for a card and the user declines: note that "Sign in with Google" in the admin Worker is the fallback, built as a separate small task if needed.

- [ ] **Step 1:** Validate the workflow syntax: `npx --yes @action-validator/cli .github/workflows/encode.yml`. Expected: no errors.
- [ ] **Step 2:** In CI-like conditions, check that the Ubuntu packages can write AVIF. Run in Docker if available (`docker run ubuntu:24.04 …` → `vips copy x.jpg x.avif`). If Docker is unavailable, flag this for the first real workflow run in `docs/setup.md`.
- [ ] **Step 3: Commit** — `ci: GitHub encode workflow; setup checklist`

---

## Out of this plan (next, needs the user)

Deployment (`docs/setup.md`): it needs the user's Cloudflare and GitHub accounts and is done together after Task 10.
