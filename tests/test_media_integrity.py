"""Media frame caches: stale, corrupt or missing media must not draw old or black frames.
"""
import json
import os
import shutil
import struct
import subprocess
import tempfile
import time
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "native/asciipaper-engine"
LIB = ROOT / "wallpapers/lib"


def png(width, height, r, g, b):
    raw = b"".join(b"\x00" + bytes((r, g, b)) * width for _ in range(height))

    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

    head = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def frames(width, height, count, fps_ms, rgb):
    assert len(rgb) == width * height * 3
    return b"APF1" + struct.pack("<4I", width, height, count, fps_ms) + rgb * count


def set_mtime(path, when):
    os.utime(path, (when, when))


class MediaIntegrityTest(unittest.TestCase):
    def setUp(self):
        if not ENGINE.exists():
            self.skipTest("build the engine first: make")
        self.folder = tempfile.TemporaryDirectory(prefix="asciipaper-media-")
        self.dir = Path(self.folder.name)
        self.spec = self.dir / "wall.json"
        self.write_spec("still.png")

    def tearDown(self):
        self.folder.cleanup()

    def write_spec(self, media):
        self.spec.write_text(json.dumps({
            "title": "media", "media": media, "charset": " .:-=+*#%@", "cell": 8, "aspect": 0.55,
            "background": "#000000", "interaction": {"mode": "none"},
        }))

    def render(self, name="out.png"):
        out = self.dir / name
        done = subprocess.run([str(ENGINE), "--spec", str(self.spec), "--lib", str(LIB),
                               "--snapshot", str(out), "--seconds", "1", "--size", "160x120"],
                              capture_output=True, text=True)
        if "no offscreen OpenGL ES 2" in done.stderr:
            self.skipTest("no EGL surfaceless here")
        return done, (out.read_bytes() if out.exists() else b"")

    def test_replacing_a_png_ignores_its_older_frame_cache(self):
        (self.dir / "still.png").write_bytes(png(16, 8, 220, 20, 20))
        (self.dir / "still.png.frames").write_bytes(frames(16, 8, 1, 1000, bytes((220, 20, 20)) * 128))
        set_mtime(self.dir / "still.png", time.time() - 100)
        done, first = self.render("first.png")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(first)
        (self.dir / "still.png").write_bytes(png(16, 8, 20, 220, 20))
        # Replace the media with a newer file; the old .frames cache is stale.
        set_mtime(self.dir / "still.png", time.time())
        done, second = self.render("second.png")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("older than its media", done.stderr)
        self.assertNotEqual(first, second, "the engine played the stale cached clip")
        (self.dir / "still.png.frames").unlink()
        _, fresh = self.render("fresh.png")
        self.assertEqual(second, fresh, "the new PNG must render like a fresh one")

    def test_missing_media_fails_instead_of_drawing_black_success(self):
        self.write_spec("missing.mp4")
        done, _ = self.render()
        self.assertNotEqual(done.returncode, 0, "missing media exited 0")
        self.assertIn("no frames for", done.stderr)

    def test_clip_older_than_its_media_still_plays_and_says_so(self):
        # Copying or restoring a library changes file dates; that must not take a wallpaper away.
        (self.dir / "clip.mp4").write_bytes(b"video")
        cache = self.dir / "clip.mp4.frames"
        cache.write_bytes(frames(8, 8, 1, 1000, bytes(8 * 8 * 3)))
        set_mtime(cache, time.time() - 100)
        self.write_spec("clip.mp4")
        done, picture = self.render()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(picture)
        self.assertIn("older than its media", done.stderr)

    def test_zero_fps_clip_cache_is_rejected(self):
        media = self.dir / "clip.mp4"
        media.write_bytes(b"video")
        set_mtime(media, time.time() - 100)
        cache = self.dir / "clip.mp4.frames"
        cache.write_bytes(frames(8, 8, 2, 0, bytes(8 * 8 * 3)))
        set_mtime(cache, time.time())
        self.write_spec("clip.mp4")
        done, _ = self.render()
        self.assertNotEqual(done.returncode, 0, "frozen zero-fps clip cache was accepted")
        self.assertIn("not an asciipaper frames file", done.stderr)

    def test_header_dimensions_above_int_max_are_rejected(self):
        media = self.dir / "clip.mp4"
        media.write_bytes(b"video")
        cache = self.dir / "clip.mp4.frames"
        cache.write_bytes(b"APF1" + struct.pack("<4I", 0x80000001, 1, 1, 1000) + bytes(24))
        set_mtime(cache, time.time() + 100)
        self.write_spec("clip.mp4")
        done, _ = self.render()
        self.assertNotEqual(done.returncode, 0, "oversized frame dimensions were accepted")
        self.assertIn("not an asciipaper frames file", done.stderr)

    def test_truncated_frame_cache_does_not_sigbus(self):
        if not (shutil.which("cc") and shutil.which("pkg-config")):
            self.skipTest("needs cc and pkg-config")
        flags = subprocess.run(["pkg-config", "--cflags", "--libs", "cairo"], capture_output=True, text=True)
        if flags.returncode:
            self.skipTest("pkg-config has no cairo")
        media = self.dir / "clip.mp4"
        media.write_bytes(b"video")
        cache = self.dir / "clip.mp4.frames"
        cache.write_bytes(frames(64, 64, 4, 1000, bytes([37]) * (64 * 64 * 3)))
        set_mtime(cache, time.time() + 100)
        self.write_spec("clip.mp4")
        binary = self.dir / "media_truncate"
        command = ["cc", "-g", "-O1", "-I", str(ROOT / "native"), "-o", str(binary),
                   str(ROOT / "tests/media_truncate.c"), str(ROOT / "native/spec.c"),
                   str(ROOT / "native/presets.c"), str(ROOT / "native/json.c"),
                   *flags.stdout.split(), "-lm"]
        build = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(build.returncode, 0, build.stderr)
        run = subprocess.run([str(binary), str(self.spec), str(LIB), str(cache)],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("PASS", run.stdout)


if __name__ == "__main__":
    unittest.main()
