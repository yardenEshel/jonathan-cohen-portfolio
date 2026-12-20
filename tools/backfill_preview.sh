#!/usr/bin/env bash
# One-off: add the ~3 s silent grid preview (preview.mp4) to already-published videos.
# Cuts it from each live video's best HLS rendition with the same settings as build_media.py.
# With --apply, uploads to R2 and adds video.preview to the D1 row.
#
#   tools/backfill_preview.sh            # generate into ./.backfill only
#   tools/backfill_preview.sh --apply    # also upload + update production
set -euo pipefail
SITE=${SITE:-https://jonathan-cohen.jonathan-cohen-portfolio.workers.dev}
OUT=.backfill
APPLY=${1:-}
mkdir -p "$OUT"

curl -fsS -A portfolio-backfill "$SITE/api/media" | python3 -c '
import json, sys
for i in json.load(sys.stdin)["items"]:
    if i["type"] == "video" and not i["video"].get("preview"):
        print(i["id"], i["video"]["hls"].rsplit("/", 1)[0], int(i["height"] > i["width"]))
' | while read -r id dir portrait; do
  slug=${dir##*/}
  mkdir -p "$OUT/$slug"
  variant=$(curl -fsS -A portfolio-backfill "$SITE/$dir/master.m3u8" | python3 -c '
import re, sys
lines = sys.stdin.read().splitlines()
best = max((int(re.search(r"RESOLUTION=(\d+)x(\d+)", l).group(1)), lines[n + 1])
           for n, l in enumerate(lines) if "RESOLUTION=" in l)
print(best[1])')
  if [ ! -s "$OUT/$slug/preview.mp4" ]; then
    python3 -c '
import sys; sys.path.insert(0, "tools")
from pathlib import Path
import build_media
build_media.build_preview(sys.argv[1], Path(sys.argv[2]), sys.argv[3] == "1")
' "$SITE/$dir/$variant" "$OUT/$slug/preview.mp4" "$portrait" </dev/null
  fi
  echo "built $id -> $OUT/$slug/preview.mp4 ($(du -k "$OUT/$slug/preview.mp4" | cut -f1) KB)"
  [ "$APPLY" = "--apply" ] || continue
  npx wrangler r2 object put "portfolio-media/$dir/preview.mp4" \
    --file "$OUT/$slug/preview.mp4" --content-type video/mp4 --remote -c wrangler.site.jsonc
  npx wrangler d1 execute portfolio --remote -c wrangler.site.jsonc --command \
    "UPDATE items SET paths = json_set(paths, '\$.video.preview', '$dir/preview.mp4') WHERE id = '$id';"
  echo "applied $id"
done
