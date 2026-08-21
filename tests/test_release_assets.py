import unittest
from pathlib import Path


class ReleaseAssetsTest(unittest.TestCase):
    def test_standalone_rankings_page_exists_and_uses_three_admin_levels(self):
        root = Path(__file__).resolve().parent.parent
        rankings = root / "preview" / "rankings.html"

        self.assertTrue(rankings.exists(), "preview/rankings.html should remain available")
        html = rankings.read_text(encoding="utf-8")

        self.assertIn("省级排行", html)
        self.assertIn("市级排行", html)
        self.assertIn("区县级排行", html)
        self.assertNotIn("乡镇级排行", html)
        self.assertNotIn('"town"', html)


if __name__ == "__main__":
    unittest.main()
