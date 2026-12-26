#!/usr/bin/env python3
"""Turn originals in data/ into web-ready files in media/.

Photos -> responsive widths in AVIF / WebP / JPEG (ICC profile kept).
Videos -> H.264 HLS ladder (adaptive resolution) + poster frame.

Usage:
  python3 tools/build_media.py            # organize data/ (rename/sort), build anything new,
                                          # add new items to data/media.json
  python3 tools/build_media.py FILE ...   # build only these; print JSON records, touch nothing else
"""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # for organize_media

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "data"
OUT = ROOT / "media"

PHOTO_EXT = {".jpg", ".jpeg", ".heic", ".heif", ".png", ".tif", ".tiff", ".dng"}
VIDEO_EXT = {".mov", ".mp4", ".m4v", ".mkv"}
PHOTO_WIDTHS = [480, 800, 1200, 1600, 2400, 3200]

# Short-side ladder (works for landscape and portrait). kbps = max bitrate cap.
VIDEO_LADDER = [(2160, 14000), (1080, 7000), (720, 4000), (480, 1800)]


def run(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def slug(path):
    return re.sub(r"[^a-z0-9]+", "-", path.stem.lower()).strip("-")


def avg_color(path):
    """Average colour as #rrggbb (shown in the tile while the real image loads)."""
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d) / "avg.png"
        run(["vipsthumbnail", str(path), "--size", "1x1!", "-o", str(tmp)])
        vals = subprocess.check_output(["vips", "getpoint", str(tmp), "0", "0"], text=True).split()
    vals = [round(float(v)) for v in vals]
    r, g, b = vals[:3] if len(vals) >= 3 else vals[:1] * 3  # greyscale (+alpha) has 1–2 bands
    return f"#{r:02x}{g:02x}{b:02x}"


def image_size(path):
    """Size as displayed: EXIF orientations 5-8 (camera turned 90 degrees) swap width and height,
    matching vipsthumbnail, which applies the rotation."""
    w = subprocess.check_output(["vipsheader", "-f", "width", str(path)], text=True).strip()
    h = subprocess.check_output(["vipsheader", "-f", "height", str(path)], text=True).strip()
    try:
        o = int(subprocess.check_output(["vipsheader", "-f", "orientation", str(path)], text=True, stderr=subprocess.DEVNULL).strip())
    except (subprocess.CalledProcessError, ValueError):
        o = 1
    return (int(h), int(w)) if o in (5, 6, 7, 8) else (int(w), int(h))


def build_photo(src, name=None, out_root=None):
    name = name or slug(src)
    out = (out_root or OUT) / "photos" / name
    out.mkdir(parents=True, exist_ok=True)
    w, h = image_size(src)
    widths = [x for x in PHOTO_WIDTHS if x < w] + [w]
    for tw in widths:
        # thumbnail applies EXIF rotation; keep=icc keeps the colour profile (e.g. Display P3)
        for ext, opts in (("avif", "Q=60,compression=av1,effort=4"), ("webp", "Q=82"), ("jpg", "Q=85")):
            target = out / f"{tw}.{ext}"
            if not target.exists():
                run(["vipsthumbnail", str(src), "--size", f"{tw}x", "-o", f"{target}[{opts},keep=icc]"])
    rel = f"media/photos/{name}"
    return {
        "id": f"p-{name}",
        "type": "photo",
        "title": "",
        "width": w,
        "height": h,
        "color": avg_color(out / f"{widths[0]}.jpg"),
        "photo": {"base": rel, "widths": widths, "formats": ["avif", "webp", "jpg"]},
    }


