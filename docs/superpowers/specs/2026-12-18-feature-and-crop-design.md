# Featured tiles and crop: design

## Intent

Jonathan has detailed photos that should take more of the grid, so the detail reads without opening them. He also wants to crop photos and videos. He does both himself, as an admin and not a developer, and the grid must stay clean: rows end on the same edge, no tile takes a whole row, and nothing has gaps.

## Goals

- A **Featured** switch per item in the admin. A featured item sits in a taller row and takes most of that row's width.
- A **Crop** tool per item in the admin, for photos and videos. It offers a free frame or preset shapes: Original, 16:9, 4:3, 1:1, 4:5, 9:16.
- Both are **non-destructive.** The original files are never changed, so Reset brings the full frame back.

## Non-goals and anti-goals

- No fixed-cell mosaic and no tiles spanning two rows (option B was rejected).
- No re-encoding when a crop changes. A crop must be instant and free.
- Anti-goal: a featured tile alone in its row, two featured tiles squeezed into one row, or gaps in the grid.

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Feature rows: taller rows inside the existing justified layout | Neighbours in that row also grow taller | **Chosen** |
| B | A big tile spanning two rows, with stacked neighbours | Most editorial look, but neighbours get cropped and the layout is fragile on phones | Rejected |
| C | Fixed-cell mosaic | Crops every drone shot and leaves gaps with mixed shapes | Rejected |

## Design

**Data**
- New columns, added by migration `0002`:
  - `featured INT NOT NULL DEFAULT 0`
  - `crop TEXT NULL`
- `crop` is JSON `{x, y, w, h}` as fractions (0–1) of the original frame, with `x+w ≤ 1`, `y+h ≤ 1`, and `w, h ≥ 0.05`.
- `PATCH /api/admin/items/:id` also accepts `featured` (boolean) and `crop` (object or `null`). Invalid values get a 400 with a plain message.
- The public `/api/media` adds `featured` and `crop` to each item. `width` and `height` stay the original size.

**Layout** (`js/gallery.js`)
- The display shape of an item is its original shape times the crop shape.
- The row-breaking search stays the same, with three changes for any row that contains a featured item:
  - the target row height is ×1.6 on desktop and tablet and ×1.3 on phones;
  - the row holds at most 3 items;
  - the row holds at most one featured item.
- Every row still has at least 2 items and still ends on the same edge as the others.

**Crop rendering** (grid and lightbox alike)
- The tile is a clipping frame. The photo or video inside it is scaled by `1/w` × `1/h` and shifted by `-x`, `-y`, so only the cropped area shows.
- Image size selection uses the scaled width, so cropped areas stay sharp.
- **My call:** the crop applies in the lightbox as well. What Jonathan crops out, he doesn't want shown.

**Admin**
- Each card gets a **Featured** star toggle and a **Crop** button.
- Crop opens a dialog:
  - it shows the photo, or the video's poster frame;
  - the frame can be dragged and resized;
  - it has the preset shape buttons and Reset;
  - **Save** sends the PATCH.
- Changes save immediately, like titles do.

**Tests**
- Worker tests: featured/crop validation, and the fields in the public API.
- Browser checks:
  - a featured tile's row is about 1.6× taller, has at least 2 tiles and is never alone;
  - a cropped tile's shape matches its crop and shows the right area;
  - the admin crop dialog saves.

## Left to the builder

- Exact styling of the star and the crop dialog, in the admin's existing look.
- The handle size and the minimum frame size while dragging.
