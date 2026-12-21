#include "cloud_util.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

bool cloud_sha256_hex_valid(const char *hex) {
    if (hex == NULL || strlen(hex) != CLOUD_SHA256_HEX_LEN) {
        return false;
    }
    for (size_t i = 0; i < CLOUD_SHA256_HEX_LEN; ++i) {
        if (hex_val(hex[i]) < 0) {
            return false;
        }
    }
    return true;
}

bool cloud_hex_to_bytes(const char *hex, uint8_t *out, size_t out_len) {
    if (hex == NULL || out == NULL || strlen(hex) != out_len * 2) {
        return false;
    }
    for (size_t i = 0; i < out_len; ++i) {
        int hi = hex_val(hex[i * 2]);
        int lo = hex_val(hex[i * 2 + 1]);
        if (hi < 0 || lo < 0) {
            return false;
        }
        out[i] = (uint8_t)((hi << 4) | lo);
    }
    return true;
}

void cloud_bytes_to_hex(const uint8_t *in, size_t len, char *out, size_t out_size) {
    static const char digits[] = "0123456789abcdef";
    if (out == NULL || out_size == 0) {
        return;
    }
    if (in == NULL || out_size < len * 2 + 1) {
        out[0] = '\0';
        return;
    }
    for (size_t i = 0; i < len; ++i) {
        out[i * 2] = digits[in[i] >> 4];
        out[i * 2 + 1] = digits[in[i] & 0x0f];
    }
    out[len * 2] = '\0';
}

static int b64url_val(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

bool cloud_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap,
                         size_t *out_len) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (in == NULL || out == NULL) {
        return false;
    }
    if (in_len % 4 == 1) {
        return false;
    }
    for (size_t i = 0; i < in_len; ++i) {
        if (b64url_val(in[i]) < 0) {
            return false;
        }
    }
    size_t need = (in_len / 4) * 3;
    if (in_len % 4 == 2) need += 1;
    if (in_len % 4 == 3) need += 2;
    if (need > out_cap) {
        return false;
    }
    size_t o = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < in_len; ++i) {
        acc = (acc << 6) | (uint32_t)b64url_val(in[i]);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (uint8_t)((acc >> bits) & 0xffu);
        }
    }
    /* Unused trailing bits must be zero for a canonical encoding. */
    if (bits > 0 && (acc & ((1u << bits) - 1u)) != 0u) {
        return false;
    }
    if (out_len != NULL) {
        *out_len = o;
    }
    return true;
}

size_t cloud_b64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap) {
    static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    if (out == NULL || out_cap == 0) {
        return 0;
    }
    size_t need = ((in_len + 2) / 3) * 4;
    if (need + 1 > out_cap) {
        out[0] = '\0';
        return 0;
    }
    size_t o = 0;
    for (size_t i = 0; i < in_len; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16;
        if (i + 1 < in_len) v |= (uint32_t)in[i + 1] << 8;
        if (i + 2 < in_len) v |= (uint32_t)in[i + 2];
        out[o++] = tbl[(v >> 18) & 63];
        out[o++] = tbl[(v >> 12) & 63];
        if (i + 1 < in_len) out[o++] = tbl[(v >> 6) & 63];
        if (i + 2 < in_len) out[o++] = tbl[v & 63];
    }
    out[o] = '\0';
    return o;
}

static bool host_char_ok(char c) {
    if ((unsigned char)c <= 0x20 || c == 0x7f) return false;
    return c != '\\' && c != '"' && c != '<' && c != '>' && c != '`';
}

