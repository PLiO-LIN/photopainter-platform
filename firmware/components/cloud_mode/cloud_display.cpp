#include "cloud_display.h"

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <dirent.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#include "e6r1.h"
#include "cloud_crypto.h"
#include "cloud_http.h"
#include "display_bsp.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "qrcodegen.h"
#include "sdcard_bsp.h"
#include "time.h"

extern ePaperPort ePaperDisplay;
extern SemaphoreHandle_t epaper_gui_semapHandle;
extern CustomSDPort *SDPort;

namespace {
const char *TAG = "cloud_display";
constexpr int kWidth = 800;
constexpr int kHeight = 480;
constexpr size_t kFrameBytes = E6R1_FRAME_SIZE;
constexpr int kLineHeight = 32;
constexpr int kMaxBodyLines = 11;
const char *kCacheDir = "/sdcard/photo_cloud/cache";
const char *kIndexName = "/sdcard/photo_cloud/cache/index.txt";
const char *kIndexTmp = "/sdcard/photo_cloud/cache/index.tmp";
const char *kCachePrefix = "/sdcard/photo_cloud/cache/";

uint8_t *g_frame = nullptr;
bool g_ready = false;
bool g_last_present_ok = false;
uint32_t g_cache_limit = 20;

struct DisplayLock {
    bool held = false;
    DisplayLock() {
        if (epaper_gui_semapHandle != nullptr) {
            held = xSemaphoreTake(epaper_gui_semapHandle, pdMS_TO_TICKS(5000)) == pdTRUE;
        }
    }
    ~DisplayLock() {
        if (held) xSemaphoreGive(epaper_gui_semapHandle);
    }
    DisplayLock(const DisplayLock &) = delete;
    DisplayLock &operator=(const DisplayLock &) = delete;
};

inline void put_pixel(uint8_t *buf, int x, int y, uint8_t color) {
    if (x < 0 || x >= kWidth || y < 0 || y >= kHeight) return;
    size_t idx = (size_t)y * (kWidth / 2) + (size_t)(x / 2);
    if (x & 1) {
        buf[idx] = (uint8_t)((buf[idx] & 0xF0) | (color & 0x0F));
    } else {
        buf[idx] = (uint8_t)((color << 4) | (buf[idx] & 0x0F));
    }
}

void clear_white(uint8_t *buf) { memset(buf, 0x11, E6R1_PAYLOAD_SIZE); }

void draw_line(uint8_t *buf, int x, int y, const char *text, uint8_t color = ColorBlack) {
    if (text == nullptr || *text == '\0' || y < 0 || y > kHeight - 24) return;
    char ascii[160];
    size_t n = 0;
    for (const unsigned char *p = (const unsigned char *)text; *p && n + 1 < sizeof(ascii); ++p) {
        unsigned char c = *p;
        if (c == '\n' || c == '\r' || c == '\t') c = ' ';
        ascii[n++] = (c >= 32 && c < 127) ? (char)c : '?';
    }
    ascii[n] = '\0';
    /* Background 0xFFFF is the BSP's "foreground only" optimisation. */
    ePaperDisplay.EPD_DrawStringEN((uint16_t)x, (uint16_t)y, ascii, &Font24, color, 0xFFFF);
}

/* Wrap text to max_chars, calling draw_line; returns next y. */
int draw_wrapped(uint8_t *buf, int x, int y, const char *text, int max_chars, int max_y,
                 uint8_t color = ColorBlack) {
    if (text == nullptr) return y;
    char line[160];
    size_t pos = 0;
    while (*text && y <= max_y) {
        if (*text == '\n') {
            line[pos] = '\0';
            if (pos) draw_line(buf, x, y, line, color);
            pos = 0;
            ++text;
            y += kLineHeight;
            continue;
        }
        if (pos == 0 && *text == ' ') {
            ++text;
            continue;
        }
        line[pos++] = *text++;
        if ((int)pos >= max_chars) {
            line[pos] = '\0';
            draw_line(buf, x, y, line, color);
            pos = 0;
            y += kLineHeight;
        }
    }
    if (pos > 0 && y <= max_y) {
        line[pos] = '\0';
        draw_line(buf, x, y, line, color);
        y += kLineHeight;
    }
    return y;
}

void draw_divider(uint8_t *buf, int y) {
    for (int x = 36; x < kWidth - 36; ++x) put_pixel(buf, x, y, ColorBlack);
}

bool present_buffer_locked(uint8_t *buf, uint32_t *refresh_ms) {
    int64_t t0 = esp_timer_get_time();
    bool ok = ePaperDisplay.EPD_CloudDisplayRaw(buf, E6R1_PAYLOAD_SIZE, 60000);
    g_last_present_ok = ok;
    if (refresh_ms) *refresh_ms = (uint32_t)((esp_timer_get_time() - t0 + 500) / 1000);
    return ok;
}

const uint8_t kDigits[10][7] = {
    {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E}, {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E},
    {0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F}, {0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E},
    {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02}, {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E},
    {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E}, {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08},
    {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E}, {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C},
};

void draw_pair_code(uint8_t *buf, int x, int y, const char *code, int scale) {
    int cx = x;
    for (const char *p = code; *p; ++p) {
        if (*p < '0' || *p > '9') {
            cx += 5 * scale;
            continue;
        }
        const uint8_t *rows = kDigits[*p - '0'];
        for (int r = 0; r < 7; ++r) {
            for (int c = 0; c < 5; ++c) {
                if (rows[r] & (1u << (4 - c))) {
                    for (int dy = 0; dy < scale; ++dy)
                        for (int dx = 0; dx < scale; ++dx)
                            put_pixel(buf, cx + c * scale + dx, y + r * scale + dy, ColorBlack);
                }
            }
        }
        cx += 6 * scale + 4;
    }
}

bool draw_qr(uint8_t *buf, int x, int y, int max_px, const char *text) {
    if (text == nullptr || !*text) return false;
    uint8_t temp[qrcodegen_BUFFER_LEN_FOR_VERSION(15)];
    uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(15)];
    bool ok = qrcodegen_encodeText(text, temp, qr, qrcodegen_Ecc_LOW, 1, 15,
                                   qrcodegen_Mask_AUTO, true);
    if (!ok) return false;
    int size = qrcodegen_getSize(qr);
    int total = size + 8;
    int scale = max_px / total;
    if (scale < 2) return false;
    if (scale > 7) scale = 7;
    int drawn = total * scale;
    int ox = x + (max_px - drawn) / 2;
    int oy = y + (max_px - drawn) / 2;
    for (int yy = -4; yy < size + 4; ++yy) {
        for (int xx = -4; xx < size + 4; ++xx) {
            bool black = false;
            if (xx >= 0 && yy >= 0 && xx < size && yy < size) {
                black = qrcodegen_getModule(qr, xx, yy);
            }
            for (int dy = 0; dy < scale; ++dy)
                for (int dx = 0; dx < scale; ++dx)
                    put_pixel(buf, ox + (xx + 4) * scale + dx, oy + (yy + 4) * scale + dy,
                              black ? ColorBlack : ColorWhite);
        }
    }
    return true;
}

