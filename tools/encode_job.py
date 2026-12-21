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
import subprocess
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

CONTENT_TYPES = {".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t", ".mp4": "video/mp4", ".webp": "image/webp",
                 ".avif": "image/avif", ".jpg": "image/jpeg"}


# Cloudflare blocks urllib's default "Python-urllib/x.y" signature (403, error code 1010).
USER_AGENT = "jonathan-cohen-encoder/1.0"


class ApiError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Superseded(Exception):
    """The item was deleted or already finished by another run: nothing to report."""


def plain_reason(e, k):
    """What Jonathan sees in the admin when processing fails. Technical detail goes to the job log."""
    if isinstance(e, ValueError) and "HDR/10-bit" in str(e):
        return str(e)
    if isinstance(e, subprocess.CalledProcessError):
        fmt = "MP4 or MOV (normal colour)" if k == "video" else "JPG or HEIC"
        return f"This file couldn't be read as a {k}. Try exporting it again as {fmt} and upload that."
    return f"Processing failed: {str(e)[:300]}"


class Api:
    def __init__(self, base, token):
        self.base = base.rstrip("/") + "/api/job/"
        self.token = token

    def call(self, method, path, body=None, data=None, ctype="application/json", raw=False, item=None):
        if body is not None:
            data = json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": ctype, "User-Agent": USER_AGENT}
        if item:
            headers["X-Item-Id"] = item
        req = urllib.request.Request(self.base + urllib.parse.quote(path), data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=600) as res:
                payload = res.read()
        except urllib.error.HTTPError as e:
            raise ApiError(e.code, f"{method} {path}: HTTP {e.code} {e.read()[:200]!r}") from None
        if raw:
            return payload
        return json.loads(payload) if payload else None

    def download(self, path, dest):
        req = urllib.request.Request(self.base + urllib.parse.quote(path), headers={"Authorization": f"Bearer {self.token}", "User-Agent": USER_AGENT})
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
                 ctype=CONTENT_TYPES.get(f.suffix, "application/octet-stream"), item=item_id)
        total += len(data)
    try:
        api.call("POST", f"complete/{item_id}", {
        "slug": name, "width": rec["width"], "height": rec["height"], "color": rec["color"],
        "paths": {k: rec[k]}, "bytes": total,
        "captured_at": capture_time(src, k).strftime("%Y-%m-%dT%H:%M:%S"),
        })
    except ApiError as e:
        if e.status in (409, 410):
            raise Superseded(item_id) from None
        raise
    print(f"ok   {item_id} -> {name} ({total / 1e6:.1f} MB)")


def run_remote(api, item):
    """One uploaded item: download its raw file, name it, build, publish. Reports failure to the API."""
    try:
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            src = work / Path(item["raw_key"]).name
            try:
                api.download(f"raw/{item['id']}", src)
            except urllib.error.HTTPError as e:
                if e.code in (404, 410):
                    raise Superseded(item["id"]) from None
                raise
            wanted = slug(final_name(src, item["type"], set()))
            name = api.call("POST", f"claim/{item['id']}", {"slug": wanted})["slug"]  # unique before any upload
            publish(api, item["id"], src, item["type"], name, work)
        return True
    except Superseded:
        print(f"skip {item['id']}: deleted or already done by another run")
        return True
    except Exception as e:  # noqa: BLE001 — every failure is reported to the admin
        print(f"FAIL {item['id']}: {e}", file=sys.stderr)
        if isinstance(e, subprocess.CalledProcessError) and e.stderr:
            print(f"     {str(e.stderr)[-1500:]}", file=sys.stderr)
        try:
            api.call("POST", f"fail/{item['id']}", {"error": plain_reason(e, item["type"])})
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
        api.call("POST", f"fail/{created['id']}", {"error": plain_reason(e, k)})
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
