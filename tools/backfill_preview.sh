#!/usr/bin/env bash
# One-off: add the ~3 s silent grid loops (preview.mp4, and the sharp preview-hd.mp4) to
# already-published videos that lack them. Cuts them from each live video's best HLS rendition with
# the same settings as build_media.py. With --apply, uploads to R2 and adds the paths to the D1 row.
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
    v = i["video"] if i["type"] == "video" else {}
    for name, key, fn in (("preview.mp4", "preview", "build_preview"), ("preview-hd.mp4", "previewHd", "build_preview_hd")):
        if v and not v.get(key):
            print(i["id"], v["hls"].rsplit("/", 1)[0], int(i["height"] > i["width"]), name, key, fn)
' | while read -r id dir portrait file key fn; do
  slug=${dir##*/}
  mkdir -p "$OUT/$slug"
  variant=$(curl -fsS -A portfolio-backfill "$SITE/$dir/master.m3u8" | python3 -c '
import re, sys
lines = sys.stdin.read().splitlines()
best = max((int(re.search(r"RESOLUTION=(\d+)x(\d+)", l).group(1)), lines[n + 1])
           for n, l in enumerate(lines) if "RESOLUTION=" in l)
print(best[1])')
  if [ ! -s "$OUT/$slug/$file" ]; then
    python3 -c '
import sys; sys.path.insert(0, "tools")
from pathlib import Path
import build_media
getattr(build_media, sys.argv[4])(sys.argv[1], Path(sys.argv[2]), sys.argv[3] == "1")
' "$SITE/$dir/$variant" "$OUT/$slug/$file" "$portrait" "$fn" </dev/null
  fi
  echo "built $id -> $OUT/$slug/$file ($(( $(wc -c < "$OUT/$slug/$file") / 1024 )) KB)"
  [ "$APPLY" = "--apply" ] || continue
  npx wrangler r2 object put "portfolio-media/$dir/$file" \
    --file "$OUT/$slug/$file" --content-type video/mp4 --remote -c wrangler.site.jsonc </dev/null
  npx wrangler d1 execute portfolio --remote -c wrangler.site.jsonc --command \
    "UPDATE items SET paths = json_set(paths, '\$.video.$key', '$dir/$file') WHERE id = '$id';" </dev/null
  echo "applied $id"
done