bool sha_matches_stage(const char *expected_hex) {
    if (g_frame == nullptr || !cloud_sha256_hex_valid(expected_hex)) return false;
    uint8_t digest[CLOUD_SHA256_LEN];
    cloud_sha256_ctx_t ctx;
    cloud_sha256_start(&ctx);
    if (!cloud_sha256_update(&ctx, g_frame, kFrameBytes) ||
        !cloud_sha256_finish(&ctx, digest)) {
        cloud_sha256_abort(&ctx);
        return false;
    }
    char got[CLOUD_SHA256_HEX_LEN + 1];
    cloud_bytes_to_hex(digest, sizeof(digest), got, sizeof(got));
    unsigned diff = 0;
    for (int i = 0; i < CLOUD_SHA256_HEX_LEN; ++i) {
        char e = expected_hex[i];
        if (e >= 'A' && e <= 'F') e = (char)(e - 'A' + 'a');
        diff |= (unsigned)(got[i] ^ e);
    }
    return diff == 0;
}

bool cache_sd_ready() {
    struct stat st {};
    if (SDPort == nullptr || SDPort->SDPort_GetSdcardInitOK() == 0) return false;
    return stat("/sdcard", &st) == 0;
}

bool ensure_cache_dir() {
    if (!cache_sd_ready()) return false;
    if (mkdir("/sdcard/photo_cloud", 0777) != 0 && errno != EEXIST) return false;
    if (mkdir(kCacheDir, 0777) != 0 && errno != EEXIST) return false;
    struct stat st {};
    return stat(kCacheDir, &st) == 0 && S_ISDIR(st.st_mode);
}

