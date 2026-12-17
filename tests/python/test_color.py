import subprocess
import tempfile
import unittest
from pathlib import Path

import _helpers  # noqa: F401  (adds tools/ to sys.path)
from build_media import avg_color


class TestAvgColor(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_greyscale_photo(self):
        p = self.dir / "grey.png"
        subprocess.run(["vips", "black", str(p), "8", "8"], check=True)  # 1 band
        self.assertEqual(avg_color(p), "#000000")

    def test_rgb_photo(self):
        p = self.dir / "rgb.png"
        subprocess.run(["vips", "black", str(p), "8", "8", "--bands", "3"], check=True)
        self.assertEqual(avg_color(p), "#000000")


if __name__ == "__main__":
    unittest.main()