def probe(src):
    info = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate,color_transfer,pix_fmt:stream_side_data=rotation",
        "-of", "json", str(src)]))
    s = info["streams"][0]
    # HDR (HLG / PQ) or 10-bit log footage would come out flat/washed-out through this SDR pipeline.
    if s.get("color_transfer") in ("arib-std-b67", "smpte2084") or "10" in s.get("pix_fmt", ""):
        raise ValueError(f"HDR/10-bit source ({s.get('color_transfer')}, {s.get('pix_fmt')}): "
                         "export an SDR Rec.709 version first (DJI: normal colour, not HLG/D-Log)")
    w, h = s["width"], s["height"]
    rot = next((int(d.get("rotation", 0)) for d in s.get("side_data_list", []) if "rotation" in d), 0)
    if abs(rot) % 180 == 90:  # phone-style rotated video: swap to displayed size
        w, h = h, w
    num, den = s["r_frame_rate"].split("/")
    return w, h, float(num) / float(den)


def ladder_for(width, height):
    """(short_side, max_kbps) rungs: source size first (never upscaled), then smaller ladder rungs.
    Top rung takes the cap of the nearest ladder entry at or above it; rungs >= 90% of source are skipped."""
    short = min(width, height)
    top_cap = min((kb for s, kb in VIDEO_LADDER if s >= short), default=VIDEO_LADDER[0][1])
    return [(short, top_cap)] + [(s, kb) for s, kb in VIDEO_LADDER if s < short * 0.9]


def lowest_first(master):
    """List the lowest-bandwidth rendition first. Native HLS (iPhone Safari) starts with the first
    entry, so a phone shows frames after one small segment instead of the full-resolution one."""
    lines = master.read_text().splitlines()
    head = [l for l in lines if l.startswith("#") and not l.startswith("#EXT-X-STREAM-INF")]
    variants = [(lines[i], lines[i + 1]) for i, l in enumerate(lines) if l.startswith("#EXT-X-STREAM-INF")]
    variants.sort(key=lambda v: int(re.search(r"[:,]BANDWIDTH=(\d+)", v[0]).group(1)))
    master.write_text("\n".join(head + [x for v in variants for x in (*v, "")]) + "\n")


PREVIEW_SECONDS = 3
PREVIEW_HD_SIZE = 1080  # sharp loop for good connections: big/featured tiles are ~900-1300 px on Retina
PREVIEW_SIZE = 480  # short side, px: tiles on phones are ~200-400 px wide


def build_preview(src, target, portrait, size=PREVIEW_SIZE, crf=28, maxrate="1200k"):
    """Silent ~3 s loop for the grid tile: H.264 MP4 that every browser plays inline.
    preview.mp4 (480 px, light) for slow connections; preview-hd.mp4 (1080 px, CRF 24) otherwise."""
    if target.exists():
        return
    scale = f"min({size}\\,iw):-2" if portrait else f"-2:min({size}\\,ih)"
    run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(src), "-t", str(PREVIEW_SECONDS), "-an",
         "-vf", f"scale={scale}:flags=lanczos,fps=30",
         "-c:v", "libx264", "-preset", "slow", "-crf", str(crf), "-maxrate", maxrate, "-bufsize", "6000k",
         "-profile:v", "high", "-pix_fmt", "yuv420p",
         "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
         "-movflags", "+faststart", str(target)])


def build_preview_hd(src, target, portrait):
    build_preview(src, target, portrait, size=PREVIEW_HD_SIZE, crf=24, maxrate="6000k")


