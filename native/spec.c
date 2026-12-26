// Wallpaper specs: a JSON file that describes a wallpaper instead of code. asciipaper writes one
// when it ports a picture, GIF or video, and people write them by hand for shader art:
//
//   {"shader": "media" | "art.glsl" | "vec4 cell(vec2 uv){...}",
//    "media": "the-chosen.mp4",          // played from "the-chosen.mp4.frames", made by asciipaper
//                                        // (or a .png, read as one still, no cache needed)
//    "charset": " .:-=+*#%@", "cell": 8, "aspect": 0.55, "maxCells": 40000,
//    "background": "#000000", "font": "JetBrains Mono, monospace", "fill": 0.15, "weight": 700,
//    "uniforms": {"contrast": 1.3, "tint": "#ff3355", "offset": [0, 0.1]}}
//
// A shader's first line may hold its defaults: // defaults: {"contrast": 1, ...}
#define _GNU_SOURCE
#include <fcntl.h>
#include <libgen.h>
#include <limits.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <cairo.h>
#include "engine.h"
#include "json.h"
#include "spec.h"

#define MAX_UNIFORMS 64

struct spec {
    struct preset preset;
    struct { char name[64]; int n; float v[4]; } uniforms[MAX_UNIFORMS];
    int nuniforms;
    const uint8_t *frames;   // after the 20-byte header, or a still decoded below
    uint8_t *still;          // a PNG read here, owned by this spec
    size_t mapped;           // bytes of a .frames file mapped at frames - 20
    int fd;                  // that file, kept open to notice when it shrinks
    int fw, fh, fcount;
    float fps;
    const struct preset *legacy;
};
static struct spec *current, *retired;

static char *read_file(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long n = ftell(f);
    if (n < 0 || fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }
    char *text = malloc((size_t)n + 1);
    if (!text) { fclose(f); return NULL; }
    size_t got = fread(text, 1, (size_t)n, f);
    fclose(f);
    if (got != (size_t)n) { free(text); return NULL; }
    text[got] = 0;
    return text;
}

static int hex_color(const char *s, float *rgb) {
    if (!s || s[0] != '#' || strlen(s) != 7 || strspn(s + 1, "0123456789abcdefABCDEF") != 6) return 0;
    for (int i = 0; i < 3; i++) { char b[3] = {s[1 + i * 2], s[2 + i * 2], 0}; rgb[i] = strtol(b, NULL, 16) / 255.f; }
    return 1;
}

// Add or replace uniform settings from a JSON object.
static void set_uniforms(struct spec *s, const struct json *object) {
    for (int i = 0; object && object->type == JSON_OBJECT && i < object->count; i++) {
        const struct json *v = object->items[i];
        float value[4] = {0};
        int n = 0;
        if (v->type == JSON_NUMBER || v->type == JSON_BOOL) value[n++] = v->number;
        else if (v->type == JSON_STRING && hex_color(v->string, value)) n = 3;
        else if (v->type == JSON_ARRAY)
            for (; n < v->count && n < 4; n++) value[n] = v->items[n]->type == JSON_NUMBER ? v->items[n]->number : 0;
        if (!n) { fprintf(stderr, "asciipaper-engine: ignoring uniform %s (use a number, [x, y], or \"#rrggbb\")\n", object->keys[i]); continue; }
        if (strlen(object->keys[i]) >= sizeof s->uniforms[0].name) {
            fprintf(stderr, "asciipaper-engine: uniform name %s is too long (max %zu); ignored\n",
                    object->keys[i], sizeof s->uniforms[0].name - 1);
            continue;
        }
        int k = 0;
        while (k < s->nuniforms && strcmp(s->uniforms[k].name, object->keys[i])) k++;
        if (k == s->nuniforms) {
            if (s->nuniforms == MAX_UNIFORMS) {
                fprintf(stderr, "asciipaper-engine: more than %d uniforms; ignoring %s\n", MAX_UNIFORMS, object->keys[i]);
                continue;
            }
            s->nuniforms++;
            snprintf(s->uniforms[k].name, sizeof s->uniforms[k].name, "%s", object->keys[i]);
        }
        s->uniforms[k].n = n;
        memcpy(s->uniforms[k].v, value, sizeof value);
    }
}

