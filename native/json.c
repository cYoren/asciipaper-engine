// Just enough JSON for wallpaper specs: the whole strict grammar, no streaming, UTF-8 strings.
#include <errno.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "json.h"

static const char *at, *begin;
static char error[256];

const char *json_error(void) { return error; }

static int fail(const char *fmt, ...) {
    int line = 1, column = 1;
    for (const char *p = begin; p < at && *p; p++) {
        if (*p == '\n') { line++; column = 1; } else column++;
    }
    int n = snprintf(error, sizeof error, "line %d column %d: ", line, column);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(error + (n < (int)sizeof error ? n : (int)sizeof error - 1),
              n < (int)sizeof error ? sizeof error - (size_t)n : 0, fmt, ap);
    va_end(ap);
    return 0;
}

static void space(void) { while (*at == ' ' || *at == '\t' || *at == '\n' || *at == '\r') at++; }

static int utf8(char *out, unsigned c) {
    if (c < 0x80) { out[0] = c; return 1; }
    if (c < 0x800) { out[0] = 0xc0 | c >> 6; out[1] = 0x80 | (c & 63); return 2; }
    if (c < 0x10000) { out[0] = 0xe0 | c >> 12; out[1] = 0x80 | (c >> 6 & 63); out[2] = 0x80 | (c & 63); return 3; }
    out[0] = 0xf0 | c >> 18; out[1] = 0x80 | (c >> 12 & 63); out[2] = 0x80 | (c >> 6 & 63); out[3] = 0x80 | (c & 63);
    return 4;
}

static int hex4(const char **p, unsigned *out) {
    unsigned v = 0;
    for (int i = 0; i < 4; i++) {
        char c = (*p)[i];
        int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (d < 0) return 0;
        v = v * 16 + (unsigned)d;
    }
    *p += 4;
    *out = v;
    return 1;
}

static int grow(char **out, size_t *cap, size_t need) {
    if (need <= *cap) return 1;
    size_t next = *cap;
    while (next < need) next *= 2;
    char *p = realloc(*out, next);
    if (!p) return 0;
    *out = p;
    *cap = next;
    return 1;
}

static char *string(void) {
    at++;
    size_t cap = 64, n = 0;
    char *out = malloc(cap);
    if (!out) { fail("out of memory"); return NULL; }
    while (*at && *at != '"') {
        unsigned char c = (unsigned char)*at;
        if (c < 0x20) { fail("control character in string"); free(out); return NULL; }
        if (c != '\\') {
            if (!grow(&out, &cap, n + 2)) { fail("out of memory"); free(out); return NULL; }
            out[n++] = *at++;
            continue;
        }
        at++;
        char e = *at;
        if (!e) { fail("unterminated string escape"); free(out); return NULL; }
        at++;
        if (!grow(&out, &cap, n + 5)) { fail("out of memory"); free(out); return NULL; }
        if (e == '"' || e == '\\' || e == '/') out[n++] = e;
        else if (e == 'b') out[n++] = '\b';
        else if (e == 'f') out[n++] = '\f';
        else if (e == 'n') out[n++] = '\n';
        else if (e == 'r') out[n++] = '\r';
        else if (e == 't') out[n++] = '\t';
        else if (e == 'u') {
            unsigned u;
            if (!hex4(&at, &u)) { fail("invalid \\u escape"); free(out); return NULL; }
            if (u >= 0xdc00 && u <= 0xdfff) { fail("unpaired low surrogate in \\u escape"); free(out); return NULL; }
            if (u >= 0xd800 && u <= 0xdbff) {
                unsigned low;
                const char *p = at;
                if (at[0] != '\\' || at[1] != 'u' || !hex4(&p, &low) || low < 0xdc00 || low > 0xdfff) {
                    fail("unpaired high surrogate in \\u escape"); free(out); return NULL;
                }
                at = p;
                u = 0x10000 + ((u - 0xd800) << 10) + (low - 0xdc00);
            }
            n += (size_t)utf8(out + n, u);
        } else {
            fail("invalid escape \\%c", e);
            free(out);
            return NULL;
        }
    }
    if (*at != '"') { fail("unterminated string"); free(out); return NULL; }
    at++;
    out[n] = 0;
    return out;
}

static struct json *value(int depth);

