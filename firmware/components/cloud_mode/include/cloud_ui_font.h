#pragma once

/* Generated bitmap fonts and UTF-8 text rendering for cloud-mode overlays.
 * The bitmaps cover printable ASCII plus every non-ASCII character used by
 * the cloud_mode sources. They are generated into cloud_ui_font.cpp by
 * tools/gen_cloud_ui_font.py from Noto Sans SC (SIL OFL 1.1). */

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t codepoint;
    uint16_t advance;       /* Pen advance in pixels. */
    uint8_t width;          /* Ink bitmap width in pixels (0 for space). */
    uint8_t height;         /* Ink bitmap height in pixels. */
    int8_t xoff;            /* Ink left offset from the pen. */
    int8_t yoff;            /* Ink top offset from the line top. */
    uint32_t bitmap_offset; /* Offset into CloudUiFont.bitmap. */
} CloudUiGlyph;

typedef struct {
    const CloudUiGlyph *glyphs; /* Sorted by codepoint. */
    uint16_t count;
    const uint8_t *bitmap; /* 1-bit rows, MSB first. */
    uint16_t line_height;
} CloudUiFont;

extern const CloudUiFont cloud_ui_font_title; /* 32 px, bold. */
extern const CloudUiFont cloud_ui_font_body;  /* 28 px, medium. */
extern const CloudUiFont cloud_ui_font_small; /* 22 px, medium. */

bool cloud_ui_font_has_codepoint(const CloudUiFont *font, uint32_t codepoint);

/* Draw at the six-colour 800x480 E6R1 staging-buffer layout. `y` is the top
 * of the line box, not the baseline. Unknown characters fall back to '?'. */
void cloud_ui_draw_text(uint8_t *buf, int x, int y, const char *text, const CloudUiFont *font,
                        uint8_t color);

/* Width of the widest line in pixels (newlines split lines). */
int cloud_ui_text_width(const CloudUiFont *font, const char *text);

/* Draw wrapped text until the next line would extend below max_bottom (or the
 * buffer edge), returning the next line top. Explicit newlines are honoured;
 * long CJK or URL runs wrap at a codepoint boundary. */
int cloud_ui_draw_wrapped(uint8_t *buf, int x, int y, const char *text, int max_width,
                          int max_bottom, const CloudUiFont *font, uint8_t color);

#ifdef __cplusplus
}
#endif
