#!/usr/bin/env bash
# One-off: replace the 0.5 s posters of already-published videos with first-frame posters.
# Reads each live video's HLS stream, takes its first displayed frame, writes
# first-frame-{800,1600}.webp. With --apply, uploads them to R2 and points the D1 row at them
# (new file names, so the year-long immutable cache on the old posters doesn't matter).
#
#   tools/backfill_first_frame.sh            # generate into ./.backfill only
#   tools/backfill_first_frame.sh --apply    # also upload + update production
set -euo pipefail
SITE=${SITE:-https://jonathan-cohen.jonathan-cohen-portfolio.workers.dev}
OUT=.backfill
APPLY=${1:-}
mkdir -p "$OUT"

curl -fsS -A portfolio-backfill "$SITE/api/media" | python3 -c '
import json, sys
for i in json.load(sys.stdin)["items"]:
    if i["type"] == "video" and "first-frame" not in i["video"]["poster"]:
        print(i["id"], i["video"]["hls"].rsplit("/", 1)[0])
' | while read -r id dir; do
  slug=${dir##*/}
  mkdir -p "$OUT/$slug"
  # Largest rendition in the master playlist.
  variant=$(curl -fsS -A portfolio-backfill "$SITE/$dir/master.m3u8" | python3 -c '
import re, sys
lines = sys.stdin.read().splitlines()
best = max((int(re.search(r"RESOLUTION=(\d+)x(\d+)", l).group(1)), lines[n + 1])
           for n, l in enumerate(lines) if "RESOLUTION=" in l)
print(best[1])')
  ffmpeg -nostdin -v error -y -user_agent portfolio-backfill -i "$SITE/$dir/$variant" \
    -frames:v 1 "$OUT/$slug/first-frame.png"
  for w in 800 1600; do
    vips thumbnail "$OUT/$slug/first-frame.png" "$OUT/$slug/first-frame-$w.webp[Q=80]" "$w" --height 100000
  done
  echo "built $id -> $OUT/$slug"
  [ "$APPLY" = "--apply" ] || continue
  for w in 800 1600; do
    npx wrangler r2 object put "portfolio-media/$dir/first-frame-$w.webp" \
      --file "$OUT/$slug/first-frame-$w.webp" --content-type image/webp --remote -c wrangler.site.jsonc
  done
  npx wrangler d1 execute portfolio --remote -c wrangler.site.jsonc --command \
    "UPDATE items SET paths = json_set(paths, '\$.video.poster', '$dir/first-frame-1600.webp', '\$.video.posterSmall', '$dir/first-frame-800.webp') WHERE id = '$id';"
  echo "applied $id"
done
