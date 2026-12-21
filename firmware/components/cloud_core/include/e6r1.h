#pragma once

/*
 * E6R1 raw e-paper frame validation (PhotoPainter protocol v1).
 *
 * Pure C, no ESP-IDF dependencies so the exact implementation used by the
 * firmware can be compiled natively and exercised by host tests.
 *
 * Frame: 32-byte little-endian header + 192,000 bytes packed 4bpp payload.
 * Pixel index i = y * 800 + x. Even x is the high nibble, odd x the low
 * nibble. The payload is already in panel orientation (flags.bit0 = 1).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define E6R1_HEADER_SIZE          32u
#define E6R1_WIDTH                800u
#define E6R1_HEIGHT               480u
#define E6R1_BPP                  4u
#define E6R1_COLOR_MODE           1u
#define E6R1_ENCODING_RAW         0u
#define E6R1_FLAG_ROTATED_BAKED   0x0001u
#define E6R1_PAYLOAD_SIZE         (E6R1_WIDTH * E6R1_HEIGHT * E6R1_BPP / 8u) /* 192000 */
#define E6R1_FRAME_SIZE           (E6R1_HEADER_SIZE + E6R1_PAYLOAD_SIZE)       /* 192032 */

typedef enum {
    E6R1_OK = 0,
    E6R1_ERR_NULL,
    E6R1_ERR_TRUNCATED_HEADER,
    E6R1_ERR_LENGTH,
    E6R1_ERR_MAGIC,
    E6R1_ERR_VERSION,
    E6R1_ERR_HEADER_LEN,
    E6R1_ERR_FLAGS,
    E6R1_ERR_WIDTH,
    E6R1_ERR_HEIGHT,
    E6R1_ERR_BPP,
    E6R1_ERR_COLOR_MODE,
    E6R1_ERR_ENCODING,
    E6R1_ERR_RESERVED,
    E6R1_ERR_PAYLOAD_LEN,
    E6R1_ERR_RESERVED2,
    E6R1_ERR_HEADER_CRC,
    E6R1_ERR_PAYLOAD_CRC,
    E6R1_ERR_PALETTE,
} e6r1_error_t;

typedef struct {
    uint16_t flags;
    uint16_t width;
    uint16_t height;
    uint8_t  bpp;
    uint8_t  color_mode;
    uint8_t  encoding;
    uint32_t payload_len;
    uint32_t payload_crc32;
    uint32_t header_crc32;
} e6r1_header_t;

/* CRC-32/ISO-HDLC: reflected poly 0xEDB88320, init 0xFFFFFFFF, xorout 0xFFFFFFFF. */
uint32_t e6r1_crc32(const void *data, size_t len);

/* Validate only the 32-byte header (and its CRC) from a buffer of at least 32 bytes. */
e6r1_error_t e6r1_parse_header(const uint8_t *frame, size_t len, e6r1_header_t *out);

/* Validate the complete frame: exact length, every header field, both CRCs and palette. */
e6r1_error_t e6r1_validate(const uint8_t *frame, size_t len);

/* Stable short error token suitable for logs/acks. */
const char *e6r1_error_name(e6r1_error_t err);

/* Allowed hardware palette nibbles: 0 black, 1 white, 2 yellow, 3 red, 5 blue, 6 green. */
bool e6r1_color_allowed(uint8_t color);

/*
 * Build a frame from a 192,000-byte payload with the v1 header.
 * Returns E6R1_ERR_NULL, E6R1_ERR_LENGTH or E6R1_ERR_PALETTE on failure.
 */
e6r1_error_t e6r1_build_frame(const uint8_t *payload, size_t payload_len, uint16_t flags,
                              uint8_t *frame, size_t frame_len);

#ifdef __cplusplus
}
#endif
