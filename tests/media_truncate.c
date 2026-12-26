// Load a media spec, truncate its mapped .frames file underneath it, then draw: the engine must
// notice and keep its last frame instead of dying of SIGBUS.
#include "engine.h"
#include "spec.h"
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static volatile unsigned long sink;

void scene_uniform(struct scene *s, const char *name, int n, const float *v) {}
void scene_texture(struct scene *s, const char *name, int w, int h, int channels, const uint8_t *pixels) {
    unsigned long sum = 0;
    for (size_t i = 0; i < (size_t)w * h * channels; i++) sum += pixels[i];
    sink = sum;
}

int main(int argc, char **argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: %s SPEC LIB FRAMES\n", argv[0]);
        return 2;
    }
    char shader[4096];
    const struct preset *p = spec_load(argv[1], argv[2], shader, sizeof shader);
    if (!p) return 2;
    spec_use(p);
    struct scene scene = {.time = 1, .cols = 64, .rows = 64};
    p->update(&scene, 0.1);
    if (!sink) return 1;   // the first frame was read
    if (truncate(argv[3], 0) != 0) return 2;
    scene.time = 2.5;
    p->update(&scene, 0.1);
    spec_free(p);
    puts("PASS truncated frame cache did not SIGBUS");
    return 0;
}
