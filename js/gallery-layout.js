// Shared portfolio layout and crop geometry.
(function (root) {
const GAP = 12;
// Display shape: the original shape, narrowed/widened by the admin's crop (if any).
function ratio(item) {
  const c = item.crop;
  return c ? (item.width * c.w) / (item.height * c.h) : item.width / item.height;
}

// Inline style that shows only the crop frame of a media element inside a clipping box.
function cropStyle(c) {
  if (!c) return "";
  const pct = (n) => `${+(n * 100).toFixed(4)}%`;
  return `position:absolute;max-width:none;max-height:none;width:${pct(1 / c.w)};height:${pct(1 / c.h)};left:${pct(-c.x / c.w)};top:${pct(-c.y / c.h)}`;
}

// CSS px the full (uncropped) image is drawn at when the visible frame is `w` px wide.
const drawnWidth = (crop, w) => Math.ceil(w / (crop ? crop.w : 1));

// The frame actually shown in a slot of shape `slot` (w/h): the item's own crop (or the full frame),
// trimmed evenly on two sides to fit. Neighbours of a featured item are trimmed this way.
function fitCrop(item, slot) {
  const c = item.crop || { x: 0, y: 0, w: 1, h: 1 };
  const shape = ratio(item);
  if (Math.abs(slot - shape) / shape < 0.005) return item.crop || null;
  if (slot < shape) {
    const w = c.w * (slot / shape);
    return { x: c.x + (c.w - w) / 2, y: c.y, w, h: c.h };
  }
  const h = c.h * (shape / slot);
  return { x: c.x, y: c.y + (c.h - h) / 2, w: c.w, h };
}

// Target row height: ~3 landscape items per row on desktop, ~2 on tablet.
function targetRowHeight(width) {
  if (width >= 1024) return width / 4.2;
  if (width >= 640) return width / 3;
  return width / 2.6;
}

// Picks all row breaks at once (smallest total deviation from the target height),
// so every row - including the last - spans the full width and rows stay even.
// Never puts a single item alone in a row unless there is only one item.
const MAX_PER_ROW = 6;
const MAX_PER_FEATURED_ROW = 3;
const FEATURED_SHARE = 0.65; // a featured item takes this much of its row; its neighbours are trimmed to fit
const FEATURED_MAX_H = 1.3; // ... but its row is never taller than this times the featured target height
// Breaking a featured-row rule costs this much: high enough that it only happens when the order
// leaves no other choice (e.g. the first two items both featured), but finite, so a layout always exists.
const RULE_BREAK = 1e6;

function justify(items, width) {
  const n = items.length;
  if (!n) return [];
  const ratios = items.map(ratio);
  const target = targetRowHeight(width);
  const featuredBoost = width >= 640 ? 1.6 : 1.3;
  const rowHeight = (i, j) => {
    let sum = 0;
    for (let k = i; k < j; k++) sum += ratios[k];
    return (width - GAP * (j - i - 1)) / sum;
  };

  if (n === 1) {
    const h = Math.min(rowHeight(0, 1), target * (items[0].featured ? featuredBoost : 1) * 1.5);
    return [{ index: 0, w: Math.floor(ratios[0] * h), h: Math.round(h) }];
  }

  // Cost of one row [i, j): squared log deviation from its target height (cramped rows count
  // double). Rows with a featured item aim taller, hold at most 3 items and only one featured item,
  // and are penalised when the featured item gets less than 60% of the width.
  // Geometry of row [i, j): height and each tile's (unrounded) width. A plain row keeps every
  // tile's shape. In a featured row the featured item gets FEATURED_SHARE of the width (row height
  // capped), never trimmed itself; its neighbours split the rest and are trimmed to fit.
  const geometry = (i, j) => {
    let featured = -1;
    let broken = 0;
    for (let k = i; k < j; k++) {
      if (!items[k].featured) continue;
      if (featured >= 0) broken++;
      else featured = k;
    }
    if (featured >= 0 && j - i > MAX_PER_FEATURED_ROW) broken++;
    const natural = rowHeight(i, j);
    const plain = { featured, broken, h: natural, widths: ratios.slice(i, j).map((r) => r * natural) };
    if (featured < 0 || (ratios[featured] * natural) / width >= FEATURED_SHARE) return plain;
    const avail = width - GAP * (j - i - 1);
    const h = Math.min((FEATURED_SHARE * avail) / ratios[featured], target * featuredBoost * FEATURED_MAX_H);
    const fw = ratios[featured] * h;
    let rest = 0;
    for (let k = i; k < j; k++) if (k !== featured) rest += ratios[k];
    const widths = [];
    for (let k = i; k < j; k++) widths.push(k === featured ? fw : ((avail - fw) * ratios[k]) / rest);
    return { featured, broken, h, widths };
  };

  const rowCost = (i, j) => {
    const g = geometry(i, j);
    const dev = Math.log(g.h / (g.featured >= 0 ? target * featuredBoost : target));
    let cost = dev * dev * (dev < 0 ? 2 : 1) + g.broken * RULE_BREAK;
    // trimming a neighbour costs by how far its shape is changed
    for (let k = i; k < j; k++) {
      const t = Math.log(g.widths[k - i] / g.h / ratios[k]);
      cost += t * t;
    }
    if (g.featured >= 0) {
      const share = g.widths[g.featured - i] / width;
      if (share < FEATURED_SHARE - 0.05) cost += (FEATURED_SHARE - share) * 4;
    }
    return cost;
  };

  // best[j] = lowest cost to lay out items [0, j); every row has at least 2 items
  const best = new Array(n + 1).fill(Infinity);
  const cut = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = Math.max(0, j - MAX_PER_ROW); i <= j - 2; i++) {
      const cost = best[i] + rowCost(i, j);
      if (cost < best[j]) {
        best[j] = cost;
        cut[j] = i;
      }
    }
  }

  const rows = [];
  for (let j = n; j > 0; j = cut[j]) rows.unshift([cut[j], j]);

  const boxes = [];
  rows.forEach(([i, j]) => {
    const g = geometry(i, j);
    const h = Math.round(g.h);
    const row = [];
    for (let k = i; k < j; k++) row.push({ index: k, w: Math.floor(g.widths[k - i]), h });
    // rounding leftovers go to the last tile so the row ends exactly at the edge
    const used = row.reduce((s, b) => s + b.w, 0) + GAP * (row.length - 1);
    row[row.length - 1].w += width - used;
    // the frame each tile shows: the item's crop, trimmed if its box changed the shape
    row.forEach((b) => {
      b.crop = fitCrop(items[b.index], b.w / b.h);
      b.trimmed = b.crop !== (items[b.index].crop || null);
    });
    boxes.push(...row);
  });
  return boxes;
}


root.GalleryLayout = { ratio, cropStyle, drawnWidth, fitCrop, justify, GAP };
})(globalThis);
