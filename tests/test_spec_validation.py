"""Strict JSON and spec validation: reject broken specs, clamp numbers, warn old names."""
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"
LIB = ROOT / "wallpapers/lib"
SPECS = ROOT / "wallpapers/specs"
SHADER = "vec4 cell(vec2 uv){return vec4(uv.x,uv.y,0.5,0.5);}"


class SpecValidationTest(unittest.TestCase):
    def setUp(self):
        if not ENGINE.exists():
            self.skipTest("build the engine first: make")
        self.folder = tempfile.TemporaryDirectory(prefix="asciipaper-spec-")
        self.dir = Path(self.folder.name)
        self.config = self.dir / "config"
        self.config.mkdir()
        self.env = {**os.environ, "XDG_CONFIG_HOME": str(self.config)}

    def tearDown(self):
        self.folder.cleanup()

    def write_spec(self, name, data):
        path = self.dir / name
        path.write_text(data if isinstance(data, str) else json.dumps(data))
        return path

    def render(self, path, out_name="out.png"):
        out = self.dir / out_name
        done = subprocess.run([str(ENGINE), "--spec", str(path), "--lib", str(LIB),
                               "--snapshot", str(out), "--size", "160x90", "--seconds", "0.2"],
                              capture_output=True, text=True, env=self.env)
        if "no offscreen OpenGL ES 2" in done.stderr:
            self.skipTest("no EGL surfaceless here")
        return done, (out.read_bytes() if out.exists() else b"")

    def test_malformed_json_is_rejected_with_a_named_problem(self):
        good = '{"shader": "%s"}' % SHADER
        cases = {
            "truncated": good[:-1],
            "missing_comma": '{"shader": "%s", "cell": 8 "aspect": 0.5}' % SHADER,
            "missing_colon": '{"shader" "%s"}' % SHADER,
            "unterminated_string": '{"shader": "%s}' % SHADER,
            "bad_escape": '{"shader": "// \\q\\n%s"}' % SHADER,
            "trailing": good + " trailing",
            "empty": "",
        }
        for name, text in cases.items():
            with self.subTest(case=name):
                spec = self.write_spec(name + ".json", text)
                done, _ = self.render(spec, name + ".png")
                self.assertNotEqual(done.returncode, 0, f"{name}: malformed JSON accepted")
                self.assertTrue(done.stderr.strip(), "no error message")
                self.assertRegex(done.stderr, r"line \d|expected|unterminated|escape|unexpected")

    def test_non_json_numbers_are_rejected(self):
        for number in ("nan", "Infinity", "+1", ".5", "0x10", "1e999"):
            with self.subTest(number=number):
                spec = self.write_spec("num.json", '{"shader": "%s", "cell": %s}' % (SHADER, number))
                done, _ = self.render(spec)
                self.assertNotEqual(done.returncode, 0, f"number {number} accepted")
                self.assertTrue(done.stderr.strip())

    def test_unknown_names_warn_but_load(self):
        spec = self.write_spec("old.json", {
            "shader": SHADER, "shape": "not-a-shape", "dither": "nope",
            "interaction": "weird", "scene": "no-such-scene",
        })
        done, image = self.render(spec)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(image)
        self.assertIn("unknown shape", done.stderr)
        self.assertIn("unknown dither", done.stderr)
        self.assertIn("unknown interaction", done.stderr)
        self.assertIn("unknown scene", done.stderr)

    def test_out_of_range_numbers_are_clamped(self):
        huge = self.write_spec("huge.json", {
            "shader": SHADER, "cell": 1e300, "aspect": 1e300, "maxCells": 1e300,
            "time": 1e300, "period": -5, "fill": 5, "weight": 10000, "pace": 100,
            "interaction": {"mode": "swirl", "strength": 1e300, "radius": -1},
            "effects": {"scanlines": 99, "saturation": -99, "hue": 99},
        })
        clamped = self.write_spec("clamped.json", {
            "shader": SHADER, "cell": 512, "aspect": 4, "maxCells": 1000000,
            "time": 1000000, "period": 0, "fill": 1, "weight": 900, "pace": 2,
            "interaction": {"mode": "swirl", "strength": 2, "radius": 0.05},
            "effects": {"scanlines": 1, "saturation": -1, "hue": 0.5},
        })
        done_huge, huge_image = self.render(huge, "huge.png")
        done_clamped, clamped_image = self.render(clamped, "clamped.png")
        self.assertEqual(done_huge.returncode, 0, done_huge.stderr)
        self.assertEqual(done_clamped.returncode, 0, done_clamped.stderr)
        self.assertTrue(huge_image)
        self.assertEqual(huge_image, clamped_image)

    def test_dropped_uniforms_warn(self):
        uniforms = {f"u{i}": i for i in range(65)}
        uniforms["x" * 70] = 1
        spec = self.write_spec("uniforms.json", {"shader": SHADER, "uniforms": uniforms})
        done, image = self.render(spec)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(image)
        self.assertIn("more than 64 uniforms", done.stderr)
        self.assertIn("too long", done.stderr)

    def test_invalid_palette_entry_keeps_its_slot(self):
        bad = self.write_spec("bad.json", {"shader": SHADER, "palette": ["#ff0000", "not-colour", "#0000ff"]})
        black = self.write_spec("black.json", {"shader": SHADER, "palette": ["#ff0000", "#000000", "#0000ff"]})
        done_bad, bad_image = self.render(bad, "bad.png")
        done_black, black_image = self.render(black, "black.png")
        self.assertEqual(done_bad.returncode, 0, done_bad.stderr)
        self.assertEqual(done_black.returncode, 0, done_black.stderr)
        self.assertTrue(bad_image)
        self.assertEqual(bad_image, black_image)
        self.assertIn("palette[1]", done_bad.stderr)

    def test_repository_specs_all_load(self):
        for path in sorted(SPECS.glob("*.json")):
            with self.subTest(spec=path.name):
                out = self.dir / (path.stem + ".png")
                done = subprocess.run([str(ENGINE), "--spec", str(path), "--lib", str(LIB),
                                       "--snapshot", str(out), "--size", "160x90", "--seconds", "0.2"],
                                      capture_output=True, text=True, env=self.env)
                if "no offscreen OpenGL ES 2" in done.stderr:
                    self.skipTest("no EGL surfaceless here")
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertTrue(out.stat().st_size > 0)


if __name__ == "__main__":
    unittest.main()