static struct json *list(char close, int object, int depth) {
    struct json *j = calloc(1, sizeof *j);
    if (!j) { fail("out of memory"); return NULL; }
    j->type = object ? JSON_OBJECT : JSON_ARRAY;
    at++;
    space();
    if (*at == close) { at++; return j; }
    for (;;) {
        space();
        if (!*at) {
            fail("unexpected end of input, expected %s", object ? "a string key or '}'" : "a value or ']'");
            goto bad;
        }
        char *key = NULL;
        if (object) {
            if (*at != '"') { fail("expected a string key"); goto bad; }
            key = string();
            if (!key) goto bad;
            space();
            if (*at != ':') { fail("expected ':' after object key"); free(key); goto bad; }
            at++;
        }
        struct json *v = value(depth + 1);
        if (!v) { free(key); goto bad; }
        struct json **items = realloc(j->items, sizeof *j->items * (j->count + 1));
        if (!items) { fail("out of memory"); free(key); json_free(v); goto bad; }
        j->items = items;
        char **keys = realloc(j->keys, sizeof *j->keys * (j->count + 1));
        if (!keys) { fail("out of memory"); free(key); json_free(v); goto bad; }
        j->keys = keys;
        j->items[j->count] = v;
        j->keys[j->count++] = key;
        space();
        if (*at == ',') { at++; continue; }
        if (*at == close) { at++; return j; }
        if (!*at) fail("unexpected end of input, expected ',' or '%c'", close);
        else fail("expected ',' or '%c'", close);
        goto bad;
    }
bad:
    json_free(j);
    return NULL;
}

static struct json *number_value(void) {
    const char *start = at;
    if (*at == '-') at++;
    if (*at == '0') {
        at++;
        if (*at >= '0' && *at <= '9') { fail("leading zero in number"); return NULL; }
    } else if (*at >= '1' && *at <= '9') {
        while (*at >= '0' && *at <= '9') at++;
    } else {
        fail("invalid number");
        return NULL;
    }
    if (*at == '.') {
        at++;
        if (!(*at >= '0' && *at <= '9')) { fail("expected a digit after the decimal point"); return NULL; }
        while (*at >= '0' && *at <= '9') at++;
    }
    if (*at == 'e' || *at == 'E') {
        at++;
        if (*at == '+' || *at == '-') at++;
        if (!(*at >= '0' && *at <= '9')) { fail("expected a digit in the exponent"); return NULL; }
        while (*at >= '0' && *at <= '9') at++;
    }
    size_t len = (size_t)(at - start);
    char *text = malloc(len + 1);
    if (!text) { fail("out of memory"); return NULL; }
    memcpy(text, start, len);
    text[len] = 0;
    errno = 0;
    char *end;
    double number = strtod(text, &end);
    free(text);
    if (errno == ERANGE || !isfinite(number)) { fail("number is out of range"); return NULL; }
    struct json *j = calloc(1, sizeof *j);
    if (!j) { fail("out of memory"); return NULL; }
    j->type = JSON_NUMBER;
    j->number = number;
    return j;
}

static struct json *value(int depth) {
    space();
    if (depth > 64) { fail("nesting is too deep"); return NULL; }
    if (!*at) { fail("unexpected end of input"); return NULL; }
    if (*at == '{') return list('}', 1, depth);
    if (*at == '[') return list(']', 0, depth);
    struct json *j = calloc(1, sizeof *j);
    if (!j) { fail("out of memory"); return NULL; }
    if (*at == '"') {
        j->type = JSON_STRING;
        j->string = string();
        if (!j->string) { free(j); return NULL; }
    } else if (!strncmp(at, "true", 4)) {
        j->type = JSON_BOOL; j->number = 1; at += 4;
    } else if (!strncmp(at, "false", 5)) {
        j->type = JSON_BOOL; at += 5;
    } else if (!strncmp(at, "null", 4)) {
        j->type = JSON_NULL; at += 4;
    } else if (*at == '-' || (*at >= '0' && *at <= '9')) {
        free(j);
        return number_value();
    } else {
        fail("unexpected character '%c'", *at);
        free(j);
        return NULL;
    }
    return j;
}

struct json *json_parse(const char *text) {
    begin = at = text ? text : "";
    error[0] = 0;
    struct json *j = value(0);
    if (!j) {
        if (!error[0]) snprintf(error, sizeof error, "invalid JSON");
        return NULL;
    }
    space();
    if (*at) { fail("unexpected trailing characters"); json_free(j); return NULL; }
    return j;
}

void json_free(struct json *j) {
    if (!j) return;
    for (int i = 0; i < j->count; i++) { json_free(j->items[i]); free(j->keys[i]); }
    free(j->items); free(j->keys); free(j->string); free(j);
}

struct json *json_get(const struct json *j, const char *key) {
    for (int i = 0; j && j->type == JSON_OBJECT && i < j->count; i++)
        if (!strcmp(j->keys[i], key)) return j->items[i];
    return NULL;
}

double json_number(const struct json *j, const char *key, double fallback) {
    const struct json *v = json_get(j, key);
    double n = v && (v->type == JSON_NUMBER || v->type == JSON_BOOL) ? v->number : fallback;
    return isfinite(n) ? n : fallback;
}

const char *json_string(const struct json *j, const char *key, const char *fallback) {
    const struct json *v = json_get(j, key);
    return v && v->type == JSON_STRING ? v->string : fallback;
}
