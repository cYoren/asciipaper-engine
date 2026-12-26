"""tools/generate_runtime.py: extraction honesty, orphans and safe --check output.

Run: python3 -m unittest discover -s tests -v
"""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import generate_runtime


class GenerateRuntimeTest(unittest.TestCase):
    def make_root(self):
        root = Path(tempfile.mkdtemp(prefix="asciipaper-runtime-test-"))
        self.addCleanup(shutil.rmtree, root, True)
        for relative in ("wallpapers/lib/asciipaper.js", "wallpapers/lib/looks.json", "native/presets.c"):
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, target)
        for html in (ROOT / "wallpapers").glob("*.html"):
            shutil.copyfile(html, root / "wallpapers" / html.name)
        specs = root / "wallpapers/specs"
        specs.mkdir(parents=True)
        for path in (ROOT / "wallpapers/specs").iterdir():
            if path.suffix in (".json", ".glsl"):
                shutil.copyfile(path, specs / path.name)
        return root

    def test_shader_extraction_fails_loudly_on_truncated_or_duplicate_templates(self):
        source = ("const HEADER = `a`;\nconst QUAD = `b`;\nconst CELL_MAIN = `c`;\n"
                  "const GLYPHS = `d`;\n")
        self.assertEqual(generate_runtime.shaders(source),
                         {"HEADER": "a", "QUAD": "b", "CELL_MAIN": "c", "GLYPHS": "d"})
        with self.assertRaises(ValueError):
            generate_runtime.shaders(source + "const HEADER = `x`;\n")
        truncated = source.replace("const HEADER = `a`;", "const HEADER = `safe`; tail`;")
        with self.assertRaises(ValueError):
            generate_runtime.shaders(truncated)
        with self.assertRaises(ValueError):
            generate_runtime.shaders(source.replace("const QUAD = `b`;\n", ""))

    def test_table_extraction_fails_on_duplicate_definition(self):
        root = self.make_root()
        source = root / "wallpapers/lib/asciipaper.js"
        source.write_text(source.read_text() + "\n  const SHAPES = ['glyph'];\n")
        with self.assertRaisesRegex(ValueError, "SHAPES.*expected exactly one match"):
            generate_runtime.resources(root)

    def test_resources_report_orphan_specs(self):
        root = self.make_root()
        orphan = root / "wallpapers/specs/orphan.json"
        orphan.write_text(json.dumps({"title": "Orphan", "scene": "orphan",
                                      "shader": "vec4 cell(vec2 uv){return vec4(0.0);}"}))
        with self.assertRaisesRegex(ValueError, r"Orphan.*orphan\.json"):
            generate_runtime.resources(root)

    def test_check_names_an_unreadable_file_without_traceback(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            target = root / "native/shaders.h"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"\xff\xfe\x00not utf8")
            stderr = io.StringIO()
            with mock.patch.object(generate_runtime, "ROOT", root), \
                 mock.patch.object(generate_runtime, "resources", return_value={"native/shaders.h": "new\n"}), \
                 mock.patch.object(sys, "argv", ["generate_runtime.py", "--check"]), \
                 contextlib.redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as raised:
                    generate_runtime.main()
            self.assertEqual(raised.exception.code, 1)
            self.assertIn("native/shaders.h", stderr.getvalue())

    def test_atomic_write_keeps_old_file_when_rename_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "out.txt"
            target.write_text("old\n")
            with mock.patch.object(generate_runtime.os, "replace", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    generate_runtime.write_atomic(target, "new\n")
            self.assertEqual(target.read_text(), "old\n")
            self.assertEqual(list(Path(folder).glob("*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
