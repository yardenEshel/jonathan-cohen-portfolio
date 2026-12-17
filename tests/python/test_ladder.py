import unittest

import _helpers  # noqa: F401  (adds tools/ to sys.path)
from build_media import ladder_for


class TestLadder(unittest.TestCase):
    def test_4k_landscape(self):
        self.assertEqual(ladder_for(3840, 2160), [(2160, 14000), (1080, 7000), (720, 4000), (480, 1800)])

    def test_portrait_1466(self):
        self.assertEqual(ladder_for(1466, 2156), [(1466, 14000), (1080, 7000), (720, 4000), (480, 1800)])

    def test_1080_source_no_upscale(self):
        self.assertEqual(ladder_for(1920, 1080), [(1080, 7000), (720, 4000), (480, 1800)])


if __name__ == "__main__":
    unittest.main()
