"""Browser checks for wallpapers/lib/asciipaper.js via headless Chromium.

Run: python3 -m unittest discover -s tests -v
Skips cleanly when Node or Chromium is not installed.
"""
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def find_chromium():
    for name in (os.environ.get("CHROMIUM"), "chromium", "chromium-browser",
                 "google-chrome", "google-chrome-stable"):
        if name and shutil.which(name):
            return shutil.which(name)
    return None


NODE = shutil.which("node")
CHROMIUM = find_chromium()


@unittest.skipUnless(NODE, "needs node")
@unittest.skipUnless(CHROMIUM, "needs Chromium")
class WebRuntimeTest(unittest.TestCase):
    def test_outcome_honesty_in_headless_chromium(self):
        env = {**os.environ, "CHROMIUM": CHROMIUM}
        result = subprocess.run([NODE, str(ROOT / "tests/web_runtime_test.mjs")],
                                capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertNotIn("FAIL", result.stdout)


if __name__ == "__main__":
    unittest.main()
