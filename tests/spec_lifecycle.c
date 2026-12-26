// Exercise spec_use + preset_destroy without a display. Built under AddressSanitizer by
// tests/test_spec_lifecycle.py: a successful reload must not free the descriptor that
// preset_destroy still reads to release each monitor's scene state.
#include "engine.h"
#include "spec.h"
#include <stdio.h>
#include <stdlib.h>

void scene_uniform(struct scene *s, const char *name, int n, const float *v) {}
void scene_texture(struct scene *s, const char *name, int w, int h, int channels, const uint8_t *pixels) {}

static const struct preset *load(const char *spec, const char *lib) {
    char shader[4096];
    const struct preset *p = spec_load(spec, lib, shader, sizeof shader);
    if (!p) {
        fprintf(stderr, "spec_lifecycle: failed to load %s\n", spec);
        exit(2);
    }
    return p;
}

int main(int argc, char **argv) {
    if (argc != 3) {
        fprintf(stderr, "usage: %s SPEC LIB\n", argv[0]);
        return 2;
    }
    struct scene scene = {0};
    const struct preset *a = load(argv[1], argv[2]);
    spec_use(a);
    const struct preset *b = load(argv[1], argv[2]);
    spec_use(b);
    scene.state = malloc(8);   // what draw() allocates for a spec without media
    preset_destroy(a, &scene); // before the fix, spec_use(b) already freed a
    const struct preset *c = load(argv[1], argv[2]);
    spec_use(c);
    scene.state = malloc(8);
    preset_destroy(b, &scene);
    const struct preset *unused = load(argv[1], argv[2]);
    spec_free(unused);
    puts("PASS spec reload keeps the previous descriptor alive until preset_destroy");
    return 0;
}