def build_video(src, name=None, out_root=None):
    name = name or slug(src)
    out_root = out_root or OUT
    w, h, fps = probe(src)  # first: rejects HDR/log sources before anything is written
    out = out_root / "videos" / name
    out.mkdir(parents=True, exist_ok=True)
    portrait = h > w
    # Top rung = source resolution (no upscaling); its cap = the nearest ladder cap at or above it.
    rungs = ladder_for(w, h)
    gop = round(fps * 2)  # keyframe every 2 s -> clean 2 s segments for fast switching

    if not (out / "master.m3u8").exists():
        n = len(rungs)
        split = f"[0:v]split={n}" + "".join(f"[s{i}]" for i in range(n))
        scales = ";".join(
            f"[s{i}]scale={'%d:-2' % s if portrait else '-2:%d' % s}:flags=lanczos[v{i}]"
            for i, (s, _) in enumerate(rungs))
        cmd = ["ffmpeg", "-y", "-i", str(src), "-filter_complex", f"{split};{scales}"]
        for i, (_, kb) in enumerate(rungs):
            cmd += ["-map", f"[v{i}]",
                    f"-c:v:{i}", "libx264", f"-preset:v:{i}", "medium", f"-crf:v:{i}", "20",
                    f"-maxrate:v:{i}", f"{kb}k", f"-bufsize:v:{i}", f"{kb * 2}k",
                    f"-profile:v:{i}", "high", f"-pix_fmt:v:{i}", "yuv420p"]
        cmd += ["-an", "-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0",
                "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
                "-hls_flags", "independent_segments", "-hls_segment_type", "mpegts",
                "-hls_segment_filename", str(out / "%v" / "seg_%03d.ts"),
                "-master_pl_name", "master.m3u8",
                "-var_stream_map", " ".join(f"v:{i},name:{s}p" for i, (s, _) in enumerate(rungs)),
                str(out / "%v" / "index.m3u8")]
        run(cmd)
        lowest_first(out / "master.m3u8")

    build_preview(src, out / "preview.mp4", portrait)
    build_preview_hd(src, out / "preview-hd.mp4", portrait)

    with tempfile.TemporaryDirectory() as tmp:
        poster = Path(tmp) / "first-frame.png"
        run(["ffmpeg", "-v", "error", "-i", str(src), "-map", "0:v:0", "-frames:v", "1", str(poster)])
        for tw in (800, 1600):
            target = out / f"first-frame-{tw}.webp"
            if not target.exists():
                run(["vipsthumbnail", str(poster), "--size", f"{tw}x", "-o", f"{target}[Q=80]"])

    rel = f"media/videos/{name}"
    return {
        "id": f"v-{name}",
        "type": "video",
        "title": "",
        "width": w,
        "height": h,
        "color": avg_color(out / "first-frame-800.webp"),
        "video": {"hls": f"{rel}/master.m3u8", "poster": f"{rel}/first-frame-1600.webp",
                  "posterSmall": f"{rel}/first-frame-800.webp", "preview": f"{rel}/preview.mp4",
                  "previewHd": f"{rel}/preview-hd.mp4"},
    }


def build(f):
    """Build one file; returns its record or None (reason printed to stderr)."""
    ext = f.suffix.lower()
    try:
        if ext in PHOTO_EXT:
            return build_photo(f)
        if ext in VIDEO_EXT:
            return build_video(f)
    except subprocess.CalledProcessError as e:
        print(f"FAILED {f.name}: {e.stderr.decode()[-800:]}", file=sys.stderr)
    except ValueError as e:
        print(f"SKIPPED {f.name}: {e}", file=sys.stderr)
    return None


def main(args):
    if args:
        for f in map(Path, args):
            item = build(f)
            if item:
                print(json.dumps(item), flush=True)
        return

    # Default: organize, then build everything (finished outputs are skipped) and register new items.
    import organize_media
    organize_media.main()
    manifest_path = SRC / "media.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {"items": []}
    known = {i["id"] for i in manifest["items"]}
    added = []
    for f in sorted((SRC / "photos").glob("*")) + sorted((SRC / "videos").glob("*")):
        if f.name.startswith("."):
            continue
        print(f"build {f.relative_to(ROOT)}", file=sys.stderr, flush=True)
        item = build(f)
        if item and item["id"] not in known:
            item.update({"location": "", "source": "Jonathan"})
            manifest["items"].append(item)
            added.append(item["id"])
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"added {len(added)} new item(s) to data/media.json: {', '.join(added) or '-'}")


if __name__ == "__main__":
    main(sys.argv[1:])