// Shared look indices, generated from looks.json.
#include "look_names.h"

static float named(const struct json *j, const char *key, const char *const *names) {
    const struct json *v = json_get(j, key);
    if (!v) return 0;
    int count = 0;
    while (names[count]) count++;
    if (v->type == JSON_NUMBER) {
        double n = isfinite(v->number) ? v->number : 0;
        if (n < 0 || n >= count) {
            fprintf(stderr, "asciipaper-engine: warning: %s index %g is out of range; using 0\n", key, n);
            return 0;
        }
        return (float)n;
    }
    if (v->type == JSON_STRING) {
        for (int i = 0; i < count; i++) if (!strcmp(names[i], v->string)) return i;
        fprintf(stderr, "asciipaper-engine: warning: unknown %s \"%s\"; using 0\n", key, v->string);
        return 0;
    }
    fprintf(stderr, "asciipaper-engine: warning: %s expects a name or index; using 0\n", key);
    return 0;
}

static float clamped(const struct json *j, const char *key, double fallback, double lo, double hi) {
    double v = json_number(j, key, fallback);
    if (!isfinite(v)) v = fallback;
    if (v < lo) v = lo;
    if (v > hi) v = hi;
    return (float)v;
}

static float uniform(const struct spec *s, const char *name, float fallback) {
    for (int k = 0; k < s->nuniforms; k++) if (!strcmp(s->uniforms[k].name, name)) return s->uniforms[k].v[0];
    return fallback;
}

// frames file: "APF1", then little-endian u32 width, height, count, fps x 1000; then RGB frames.
static int map_frames(struct spec *s, const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) < 0 || st.st_size < 20) {
        if (fd >= 0) close(fd);
        return 0;
    }
    // Mapped, not read: a long clip is hundreds of megabytes and only one frame is needed at a time.
    const uint8_t *m = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (m == MAP_FAILED) { close(fd); return 0; }
    uint32_t h[4];
    memcpy(h, m + 4, sizeof h);
    // Divide rather than multiply the file size: a crafted header must not wrap the arithmetic.
    size_t frame_bytes = h[0] <= INT_MAX && h[1] && h[1] <= INT_MAX && (size_t)h[0] <= SIZE_MAX / 3 / h[1]
                             ? (size_t)h[0] * h[1] * 3 : 0;
    if (memcmp(m, "APF1", 4) || !frame_bytes || !h[2] || h[2] > INT_MAX || (h[2] > 1 && !h[3]) ||
        (size_t)(st.st_size - 20) / frame_bytes < h[2]) {
        fprintf(stderr, "asciipaper-engine: %s is not an asciipaper frames file\n", path);
        munmap((void *)m, st.st_size);
        close(fd);
        return 0;
    }
    s->frames = m + 20; s->mapped = st.st_size; s->fd = fd;
    s->fw = h[0]; s->fh = h[1]; s->fcount = h[2]; s->fps = h[3] / 1000.f;
    return 1;
}

// Is the cache older than the picture or clip it was made from?
static int stale(const char *cache, const char *media) {
    struct stat c, m;
    if (stat(cache, &c) < 0 || stat(media, &m) < 0) return 0;
    return m.st_mtim.tv_sec != c.st_mtim.tv_sec ? m.st_mtim.tv_sec > c.st_mtim.tv_sec
                                                : m.st_mtim.tv_nsec > c.st_mtim.tv_nsec;
}

