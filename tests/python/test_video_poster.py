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
