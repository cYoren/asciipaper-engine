"""CLI parsing, export modes and atomic output files.

Run: python3 -m unittest discover -s tests -v      (skipped without a built engine)
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"
LIB = ROOT / "wallpapers/lib"
SPEC = ROOT / "wallpapers/specs/plasma.json"


class CliIntegrityTest(unittest.TestCase):
    def setUp(self):
        if not ENGINE.exists():
            self.skipTest("build the engine first: make")
        self.folder = tempfile.TemporaryDirectory(prefix="asciipaper-cli-")
        self.dir = Path(self.folder.name)
        self.config = self.dir / "config"
        self.config.mkdir()
        self.env = {**os.environ, "XDG_CONFIG_HOME": str(self.config)}

    def tearDown(self):
        try:
            os.chmod(self.dir, 0o755)
        except OSError:
            pass
        self.folder.cleanup()

    def run_engine(self, *args, **kwargs):
        env = {**self.env, **kwargs.pop("env", {})}
        done = subprocess.run([str(ENGINE), *map(str, args)], capture_output=True, text=True, env=env, **kwargs)
        if "no offscreen OpenGL ES 2" in done.stderr:
            self.skipTest("no EGL surfaceless here")
        return done

    def base(self, *extra):
        return ["--spec", SPEC, "--lib", LIB, "--size", "64x36", "--seconds", "0.1", *extra]

    def test_unknown_and_incomplete_options_are_errors(self):
        out = self.dir / "out.png"
        cases = [
            self.base("--snapshot", out, "--bogus"),
            self.base("--snapshot", out, "--size"),
            self.base("--snapshot", out, "--spec"),
            self.base("--snapshot", out, "--record"),
            self.base("--snapshot", out, "--pointer"),
            ["--spec", SPEC, "--snapshot", out, "--nope", "plasma"],
        ]
        for args in cases:
            with self.subTest(args=args):
                done = self.run_engine(*args)
                self.assertNotEqual(done.returncode, 0, done.stderr)
                self.assertTrue(done.stderr.strip(), "no error message")

    def test_bad_size_and_pointer_are_errors(self):
        out = self.dir / "out.png"
        for size in ("abc", "0x0", "64", "64x", "x36", "-64x36", "99999x36"):
            with self.subTest(size=size):
                done = self.run_engine(*self.base("--snapshot", out, "--size", size))
                self.assertNotEqual(done.returncode, 0, done.stderr)
                self.assertIn("--size", done.stderr)
        for pointer in ("abc", "0.5", "0.5,", "nan,0.5", "1.5,0.5", "0.5,-0.1", "1e999,0"):
            with self.subTest(pointer=pointer):
                done = self.run_engine(*self.base("--snapshot", out, "--pointer", pointer))
                self.assertNotEqual(done.returncode, 0, done.stderr)
                self.assertIn("--pointer", done.stderr)

    def test_record_mode_combinations(self):
        png = self.dir / "out.png"
        txt = self.dir / "out.txt"
        done = self.run_engine(*self.base("--snapshot", png, "--record", "30"))
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("--record", done.stderr)
        done = self.run_engine(*self.base("--snapshot", "-", "--text", txt, "--record", "30"))
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("--record", done.stderr)
        done = self.run_engine(*self.base("--snapshot", "-"))
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("--snapshot", done.stderr)

    def test_record_streams_raw_rgba(self):
        # The exact form the asciipaper launcher pipes into ffmpeg.
        for args in (self.base("--snapshot", "-", "--record", "30", "--warmup", "0"),
                     self.base("--record", "30", "--warmup", "0")):
            with self.subTest(args=args):
                done = subprocess.run([str(ENGINE), *map(str, args)], capture_output=True, env=self.env)
                if b"no offscreen OpenGL ES 2" in done.stderr:
                    self.skipTest("no EGL surfaceless here")
                self.assertEqual(done.returncode, 0, done.stderr.decode(errors="replace"))
                self.assertEqual(len(done.stdout), 64 * 36 * 4 * 3)

    def test_record_closed_pipe_fails_cleanly(self):
        args = [str(ENGINE), *map(str, self.base("--snapshot", "-", "--record", "30", "--size", "320x180", "--seconds", "0.5"))]
        process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env)
        process.stdout.close()
        stderr = process.stderr.read().decode(errors="replace")
        process.stderr.close()
        code = process.wait(timeout=30)
        if "no offscreen OpenGL ES 2" in stderr:
            self.skipTest("no EGL surfaceless here")
        self.assertNotEqual(code, 0)
        self.assertGreaterEqual(code, 0, "killed by SIGPIPE instead of reporting an error")
        self.assertIn("can't write frame stream", stderr)

    def test_headless_is_accepted_for_exports(self):
        png = self.dir / "headless.png"
        done = self.run_engine(*self.base("--headless", "--snapshot", png))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(png.is_file())
        done = self.run_engine("--headless", "fluid")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("--headless", done.stderr)

    def test_exports_ignore_live_engine_json(self):
        png = self.dir / "plain.png"
        done = self.run_engine(*self.base("--snapshot", png))
        self.assertEqual(done.returncode, 0, done.stderr)
        cfg = self.config / "asciipaper"
        cfg.mkdir()
        (cfg / "engine.json").write_text(json.dumps({"speed": 2, "pointer": 2, "quality": 2}))
        with_speed = self.dir / "speed.png"
        done = self.run_engine(*self.base("--snapshot", with_speed, "--seconds", "0.5"))
        # Compare against a plain render with the same seconds.
        plain_slow = self.dir / "plain-slow.png"
        done2 = self.run_engine(*self.base("--snapshot", plain_slow, "--seconds", "0.5"), env={"XDG_CONFIG_HOME": str(self.dir / "empty")})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done2.returncode, 0, done2.stderr)
        self.assertEqual(with_speed.read_bytes(), plain_slow.read_bytes())

    def test_failed_text_export_keeps_the_previous_file(self):
        txt = self.dir / "out.txt"
        done = self.run_engine(*self.base("--text", txt))
        self.assertEqual(done.returncode, 0, done.stderr)
        previous = txt.read_bytes()
        self.assertTrue(previous.strip())
        os.chmod(self.dir, 0o555)
        try:
            done = self.run_engine(*self.base("--text", txt))
        finally:
            os.chmod(self.dir, 0o755)
        self.assertNotEqual(done.returncode, 0, "export succeeded in a read-only directory")
        self.assertEqual(txt.read_bytes(), previous, "failed export destroyed the previous good file")
        self.assertEqual(list(self.dir.glob("*.tmp.*")), [])

    def test_failed_snapshot_keeps_the_previous_file(self):
        png = self.dir / "out.png"
        done = self.run_engine(*self.base("--snapshot", png))
        self.assertEqual(done.returncode, 0, done.stderr)
        previous = png.read_bytes()
        os.chmod(self.dir, 0o555)
        try:
            done = self.run_engine(*self.base("--snapshot", png))
        finally:
            os.chmod(self.dir, 0o755)
        self.assertNotEqual(done.returncode, 0, "export succeeded in a read-only directory")
        self.assertEqual(png.read_bytes(), previous, "failed export destroyed the previous good file")
        self.assertEqual(list(self.dir.glob("*.tmp.*")), [])


if __name__ == "__main__":
    unittest.main()
