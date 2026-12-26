import subprocess
import tempfile
import unittest
from pathlib import Path

import _helpers  # noqa: F401
import build_media


class TestVideoPoster(unittest.TestCase):
    def test_both_posters_show_the_first_displayed_frame(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            clip = work / "clip.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:d=0.2",
                "-f", "lavfi", "-i", "color=blue:s=160x90:d=0.8",
                "-filter_complex", "concat=n=2:v=1:a=0", "-c:v", "libx264", str(clip),
            ], check=True)
            video = build_media.build_video(clip, out_root=work / "media")["video"]
            for key in ("poster", "posterSmall"):
                rgb = subprocess.check_output([
                    "vips", "getpoint", str(work / video[key]), "10", "10",
                ], text=True).split()
                red, green, blue = map(float, rgb[:3])
                self.assertGreater(red, 220)
                self.assertLess(max(green, blue), 30)


class TestHlsStartup(unittest.TestCase):
    def test_short_segments_and_lowest_rendition_first(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            clip = work / "clip.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=1280x720:d=7:r=30",
                "-c:v", "libx264", str(clip),
            ], check=True)
            hls = work / build_media.build_video(clip, out_root=work / "media")["video"]["hls"]
            master = hls.read_text()
            rates = [int(r) for r in __import__("re").findall(r"[:,]BANDWIDTH=(\d+)", master)]
            self.assertGreater(len(rates), 1)
            self.assertEqual(rates, sorted(rates))
            first = master.splitlines()[[i for i, l in enumerate(master.splitlines()) if "STREAM-INF" in l][0] + 1]
            durations = [float(d) for d in __import__("re").findall(r"#EXTINF:([\d.]+)", (hls.parent / first).read_text())]
            self.assertLessEqual(max(durations), 2.1)


class TestPreviewClip(unittest.TestCase):
    def test_short_silent_small_h264_loop(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            clip = work / "clip.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=1920x1080:d=8:r=30",
                "-f", "lavfi", "-i", "sine=d=8", "-c:v", "libx264", "-c:a", "aac", "-shortest", str(clip),
            ], check=True)
            paths = build_media.build_video(clip, out_root=work / "media")["video"]
            preview = work / paths["preview"]
            hd = work / paths["previewHd"]
            hd_height = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                                 "stream=height", "-of", "csv=p=0", str(hd)], text=True).strip()
            self.assertEqual(hd_height, "1080")  # sharp loop for good connections
            info = subprocess.check_output([
                "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name,height:format=duration",
                "-of", "json", str(preview),
            ], text=True)
            import json
            data = json.loads(info)
            self.assertEqual([s["codec_type"] for s in data["streams"]], ["video"])  # no audio
            self.assertEqual(data["streams"][0]["codec_name"], "h264")
            self.assertEqual(data["streams"][0]["height"], 480)
            self.assertLessEqual(float(data["format"]["duration"]), 3.1)
            # moov atom before mdat so playback can start before the whole file arrives
            head = preview.read_bytes()[:4096]
            self.assertLess(head.find(b"moov"), max(head.find(b"mdat"), 1 << 30) if head.find(b"mdat") >= 0 else 1 << 30)
            self.assertGreaterEqual(head.find(b"moov"), 0)
