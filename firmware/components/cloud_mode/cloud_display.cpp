#include "cloud_display.h"

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <dirent.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#include "e6r1.h"
#include "cJSON.h"
#include "cloud_crypto.h"
#include "cloud_http.h"
#include "cloud_storage.h"
#include "cloud_ui_screens.h"
#include "display_bsp.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "sdcard_bsp.h"
#include "time.h"

extern ePaperPort ePaperDisplay;
extern SemaphoreHandle_t epaper_gui_semapHandle;
extern CustomSDPort *SDPort;

namespace {
const char *TAG = "cloud_display";
constexpr size_t kFrameBytes = E6R1_FRAME_SIZE;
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

bool present_buffer_locked(uint8_t *buf, uint32_t *refresh_ms) {
    int64_t t0 = esp_timer_get_time();
    bool ok = ePaperDisplay.EPD_CloudDisplayRaw(buf, E6R1_PAYLOAD_SIZE, 60000);
    g_last_present_ok = ok;
    if (refresh_ms) *refresh_ms = (uint32_t)((esp_timer_get_time() - t0 + 500) / 1000);
    return ok;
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
    if (!cloud_storage_is_active()) return false;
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

bool stage_from_path(const char *path, const char *sha256, const char *missing_code,
                     char *error_code, size_t error_size) {
    FILE *f = fopen(path, "rb");
    if (f == nullptr) {
        snprintf(error_code, error_size, "%s", missing_code ? missing_code : "FRAME_NOT_CACHED");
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

bool stage_from_file(const char *frame_id, const char *sha256, char *error_code, size_t error_size) {
    if (g_frame == nullptr || !cloud_frame_id_valid(frame_id)) {
        snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    char path[220];
    frame_path(path, sizeof(path), frame_id);
    return stage_from_path(path, sha256, "FRAME_NOT_CACHED", error_code, error_size);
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
    cloud_ui_canvas_test_pattern(buf);
    return present_buffer_locked(buf, nullptr);
}

void cloud_display_message(const char *title, const char *const *lines, int line_count,
                           const char *footer) {
    if (!g_ready) return;
    DisplayLock lock;
    if (!lock.held) return;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return;
    cloud_ui_canvas_message(buf, title, lines, line_count, footer);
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
    cloud_ui_canvas_pairing(buf, enrollment->claim_url, enrollment->pairing_code,
                            enrollment->expires_at[0] != '\0');
    present_buffer_locked(buf, nullptr);
}

void cloud_display_provisioning(const char *ssid, const char *password) {
    if (!g_ready) return;
    DisplayLock lock;
    if (!lock.held) return;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return;
    bool qr_ok = cloud_ui_canvas_provisioning(buf, ssid, password);
    ESP_LOGI(TAG, "provisioning screen drawn, wifi_qr=%d", (int)qr_ok);
    present_buffer_locked(buf, nullptr);
}

void cloud_display_confirm_provisioning(void) {
    if (!g_ready) return;
    DisplayLock lock;
    if (!lock.held) return;
    uint8_t *buf = ePaperDisplay.EPD_GetIMGBuffer();
    if (buf == nullptr) return;
    cloud_ui_canvas_confirm_provisioning(buf);
    present_buffer_locked(buf, nullptr);
}

void cloud_display_battery(const cloud_power_t *power, const char *footer) {
    char l1[80], l2[80], l3[80], l4[80], l5[80];
    if (power == nullptr || !power->valid) {
        snprintf(l1, sizeof(l1), "电量传感器暂不可用。");
        snprintf(l2, sizeof(l2), "没有读取到电池信息。");
        snprintf(l3, sizeof(l3), "%s", power && power->error_code[0] ? power->error_code : "POWER_READ_FAILED");
        const char *lines[4] = {l1, l2, l3, "请检查供电后再试。"};
        cloud_display_message("电池", lines, 4, footer ? footer : "BOOT 双击查看电池");
        return;
    }
    if (power->battery_percent >= 0) {
        snprintf(l1, sizeof(l1), "电量：%d%%", power->battery_percent);
    } else {
        snprintf(l1, sizeof(l1), "电量：暂不可用");
    }
    if (power->battery_mv > 0) {
        snprintf(l2, sizeof(l2), "电池电压：%d mV", power->battery_mv);
    } else {
        snprintf(l2, sizeof(l2), "电池电压：暂不可用");
    }
    snprintf(l3, sizeof(l3), "供电来源：%s", power->usb_present ? "USB" : "电池");
    snprintf(l4, sizeof(l4), "正在充电：%s", power->charging ? "是" : "否");
    snprintf(l5, sizeof(l5), "检测到电池：%s", power->battery_present ? "是" : "否");
    const char *lines[5] = {l1, l2, l3, l4, l5};
    cloud_display_message("电池", lines, 5, footer ? footer : "BOOT 双击查看电池");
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
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SD_UNAVAILABLE");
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

namespace {
/* User-managed "card photos" live apart from the offline display cache. They
 * are never automatically evicted; the platform explicitly uploads/deletes
 * them. Only this private directory and index are ever considered. */
constexpr uint32_t kLibraryMaxFiles = 128;
const char *kLibraryDir = "/sdcard/photo_cloud/library";
const char *kLibraryIndexName = "/sdcard/photo_cloud/library/index.txt";
const char *kLibraryIndexTmp = "/sdcard/photo_cloud/library/index.tmp";
const char *kLibraryPrefix = "/sdcard/photo_cloud/library/";

void library_frame_path(char *out, size_t cap, const char *frame_id) {
    snprintf(out, cap, "%s%s.e6r1", kLibraryPrefix, frame_id);
}

bool ensure_library_dir() {
    if (!cache_sd_ready()) return false;
    if (mkdir("/sdcard/photo_cloud", 0777) != 0 && errno != EEXIST) return false;
    if (mkdir(kLibraryDir, 0777) != 0 && errno != EEXIST) return false;
    struct stat st {};
    return stat(kLibraryDir, &st) == 0 && S_ISDIR(st.st_mode);
}

int library_index_read(CacheEntry *entries, int max_entries) {
    FILE *f = fopen(kLibraryIndexName, "rb");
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
        memcpy(e.frame_id, line, strlen(line) + 1);
        memcpy(e.sha256, t1, strlen(t1) + 1);
        size_t n = 0;
        for (const unsigned char *p = (const unsigned char *)t2; *p && n + 1 < sizeof(e.asset_id); ++p) {
            if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') ||
                *p == '_' || *p == '-' || *p == '.' || *p == ':') e.asset_id[n++] = (char)*p;
        }
        e.asset_id[n] = '\0';
        bool duplicate = false;
        for (int i = 0; i < count; ++i) {
            if (strcmp(entries[i].frame_id, e.frame_id) == 0) { duplicate = true; break; }
        }
        if (!duplicate) ++count;
    }
    fclose(f);
    return count;
}

bool library_index_write(const CacheEntry *entries, int count) {
    FILE *f = fopen(kLibraryIndexTmp, "wb");
    if (f == nullptr) return false;
    bool ok = true;
    for (int i = 0; i < count; ++i) {
        if (fprintf(f, "%s\t%s\t%s\n", entries[i].frame_id, entries[i].sha256, entries[i].asset_id) < 0) {
            ok = false;
            break;
        }
    }
    if (fflush(f) != 0 || fsync(fileno(f)) != 0) ok = false;
    if (fclose(f) != 0) ok = false;
    if (!ok) {
        remove(kLibraryIndexTmp);
        return false;
    }
    return replace_file(kLibraryIndexTmp, kLibraryIndexName);
}

void copy_asset_id(char *out, size_t cap, const char *asset_id) {
    size_t n = 0;
    if (asset_id != nullptr) {
        for (const unsigned char *p = (const unsigned char *)asset_id;
             *p && n + 1 < cap; ++p) {
            if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
                (*p >= '0' && *p <= '9') || *p == '_' || *p == '-' || *p == '.' || *p == ':') {
                out[n++] = (char)*p;
            }
        }
    }
    out[n] = '\0';
}

bool library_store_current(const char *frame_id, const char *asset_id, const char *sha256,
                           char *error_code, size_t error_size) {
    if (g_frame == nullptr || !cloud_frame_id_valid(frame_id) || !cloud_sha256_hex_valid(sha256)) {
        snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    if (!ensure_library_dir()) {
        snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return false;
    }
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) {
        snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int count = library_index_read(entries, (int)kLibraryMaxFiles);
    bool replacing = false;
    for (int i = 0; i < count; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0) { replacing = true; break; }
    }
    if (!replacing && (uint32_t)count >= kLibraryMaxFiles) {
        heap_caps_free(entries);
        snprintf(error_code, error_size, "LIBRARY_FULL");
        return false;
    }
    char path[220], tmp[230];
    library_frame_path(path, sizeof(path), frame_id);
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "wb");
    if (f == nullptr) {
        heap_caps_free(entries);
        snprintf(error_code, error_size, "SD_FULL_OR_IO");
        return false;
    }
    size_t written = fwrite(g_frame, 1, kFrameBytes, f);
    bool ok = written == kFrameBytes && fflush(f) == 0 && fsync(fileno(f)) == 0;
    if (fclose(f) != 0) ok = false;
    if (!ok || !replace_file(tmp, path)) {
        remove(tmp);
        heap_caps_free(entries);
        snprintf(error_code, error_size, "SD_WRITE_FAILED");
        return false;
    }
    CacheEntry *out = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (out == nullptr) {
        heap_caps_free(entries);
        snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int out_count = 0;
    memset(&out[out_count], 0, sizeof(CacheEntry));
    snprintf(out[out_count].frame_id, sizeof(out[out_count].frame_id), "%s", frame_id);
    snprintf(out[out_count].sha256, sizeof(out[out_count].sha256), "%s", sha256);
    copy_asset_id(out[out_count].asset_id, sizeof(out[out_count].asset_id), asset_id);
    ++out_count;
    for (int i = 0; i < count && out_count < (int)kLibraryMaxFiles; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0) continue;
        out[out_count++] = entries[i];
    }
    bool indexed = library_index_write(out, out_count);
    heap_caps_free(out);
    heap_caps_free(entries);
    if (!indexed) {
        /* The frame itself is on the card; a later successful write rebuilds the index.
         * Do not claim success until both data and manifest are durable. */
        snprintf(error_code, error_size, "SD_INDEX_WRITE_FAILED");
        return false;
    }
    return true;
}

bool library_index_ensure(const char *frame_id, const char *asset_id, const char *sha256) {
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) return false;
    int count = library_index_read(entries, (int)kLibraryMaxFiles);
    for (int i = 0; i < count; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0 &&
            strcmp(entries[i].sha256, sha256) == 0) {
            heap_caps_free(entries);
            return true;
        }
    }
    if (count >= (int)kLibraryMaxFiles) {
        heap_caps_free(entries);
        return false;
    }
    CacheEntry *out = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (out == nullptr) {
        heap_caps_free(entries);
        return false;
    }
    memset(&out[0], 0, sizeof(CacheEntry));
    snprintf(out[0].frame_id, sizeof(out[0].frame_id), "%s", frame_id);
    snprintf(out[0].sha256, sizeof(out[0].sha256), "%s", sha256);
    copy_asset_id(out[0].asset_id, sizeof(out[0].asset_id), asset_id);
    int out_count = 1;
    for (int i = 0; i < count && out_count < (int)kLibraryMaxFiles; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0) continue;
        out[out_count++] = entries[i];
    }
    bool ok = library_index_write(out, out_count);
    heap_caps_free(out);
    heap_caps_free(entries);
    return ok;
}

} // namespace

