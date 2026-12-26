"""Spec reload lifecycle under AddressSanitizer: no use after free on hot reload.

Run: python3 -m unittest discover -s tests -v
Requires a C compiler with ASan and pkg-config cairo.
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT / "wallpapers/specs/plasma.json"
LIB = ROOT / "wallpapers/lib"


@unittest.skipUnless(shutil.which("cc") and shutil.which("pkg-config"), "needs cc and pkg-config")
class SpecLifecycleTest(unittest.TestCase):
    def test_reload_destroy_is_safe_under_asan(self):
        flags = subprocess.run(["pkg-config", "--cflags", "--libs", "cairo"], capture_output=True, text=True)
        if flags.returncode:
            self.skipTest("pkg-config has no cairo")
        with tempfile.TemporaryDirectory(prefix="asciipaper-spec-lifecycle-") as folder:
            binary = Path(folder) / "spec_lifecycle"
            command = ["cc", "-g", "-O1", "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
                       "-I", str(ROOT / "native"), "-o", str(binary),
                       str(ROOT / "tests/spec_lifecycle.c"), str(ROOT / "native/spec.c"),
                       str(ROOT / "native/presets.c"), str(ROOT / "native/json.c"),
                       *flags.stdout.split(), "-lm"]
            build = subprocess.run(command, capture_output=True, text=True)
            if build.returncode:
                self.skipTest("compiler cannot build with AddressSanitizer: " + build.stderr.strip())
            env = {**os.environ, "ASAN_OPTIONS": "detect_leaks=0:abort_on_error=1"}
            run = subprocess.run([str(binary), str(SPEC), str(LIB)], capture_output=True, text=True, env=env)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertIn("PASS", run.stdout)
            self.assertNotIn("AddressSanitizer", run.stderr)


if __name__ == "__main__":
    unittest.main()
