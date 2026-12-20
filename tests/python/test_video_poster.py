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