bool cloud_display_library_upload(const cloud_frame_t *frame, char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (!g_ready || frame == nullptr || !cloud_frame_id_valid(frame->frame_id) ||
        !cloud_sha256_hex_valid(frame->sha256) || frame->byte_size != kFrameBytes ||
        !cloud_https_url_valid(frame->url, true)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return false;
    }
    if (!ensure_library_dir()) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return false;
    }
    CacheEntry *existing = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (existing == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int count = library_index_read(existing, (int)kLibraryMaxFiles);
    for (int i = 0; i < count; ++i) {
        if (strcmp(existing[i].frame_id, frame->frame_id) == 0 &&
            strcmp(existing[i].sha256, frame->sha256) == 0) {
            char path[220];
            library_frame_path(path, sizeof(path), frame->frame_id);
            struct stat st {};
            bool intact = stat(path, &st) == 0 && st.st_size == (long)kFrameBytes;
            if (intact) {
                heap_caps_free(existing);
                return true; /* already durable with matching hash and size */
            }
        }
    }
    heap_caps_free(existing);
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
    return library_store_current(frame->frame_id, frame->asset_id, frame->sha256,
                                 error_code, error_size);
}

bool cloud_display_library_show(const cloud_frame_t *frame, uint32_t *refresh_ms,
                                char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (refresh_ms) *refresh_ms = 0;
    if (!g_ready || frame == nullptr || !cloud_frame_id_valid(frame->frame_id) ||
        !cloud_sha256_hex_valid(frame->sha256) || frame->byte_size != kFrameBytes) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_SD_UNAVAILABLE");
        return false;
    }
    char path[220];
    library_frame_path(path, sizeof(path), frame->frame_id);
    struct stat st {};
    if (stat(path, &st) != 0 || st.st_size != (long)kFrameBytes) {
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_MISS");
        return false;
    }
    /* This reads the card copy and verifies the exact server-published SHA-256
     * and E6R1 structure before touching the panel. No HTTPS transfer occurs. */
    if (!stage_from_path(path, frame->sha256, "LIBRARY_MISS", error_code, error_size)) return false;
    if (!apply_stage(refresh_ms, error_code, error_size)) return false;
    /* Keep the local index in sync for offline physical-button cycling even
     * if the card was written by an older firmware. */
    library_index_ensure(frame->frame_id, frame->asset_id, frame->sha256);
    ESP_LOGI(TAG, "library local show frame=%s refresh_ms=%lu", frame->frame_id,
             refresh_ms ? (unsigned long)*refresh_ms : 0UL);
    return true;
}

