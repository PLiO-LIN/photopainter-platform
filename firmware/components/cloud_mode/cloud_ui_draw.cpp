#include "cloud_ui_font.h"

#include <cstring>

namespace {
constexpr int kWidth = 800;
constexpr int kHeight = 480;

inline void put_pixel(uint8_t *buf, int x, int y, uint8_t color) {
    if (x < 0 || x >= kWidth || y < 0 || y >= kHeight) return;
    size_t idx = (size_t)y * (kWidth / 2) + (size_t)(x / 2);
    if (x & 1) {
        buf[idx] = (uint8_t)((buf[idx] & 0xF0) | (color & 0x0F));
    } else {
        buf[idx] = (uint8_t)((color << 4) | (buf[idx] & 0x0F));
    }
}

/* Decode one UTF-8 scalar. Invalid bytes consume one byte and yield U+FFFD. */
uint32_t next_codepoint(const char **pp) {
    const unsigned char *s = reinterpret_cast<const unsigned char *>(*pp);
    unsigned char c = s[0];
    if (c == 0) return 0;
    if (c < 0x80) {
        *pp += 1;
        return c;
    }
    int n = 0;
    uint32_t cp = 0;
    if ((c & 0xE0) == 0xC0) {
        n = 2;
        cp = c & 0x1F;
    } else if ((c & 0xF0) == 0xE0) {
        n = 3;
        cp = c & 0x0F;
    } else if ((c & 0xF8) == 0xF0) {
        n = 4;
        cp = c & 0x07;
    } else {
        *pp += 1;
        return 0xFFFD;
    }
    for (int i = 1; i < n; ++i) {
        if ((s[i] & 0xC0) != 0x80) {
            *pp += 1;
            return 0xFFFD;
        }
        cp = (cp << 6) | (s[i] & 0x3F);
    }
    *pp += n;
    if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return 0xFFFD;
    return cp;
}

const CloudUiGlyph *find_glyph(const CloudUiFont *font, uint32_t cp) {
    if (font == nullptr || font->glyphs == nullptr) return nullptr;
    uint32_t lo = 0;
    uint32_t hi = font->count;
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2;
        if (font->glyphs[mid].codepoint < cp) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo < font->count && font->glyphs[lo].codepoint == cp) return &font->glyphs[lo];
    return nullptr;
}

const CloudUiGlyph *glyph_or_fallback(const CloudUiFont *font, uint32_t cp) {
    const CloudUiGlyph *g = find_glyph(font, cp);
    if (g == nullptr) g = find_glyph(font, (uint32_t)'?');
    return g;
}

void draw_range(uint8_t *buf, int x, int y, const char *begin, const char *end,
                const CloudUiFont *font, uint8_t color) {
    int pen_x = x;
    const char *p = begin;
    while (p < end && *p) {
        uint32_t cp = next_codepoint(&p);
        const CloudUiGlyph *g = glyph_or_fallback(font, cp);
        if (g == nullptr) continue;
        if (g->width > 0 && g->height > 0) {
            size_t row_bytes = ((size_t)g->width + 7) / 8;
            for (int row = 0; row < g->height; ++row) {
                const uint8_t *bits = font->bitmap + g->bitmap_offset + (size_t)row * row_bytes;
                for (int col = 0; col < g->width; ++col) {
                    if (bits[col >> 3] & (uint8_t)(0x80u >> (col & 7))) {
                        put_pixel(buf, pen_x + g->xoff + col, y + g->yoff + row, color);
                    }
                }
            }
        }
        pen_x += g->advance;
    }
}

int codepoint_advance(const CloudUiFont *font, uint32_t cp) {
    const CloudUiGlyph *g = glyph_or_fallback(font, cp);
    return g != nullptr ? g->advance : 0;
}
} // namespace

bool cloud_ui_font_has_codepoint(const CloudUiFont *font, uint32_t codepoint) {
    return find_glyph(font, codepoint) != nullptr;
}

void cloud_ui_draw_text(uint8_t *buf, int x, int y, const char *text, const CloudUiFont *font,
                        uint8_t color) {
    if (buf == nullptr || text == nullptr || font == nullptr) return;
    draw_range(buf, x, y, text, text + std::strlen(text), font, color);
}

int cloud_ui_text_width(const CloudUiFont *font, const char *text) {
    if (font == nullptr || text == nullptr) return 0;
    int widest = 0;
    int current = 0;
    const char *p = text;
    while (*p) {
        uint32_t cp = next_codepoint(&p);
        if (cp == '\n') {
            if (current > widest) widest = current;
            current = 0;
        } else {
            current += codepoint_advance(font, cp);
        }
    }
    return current > widest ? current : widest;
}

int cloud_ui_draw_wrapped(uint8_t *buf, int x, int y, const char *text, int max_width,
                          int max_bottom, const CloudUiFont *font, uint8_t color) {
    if (buf == nullptr || text == nullptr || font == nullptr || max_width <= 0) return y;
    const char *p = text;
    while (*p) {
        if ((int)y + (int)font->line_height > max_bottom) break;
        if (*p == '\n') {
            ++p;
            y += font->line_height;
            continue;
        }
        const char *line_start = p;
        const char *line_end = p;
        int line_w = 0;
        while (*p) {
            if (*p == '\n') {
                ++p;
                break;
            }
            const char *next = p;
            uint32_t cp = next_codepoint(&next);
            int adv = codepoint_advance(font, cp);
            if (line_end != line_start && line_w + adv > max_width) break;
            line_w += adv;
            line_end = next;
            p = next;
        }
        while (line_end > line_start && line_end[-1] == ' ') --line_end;
        if (line_end > line_start) draw_range(buf, x, y, line_start, line_end, font, color);
        y += font->line_height;
    }
    return y;
}