bool cloud_https_url_valid(const char *url, bool allow_query) {
    if (url == NULL) return false;
    size_t len = strlen(url);
    if (len < 9 || len > CLOUD_URL_MAX) return false;
    if (strncmp(url, "https://", 8) != 0) return false;
    for (size_t i = 0; i < len; ++i) {
        if (!host_char_ok(url[i])) return false;
    }
    const char *p = url + 8;
    const char *host_end = p;
    while (*host_end && *host_end != '/' && *host_end != '?' && *host_end != '#') {
        ++host_end;
    }
    if (host_end == p) return false;
    for (const char *q = p; q < host_end; ++q) {
        if (*q == '@') return false; /* no userinfo */
    }
    /* Validate optional :port on IPv4/domain or [IPv6]:port. */
    const char *colon = NULL;
    if (*p == '[') {
        const char *close = memchr(p, ']', (size_t)(host_end - p));
        if (close == NULL || close == p + 1) return false;
        if (close + 1 < host_end) {
            if (close[1] != ':') return false;
            colon = close + 1;
        }
    } else {
        colon = memchr(p, ':', (size_t)(host_end - p));
        if (colon != NULL && memchr(colon + 1, ':', (size_t)(host_end - colon - 1)) != NULL) {
            return false; /* bare IPv6 must be bracketed */
        }
    }
    if (colon != NULL) {
        if (colon + 1 >= host_end) return false;
        long port = 0;
        for (const char *q = colon + 1; q < host_end; ++q) {
            if (*q < '0' || *q > '9') return false;
            port = port * 10 + (*q - '0');
            if (port > 65535) return false;
        }
        if (port < 1) return false;
    }
    for (const char *q = host_end; *q; ++q) {
        if (*q == '#') return false;
        if (*q == '?' && !allow_query) return false;
    }
    if (host_end > p && *(host_end - 1) == ':') return false;
    return true;
}

bool cloud_normalize_base_url(const char *in, char *out, size_t out_size) {
    if (out == NULL || out_size == 0) return false;
    out[0] = '\0';
    if (in == NULL || !cloud_https_url_valid(in, false)) return false;
    size_t len = strlen(in);
    while (len > 8 && in[len - 1] == '/') {
        --len;
    }
    if (len >= out_size) return false;
    memcpy(out, in, len);
    out[len] = '\0';
    return true;
}

static bool is_ident_char(char c) {
    return isalnum((unsigned char)c) || c == '-';
}

bool cloud_semver_valid(const char *version) {
    if (version == NULL || *version == '\0' || strlen(version) > 63) return false;
    const char *p = version;
    for (int part = 0; part < 3; ++part) {
        const char *start = p;
        while (isdigit((unsigned char)*p)) ++p;
        if (p == start || p - start > 9) return false;
        if (part < 2 && *p != '.') return false;
        if (part < 2) ++p;
    }
    if (*p == '-') {
        ++p;
        if (*p == '\0') return false;
        bool need = true;
        while (*p) {
            if (*p == '.') {
                if (need) return false;
                need = true;
                ++p;
                continue;
            }
            if (!is_ident_char(*p)) return false;
            need = false;
            ++p;
        }
        if (need) return false;
    } else if (*p == '+') {
        ++p;
        if (*p == '\0') return false;
        while (*p) {
            if (!is_ident_char(*p) && *p != '.') return false;
            ++p;
        }
    }
    return *p == '\0';
}

static bool parse_core(const char *s, long out[3], const char **suffix) {
    const char *p = s;
    for (int i = 0; i < 3; ++i) {
        char *end = NULL;
        long v = strtol(p, &end, 10);
        if (end == p || v < 0 || v > 999999999L) return false;
        out[i] = v;
        p = end;
        if (i < 2) {
            if (*p != '.') return false;
            ++p;
        }
    }
    *suffix = p;
    return true;
}

/* Compare dotted prerelease identifiers; no prerelease sorts after any prerelease. */
static int compare_prerelease(const char *a, const char *b) {
    if (*a == '-' && *b != '-') return -1;
    if (*a != '-' && *b == '-') return 1;
    if (*a != '-') return 0;
    ++a;
    ++b;
    while (*a || *b) {
        const char *ae = a;
        while (*ae && *ae != '.') ++ae;
        const char *be = b;
        while (*be && *be != '.') ++be;
        size_t al = (size_t)(ae - a), bl = (size_t)(be - b);
        if (al == 0 && bl == 0) break;
        if (al == 0) return -1;
        if (bl == 0) return 1;
        bool an = true, bn = true;
        for (size_t i = 0; i < al; ++i) if (!isdigit((unsigned char)a[i])) an = false;
        for (size_t i = 0; i < bl; ++i) if (!isdigit((unsigned char)b[i])) bn = false;
        if (an && bn) {
            size_t az = 0, bz = 0;
            while (az + 1 < al && a[az] == '0') ++az;
            while (bz + 1 < bl && b[bz] == '0') ++bz;
            size_t al2 = al - az, bl2 = bl - bz;
            if (al2 != bl2) return al2 < bl2 ? -1 : 1;
            int c = memcmp(a + az, b + bz, al2);
            if (c != 0) return c < 0 ? -1 : 1;
        } else if (an != bn) {
            return an ? -1 : 1;
        } else {
            size_t m = al < bl ? al : bl;
            int c = memcmp(a, b, m);
            if (c != 0) return c < 0 ? -1 : 1;
            if (al != bl) return al < bl ? -1 : 1;
        }
        a = *ae ? ae + 1 : ae;
        b = *be ? be + 1 : be;
    }
    return 0;
}