bool cloud_display_prefetch_cache(const cloud_frame_t *frame, uint32_t max_count,
                                  char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (max_count < 1) max_count = 1;
    if (max_count > 20) max_count = 20;
    if (!g_ready || frame == nullptr || !cloud_frame_id_valid(frame->frame_id) ||
        !cloud_sha256_hex_valid(frame->sha256) || frame->byte_size != kFrameBytes ||
        !cloud_https_url_valid(frame->url, true)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    /* Retain the legacy rolling offline-cache prefetch. It is distinct from
     * explicit card-library uploads, which never evict one another. */
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SD_UNAVAILABLE");
        return false;
    }
    if (!ensure_cache_dir()) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SD_UNAVAILABLE");
        return false;
    }
    CacheEntry *existing = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (existing == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int count = cache_index_read(existing, 32);
    for (int i = 0; i < count; ++i) {
        if (strcmp(existing[i].frame_id, frame->frame_id) == 0 &&
            strcmp(existing[i].sha256, frame->sha256) == 0) {
            heap_caps_free(existing);
            return true;
        }
    }
    heap_caps_free(existing);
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
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SD_UNAVAILABLE");
        return false;
    }
    /* 32 CacheEntry values do not fit safely on the 16 KiB app_main stack.
     * Keep every index array off the task stack (historical cloud panics). */
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "CACHE_OOM");
        return false;
    }
    int count = cache_index_read(entries, 32);
    if (count <= 0 || state == nullptr) {
        heap_caps_free(entries);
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
            heap_caps_free(entries);
            if (error_code && error_size) snprintf(error_code, error_size, "CACHE_SINGLE");
            return false;
        }
    } else {
        idx = direction >= 0 ? 0 : count - 1;
    }
    if (!stage_from_file(entries[idx].frame_id, entries[idx].sha256, error_code, error_size)) {
        heap_caps_free(entries);
        return false;
    }
    if (!apply_stage(refresh_ms, error_code, error_size)) {
        heap_caps_free(entries);
        return false;
    }
    snprintf(state->frame_id, sizeof(state->frame_id), "%s", entries[idx].frame_id);
    snprintf(state->asset_id, sizeof(state->asset_id), "%s", entries[idx].asset_id);
    snprintf(state->plan_id, sizeof(state->plan_id), "%s", "");
    snprintf(state->sha256, sizeof(state->sha256), "%s", entries[idx].sha256);
    state->last_refresh_epoch = (int64_t)time(nullptr);
    state->refresh_ms = refresh_ms ? *refresh_ms : 0;
    cloud_epoch_to_iso8601(state->last_refresh_epoch, state->last_refresh_at,
                           sizeof(state->last_refresh_at));
    heap_caps_free(entries);
    cloud_display_state_save(state);
    return true;
}