void frame_path(char *out, size_t cap, const char *frame_id) {
    snprintf(out, cap, "%s%s.e6r1", kCachePrefix, frame_id);
}

struct CacheEntry {
    char frame_id[CLOUD_ID_MAX];
    char sha256[CLOUD_SHA_HEX_MAX];
    char asset_id[CLOUD_ID_MAX];
};

int cache_index_read(CacheEntry *entries, int max_entries) {
    FILE *f = fopen(kIndexName, "rb");
    if (f == nullptr) return 0;
    int count = 0;
    char line[320];
    while (fgets(line, sizeof(line), f) != nullptr && count < max_entries) {
        size_t len = strlen(line);
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
        char *t1 = strchr(line, '\t');
        if (t1 == nullptr) continue;
        *t1++ = '\0';
        char *t2 = strchr(t1, '\t');
        if (t2 != nullptr) *t2++ = '\0';
        if (t2 == nullptr || !cloud_frame_id_valid(line) || !cloud_sha256_hex_valid(t1)) continue;
        CacheEntry &e = entries[count];
        memset(&e, 0, sizeof(e));
        /* Both fields were length-validated by cloud_frame_id_valid/cloud_sha256_hex_valid above. */
        memcpy(e.frame_id, line, strlen(line) + 1);
        memcpy(e.sha256, t1, strlen(t1) + 1);
        size_t n = 0;
        for (const unsigned char *p = (const unsigned char *)t2; *p && n + 1 < sizeof(e.asset_id); ++p) {
            if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') ||
                *p == '_' || *p == '-' || *p == '.' || *p == ':') {
                e.asset_id[n++] = (char)*p;
            }
        }
        e.asset_id[n] = '\0';
        ++count;
    }
    fclose(f);
    return count;
}

/* FatFs returns FR_EXIST when rename() targets an existing file (unlike POSIX).
 * Cache updates replace index.tmp -> index.txt and <frame>.e6r1 on every store,
 * so remove the destination first. A power cut here only loses a cache entry;
 * the authoritative displayed image state lives in NVS. */
bool replace_file(const char *tmp, const char *dest) {
    remove(dest);
    if (rename(tmp, dest) == 0) return true;
    remove(tmp);
    return false;
}

bool cache_index_write(const CacheEntry *entries, int count) {
    FILE *f = fopen(kIndexTmp, "wb");
    if (f == nullptr) return false;
    bool ok = true;
    for (int i = 0; i < count; ++i) {
        if (fprintf(f, "%s\t%s\t%s\n", entries[i].frame_id, entries[i].sha256, entries[i].asset_id) < 0) {
            ok = false;
            break;
        }
    }
    if (fflush(f) != 0) ok = false;
    fclose(f);
    if (!ok) {
        remove(kIndexTmp);
        return false;
    }
    return replace_file(kIndexTmp, kIndexName);
}

