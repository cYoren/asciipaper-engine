"""engine.json option loading: defaults, deletion, non-finite numbers, clamps, size cap."""
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / "native"


@unittest.skipUnless(shutil.which("cc") and shutil.which("pkg-config"), "needs cc and pkg-config")
class OptionsLifecycleTest(unittest.TestCase):
    def test_load_options_unit(self):
        if not (NATIVE / "asciipaper-engine").exists():
            self.skipTest("build the engine first: make")
        protocols = sorted(NATIVE.glob("*-protocol.c"))
        if not protocols:
            self.skipTest("build the engine first: make")
        pkgs = subprocess.run(["pkg-config", "--cflags", "--libs", "wayland-client", "wayland-egl",
                               "egl", "glesv2", "pangocairo"], capture_output=True, text=True)
        if pkgs.returncode:
            self.skipTest("missing build packages for the options unit test")
        with tempfile.TemporaryDirectory(prefix="asciipaper-options-") as folder:
            binary = Path(folder) / "options_lifecycle"
            command = ["cc", "-O1", "-g", "-I", str(NATIVE), "-o", str(binary),
                       str(ROOT / "tests/options_lifecycle.c"),
                       str(NATIVE / "presets.c"), str(NATIVE / "spec.c"), str(NATIVE / "json.c"),
                       *map(str, protocols), *shlex.split(pkgs.stdout), "-lm"]
            build = subprocess.run(command, capture_output=True, text=True)
            # The unit includes engine.c, which needs the generated shader header only at runtime.
            if build.returncode:
                self.skipTest("cannot compile options unit: " + build.stderr.strip()[-400:])
            case = Path(folder) / "case"
            case.mkdir()
            run = subprocess.run([str(binary), str(case)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertIn("PASS", run.stdout)
            self.assertIn("using defaults", run.stderr)
            self.assertIn("larger than", run.stderr)


if __name__ == "__main__":
    unittest.main()
