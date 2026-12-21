#include "e6r1.h"

#include <string.h>

static uint16_t rd16(const uint8_t *p) {
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t rd32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static void wr16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
}

static void wr32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
    p[2] = (uint8_t)((v >> 16) & 0xff);
    p[3] = (uint8_t)((v >> 24) & 0xff);
}

uint32_t e6r1_crc32(const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    uint32_t crc = 0xFFFFFFFFu;
    if (p == NULL) {
        return 0;
    }
    for (size_t i = 0; i < len; ++i) {
        crc ^= p[i];
        for (int bit = 0; bit < 8; ++bit) {
            uint32_t mask = (uint32_t)-(int32_t)(crc & 1u);
            crc = (crc >> 1) ^ (0xEDB88320u & mask);
        }
    }
    return crc ^ 0xFFFFFFFFu;
}

bool e6r1_color_allowed(uint8_t color) {
    switch (color) {
        case 0: /* black */
        case 1: /* white */
        case 2: /* yellow */
        case 3: /* red */
        case 5: /* blue */
        case 6: /* green */
            return true;
        default:
            return false;
    }
}

static bool palette_ok(const uint8_t *payload) {
    for (size_t i = 0; i < E6R1_PAYLOAD_SIZE; ++i) {
        uint8_t b = payload[i];
        if (!e6r1_color_allowed((uint8_t)(b >> 4)) ||
            !e6r1_color_allowed((uint8_t)(b & 0x0f))) {
            return false;
        }
    }
    return true;
}

e6r1_error_t e6r1_parse_header(const uint8_t *frame, size_t len, e6r1_header_t *out) {
    if (frame == NULL) {
        return E6R1_ERR_NULL;
    }
    if (len < E6R1_HEADER_SIZE) {
        return E6R1_ERR_TRUNCATED_HEADER;
    }
    e6r1_header_t h;
    memset(&h, 0, sizeof(h));
    h.flags = rd16(frame + 6);
    h.width = rd16(frame + 8);
    h.height = rd16(frame + 10);
    h.bpp = frame[12];
    h.color_mode = frame[13];
    h.encoding = frame[14];
    h.payload_len = rd32(frame + 16);
    h.payload_crc32 = rd32(frame + 20);
    h.header_crc32 = rd32(frame + 28);

    e6r1_error_t err = E6R1_OK;
    if (memcmp(frame, "E6R1", 4) != 0) {
        err = E6R1_ERR_MAGIC;
    } else if (frame[4] != 1) {
        err = E6R1_ERR_VERSION;
    } else if (frame[5] != E6R1_HEADER_SIZE) {
        err = E6R1_ERR_HEADER_LEN;
    } else if (h.flags != E6R1_FLAG_ROTATED_BAKED) {
        err = E6R1_ERR_FLAGS;
    } else if (h.width != E6R1_WIDTH) {
        err = E6R1_ERR_WIDTH;
    } else if (h.height != E6R1_HEIGHT) {
        err = E6R1_ERR_HEIGHT;
    } else if (h.bpp != E6R1_BPP) {
        err = E6R1_ERR_BPP;
    } else if (h.color_mode != E6R1_COLOR_MODE) {
        err = E6R1_ERR_COLOR_MODE;
    } else if (h.encoding != E6R1_ENCODING_RAW) {
        err = E6R1_ERR_ENCODING;
    } else if (frame[15] != 0) {
        err = E6R1_ERR_RESERVED;
    } else if (h.payload_len != E6R1_PAYLOAD_SIZE) {
        err = E6R1_ERR_PAYLOAD_LEN;
    } else if (rd32(frame + 24) != 0) {
        err = E6R1_ERR_RESERVED2;
    } else if (e6r1_crc32(frame, 28) != h.header_crc32) {
        err = E6R1_ERR_HEADER_CRC;
    }
    if (out != NULL) {
        *out = h;
    }
    return err;
}

