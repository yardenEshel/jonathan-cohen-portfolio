import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

import _helpers  # noqa: F401  (puts tools/ on sys.path)
import build_media


def rotated_jpeg(path, w, h, orientation):
    """A w x h JPEG carrying an EXIF Orientation tag (as phones write for a turned camera)."""
    subprocess.run(["vips", "black", str(path), str(w), str(h), "--bands", "3"], check=True)
    tiff = b"MM\x00*" + struct.pack(">I", 8) + struct.pack(">H", 1)
    tiff += struct.pack(">HHIHH", 0x0112, 3, 1, orientation, 0) + struct.pack(">I", 0)
    app1 = b"Exif\x00\x00" + tiff
    data = path.read_bytes()
    path.write_bytes(data[:2] + b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1 + data[2:])


class TestOrientation(unittest.TestCase):
    def test_rotated_photo_records_displayed_size(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "2025-05-07_104801_photo.jpg"
            rotated_jpeg(src, 640, 360, 8)  # stored landscape, shown portrait
            rec = build_media.build_photo(src, name="rot", out_root=Path(d) / "out")
            self.assertEqual((rec["width"], rec["height"]), (360, 640))
            self.assertEqual(rec["photo"]["widths"][-1], 360)  # never upscaled past the real width
            out = subprocess.check_output(["vipsheader", "-f", "height", str(Path(d) / "out/photos/rot/360.jpg")], text=True)
            self.assertEqual(int(out), 640)


if __name__ == "__main__":
    unittest.main()
