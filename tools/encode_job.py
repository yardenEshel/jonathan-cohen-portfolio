#!/usr/bin/env python3
"""Encode uploaded originals and publish them through the site's job API.

  JOB_TOKEN=... python3 tools/encode_job.py --api https://<site>.workers.dev --pending
  JOB_TOKEN=... python3 tools/encode_job.py --api ... --item v-123
  JOB_TOKEN=... python3 tools/encode_job.py --api ... --import data/videos/a.mov data/photos/b.jpg

Runs in GitHub Actions (on dispatch from the admin) or locally. Stdlib only.
"""
import argparse
import json
import os
import shutil
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_media  # noqa: E402
from organize_media import capture_time, final_name, kind, slug  # noqa: E402

CONTENT_TYPES = {".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t", ".webp": "image/webp",
                 ".avif": "image/avif", ".jpg": "image/jpeg"}


class Api:
    def __init__(self, base, token):
        self.base = base.rstrip("/") + "/api/job/"
        self.token = token

    def call(self, method, path, body=None, data=None, ctype="application/json", raw=False):
        if body is not None:
            data = json.dumps(body).encode()
        req = urllib.request.Request(self.base + urllib.parse.quote(path), data=data, method=method,
                                     headers={"Authorization": f"Bearer {self.token}", "Content-Type": ctype})
        try:
            with urllib.request.urlopen(req, timeout=600) as res:
                payload = res.read()
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{method} {path}: HTTP {e.code} {e.read()[:200]!r}") from None
        if raw:
            return payload
        return json.loads(payload) if payload else None

    def download(self, path, dest):
        req = urllib.request.Request(self.base + urllib.parse.quote(path), headers={"Authorization": f"Bearer {self.token}"})
        with urllib.request.urlopen(req, timeout=600) as res, open(dest, "wb") as f:
            shutil.copyfileobj(res, f, 1 << 20)


def publish(api, item_id, src, k, name, work):
    """Build `src` into work/media, upload every file, then mark the item complete."""
    out_root = work / "media"
    build = build_media.build_photo if k == "photo" else build_media.build_video
    rec = build(src, name, out_root)
    folder = out_root / f"{k}s" / name
    total = 0
    for f in sorted(p for p in folder.rglob("*") if p.is_file()):
        data = f.read_bytes()
        rel = f.relative_to(out_root).as_posix()
        api.call("PUT", f"media/{k}s/{rel.split('/', 1)[1]}", data=data,
                 ctype=CONTENT_TYPES.get(f.suffix, "application/octet-stream"))
        total += len(data)
    api.call("POST", f"complete/{item_id}", {
        "slug": name, "width": rec["width"], "height": rec["height"], "color": rec["color"],
        "paths": {k: rec[k]}, "bytes": total,
        "captured_at": capture_time(src, k).strftime("%Y-%m-%dT%H:%M:%S"),
    })
    print(f"ok   {item_id} -> {name} ({total / 1e6:.1f} MB)")


def run_remote(api, item):
    """One uploaded item: download its raw file, name it, build, publish. Reports failure to the API."""
    try:
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            src = work / Path(item["raw_key"]).name
            api.download(f"raw/{item['id']}", src)
            wanted = slug(final_name(src, item["type"], set()))
            name = api.call("POST", f"claim/{item['id']}", {"slug": wanted})["slug"]  # unique before any upload
            publish(api, item["id"], src, item["type"], name, work)
        return True
    except Exception as e:  # noqa: BLE001 — every failure is reported to the admin
        print(f"FAIL {item['id']}: {e}", file=sys.stderr)
        try:
            api.call("POST", f"fail/{item['id']}", {"error": str(e)[:500]})
        except Exception as e2:  # noqa: BLE001
            print(f"     could not report failure: {e2}", file=sys.stderr)
        return False


def run_import(api, path):
    """A local file (migration / local runs): create the item, then build + publish from disk."""
    k = kind(path)
    if not k:
        print(f"SKIP {path}: not a photo or video", file=sys.stderr)
        return False
    created = api.call("POST", "items", {"type": k, "slug": slug(final_name(path, k, set())),
                                         "captured_at": capture_time(path, k).strftime("%Y-%m-%dT%H:%M:%S")})
    try:
        with tempfile.TemporaryDirectory() as d:
            publish(api, created["id"], path, k, created["slug"], Path(d))
        return True
    except Exception as e:  # noqa: BLE001
        print(f"FAIL {path}: {e}", file=sys.stderr)
        api.call("POST", f"fail/{created['id']}", {"error": str(e)[:500]})
        return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--api", required=True, help="site URL, e.g. https://jonathan-cohen.<you>.workers.dev")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--pending", action="store_true", help="encode every item waiting for processing")
    g.add_argument("--item", help="encode one uploaded item by id")
    g.add_argument("--import", dest="files", nargs="+", type=Path, help="create + encode items from local files")
    a = ap.parse_args(argv)
    token = os.environ.get("JOB_TOKEN")
    if not token:
        ap.error("set JOB_TOKEN in the environment")
    api = Api(a.api, token)

    if a.files:
        results = [run_import(api, p) for p in a.files]
    else:
        items = api.call("GET", "pending")["items"]
        if a.item:
            items = [i for i in items if i["id"] == a.item]
            if not items:
                print(f"{a.item}: not waiting for processing", file=sys.stderr)
        results = [run_remote(api, i) for i in items]
    print(f"{sum(results)}/{len(results)} succeeded at {datetime.now():%H:%M:%S}")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