bool cloud_display_cycle_library(int direction, cloud_display_state_t *state,
                                 uint32_t *refresh_ms, char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (refresh_ms) *refresh_ms = 0;
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_SD_UNAVAILABLE");
        return false;
    }
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_OOM");
        return false;
    }
    int count = library_index_read(entries, (int)kLibraryMaxFiles);
    if (count <= 0 || state == nullptr) {
        heap_caps_free(entries);
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_EMPTY");
        return false;
    }
    int current = -1;
    for (int i = 0; i < count; ++i) {
        if (strcmp(entries[i].frame_id, state->frame_id) == 0) {
            current = i;
            break;
        }
    }
    int idx = current >= 0
                  ? (current + (direction >= 0 ? 1 : -1) + count) % count
                  : (direction >= 0 ? 0 : count - 1);
    if (current >= 0 && idx == current) {
        heap_caps_free(entries);
        if (error_code && error_size) snprintf(error_code, error_size, "LIBRARY_SINGLE");
        return false;
    }
    char path[220];
    library_frame_path(path, sizeof(path), entries[idx].frame_id);
    if (!stage_from_path(path, entries[idx].sha256, "LIBRARY_MISS", error_code, error_size)) {
        heap_caps_free(entries);
        return false;
    }
    if (!apply_stage(refresh_ms, error_code, error_size)) {
        heap_caps_free(entries);
        return false;
    }
    snprintf(state->frame_id, sizeof(state->frame_id), "%s", entries[idx].frame_id);
    snprintf(state->asset_id, sizeof(state->asset_id), "%s", entries[idx].asset_id);
    snprintf(state->plan_id, sizeof(state->plan_id), "%s", "");
    snprintf(state->sha256, sizeof(state->sha256), "%s", entries[idx].sha256);
    state->last_refresh_epoch = (int64_t)time(nullptr);
    state->refresh_ms = refresh_ms ? *refresh_ms : 0;
    cloud_epoch_to_iso8601(state->last_refresh_epoch, state->last_refresh_at,
                           sizeof(state->last_refresh_at));
    heap_caps_free(entries);
    cloud_display_state_save(state);
    ESP_LOGI(TAG, "library offline cycle frame=%s", state->frame_id);
    return true;
}

