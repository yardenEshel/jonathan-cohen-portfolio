# Featured tiles and crop: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jonathan can mark items Featured, so they get a taller, dominant spot in the justified grid, and can crop photos and videos non-destructively, all from the admin.

**Architecture:**
- Two new item columns, `featured` and `crop`, edited through the existing admin PATCH and exposed by `/api/media`.
- The gallery's row-breaking search gives featured rows a taller target and keeps them tidy.
- Crops are rendered by clipping and scaling the media inside its tile (and in the lightbox), so files are never re-encoded.

**Tech Stack:** Cloudflare Workers + D1 (vitest-plugin tests), vanilla JS gallery and admin, CDP browser checks (`tests/browser/*.check.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-18-feature-and-crop-design.md`

## Global Constraints

- `crop` is JSON `{x, y, w, h}` of fractions of the original frame: `0 ≤ x, y`, `0.05 ≤ w, h ≤ 1`, `x+w ≤ 1`, `y+h ≤ 1`. `null` means no crop. Values are stored rounded to 4 decimals.
- Featured row target height: **×1.6** for widths ≥ 640 px and **×1.3** below 640 px.
- A featured row has at most **3** items and at most **1** featured item. Every row has at least 2 items unless there is only 1 item in total.
- Soft rule: a featured item should take at least **60%** of its row's width. Rows where it takes less get a cost penalty of `(0.6 - share) * 4`.
- The public `width` and `height` stay the original size. Display shape = `(width * crop.w) / (height * crop.h)`.
- Admin copy is plain and non-technical. All server text goes through `textContent`.

## Review Focus

1. **Two featured items next to each other in the order:** they must never share a row, and both rows must still have at least 2 tiles. *Task 2 check `two adjacent featured items get separate rows`.*
2. **Featured portrait (9:16) photo:** its row is still at least 2 tiles, ends on the edge, and is taller than normal rows. *Task 2 check `featured portrait row is valid`.*
3. **Extreme crop** (a narrow 9:16 strip of a 16:9 frame, or the minimum 5% size): the tile shape follows it, the image stays sharp (the chosen width covers the scaled size), and the server rejects anything below 5%. *Tasks 1 and 2.*
4. **A featured or cropped item that is hidden or still processing:** it doesn't appear and doesn't disturb the layout. *Covered by the existing ready+visible filter; Task 1 test asserts the fields only on public items.*
5. **Phone width (390 px):** featured rows use ×1.3, rows still end on the edge, and no tile is alone. *Task 2 check at a mobile viewport.*

---

### Task 1: Data and API

**Files:**
- Create: `workers/migrations/0002_feature_crop.sql`
- Modify: `workers/shared/db.js` (`toPublic`), `workers/admin/index.js` (`patchItem`, `adminItem`)
- Test: `tests/workers/admin.test.js`, `tests/workers/site.test.js`

**Interfaces:**
- Produces:
  - `toPublic(row)` adds `featured: boolean` and `crop: {x, y, w, h} | null`;
  - `adminItem` adds the same fields;
  - `PATCH items/:id` accepts `featured: boolean` and `crop: object | null`. A bad crop gets 400 `bad_crop` with the message "That crop isn't valid. Try again or press Reset."

- [ ] **Step 1: Failing tests.**
  - `patch sets featured and crop`: send `{featured: true, crop: {x: 0.1, y: 0.2, w: 0.5, h: 0.6}}`, read it back through `GET items`, expect equal values.
  - `patch crop null resets`
  - `patch rejects bad crop`: for each of `{x: 0.6, w: 0.5, …}` (overflows), `w: 0.01`, `x: -0.1`, and a non-number, expect 400 `bad_crop`.
  - `public api exposes featured and crop` (site test): insert a row with `featured=1` and a crop, expect `toPublic` to include `featured: true` and the crop object; a row without them gives `featured: false, crop: null`.
- [ ] **Step 2:** `npx vitest run`. Expected: the new tests FAIL (no such column).
- [ ] **Step 3:** Add the migration (`ALTER TABLE items ADD COLUMN featured INT NOT NULL DEFAULT 0; ALTER TABLE items ADD COLUMN crop TEXT;`), validation that rounds to 4 decimals, and the fields. Apply locally with `npm run db:migrate:local`.
- [ ] **Step 4:** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** — `feat(api): featured flag and non-destructive crop on items`

### Task 2: Gallery layout and crop rendering

**Files:**
- Modify: `js/gallery.js` (`ratio`, `justify`, `photoTile`, `videoTile`, lightbox slides), `styles.css`
- Test: `tests/browser/gallery.check.mjs`, extended with feature/crop checks that set state through the admin API on `npm run dev` and restore it afterwards

**Interfaces:**
- `ratio(item)` returns the display shape, crop included.
- `justify(items, width)` takes the items (it needs `featured`) and returns boxes `{index, w, h}`. Its rules are those in Global Constraints.
- `cropStyle(item) -> string` gives the inline style for the media inside a tile: `width: ${100/w}%; height: ${100/h}%; left: ${-x/w*100}%; top: ${-y/h*100}%; position: absolute`. An uncropped item gets `""`.
- Photo `sizes` uses `Math.ceil(box.w / crop.w)` px. The lightbox width choice divides by `crop.w` as well.
- Cropped lightbox photos use an `html` slide with the same clipping frame, sized to fit the viewport. Videos already use `html` slides, and get the same frame.

- [ ] **Step 1: Failing checks** in `gallery.check.mjs`:
  - `featured row is taller and the featured tile dominates`: feature one landscape photo. Its row height must be ≥ 1.4× the median of the other rows, have ≥ 2 tiles, and the featured tile's width must be ≥ 55% of the row.
  - `two adjacent featured items get separate rows`
  - `featured portrait row is valid`
  - `cropped tile has the crop's shape and shows the cropped area`: crop a photo to `{x: 0.5, y: 0, w: 0.5, h: 1}`. The tile's width/height must be within 3% of the cropped shape, and the `img` box's left edge must be at -100% of the tile width.
  - `cropped photo stays sharp`: the chosen `currentSrc` width must be ≥ the scaled display width.
  - `lightbox shows the crop`: the visible frame's shape matches the crop.
  - `phone viewport rows valid with a featured item` (390×844, DPR 3).
- [ ] **Step 2:** Run the check. Expected: the new checks FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run all three browser checks. Expected: all pass. Take screenshots on desktop and phone and look at them.
- [ ] **Step 5: Commit** — `feat(gallery): featured rows and cropped tiles`

### Task 3: Admin controls

**Files:**
- Modify: `workers/admin/public/index.html`, `admin.js`, `admin.css`, `.claude/skills/add-portfolio-media/SKILL.md` (one line on Featured and Crop)
- Test: `tests/browser/admin.check.mjs`

**Interfaces:**
- Card: a `button.feature` (★, `aria-pressed`) that sends `PATCH {featured}`, and a `button.crop` that opens `dialog#crop`.
- Crop dialog:
  - image: the photo's 1600 WebP, or the video's 1600 WebP poster;
  - frame `.crop-box`, moved by pointer drag and resized by four corner handles, always kept inside the image;
  - shape buttons `[data-aspect]`: `free`, `original`, `16:9`, `4:3`, `1:1`, `4:5`, `9:16`;
  - buttons `.reset` and `.save`;
  - `.save` sends `PATCH {crop}` (or `{crop: null}` when the frame is the full image) and closes the dialog.
- The card thumbnail shows the crop, using the same clipping as the gallery.

- [ ] **Step 1: Failing checks:**
  - `feature toggle saves`: click the star, reload, expect `aria-pressed="true"` and `featured: true` from `/api/media`.
  - `crop 1:1 saves`: open the crop dialog, click `[data-aspect="1:1"]` and Save. The public API must show `w*width ≈ h*height` within 1%.
  - `crop drag moves frame`: dispatch pointer events on `.crop-box`; after Save the crop's `x` must have changed.
  - `reset clears crop`: open the dialog, Reset, Save; expect `crop: null`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run all checks and suites. Expected: all pass. Take a screenshot of the dialog and look at it.
- [ ] **Step 5: Commit** — `feat(admin): featured star and crop tool`

## After this plan

Deploying is part of tomorrow's go-live, after Access is enabled:
```
npx wrangler d1 migrations apply portfolio --remote -c wrangler.site.jsonc
npx wrangler deploy -c wrangler.site.jsonc
npx wrangler deploy -c wrangler.admin.jsonc
```