bool stage_from_file(const char *frame_id, const char *sha256, char *error_code, size_t error_size) {
    if (g_frame == nullptr || !cloud_frame_id_valid(frame_id)) {
        snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    char path[220];
    frame_path(path, sizeof(path), frame_id);
    FILE *f = fopen(path, "rb");
    if (f == nullptr) {
        snprintf(error_code, error_size, "FRAME_NOT_CACHED");
        return false;
    }
    size_t got = fread(g_frame, 1, kFrameBytes, f);
    int extra = fgetc(f);
    fclose(f);
    if (got != kFrameBytes || extra != EOF) {
        snprintf(error_code, error_size, "FRAME_SIZE");
        return false;
    }
    if (sha256 && sha256[0] && !sha_matches_stage(sha256)) {
        snprintf(error_code, error_size, "FRAME_SHA256");
        return false;
    }
    e6r1_error_t err = e6r1_validate(g_frame, kFrameBytes);
    if (err != E6R1_OK) {
        snprintf(error_code, error_size, "%s", e6r1_error_name(err));
        return false;
    }
    return true;
}

bool apply_stage(uint32_t *refresh_ms, char *error_code, size_t error_size) {
    DisplayLock lock;
    if (!g_ready || !lock.held) {
        snprintf(error_code, error_size, "DISPLAY_BUSY");
        return false;
    }
    if (!present_buffer_locked(g_frame + E6R1_HEADER_SIZE, refresh_ms)) {
        snprintf(error_code, error_size, "DISPLAY_TIMEOUT");
        return false;
    }
    return true;
}

struct DownloadCtx {
    size_t offset;
};

/* Prefetch must never disturb the staging buffer that holds the currently
 * displayed frame (overlay restore and trial self-check rely on it). Swap in a
 * temporary PSRAM frame for the download, then restore the original pointer. */
struct StageSwap {
    uint8_t *saved = nullptr;
    uint8_t *temp = nullptr;
    bool install() {
        saved = g_frame;
        temp = static_cast<uint8_t *>(heap_caps_malloc(kFrameBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (temp == nullptr) return false;
        g_frame = temp;
        return true;
    }
    ~StageSwap() {
        if (temp != nullptr) {
            g_frame = saved;
            heap_caps_free(temp);
        }
    }
};

esp_err_t download_sink(const uint8_t *data, size_t len, void *ctx) {
    auto *c = static_cast<DownloadCtx *>(ctx);
    if (g_frame == nullptr || len > kFrameBytes - c->offset) return ESP_ERR_INVALID_SIZE;
    memcpy(g_frame + c->offset, data, len);
    c->offset += len;
    return ESP_OK;
}

} // namespace

bool cloud_display_init(void) {
    if (g_ready) return true;
    if (epaper_gui_semapHandle == nullptr) {
        ESP_LOGE(TAG, "display mutex missing");
        return false;
    }
    g_frame = static_cast<uint8_t *>(
        heap_caps_malloc(kFrameBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (g_frame == nullptr) {
        ESP_LOGE(TAG, "frame staging allocation failed");
        return false;
    }
    DisplayLock lock;
    if (!lock.held) return false;
    ePaperDisplay.Set_Rotation(0);
    ePaperDisplay.Set_Mirror(0, 0);
    ePaperDisplay.EPD_Init();
    g_ready = true;
    return true;
}

bool cloud_display_is_ready(void) { return g_ready; }
bool cloud_display_last_ok(void) { return g_last_present_ok; }
bool cloud_display_sd_ready(void) { return cache_sd_ready(); }

bool cloud_display_test_pattern(void) {
    if (!g_ready) return false;
    DisplayLock lock;
    if (!lock.held) return false;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return false;
    clear_white(buf);
    draw_line(buf, 40, 24, "Display test pattern");
    draw_line(buf, 40, 58, "E6R1 800 x 480 - black white yellow red blue green");
    const uint8_t colors[6] = {ColorBlack, ColorWhite, ColorYellow, ColorRed, ColorBlue, ColorGreen};
    for (int band = 0; band < 6; ++band) {
        int x0 = band * kWidth / 6;
        int x1 = (band + 1) * kWidth / 6;
        for (int y = 110; y < 430; ++y) {
            for (int x = x0; x < x1; ++x) put_pixel(buf, x, y, colors[band]);
        }
    }
    return present_buffer_locked(buf, nullptr);
}

void cloud_display_message(const char *title, const char *const *lines, int line_count,
                           const char *footer) {
    if (!g_ready) return;
    DisplayLock lock;
    if (!lock.held) return;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return;
    clear_white(buf);
    draw_line(buf, 40, 24, title);
    draw_divider(buf, 68);
    int y = 92;
    for (int i = 0; i < line_count && i < kMaxBodyLines; ++i) {
        y = draw_wrapped(buf, 40, y, lines[i], 42, 424);
    }
    if (footer != nullptr && *footer) {
        draw_divider(buf, 432);
        draw_wrapped(buf, 40, 440, footer, 42, 456);
    }
    present_buffer_locked(buf, nullptr);
}

void cloud_display_status(const char *title, const char *l1, const char *l2, const char *l3,
                          const char *l4, const char *l5, const char *footer) {
    const char *lines[5] = {l1, l2, l3, l4, l5};
    cloud_display_message(title, lines, 5, footer);
}

void cloud_display_pairing(const cloud_enrollment_t *enrollment, const char *device_uid) {
    (void)device_uid;
    if (!g_ready || enrollment == nullptr) return;
    DisplayLock lock;
    if (!lock.held) return;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return;
    clear_white(buf);
    draw_line(buf, 40, 24, "PhotoPainter Cloud");
    draw_line(buf, 40, 54, "Pair this picture frame");
    draw_divider(buf, 90);
    bool qr_ok = draw_qr(buf, 40, 108, 328, enrollment->claim_url);
    if (!qr_ok) {
        draw_line(buf, 56, 130, "QR unavailable - use URL");
        draw_line(buf, 56, 170, "on the right.");
    }
    draw_line(buf, 392, 110, "Scan QR or open URL:");
    draw_line(buf, 392, 160, "PAIRING CODE");
    draw_pair_code(buf, 394, 198, enrollment->pairing_code, 9);
    int y = 286;
    /* Show the full claim URL in readable chunks; QR carries it as well. */
    const char *url = enrollment->claim_url;
    char chunk[25];
    while (*url && y <= 424) {
        size_t n = strlen(url);
        size_t take = n > 22 ? 22 : n;
        memcpy(chunk, url, take);
        chunk[take] = '\0';
        draw_line(buf, 392, y, chunk);
        url += take;
        y += 26;
    }
    if (enrollment->expires_at[0]) {
        draw_line(buf, 40, 450, "Code expires soon. Keep this screen on.");
    }
    present_buffer_locked(buf, nullptr);
}

void cloud_display_provisioning(const char *ssid, const char *password) {
    char l0[96], l1[96];
    snprintf(l0, sizeof(l0), "Wi-Fi network: %s", ssid ? ssid : "?");
    snprintf(l1, sizeof(l1), "Password: %s", password ? password : "?");
    const char *lines[7] = {
        "Temporary local hotspot. Keep nearby.",
        l0,
        l1,
        "1. Join it from your phone or computer.",
        "2. Open http://192.168.4.1 in a browser.",
        "3. Enter Wi-Fi, Cloud server URL and code.",
        "4. Save; the device reboots and keeps its token.",
    };
    cloud_display_message("Wi-Fi Setup", lines, 7, "Hold KEY 3 s to cancel and reboot.");
}

void cloud_display_confirm_provisioning(void) {
    const char *lines[7] = {
        "Long-press KEY again (within 20 s) to confirm.",
        "Short-press BOOT to cancel.",
        "If confirmed, a temporary Wi-Fi hotspot with a",
        "random password appears on this screen, along",
        "with http://192.168.4.1 for entering new Wi-Fi",
        "and Cloud server settings. Your device token is kept.",
        "The hotspot stops after setup or timeout.",
    };
    cloud_display_message("Start Wi-Fi setup?", lines, 7, "Screen safety confirmation required.");
}

void cloud_display_battery(const cloud_power_t *power, const char *footer) {
    char l1[80], l2[80], l3[80], l4[80], l5[80];
    if (power == nullptr || !power->valid) {
        snprintf(l1, sizeof(l1), "Power sensor unavailable.");
        snprintf(l2, sizeof(l2), "No battery reading reported.");
        snprintf(l3, sizeof(l3), "%s", power && power->error_code[0] ? power->error_code : "POWER_READ_FAILED");
        const char *lines[4] = {l1, l2, l3, "Check power and try again later."};
        cloud_display_message("Battery", lines, 4, footer ? footer : "BOOT double-click: battery");
        return;
    }
    if (power->battery_percent >= 0) {
        snprintf(l1, sizeof(l1), "Charge: %d%%", power->battery_percent);
    } else {
        snprintf(l1, sizeof(l1), "Charge: unavailable");
    }
    if (power->battery_mv > 0) {
        snprintf(l2, sizeof(l2), "Battery voltage: %d mV", power->battery_mv);
    } else {
        snprintf(l2, sizeof(l2), "Battery voltage: unavailable");
    }
    snprintf(l3, sizeof(l3), "Power source: %s", power->usb_present ? "USB" : "Battery");
    snprintf(l4, sizeof(l4), "Charging: %s", power->charging ? "yes" : "no");
    snprintf(l5, sizeof(l5), "Battery present: %s", power->battery_present ? "yes" : "no");
    const char *lines[5] = {l1, l2, l3, l4, l5};
    cloud_display_message("Battery", lines, 5, footer ? footer : "BOOT double-click: battery");
}

bool cloud_display_download_show(const cloud_frame_t *frame, uint32_t *refresh_ms,
                                 char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (refresh_ms) *refresh_ms = 0;
    if (!g_ready || frame == nullptr || !cloud_frame_id_valid(frame->frame_id) ||
        !cloud_sha256_hex_valid(frame->sha256) || frame->byte_size != kFrameBytes ||
        !cloud_https_url_valid(frame->url, true)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    DownloadCtx ctx{0};
    size_t received = 0;
    int status = 0;
    esp_err_t rc = cloud_http_download(frame->url, kFrameBytes, download_sink, &ctx, &received,
                                       &status, 20000);
    if (rc != ESP_OK || status != 200 || received != kFrameBytes || ctx.offset != kFrameBytes) {
        if (error_code && error_size) {
            snprintf(error_code, error_size, "%s",
                     status != 200 && status != 0 ? "FRAME_HTTP" : "FRAME_DOWNLOAD");
        }
        return false;
    }
    if (!sha_matches_stage(frame->sha256)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_SHA256");
        return false;
    }
    e6r1_error_t err = e6r1_validate(g_frame, kFrameBytes);
    if (err != E6R1_OK) {
        if (error_code && error_size) snprintf(error_code, error_size, "%s", e6r1_error_name(err));
        return false;
    }
    if (!apply_stage(refresh_ms, error_code, error_size)) return false;
    /* Cache is best effort; failure to mount SD never invalidates a shown frame. */
    if (g_cache_limit > 0) {
        cloud_cache_store_current(frame->frame_id, frame->asset_id, frame->sha256, g_cache_limit);
    }
    return true;
}

bool cloud_display_cached_show(const char *frame_id, const char *sha256, uint32_t *refresh_ms,
                               char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (!g_ready) {
        if (error_code && error_size) snprintf(error_code, error_size, "DISPLAY_NOT_READY");
        return false;
    }
    if (!stage_from_file(frame_id, sha256, error_code, error_size)) return false;
    return apply_stage(refresh_ms, error_code, error_size);
}

bool cloud_display_reapply_stage(const char *frame_id, const char *sha256, uint32_t *refresh_ms,
                                 char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (!g_ready || frame_id == nullptr || !cloud_frame_id_valid(frame_id) ||
        !sha_matches_stage(sha256)) {
        if (error_code && error_size) snprintf(error_code, error_size, "STAGE_MISMATCH");
        return false;
    }
    e6r1_error_t err = e6r1_validate(g_frame, kFrameBytes);
    if (err != E6R1_OK) {
        if (error_code && error_size) snprintf(error_code, error_size, "%s", e6r1_error_name(err));
        return false;
    }
    return apply_stage(refresh_ms, error_code, error_size);
}

bool cloud_display_prefetch(const cloud_frame_t *frame, uint32_t max_count, char *error_code,
                            size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (max_count < 1) max_count = 1;
    if (max_count > 20) max_count = 20;
    if (!g_ready || frame == nullptr || !cloud_frame_id_valid(frame->frame_id) ||
        !cloud_sha256_hex_valid(frame->sha256) || frame->byte_size != kFrameBytes ||
        !cloud_https_url_valid(frame->url, true)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    if (!ensure_cache_dir()) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SD_UNAVAILABLE");
        return false;
    }
    CacheEntry existing[32];
    int count = cache_index_read(existing, 32);
    for (int i = 0; i < count; ++i) {
        if (strcmp(existing[i].frame_id, frame->frame_id) == 0 &&
            strcmp(existing[i].sha256, frame->sha256) == 0) {
            return true; /* already cached and verified previously */
        }
    }
    StageSwap stage_swap;
    if (!stage_swap.install()) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    DownloadCtx ctx{0};
    size_t received = 0;
    int status = 0;
    esp_err_t rc = cloud_http_download(frame->url, kFrameBytes, download_sink, &ctx, &received,
                                       &status, 20000);
    if (rc != ESP_OK || status != 200 || received != kFrameBytes || ctx.offset != kFrameBytes) {
        if (error_code && error_size) {
            snprintf(error_code, error_size, "%s",
                     status != 200 && status != 0 ? "FRAME_HTTP" : "FRAME_DOWNLOAD");
        }
        return false;
    }
    if (!sha_matches_stage(frame->sha256)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_SHA256");
        return false;
    }
    e6r1_error_t err = e6r1_validate(g_frame, kFrameBytes);
    if (err != E6R1_OK) {
        if (error_code && error_size) snprintf(error_code, error_size, "%s", e6r1_error_name(err));
        return false;
    }
    if (!cloud_cache_store_current(frame->frame_id, frame->asset_id, frame->sha256, max_count)) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_WRITE_FAILED");
        return false;
    }
    return true;
}

bool cloud_display_cycle_cache(int direction, cloud_display_state_t *state, uint32_t *refresh_ms,
                               char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    CacheEntry entries[32];
    int count = cache_index_read(entries, 32);
    if (count <= 0 || state == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_EMPTY");
        return false;
    }
    int current = -1;
    for (int i = 0; i < count; ++i) {
        if (strcmp(entries[i].frame_id, state->frame_id) == 0) {
            current = i;
            break;
        }
    }
    int idx;
    if (current >= 0) {
        idx = (current + (direction >= 0 ? 1 : -1) + count) % count;
        if (idx == current) {
            if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SINGLE");
            return false;
        }
    } else {
        idx = direction >= 0 ? 0 : count - 1;
    }
    if (!stage_from_file(entries[idx].frame_id, entries[idx].sha256, error_code, error_size)) {
        return false;
    }
    if (!apply_stage(refresh_ms, error_code, error_size)) return false;
    snprintf(state->frame_id, sizeof(state->frame_id), "%s", entries[idx].frame_id);
    snprintf(state->asset_id, sizeof(state->asset_id), "%s", entries[idx].asset_id);
    snprintf(state->plan_id, sizeof(state->plan_id), "%s", "");
    snprintf(state->sha256, sizeof(state->sha256), "%s", entries[idx].sha256);
    state->last_refresh_epoch = (int64_t)time(nullptr);
    state->refresh_ms = refresh_ms ? *refresh_ms : 0;
    cloud_epoch_to_iso8601(state->last_refresh_epoch, state->last_refresh_at,
                           sizeof(state->last_refresh_at));
    cloud_display_state_save(state);
    return true;
}

bool cloud_cache_store_current(const char *frame_id, const char *asset_id, const char *sha256,
                               uint32_t max_count) {
    if (g_frame == nullptr || !cloud_frame_id_valid(frame_id) || !cloud_sha256_hex_valid(sha256)) {
        return false;
    }
    if (max_count < 1) max_count = 1;
    if (max_count > 20) max_count = 20;
    if (!ensure_cache_dir()) return false;
    char path[220], tmp[230];
    frame_path(path, sizeof(path), frame_id);
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "wb");
    if (f == nullptr) return false;
    size_t written = fwrite(g_frame, 1, kFrameBytes, f);
    bool ok = written == kFrameBytes && fflush(f) == 0;
    if (fclose(f) != 0) ok = false;
    if (!ok) {
        remove(tmp);
        return false;
    }
    if (!replace_file(tmp, path)) return false;

    CacheEntry entries[32];
    int count = cache_index_read(entries, 32);
    CacheEntry fresh{};
    snprintf(fresh.frame_id, sizeof(fresh.frame_id), "%s", frame_id);
    snprintf(fresh.sha256, sizeof(fresh.sha256), "%s", sha256);
    size_t n = 0;
    if (asset_id != nullptr) {
        for (const unsigned char *p = (const unsigned char *)asset_id;
             *p && n + 1 < sizeof(fresh.asset_id); ++p) {
            if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
                (*p >= '0' && *p <= '9') || *p == '_' || *p == '-' || *p == '.' || *p == ':') {
                fresh.asset_id[n++] = (char)*p;
            }
        }
    }
    fresh.asset_id[n] = '\0';
    int out_count = 0;
    CacheEntry out[32];
    out[out_count++] = fresh;
    for (int i = 0; i < count && out_count < 32; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0) continue;
        if ((uint32_t)out_count >= max_count) {
            char old_path[220];
            frame_path(old_path, sizeof(old_path), entries[i].frame_id);
            remove(old_path);
            continue;
        }
        out[out_count++] = entries[i];
    }
    if (!cache_index_write(out, out_count)) return false;
    return true;
}

void cloud_cache_clear(void) {
    if (!ensure_cache_dir()) return;
    /* Remove only files inside our private cache directory. */
    const char *names[2] = {"index.txt", "data"};
    (void)names;
    FILE *f = fopen(kIndexName, "rb");
    if (f != nullptr) {
        char line[320];
        while (fgets(line, sizeof(line), f) != nullptr) {
            char *tab = strchr(line, '\t');
            if (tab != nullptr) *tab = '\0';
            size_t len = strlen(line);
            while (len && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
            if (cloud_frame_id_valid(line)) {
                char path[220];
                frame_path(path, sizeof(path), line);
                remove(path);
            }
        }
        fclose(f);
    }
    remove(kIndexName);
    remove(kIndexTmp);
    /* Also sweep stray .e6r1/.tmp files in our cache directory only. */
    DIR *dir = opendir(kCacheDir);
    if (dir != nullptr) {
        struct dirent *de;
        while ((de = readdir(dir)) != nullptr) {
            size_t len = strlen(de->d_name);
            if (len > 5 && (strcmp(de->d_name + len - 5, ".e6r1") == 0 ||
                            strcmp(de->d_name + len - 4, ".tmp") == 0)) {
                char path[220];
                size_t dir_len = strlen(kCacheDir);
                if (dir_len + 1 + len + 1 <= sizeof(path)) {
                    memcpy(path, kCacheDir, dir_len);
                    path[dir_len] = '/';
                    memcpy(path + dir_len + 1, de->d_name, len + 1);
                    remove(path);
                }
            }
        }
        closedir(dir);
    }
}

void cloud_display_set_cache_limit(uint32_t max_count) {
    if (max_count > 20) max_count = 20;
    g_cache_limit = max_count;
    if (!ensure_cache_dir()) return;
    CacheEntry entries[32];
    int count = cache_index_read(entries, 32);
    if (count <= 0) return;
    CacheEntry out[32];
    int out_count = 0;
    for (int i = 0; i < count; ++i) {
        if ((uint32_t)out_count >= max_count) {
            char path[220];
            frame_path(path, sizeof(path), entries[i].frame_id);
            remove(path);
            continue;
        }
        out[out_count++] = entries[i];
    }
    if (max_count == 0) {
        remove(kIndexName);
        remove(kIndexTmp);
    } else {
        cache_index_write(out, out_count);
    }
}
