#!/usr/bin/env python3
"""One-off: re-cut already-published videos into 2 s HLS segments, lowest rendition listed first.

Stream copy only (keyframes are already every 2 s), so quality is unchanged. New segments get new
names (s2_NNN.ts) because segments are served with a year-long immutable cache; playlists are
short-cached (5 min) and are overwritten. Old segments are left in place for players that still
hold the old playlist.

    python3 tools/resegment_hls.py            # build into ./.resegment only
    python3 tools/resegment_hls.py --apply    # also upload to R2 (segments first, master last)
"""
import json
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from build_media import lowest_first  # noqa: E402

SITE = "https://jonathan-cohen.jonathan-cohen-portfolio.workers.dev"
BUCKET = "portfolio-media"
OUT = Path(".resegment")
UA = {"User-Agent": "portfolio-resegment"}  # Cloudflare blocks urllib's default agent
TYPES = {".ts": "video/mp2t", ".m3u8": "application/vnd.apple.mpegurl"}


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA)) as r:
        return r.read()


def put(key, path):
    subprocess.run(["npx", "wrangler", "r2", "object", "put", f"{BUCKET}/{key}", "--file", str(path),
                    "--content-type", TYPES[path.suffix], "--remote", "-c", "wrangler.site.jsonc"],
                   check=True, capture_output=True)
    print("  put", key)


def resegment(folder):
    """folder: e.g. media/videos/<slug>. Returns the local output dir."""
    base = OUT / folder
    master = get(f"{SITE}/{folder}/master.m3u8").decode()
    if "s2_" in master:
        return None
    if (base / "master.m3u8").exists() and "s2_" in "".join(p.read_text() for p in base.glob("*/index.m3u8")):
        return base  # built by an earlier dry run
    base.mkdir(parents=True, exist_ok=True)
    (base / "master.m3u8").write_text(master)
    for rung in re.findall(r"^(\S+)/index\.m3u8$", master, re.M):
        src = base / rung / "src"
        src.mkdir(parents=True, exist_ok=True)
        playlist = get(f"{SITE}/{folder}/{rung}/index.m3u8").decode()
        if "s2_" in playlist:
            return None  # already done
        (src / "index.m3u8").write_text(playlist)
        for seg in re.findall(r"^(seg_\d+\.ts)$", playlist, re.M):
            (src / seg).write_bytes(get(f"{SITE}/{folder}/{rung}/{seg}"))
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src / "index.m3u8"), "-c", "copy",
                        "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
                        "-hls_flags", "independent_segments", "-hls_segment_type", "mpegts",
                        "-hls_segment_filename", str(base / rung / "s2_%03d.ts"),
                        str(base / rung / "index.m3u8")], check=True)
    lowest_first(base / "master.m3u8")
    return base


def main(apply):
    items = json.loads(get(f"{SITE}/api/media"))["items"]
    for item in items:
        if item["type"] != "video":
            continue
        folder = item["video"]["hls"].rsplit("/", 1)[0]
        base = resegment(folder)
        if not base:
            print("skip", folder, "(already 2 s segments)")
            continue
        for p in sorted((base).glob("*/index.m3u8")):
            durs = [float(d) for d in re.findall(r"#EXTINF:([\d.]+)", p.read_text())]
            print(f"built {folder}/{p.parent.name}: {len(durs)} segments, max {max(durs):.2f}s, total {sum(durs):.2f}s")
        if not apply:
            continue
        for seg in sorted(base.glob("*/s2_*.ts")):
            put(f"{folder}/{seg.relative_to(base).as_posix()}", seg)
        for pl in sorted(base.glob("*/index.m3u8")):
            put(f"{folder}/{pl.relative_to(base).as_posix()}", pl)
        put(f"{folder}/master.m3u8", base / "master.m3u8")


if __name__ == "__main__":
    main("--apply" in sys.argv[1:])