bool cloud_cache_store_current(const char *frame_id, const char *asset_id, const char *sha256,
                               uint32_t max_count) {
    if (g_frame == nullptr || !cloud_frame_id_valid(frame_id) || !cloud_sha256_hex_valid(sha256)) {
        return false;
    }
    if (max_count < 1) max_count = 1;
    if (max_count > 20) max_count = 20;
    CloudStorageLease sd;
    if (!sd.ok()) return false;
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

    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    CacheEntry *out = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr || out == nullptr) {
        if (entries) heap_caps_free(entries);
        if (out) heap_caps_free(out);
        return false;
    }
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
    bool indexed = cache_index_write(out, out_count);
    heap_caps_free(entries);
    heap_caps_free(out);
    if (!indexed) return false;
    return true;
}

void cloud_cache_clear(void) {
    CloudStorageLease sd;
    if (!sd.ok()) return;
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
    /* May be invoked on config updates after network startup. The initial
     * settings application is deferred until cloud_net_init() has completed. */
    CloudStorageLease sd;
    if (!sd.ok()) return;
    if (!ensure_cache_dir()) return;
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) return;
    int count = cache_index_read(entries, 32);
    if (count <= 0) {
        heap_caps_free(entries);
        return;
    }
    int out_count = 0;
    for (int i = 0; i < count; ++i) {
        if ((uint32_t)out_count >= max_count) {
            char path[220];
            frame_path(path, sizeof(path), entries[i].frame_id);
            remove(path);
            continue;
        }
        entries[out_count++] = entries[i];
    }
    if (max_count == 0) {
        remove(kIndexName);
        remove(kIndexTmp);
    } else {
        cache_index_write(entries, out_count);
    }
    heap_caps_free(entries);
}