e6r1_error_t e6r1_validate(const uint8_t *frame, size_t len) {
    if (frame == NULL) {
        return E6R1_ERR_NULL;
    }
    if (len != E6R1_FRAME_SIZE) {
        return E6R1_ERR_LENGTH;
    }
    e6r1_header_t h;
    e6r1_error_t err = e6r1_parse_header(frame, len, &h);
    if (err != E6R1_OK) {
        return err;
    }
    const uint8_t *payload = frame + E6R1_HEADER_SIZE;
    if (e6r1_crc32(payload, E6R1_PAYLOAD_SIZE) != h.payload_crc32) {
        return E6R1_ERR_PAYLOAD_CRC;
    }
    if (!palette_ok(payload)) {
        return E6R1_ERR_PALETTE;
    }
    return E6R1_OK;
}

const char *e6r1_error_name(e6r1_error_t err) {
    switch (err) {
        case E6R1_OK: return "OK";
        case E6R1_ERR_NULL: return "E6R1_NULL";
        case E6R1_ERR_TRUNCATED_HEADER: return "E6R1_TRUNCATED_HEADER";
        case E6R1_ERR_LENGTH: return "E6R1_LENGTH";
        case E6R1_ERR_MAGIC: return "E6R1_MAGIC";
        case E6R1_ERR_VERSION: return "E6R1_VERSION";
        case E6R1_ERR_HEADER_LEN: return "E6R1_HEADER_LEN";
        case E6R1_ERR_FLAGS: return "E6R1_FLAGS";
        case E6R1_ERR_WIDTH: return "E6R1_WIDTH";
        case E6R1_ERR_HEIGHT: return "E6R1_HEIGHT";
        case E6R1_ERR_BPP: return "E6R1_BPP";
        case E6R1_ERR_COLOR_MODE: return "E6R1_COLOR_MODE";
        case E6R1_ERR_ENCODING: return "E6R1_ENCODING";
        case E6R1_ERR_RESERVED: return "E6R1_RESERVED";
        case E6R1_ERR_PAYLOAD_LEN: return "E6R1_PAYLOAD_LEN";
        case E6R1_ERR_RESERVED2: return "E6R1_RESERVED2";
        case E6R1_ERR_HEADER_CRC: return "E6R1_HEADER_CRC";
        case E6R1_ERR_PAYLOAD_CRC: return "E6R1_PAYLOAD_CRC";
        case E6R1_ERR_PALETTE: return "E6R1_PALETTE";
        default: return "E6R1_UNKNOWN";
    }
}

e6r1_error_t e6r1_build_frame(const uint8_t *payload, size_t payload_len, uint16_t flags,
                              uint8_t *frame, size_t frame_len) {
    if (payload == NULL || frame == NULL) {
        return E6R1_ERR_NULL;
    }
    if (payload_len != E6R1_PAYLOAD_SIZE || frame_len != E6R1_FRAME_SIZE) {
        return E6R1_ERR_LENGTH;
    }
    if (!palette_ok(payload)) {
        return E6R1_ERR_PALETTE;
    }
    memcpy(frame, "E6R1", 4);
    frame[4] = 1;
    frame[5] = (uint8_t)E6R1_HEADER_SIZE;
    wr16(frame + 6, flags);
    wr16(frame + 8, E6R1_WIDTH);
    wr16(frame + 10, E6R1_HEIGHT);
    frame[12] = E6R1_BPP;
    frame[13] = E6R1_COLOR_MODE;
    frame[14] = E6R1_ENCODING_RAW;
    frame[15] = 0;
    wr32(frame + 16, (uint32_t)E6R1_PAYLOAD_SIZE);
    wr32(frame + 20, e6r1_crc32(payload, E6R1_PAYLOAD_SIZE));
    wr32(frame + 24, 0);
    wr32(frame + 28, e6r1_crc32(frame, 28));
    memcpy(frame + E6R1_HEADER_SIZE, payload, E6R1_PAYLOAD_SIZE);
    return E6R1_OK;
}