// A still picture needs no frame cache: cairo reads PNG, and a spec that points at one plays as a
// single frame. Atlases (asciimagic) depend on this: they are read one texel a cell, so nothing may
// resample them, and a 3-bytes-a-pixel cache of a 1728x1512 atlas is 7.8 MB of disk nobody needs.
static int load_still(struct spec *s, const char *path) {
    cairo_surface_t *surface = cairo_image_surface_create_from_png(path);
    if (cairo_surface_status(surface) != CAIRO_STATUS_SUCCESS) {
        cairo_surface_destroy(surface);
        fprintf(stderr, "asciipaper-engine: no frames for %s and cairo cannot read it as a PNG; "
                        "run python3 tools/import_media.py <media>\n", path);
        return 0;
    }
    cairo_surface_flush(surface);
    int w = cairo_image_surface_get_width(surface), h = cairo_image_surface_get_height(surface);
    unsigned char *data = cairo_image_surface_get_data(surface);
    int stride = cairo_image_surface_get_stride(surface);
    uint8_t *rgb = w > 0 && h > 0 ? malloc((size_t)w * h * 3) : NULL;
    if (!rgb) {
        fprintf(stderr, "asciipaper-engine: %s is %dx%d, which is not a picture the engine can use\n", path, w, h);
        cairo_surface_destroy(surface);
        return 0;
    }
    for (int y = 0; y < h; y++) {
        const uint32_t *row = (const uint32_t *)(data + (size_t)y * stride);
        for (int x = 0; x < w; x++) {
            uint32_t p = row[x], a = p >> 24;   // cairo's ARGB32 is a native 32-bit word, so this is endian-safe
            uint8_t *out = rgb + ((size_t)y * w + x) * 3;
            for (int k = 0; k < 3; k++) {
                uint32_t v = (p >> (16 - k * 8)) & 255;
                out[k] = a == 0 || a == 255 ? v : (uint8_t)fmin(255, (v * 255 + a / 2) / a);
            }
        }
    }
    cairo_surface_destroy(surface);
    s->frames = rgb; s->still = rgb;
    s->fw = w; s->fh = h; s->fcount = 1; s->fps = 1;
    return 1;
}

static void spec_update(struct scene *scene, float dt) {
    struct spec *s = current;
    if (s->legacy) {
        if (s->legacy->update) s->legacy->update(scene, dt);
        for (int k = 0; k < s->nuniforms; k++) scene_uniform(scene, s->uniforms[k].name, s->uniforms[k].n, s->uniforms[k].v);
        return;
    }
    for (int k = 0; k < s->nuniforms; k++) scene_uniform(scene, s->uniforms[k].name, s->uniforms[k].n, s->uniforms[k].v);
    if (!s->frames) {   // bind something, or a `media` sampler would read the frame being drawn
        static const uint8_t black[3];
        if (!scene->state) { scene->state = calloc(1, sizeof(long)); scene_texture(scene, "media", 1, 1, 3, black); }
        return;
    }
    float size[2] = {s->fw, s->fh};
    scene_uniform(scene, "mediaSize", 2, size);
    long frame = s->fcount > 1 ? (long)floor(scene->time * s->fps * uniform(s, "speed", 1)) % s->fcount : 0;
    if (frame < 0) frame += s->fcount;
    long *shown = scene->state ? scene->state : (scene->state = calloc(1, sizeof(long)));
    if (*shown == frame + 1) return;   // this monitor already has it (0 = nothing yet)
    struct stat st;   // a cache being rewritten in place: keep the last frame, reading past its end would be fatal
    if (s->mapped && (fstat(s->fd, &st) < 0 || (size_t)st.st_size < s->mapped)) return;
    *shown = frame + 1;
    scene_texture(scene, "media", s->fw, s->fh, 3, s->frames + (size_t)frame * s->fw * s->fh * 3);
}