bool cloud_display_library_delete(const char *frame_id, const char *expected_sha256,
                                  char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (!cloud_frame_id_valid(frame_id) || !cloud_sha256_hex_valid(expected_sha256)) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_DESC_INVALID");
        return false;
    }
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return false;
    }
    CacheEntry *entries = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (entries == nullptr) {
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int count = library_index_read(entries, (int)kLibraryMaxFiles);
    int found = -1;
    for (int i = 0; i < count; ++i) {
        if (strcmp(entries[i].frame_id, frame_id) == 0) { found = i; break; }
    }
    if (found < 0) {
        /* Idempotent delete: a retried command may arrive after the file and
         * its index row are already gone. Nothing else is touched. */
        heap_caps_free(entries);
        return true;
    }
    if (strcmp(entries[found].sha256, expected_sha256) != 0) {
        heap_caps_free(entries);
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_SHA_MISMATCH");
        return false;
    }
    char path[220];
    library_frame_path(path, sizeof(path), frame_id);
    if (remove(path) != 0 && errno != ENOENT) {
        heap_caps_free(entries);
        if (error_code && error_size) snprintf(error_code, error_size, "SD_DELETE_FAILED");
        return false;
    }
    CacheEntry *out = static_cast<CacheEntry *>(heap_caps_malloc(
        sizeof(CacheEntry) * kLibraryMaxFiles, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (out == nullptr) {
        heap_caps_free(entries);
        if (error_code && error_size) snprintf(error_code, error_size, "FRAME_OOM");
        return false;
    }
    int out_count = 0;
    for (int i = 0; i < count; ++i) {
        if (i != found) out[out_count++] = entries[i];
    }
    bool indexed = library_index_write(out, out_count);
    heap_caps_free(out);
    heap_caps_free(entries);
    if (!indexed) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_INDEX_WRITE_FAILED");
        return false;
    }
    return true;
}

int cloud_display_library_clear(char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    CloudStorageLease sd;
    if (!sd.ok()) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return -1;
    }
    if (!ensure_library_dir()) {
        if (error_code && error_size) snprintf(error_code, error_size, "SD_UNAVAILABLE");
        return -1;
    }
    int removed = 0;
    FILE *f = fopen(kLibraryIndexName, "rb");
    if (f != nullptr) {
        char line[320];
        while (fgets(line, sizeof(line), f) != nullptr) {
            char *tab = strchr(line, '\t');
            if (tab != nullptr) *tab = '\0';
            size_t len = strlen(line);
            while (len && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
            if (cloud_frame_id_valid(line)) {
                char path[220];
                library_frame_path(path, sizeof(path), line);
                if (remove(path) == 0) ++removed;
            }
        }
        fclose(f);
    }
    /* Sweep only our private library directory. This catches interrupted temp
     * writes and files that lost their index entry, never other card folders. */
    DIR *dir = opendir(kLibraryDir);
    if (dir != nullptr) {
        struct dirent *de;
        while ((de = readdir(dir)) != nullptr) {
            size_t len = strlen(de->d_name);
            if (len > 5 && strcmp(de->d_name + len - 5, ".e6r1") == 0) {
                char path[220];
                int n = snprintf(path, sizeof(path), "%s/%s", kLibraryDir, de->d_name);
                if (n > 0 && (size_t)n < sizeof(path) && remove(path) == 0) ++removed;
            } else if (len > 4 && strcmp(de->d_name + len - 4, ".tmp") == 0) {
                char path[220];
                int n = snprintf(path, sizeof(path), "%s/%s", kLibraryDir, de->d_name);
                if (n > 0 && (size_t)n < sizeof(path)) remove(path);
            }
        }
        closedir(dir);
    }
    remove(kLibraryIndexName);
    remove(kLibraryIndexTmp);
    return removed;
}

void *cloud_display_storage_report_json(void) {
    cJSON *root = cJSON_CreateObject();
    if (root == nullptr) return nullptr;
    cJSON_AddBoolToObject(root, "supported", true);
    cJSON_AddNumberToObject(root, "library_limit", (double)kLibraryMaxFiles);
    cJSON *files = cJSON_CreateArray();
    if (files == nullptr) { cJSON_Delete(root); return nullptr; }
    CloudStorageLease sd;
    cloud_storage_info_t info{};
    bool mounted = sd.ok() && cloud_storage_info(&info);
    cJSON_AddBoolToObject(root, "mounted", mounted);
    if (mounted) {
        cJSON_AddNumberToObject(root, "total_bytes", (double)info.total_bytes);
        cJSON_AddNumberToObject(root, "free_bytes", (double)info.free_bytes);
        cJSON_AddStringToObject(root, "card_name", info.card_name);
        cJSON_AddStringToObject(root, "card_type", info.card_type);
        cJSON_AddNumberToObject(root, "sectors", (double)info.sectors);
        cJSON_AddNumberToObject(root, "sector_size", (double)info.sector_size);
    } else {
        cJSON_AddNullToObject(root, "total_bytes");
        cJSON_AddNullToObject(root, "free_bytes");
        cJSON_AddNullToObject(root, "card_name");
        cJSON_AddNullToObject(root, "card_type");
        cJSON_AddNumberToObject(root, "sectors", 0);
        cJSON_AddNumberToObject(root, "sector_size", 0);
        const char *err = info.error_code[0] ? info.error_code : "SD_UNAVAILABLE";
        cJSON_AddStringToObject(root, "error_code", err);
    }
    int count = 0;
    double managed_bytes = 0;
    if (mounted) {
        FILE *f = fopen(kLibraryIndexName, "rb");
        if (f != nullptr) {
            char line[320];
            while (fgets(line, sizeof(line), f) != nullptr && count < (int)kLibraryMaxFiles) {
                size_t len = strlen(line);
                while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
                char *t1 = strchr(line, '\t');
                if (t1 == nullptr) continue;
                *t1++ = '\0';
                char *t2 = strchr(t1, '\t');
                if (t2 != nullptr) *t2++ = '\0';
                if (t2 == nullptr || !cloud_frame_id_valid(line) || !cloud_sha256_hex_valid(t1)) continue;
                char asset[CLOUD_ID_MAX];
                copy_asset_id(asset, sizeof(asset), t2);
                char path[220];
                library_frame_path(path, sizeof(path), line);
                struct stat st {};
                if (stat(path, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size != (long)kFrameBytes) continue;
                cJSON *item = cJSON_CreateObject();
                if (item == nullptr) continue;
                cJSON_AddStringToObject(item, "frame_id", line);
                cJSON_AddStringToObject(item, "asset_id", asset);
                cJSON_AddStringToObject(item, "sha256", t1);
                cJSON_AddNumberToObject(item, "size_bytes", (double)st.st_size);
                char fname[80];
                snprintf(fname, sizeof(fname), "%.64s.e6r1", line);
                cJSON_AddStringToObject(item, "filename", fname);
                cJSON_AddItemToArray(files, item);
                ++count;
                managed_bytes += (double)st.st_size;
            }
            fclose(f);
        }
    }
    cJSON_AddNumberToObject(root, "count", count);
    cJSON_AddNumberToObject(root, "managed_bytes", managed_bytes);
    cJSON_AddItemToObject(root, "files", files);
    return root;
}
