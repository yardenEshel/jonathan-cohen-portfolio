#!/usr/bin/env python3
"""Sort and rename originals in data/ to one format:

    data/photos/YYYY-MM-DD_HHMMSS_photo.<ext>
    data/videos/YYYY-MM-DD_HHMMSS_video.<ext>

Capture time, most reliable first: photo EXIF DateTimeOriginal -> DJI filename
(dji_fly_YYYYMMDD_HHMMSS_...) -> video creation_time -> file modified time.
Extensions are lower-cased (.jpeg -> .jpg). Same-second collisions get -2, -3...

Already-built items (media/ folders + data/media.json) are migrated to the new
names, so nothing has to be re-encoded.

Usage: python3 tools/organize_media.py [--dry-run]
"""
import datetime as dt
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
MEDIA = ROOT / "media"
MANIFEST = DATA / "media.json"

PHOTO_EXT = {".jpg", ".jpeg", ".heic", ".heif", ".png", ".tif", ".tiff", ".dng"}
VIDEO_EXT = {".mov", ".mp4", ".m4v", ".mkv"}
FINAL_NAME = re.compile(r"^\d{4}-\d{2}-\d{2}_\d{6}_(photo|video)(-\d+)?\.[a-z0-9]+$")
DJI_NAME = re.compile(r"(?:^|_)(\d{8})_(\d{6})(?:_|$)")


def kind(path):
    ext = path.suffix.lower()
    if ext in PHOTO_EXT:
        return "photo"
    if ext in VIDEO_EXT:
        return "video"
    return None


def slug(name):
    """Same slug rule as build_media.py (folder name in media/)."""
    return re.sub(r"[^a-z0-9]+", "-", Path(name).stem.lower()).strip("-")


def exif_time(path):
    try:
        out = subprocess.check_output(
            ["vipsheader", "-f", "exif-ifd2-DateTimeOriginal", str(path)],
            text=True, stderr=subprocess.DEVNULL)
        return dt.datetime.strptime(out[:19], "%Y:%m:%d %H:%M:%S")
    except (subprocess.CalledProcessError, ValueError):
        return None


def filename_time(path):
    m = DJI_NAME.search(path.stem)
    if not m:
        return None
    try:
        return dt.datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S")
    except ValueError:
        return None


def video_time(path):
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format_tags=creation_time",
             "-of", "csv=p=0", str(path)], text=True).strip()
        return dt.datetime.fromisoformat(out.replace("Z", "+00:00")).astimezone().replace(tzinfo=None)
    except (subprocess.CalledProcessError, ValueError):
        return None


def organized_time(path):
    """Time already decided by a previous organize run (name YYYY-MM-DD_HHMMSS_<kind>...)."""
    if FINAL_NAME.match(path.name):
        return dt.datetime.strptime(path.name[:17], "%Y-%m-%d_%H%M%S")
    return None


def capture_time(path, k):
    t = organized_time(path)
    if t:
        return t
    for get in ((exif_time,) if k == "photo" else ()) + (filename_time,) + ((video_time,) if k == "video" else ()):
        t = get(path)
        if t:
            return t
    return dt.datetime.fromtimestamp(path.stat().st_mtime)


def final_name(path, k, taken):
    """Final file name (no folder) for an original: YYYY-MM-DD_HHMMSS_<kind>[-n].<ext>.
    `taken` holds names already used in the destination."""
    ext = path.suffix.lower().replace(".jpeg", ".jpg")
    base = capture_time(path, k).strftime("%Y-%m-%d_%H%M%S") + f"_{k}"
    name, n = f"{base}{ext}", 2
    while name in taken:
        name, n = f"{base}-{n}{ext}", n + 1
    return name


def target_for(path, k, taken):
    folder = DATA / f"{k}s"
    existing = {p.name for p in folder.glob("*")} if folder.exists() else set()
    return folder / final_name(path, k, existing | {t.name for t in taken if t.parent == folder})


def candidates():
    for p in sorted(DATA.rglob("*")):
        if p.is_file() and kind(p) and not p.name.startswith("."):
            in_place = p.parent == DATA / f"{kind(p)}s" and FINAL_NAME.match(p.name)
            if not in_place:
                yield p


def migrate_built(old_slug, new_slug, k, dry):
    """Rename an already-built media folder and its record in media.json."""
    old_dir, new_dir = MEDIA / f"{k}s" / old_slug, MEDIA / f"{k}s" / new_slug
    if old_dir.exists() and not dry:
        old_dir.rename(new_dir)
    if not MANIFEST.exists():
        return
    text = MANIFEST.read_text()
    old_id, new_id = f"{k[0]}-{old_slug}", f"{k[0]}-{new_slug}"
    if old_id in text and not dry:
        text = (text.replace(f'"{old_id}"', f'"{new_id}"')
                    .replace(f"/{old_slug}/", f"/{new_slug}/")    # video paths: .../<slug>/master.m3u8
                    .replace(f'/{old_slug}"', f'/{new_slug}"'))   # photo base: .../<slug>"
        json.loads(text)  # must still parse
        MANIFEST.write_text(text)


def main(dry=False):
    taken, moves = set(), []
    for src in candidates():
        k = kind(src)
        dst = target_for(src, k, taken)
        taken.add(dst)
        moves.append((src, dst, k))

    for src, dst, k in moves:
        print(f"{src.relative_to(ROOT)}  ->  {dst.relative_to(ROOT)}")
        if not dry:
            dst.parent.mkdir(parents=True, exist_ok=True)
            src.rename(dst)
        migrate_built(slug(src.name), slug(dst.name), k, dry)
    if not moves:
        print("data/ already organized")


if __name__ == "__main__":
    main(dry="--dry-run" in sys.argv)