int cloud_semver_compare(const char *a, const char *b) {
    if (!cloud_semver_valid(a)) return cloud_semver_valid(b) ? -1 : 0;
    if (!cloud_semver_valid(b)) return 1;
    long av[3], bv[3];
    const char *as = NULL, *bs = NULL;
    if (!parse_core(a, av, &as) || !parse_core(b, bv, &bs)) return 0;
    for (int i = 0; i < 3; ++i) {
        if (av[i] < bv[i]) return -1;
        if (av[i] > bv[i]) return 1;
    }
    /* Strip build metadata before prerelease comparison. */
    char abuf[64], bbuf[64];
    size_t al = strlen(a), bl = strlen(b);
    if (al >= sizeof(abuf) || bl >= sizeof(bbuf)) return 0;
    memcpy(abuf, a, al + 1);
    memcpy(bbuf, b, bl + 1);
    char *ap = strchr(abuf, '+');
    char *bp = strchr(bbuf, '+');
    if (ap) *ap = '\0';
    if (bp) *bp = '\0';
    char *ad = strchr(abuf, '-');
    char *bd = strchr(bbuf, '-');
    return compare_prerelease(ad ? ad : "", bd ? bd : "");
}

cloud_ota_decision_t cloud_ota_version_decision(const char *current, const char *offered,
                                                 bool force) {
    if (!cloud_semver_valid(current) || !cloud_semver_valid(offered)) {
        return CLOUD_OTA_REJECT_INVALID;
    }
    int cmp = cloud_semver_compare(offered, current);
    if (cmp < 0) return CLOUD_OTA_REJECT_DOWNGRADE;
    if (cmp == 0 && !force) return CLOUD_OTA_REJECT_SAME;
    return CLOUD_OTA_ALLOW;
}

static bool is_leap(int y) {
    return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
}

/* Howard Hinnant's days_from_civil. */
static int64_t days_from_civil(int y, unsigned m, unsigned d) {
    y -= m <= 2;
    const int era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = (unsigned)(y - era * 400);
    const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return (int64_t)era * 146097 + (int64_t)doe - 719468;
}

static void civil_from_days(int64_t z, int *y, unsigned *m, unsigned *d) {
    z += 719468;
    const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    const unsigned doe = (unsigned)(z - era * 146097);
    const unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int yy = (int)yoe + (int)era * 400;
    const unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const unsigned mp = (5 * doy + 2) / 153;
    *d = doy - (153 * mp + 2) / 5 + 1;
    *m = mp + (mp < 10 ? 3 : -9);
    *y = yy + (*m <= 2);
}

static bool digits(const char *p, int n, int *out) {
    int v = 0;
    for (int i = 0; i < n; ++i) {
        if (!isdigit((unsigned char)p[i])) return false;
        v = v * 10 + (p[i] - '0');
    }
    *out = v;
    return true;
}

