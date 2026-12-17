import unittest

from _helpers import make_empty_file
from organize_media import final_name, slug


class TestNaming(unittest.TestCase):
    def test_dji_filename_time(self):
        p = make_empty_file("dji_fly_20250404_131334_0029_1743920878158_video.mov")
        self.assertEqual(final_name(p, "video", set()), "2025-04-04_131334_video.mov")

    def test_ext_lowercased_and_jpeg(self):
        p = make_empty_file("dji_fly_20250403_142942_0012_1_photo.JPEG")
        self.assertEqual(final_name(p, "photo", set()), "2025-04-03_142942_photo.jpg")

    def test_same_second_gets_suffix(self):
        p = make_empty_file("dji_fly_20250404_131334_0029_1_video.mov")
        self.assertEqual(final_name(p, "video", {"2025-04-04_131334_video.mov"}), "2025-04-04_131334_video-2.mov")

    def test_already_organized_name_is_kept(self):
        p = make_empty_file("2025-04-04_112242_video.mov")
        self.assertEqual(final_name(p, "video", set()), "2025-04-04_112242_video.mov")

    def test_slug(self):
        self.assertEqual(slug("2025-04-04_131334_video-2.mov"), "2025-04-04-131334-video-2")


if __name__ == "__main__":
    unittest.main()