const struct preset *spec_load(const char *path, const char *lib, char *shader_file, size_t shader_file_size) {
    char *text = read_file(path);
    if (!text) {
        fprintf(stderr, "asciipaper-engine: can't read %s\n", path);
        return NULL;
    }
    struct json *j = json_parse(text);
    free(text);
    if (!j) {
        fprintf(stderr, "asciipaper-engine: %s: %s\n", path, json_error());
        return NULL;
    }
    if (j->type != JSON_OBJECT) {
        fprintf(stderr, "asciipaper-engine: %s is not a JSON object\n", path);
        json_free(j);
        return NULL;
    }
    char *copy = strdup(path), *dir = dirname(copy), file[4096] = "";
    const char *media = json_string(j, "media", NULL);
    const char *shader = json_string(j, "shader", media ? "media" : NULL);
    char *glsl = NULL;
    shader_file[0] = 0;
    if (!shader) fprintf(stderr, "asciipaper-engine: %s needs a \"shader\" or \"media\"\n", path);
    else if (strchr(shader, '{')) glsl = strdup(shader);
    else {
        if (!strcmp(shader, "media")) snprintf(file, sizeof file, "%s/media.glsl", lib);
        else if (shader[0] == '/') snprintf(file, sizeof file, "%s", shader);
        else snprintf(file, sizeof file, "%s/%s", dir, shader);
        if (!(glsl = read_file(file))) fprintf(stderr, "asciipaper-engine: can't read shader %s\n", file);
        snprintf(shader_file, shader_file_size, "%s", file);
    }
    if (!glsl) { json_free(j); free(copy); return NULL; }

    struct spec *s = calloc(1, sizeof *s);
    const char *defaults = strstr(glsl, "// defaults:");
    if (defaults == glsl) {
        char *line = strndup(glsl + 12, strcspn(glsl + 12, "\n"));
        struct json *d = json_parse(line);
        if (!d && strspn(line, " \t\r\n") != strlen(line))
            fprintf(stderr, "asciipaper-engine: shader defaults in %s: %s\n", file[0] ? file : path, json_error());
        set_uniforms(s, d);
        json_free(d); free(line);
    }
    set_uniforms(s, json_get(j, "uniforms"));
    const char *background = json_string(j, "background", "#000000");
    float rgb[3];
    s->preset = (struct preset){
        .name = "spec", .glsl = glsl, .update = spec_update,
        .charset = strdup(json_string(j, "charset", " .:-=+*#%@")),
        .font = json_string(j, "font", NULL) ? strdup(json_string(j, "font", NULL)) : NULL,
        .background = strdup(hex_color(background, rgb) ? background : "#000000"),
        .cell = clamped(j, "cell", 8, 1, 512), .aspect = clamped(j, "aspect", .55, .1, 4),
        .max_cells = clamped(j, "maxCells", 40000, 100, 1000000),
        .time = clamped(j, "time", 0, -1e6, 1e6), .period = clamped(j, "period", 0, 0, 1e6),
        .fill = clamped(j, "fill", 0, 0, 1),
        .weight = (int)clamped(j, "weight", 0, 0, 900),
    };
    s->preset.shape = named(j, "shape", SHAPES);
    const char *scene = json_string(j, "scene", NULL);
    int found_scene = 0;
    for (int i = 0; scene && presets[i]; i++) if (!strcmp(scene, presets[i]->name)) {
        found_scene = 1;
        s->legacy = presets[i];
        s->preset.resize = s->legacy->resize;
        s->preset.pointer_move = s->legacy->pointer_move;
        s->preset.pointer_down = s->legacy->pointer_down;
        s->preset.pointer_leave = s->legacy->pointer_leave;
        s->preset.lut = s->legacy->lut;
        if (!s->legacy->glsl) { free(glsl); s->preset.glsl = NULL; }
        break;
    }
    if (scene && !found_scene) fprintf(stderr, "asciipaper-engine: warning: unknown scene \"%s\"\n", scene);
    s->preset.dither = named(j, "dither", DITHERS);
    s->preset.pace = clamped(j, "pace", 1, .05, 2);
    const struct json *interaction = json_get(j, "interaction");   // "swirl" or {"mode": "swirl", "strength": .5, "radius": .12}
    int default_interaction = media ? 0 : 3;                      // pictures start still: faces should not bend
    if (interaction && interaction->type == JSON_OBJECT) {
        s->preset.interact = json_get(interaction, "mode") ? named(interaction, "mode", INTERACTIONS) : default_interaction;
        s->preset.interact_strength = clamped(interaction, "strength", .5, 0, 2);
        s->preset.interact_radius = clamped(interaction, "radius", .12, .05, .6);
    } else {
        s->preset.interact = interaction ? named(j, "interaction", INTERACTIONS) : default_interaction;
        s->preset.interact_strength = .5; s->preset.interact_radius = .12;
    }
    const struct json *palette = json_get(j, "palette");
    if (palette && palette->type == JSON_ARRAY) {
        for (int i = 0; i < palette->count; i++) {
            if (s->preset.npalette >= 16) {
                fprintf(stderr, "asciipaper-engine: warning: palette has more than 16 colours; extras ignored\n");
                break;
            }
            const struct json *entry = palette->items[i];
            if (entry->type == JSON_STRING &&
                hex_color(entry->string, s->preset.palette + s->preset.npalette * 3)) {
                s->preset.npalette++;
            } else {
                fprintf(stderr, "asciipaper-engine: warning: palette[%d] is not #rrggbb; using black\n", i);
                memset(s->preset.palette + s->preset.npalette * 3, 0, 3 * sizeof(float));
                s->preset.npalette++;
            }
        }
    } else if (palette) {
        fprintf(stderr, "asciipaper-engine: warning: palette should be a list of \"#rrggbb\" colours\n");
    }
    static const float FX_MIN[] = {0, 0, 0, 0, 0, 0, 0, -1, -.5f, 0, 0, 0, 0, 0, 0, 0, 0, 0};
    static const float FX_MAX[] = {1, 1, 1, 1, 1, 1, 1, 1, .5f, 1, 1, 1, 1, 1, 1, 1, 1, 1};
    const struct json *fx = json_get(j, "effects");
    for (int i = 0; FX[i]; i++) {
        const struct json *v = fx && fx->type == JSON_OBJECT ? json_get(fx, FX[i]) : NULL;
        double n = v && (v->type == JSON_NUMBER || v->type == JSON_BOOL) && isfinite(v->number) ? v->number : 0;
        float lo = i < (int)(sizeof FX_MIN / sizeof FX_MIN[0]) ? FX_MIN[i] : -1;
        float hi = i < (int)(sizeof FX_MAX / sizeof FX_MAX[0]) ? FX_MAX[i] : 1;
        s->preset.fx[i] = (float)(n < lo ? lo : n > hi ? hi : n);
    }
    if (!*s->preset.charset) { free((char *)s->preset.charset); s->preset.charset = strdup(" @"); }
    if (media) {
        char media_path[4080];
        if (media[0] == '/') snprintf(media_path, sizeof media_path, "%s", media);
        else snprintf(media_path, sizeof media_path, "%s/%s", dir, media);
        snprintf(file, sizeof file, "%s.frames", media_path);
        size_t length = strlen(media_path);
        int old = stale(file, media_path), png = length > 4 && !strcasecmp(media_path + length - 4, ".png");
        if (old)   // copying or restoring a library also shuffles dates, so an old clip still plays
            fprintf(stderr, "asciipaper-engine: %s is older than its media%s\n", file, png ? "; reading the picture instead" : "");
        if (!(old && png && load_still(s, media_path)) && !map_frames(s, file) && !load_still(s, media_path)) {   // a PNG plays as it is
            json_free(j); free(copy);
            spec_free(&s->preset);
            return NULL;
        }
    }
    json_free(j); free(copy);
    return &s->preset;
}

void spec_free(const struct preset *preset) {
    struct spec *s = (struct spec *)preset;
    if (!s) return;
    if (s->still) free(s->still);
    if (s->mapped) { munmap((void *)(s->frames - 20), s->mapped); close(s->fd); }
    free((char *)s->preset.glsl);
    free((char *)s->preset.charset);
    free((char *)s->preset.font);
    free((char *)s->preset.background);
    free(s);
}

// The host destroys each monitor's scene state right after use_preset switches. Keep the previous
// spec descriptor alive one switch longer so preset_destroy can still read its function pointers,
// then free it on the next reload.
void spec_use(const struct preset *preset) {
    struct spec *next = (struct spec *)preset;
    if (retired == next) retired = NULL;
    else if (retired) { spec_free(&retired->preset); retired = NULL; }
    if (current && current != next) retired = current;
    current = next;
}
