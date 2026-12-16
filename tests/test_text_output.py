"""--text writes the cell grid's glyph indices as a plain text frame.

Run: python3 -m unittest discover -s tests -v      (skipped without a built engine)
"""
import math
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"
LIB = ROOT / "wallpapers/lib"
SPEC = ROOT / "wallpapers/specs/plasma.json"


class TextOutputTest(unittest.TestCase):
    def setUp(self):
        if not ENGINE.exists():
            self.skipTest("build the engine first: make")
        self.folder = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.folder.cleanup()

    def run_engine(self, name):
        out = Path(self.folder.name) / name
        done = subprocess.run([str(ENGINE), "--spec", str(SPEC), "--lib", str(LIB),
                               "--text", str(out), "--size", "640x360", "--seconds", "2"],
                              capture_output=True, text=True)
        if "no offscreen OpenGL ES 2" in done.stderr:
            self.skipTest("no EGL surfaceless here")
        self.assertEqual(done.returncode, 0, done.stderr)
        return out

    def test_text_is_a_grid_of_expected_size(self):
        out = self.run_engine("frame.txt")
        text = out.read_text(encoding="utf-8")
        # Same grid formula as the engine's setup() for Plasma at 640x360: cell=9, aspect=0.55,
        # maxCells=40000.
        cell_w = max(9, math.sqrt(640 * 360 * 0.55 / 40000))
        cols = max(1, math.floor(640 / cell_w))
        rows = max(1, math.floor(360 * 0.55 / cell_w))
        lines = text.split("\n")
        self.assertEqual(len(lines), rows)
        self.assertTrue(all(len(line) == cols for line in lines))
        self.assertTrue(text.strip(), "the text frame is all whitespace")

    def test_text_and_snapshot_can_be_produced_together(self):
        out = Path(self.folder.name) / "frame.txt"
        png = Path(self.folder.name) / "frame.png"
        done = subprocess.run([str(ENGINE), "--spec", str(SPEC), "--lib", str(LIB),
                               "--snapshot", str(png), "--text", str(out),
                               "--size", "320x180", "--seconds", "1"],
                              capture_output=True, text=True)
        if "no offscreen OpenGL ES 2" in done.stderr:
            self.skipTest("no EGL surfaceless here")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(png.exists() and png.stat().st_size > 0, "no snapshot")
        self.assertTrue(out.exists() and out.read_text(encoding="utf-8").strip(), "no text")


if __name__ == "__main__":
    unittest.main()