bool cloud_iso8601_to_epoch(const char *text, int64_t *epoch_out) {
    if (text == NULL || epoch_out == NULL) return false;
    size_t len = strlen(text);
    if (len < 20 || len > 35) return false;
    int Y, M, D, h, m, s;
    if (!digits(text, 4, &Y) || text[4] != '-' || !digits(text + 5, 2, &M) ||
        text[7] != '-' || !digits(text + 8, 2, &D) || (text[10] != 'T' && text[10] != 't') ||
        !digits(text + 11, 2, &h) || text[13] != ':' || !digits(text + 14, 2, &m) ||
        text[16] != ':' || !digits(text + 17, 2, &s)) {
        return false;
    }
    int mdays[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (Y < 1970 || Y > 9999 || M < 1 || M > 12) return false;
    int md = mdays[M - 1] + ((M == 2 && is_leap(Y)) ? 1 : 0);
    if (D < 1 || D > md || h > 23 || m > 59 || s > 60) return false;
    size_t pos = 19;
    if (pos < len && text[pos] == '.') {
        ++pos;
        size_t start = pos;
        while (pos < len && isdigit((unsigned char)text[pos])) ++pos;
        if (pos == start || pos - start > 9) return false;
    }
    int offset_sec = 0;
    if (pos >= len) {
        return false; /* timezone is mandatory; avoids ambiguous local times */
    }
    if (text[pos] == 'Z' || text[pos] == 'z') {
        if (pos + 1 != len) return false;
    } else if (text[pos] == '+' || text[pos] == '-') {
        int sign = text[pos] == '+' ? 1 : -1;
        int oh, om;
        if (pos + 6 != len || !digits(text + pos + 1, 2, &oh) || text[pos + 3] != ':' ||
            !digits(text + pos + 4, 2, &om) || oh > 23 || om > 59) {
            return false;
        }
        offset_sec = sign * (oh * 3600 + om * 60);
    } else {
        return false;
    }
    int64_t days = days_from_civil(Y, (unsigned)M, (unsigned)D);
    int64_t epoch = days * 86400 + h * 3600 + m * 60 + s - offset_sec;
    *epoch_out = epoch;
    return true;
}

bool cloud_epoch_to_iso8601(int64_t epoch, char *out, size_t out_size) {
    if (out == NULL || out_size < 21) return false;
    int64_t days = epoch / 86400;
    int64_t rem = epoch % 86400;
    if (rem < 0) {
        rem += 86400;
        --days;
    }
    int Y;
    unsigned M, D;
    civil_from_days(days, &Y, &M, &D);
    if (Y < 1970 || Y > 9999) return false;
    int h = (int)(rem / 3600);
    int m = (int)((rem % 3600) / 60);
    int s = (int)(rem % 60);
    int n = snprintf(out, out_size, "%04d-%02u-%02uT%02d:%02d:%02dZ", Y, M, D, h, m, s);
    return n == 20 && (size_t)n < out_size;
}

bool cloud_frame_id_valid(const char *frame_id) {
    if (frame_id == NULL) return false;
    size_t len = strlen(frame_id);
    if (len < 1 || len > 63) return false;
    if (frame_id[0] == '.') return false;
    for (size_t i = 0; i < len; ++i) {
        char c = frame_id[i];
        if (!(isalnum((unsigned char)c) || c == '_' || c == '-' || c == '.')) return false;
    }
    return true;
}

bool cloud_ecdsa_der_to_raw(const uint8_t *der, size_t der_len, uint8_t raw[64]) {
    if (der == NULL || raw == NULL || der_len < 8 || der_len > 72 || der[0] != 0x30) {
        return false;
    }
    size_t seq_len = der[1];
    if (seq_len & 0x80 || seq_len + 2 != der_len) return false;

    memset(raw, 0, 64);
    size_t pos = 2;
    for (int part = 0; part < 2; ++part) {
        if (pos + 2 > der_len || der[pos] != 0x02) return false;
        size_t ilen = der[pos + 1];
        size_t encoded_len = ilen;
        pos += 2;
        if (ilen == 0 || pos + ilen > der_len) return false;
        const uint8_t *v = der + pos;
        if (v[0] & 0x80) return false; /* negative INTEGER */
        if (ilen > 1 && v[0] == 0) {
            if ((v[1] & 0x80) == 0) return false; /* unnecessary leading zero */
            ++v;
            --ilen;
        }
        /* Zero is not a valid ECDSA scalar and, after the padding rules above,
         * would have been reduced to ilen == 0. */
        if (ilen == 0 || ilen > 32) return false;
        memcpy(raw + (size_t)part * 32 + (32 - ilen), v, ilen);
        pos += encoded_len;
    }
    if (pos != der_len) return false;
    /* Reject r == 0 or s == 0. */
    bool r_nonzero = false, s_nonzero = false;
    for (size_t i = 0; i < 32; ++i) r_nonzero = r_nonzero || raw[i] != 0;
    for (size_t i = 32; i < 64; ++i) s_nonzero = s_nonzero || raw[i] != 0;
    return r_nonzero && s_nonzero;
}
