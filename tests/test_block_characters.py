"""A picture made of full blocks has no lines between them, whatever the font.

Run: python3 -m unittest discover -s tests -v      (skipped without a built engine)
"""
import json
import subprocess
import tempfile
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"


def channels(png):
    """Every sample of an 8 bit PNG, unfiltered, with the number of channels."""
    data, at, packed = png.read_bytes(), 8, b""
    while at < len(data):
        size, kind = int.from_bytes(data[at:at + 4], "big"), data[at + 4:at + 8]
        body = data[at + 8:at + 8 + size]
        if kind == b"IHDR":
            width, depth, count = int.from_bytes(body[:4], "big"), body[8], {2: 3, 6: 4}[body[9]]
            assert depth == 8
        elif kind == b"IDAT":
            packed += body
        at += size + 12
    raw, stride, before, rows = zlib.decompress(packed), width * count, bytes(width * count), []
    for start in range(0, len(raw), stride + 1):
        kind, row = raw[start], bytearray(raw[start + 1:start + 1 + stride])
        for i in range(stride):
            a, b, c = row[i - count] if i >= count else 0, before[i], before[i - count] if i >= count else 0
            p = a + b - c
            guess = (0, a, b, (a + b) // 2, min((a, b, c), key=lambda v: (abs(p - v), (a, b, c).index(v))))[kind]
            row[i] = (row[i] + guess) & 255
        rows.append(bytes(row)); before = rows[-1]
    return rows, count


class BlockCharacters(unittest.TestCase):
    def light(self, character):
        """How much of a field of one white character is lit, and its darkest sample, in a cell taller than the font."""
        if not ENGINE.exists():
            self.skipTest("build the engine first: make")
        with tempfile.TemporaryDirectory() as folder:
            spec, out = Path(folder) / "blocks.json", Path(folder) / "out.png"
            spec.write_text(json.dumps({"title": "Blocks", "shader": "vec4 cell(vec2 uv){return vec4(1.0,1.0,1.0,0.5);}",
                                        "charset": character * 2, "cell": 10, "aspect": .3, "background": "#000000"}))
            done = subprocess.run([str(ENGINE), "--spec", str(spec), "--lib", str(ROOT / "wallpapers/lib"),
                                   "--snapshot", str(out), "--size", "200x120"], capture_output=True, text=True)
            if "no offscreen OpenGL ES 2" in done.stderr:
                self.skipTest("no EGL surfaceless here")
            self.assertEqual(done.returncode, 0, done.stderr)
            rows, count = channels(out)
        red = [row[i] for row in rows for i in range(0, len(row), count)]
        return sum(red) / len(red) / 255, min(red)

    def test_full_blocks_touch(self):
        self.assertEqual(self.light("\u2588"), (1, 255))

    def test_each_shape_covers_its_part_of_the_cell(self):
        for character, part in {"\u2580": .5, "\u2584": .5, "\u2587": .875, "\u258c": .5, "\u2590": .5, "\u258f": .125,
                                "\u2594": .125, "\u2595": .125, "\u2598": .25, "\u259a": .5, "\u259f": .75}.items():
            with self.subTest(character=character):
                self.assertAlmostEqual(self.light(character)[0], part, delta=.02)


if __name__ == "__main__":
    unittest.main()
