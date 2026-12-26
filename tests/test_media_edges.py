"""A picture that does not fill the screen melts into it: no line at its edge, no second copy beside it."""
import json
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"


@unittest.skipUnless(ENGINE.is_file(), "build native/ first")
class MediaEdges(unittest.TestCase):
    def columns(self, size, uniforms):
        """Mean brightness along the axis with room to spare, for a plain white square picture."""
        width, height = size
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            (folder / "white.gif").write_bytes(b"GIF89a")   # the frames beside it are what is read
            (folder / "white.gif.frames").write_bytes(b"APF1" + struct.pack("<4I", 64, 64, 1, 1000) + b"\xff" * 64 * 64 * 3)
            spec = folder / "square.json"
            spec.write_text(json.dumps({"title": "Square", "media": "white.gif", "cell": 1, "aspect": 1, "maxCells": 4000000,
                                        "background": "#000000", "charset": " █", "fill": 1, "uniforms": {"colorMode": 3, **uniforms}}))
            raw = subprocess.run([str(ENGINE), "--spec", str(spec), "--lib", str(ROOT / "wallpapers/lib"), "--size", f"{width}x{height}",
                                  "--seconds", "0.1", "--record", "10", "--warmup", "0", "--snapshot", "-"], capture_output=True, check=True, timeout=60).stdout[:width * height * 4]
        if width > height:
            row = height // 2
            return [raw[(row * width + x) * 4] for x in range(width)]
        return [raw[(y * width + width // 2) * 4] for y in range(height)]

    def test_no_line_and_no_copy(self):
        for size in ((640, 360), (360, 640)):
            for uniforms in ({}, {"backdrop": 0}, {"backdrop": 1}):
                with self.subTest(size=size, uniforms=uniforms):
                    line = self.columns(size, uniforms)
                    self.assertGreater(line[len(line) // 2], 240)
                    self.assertLess(max(abs(a - b) for a, b in zip(line, line[1:])), 16, "a visible line")
                    half = line[len(line) // 2:]
                    self.assertTrue(all(b <= a + 2 for a, b in zip(half, half[1:])), "brighter again further out: a second copy")
                    if uniforms.get("backdrop") != 1:
                        self.assertLess(line[2], 8)

    def test_a_filling_picture_keeps_its_edges(self):
        line = self.columns((640, 360), {"fit": 1})
        self.assertGreater(min(line), 240)


if __name__ == "__main__":
    unittest.main()
