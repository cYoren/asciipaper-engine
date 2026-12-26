// Exercise load_options() directly (no Wayland or GL context needed): unit built by
// tests/test_options.py, which includes engine.c with main renamed.
#define main asciipaper_engine_main
#include "../native/engine.c"
#undef main

#include <stdio.h>
#include <stdlib.h>

static int failures;

static void check(int ok, const char *what) {
    if (!ok) { fprintf(stderr, "options_lifecycle: FAIL %s\n", what); failures++; }
}

static void write_file(const char *path, const char *text, size_t length) {
    FILE *f = fopen(path, "wb");
    if (!f) { perror(path); exit(2); }
    fwrite(text, 1, length, f);
    fclose(f);
}

int main(int argc, char **argv) {
    if (argc != 2) { fprintf(stderr, "usage: %s DIR\n", argv[0]); return 2; }
    char path[4096];
    snprintf(path, sizeof path, "%s/engine.json", argv[1]);
    snprintf(engine_json, sizeof engine_json, "%s", path);

    // A missing file must restore defaults instead of keeping whatever was loaded before.
    options = (struct engine_options){12, 5, 1.75, .2, .5, 1};
    load_options();
    check(options.fps == 30 && options.idle_fps == 20 && options.quality == 1 &&
          options.pointer == 1 && options.speed == 1 && options.clicks == 0,
          "missing file restored defaults");

    const char *valid = "{\"fps\":24,\"idleFps\":10,\"quality\":1.5,\"pointer\":0.5,\"speed\":2,\"clicks\":true}";
    write_file(path, valid, strlen(valid));
    load_options();
    check(options.fps == 24 && options.idle_fps == 10 && options.quality == 1.5 &&
          options.pointer == .5 && options.speed == 2 && options.clicks == 1,
          "valid options loaded");

    // Deleting engine.json after it was loaded must not keep the stale values.
    unlink(path);
    load_options();
    check(options.fps == 30 && options.idle_fps == 20 && options.quality == 1 &&
          options.pointer == 1 && options.speed == 1 && options.clicks == 0,
          "deleted file restored defaults");

    const char *nonfinite = "{\"fps\":NaN,\"idleFps\":1e999,\"quality\":Infinity,\"pointer\":-1e999,\"speed\":NaN}";
    write_file(path, nonfinite, strlen(nonfinite));
    load_options();
    check(options.fps == 30 && options.idle_fps == 20 && options.quality == 1 &&
          options.pointer == 1 && options.speed == 1,
          "non-finite numbers fell back to defaults");

    const char *clamps = "{\"fps\":999,\"idleFps\":999,\"quality\":99,\"pointer\":-5,\"speed\":99}";
    write_file(path, clamps, strlen(clamps));
    load_options();
    check(options.fps == 60 && options.idle_fps == 60 && options.quality == 2 &&
          options.pointer == 0 && options.speed == 2,
          "finite numbers clamped");

    char oversized[5001];
    int prefix = snprintf(oversized, sizeof oversized, "{\"fps\": 12}");
    for (int i = prefix; i < 5000; i++) oversized[i] = ' ';
    oversized[5000] = 0;
    write_file(path, oversized, 5000);
    load_options();
    check(options.fps == 30 && options.idle_fps == 20 && options.quality == 1 &&
          options.pointer == 1 && options.speed == 1,
          "oversized file ignored");

    if (failures) return 1;
    puts("PASS options defaults, deletion, non-finite, clamps and oversized files");
    return 0;
}
