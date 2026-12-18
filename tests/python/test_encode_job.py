import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import _helpers  # noqa: F401  (adds tools/ to sys.path)

TOOL = Path(__file__).resolve().parents[2] / "tools" / "encode_job.py"
TOKEN = "t0ken"


class FakeJobApi:
    """Minimal stand-in for the site Worker's /api/job routes; records every request."""

    def __init__(self, raw_path=None, item_type="photo", extra=None):
        self.requests = []
        self.raw_path = raw_path
        self.item_type = item_type
        self.raws = {"x-1": raw_path, **(extra or {})}
        self.claimed = set()
        api = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _body(self):
                n = int(self.headers.get("content-length") or 0)
                return self.rfile.read(n) if n else b""

            def _send(self, status, obj=None):
                data = json.dumps(obj).encode() if obj is not None else b""
                self.send_response(status)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _handle(self):
                body = self._body()
                api.requests.append((self.command, self.path, body, self.headers.get("authorization"), self.headers.get("x-item-id")))
                # Cloudflare answers 403 "error code: 1010" to urllib's default User-Agent
                if (self.headers.get("user-agent") or "").startswith("Python-urllib"):
                    return self._send(403, {"error": "1010"})
                if self.headers.get("authorization") != f"Bearer {TOKEN}":
                    return self._send(401, {"error": "unauthorized"})
                p = self.path
                if self.command == "GET" and p == "/api/job/pending":
                    return self._send(200, {"items": [{"id": i, "type": api.item_type, "raw_key": f"raw/{i}/" + (r.name if r else "gone.jpg")}
                                                      for i, r in api.raws.items()]})
                if self.command == "POST" and p.startswith("/api/job/claim/"):
                    want, n, slug = json.loads(body)["slug"], 2, None
                    slug = want
                    while slug in api.claimed:
                        slug, n = f"{want}-{n}", n + 1
                    api.claimed.add(slug)
                    return self._send(200, {"slug": slug})
                if self.command == "GET" and p.startswith("/api/job/raw/"):
                    raw = api.raws[p.rsplit("/", 1)[1]]
                    if raw is None:  # already finished by another run: raw deleted
                        return self._send(404, {"error": "not_found"})
                    data = raw.read_bytes()
                    self.send_response(200)
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    return self.wfile.write(data)
                if self.command == "POST" and p == "/api/job/items":
                    b = json.loads(body)
                    return self._send(201, {"id": ("v-" if b["type"] == "video" else "p-") + b["slug"], "slug": b["slug"]})
                if self.command == "PUT":
                    return self._send(204)
                if self.command == "POST":
                    return self._send(200, {"ok": True})
                return self._send(404, {"error": "not_found"})

            do_GET = do_PUT = do_POST = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()

    def of(self, method, prefix):
        return [r for r in self.requests if r[0] == method and r[1].startswith(prefix)]


def run_tool(api, *args):
    env = {**os.environ, "JOB_TOKEN": TOKEN}
    return subprocess.run([sys.executable, str(TOOL), "--api", api.url, *args], env=env, capture_output=True, text=True, timeout=300)


class TestEncodeJob(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def make_jpeg(self):
        p = self.dir / "dji_fly_20250403_142941_0001_1_photo.jpg"
        subprocess.run(["vips", "black", str(p), "64", "48", "--bands", "3"], check=True)
        return p

    def make_10bit_clip(self):
        p = self.dir / "dji_fly_20250404_112242_0002_1_video.mov"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=1",
                        "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", str(p)], check=True)
        return p

    def test_photo_item_uploads_all_files_then_completes(self):
        api = FakeJobApi(self.make_jpeg(), "photo")
        try:
            res = run_tool(api, "--pending")
            self.assertEqual(res.returncode, 0, res.stderr)
            puts = api.of("PUT", "/api/job/media/photos/2025-04-03-142941-photo/")
            self.assertEqual(sorted(r[1].rsplit("/", 1)[1] for r in puts), ["64.avif", "64.jpg", "64.webp"])
            completes = api.of("POST", "/api/job/complete/x-1")
            self.assertEqual(len(completes), 1)
            body = json.loads(completes[0][2])
            self.assertEqual(body["slug"], "2025-04-03-142941-photo")
            self.assertEqual((body["width"], body["height"]), (64, 48))
            self.assertEqual(body["paths"]["photo"]["base"], "media/photos/2025-04-03-142941-photo")
            self.assertGreater(body["bytes"], 0)
            self.assertEqual(sum(len(r[2]) for r in puts), body["bytes"])
            self.assertTrue(all(r[3] == f"Bearer {TOKEN}" for r in api.requests))
            self.assertTrue(all(r[4] == "x-1" for r in puts), "PUTs must name the item")
        finally:
            api.close()

    def test_same_second_items_get_separate_folders(self):
        first = self.make_jpeg()
        second = self.dir / "dji_fly_20250403_142941_0002_1_photo.jpg"
        subprocess.run(["vips", "black", str(second), "48", "64", "--bands", "3"], check=True)
        api = FakeJobApi(first, "photo", extra={"x-2": second})
        try:
            res = run_tool(api, "--pending")
            self.assertEqual(res.returncode, 0, res.stderr)
            a = api.of("PUT", "/api/job/media/photos/2025-04-03-142941-photo/")
            b = api.of("PUT", "/api/job/media/photos/2025-04-03-142941-photo-2/")
            self.assertEqual((len(a), len(b)), (3, 3))
            slugs = sorted(json.loads(r[2])["slug"] for r in api.of("POST", "/api/job/complete/"))
            self.assertEqual(slugs, ["2025-04-03-142941-photo", "2025-04-03-142941-photo-2"])
        finally:
            api.close()

    def test_raw_already_gone_is_skipped_not_failed(self):
        api = FakeJobApi(None, "photo")
        try:
            res = run_tool(api, "--pending")
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(api.of("POST", "/api/job/fail/"), [])
        finally:
            api.close()

    def test_unreadable_file_gets_plain_reason(self):
        bad = self.dir / "dji_fly_20250404_112242_0003_1_video.mov"
        bad.write_text("this is not a video")
        api = FakeJobApi(bad, "video")
        try:
            run_tool(api, "--pending")
            err = json.loads(api.of("POST", "/api/job/fail/x-1")[0][2])["error"]
            self.assertTrue(err.startswith("This file couldn't be read as a video"), err)
            self.assertNotIn("Command", err)
        finally:
            api.close()

    def test_hdr_reports_failure(self):
        api = FakeJobApi(self.make_10bit_clip(), "video")
        try:
            run_tool(api, "--pending")
            fails = api.of("POST", "/api/job/fail/x-1")
            self.assertEqual(len(fails), 1)
            self.assertIn("HDR/10-bit", json.loads(fails[0][2])["error"])
            self.assertEqual(api.of("POST", "/api/job/complete/"), [])
            self.assertEqual(api.of("PUT", "/api/job/media/"), [])
        finally:
            api.close()

    def test_exit_code_nonzero_on_failure(self):
        api = FakeJobApi(self.make_10bit_clip(), "video")
        try:
            self.assertEqual(run_tool(api, "--pending").returncode, 1)
        finally:
            api.close()


if __name__ == "__main__":
    unittest.main()
