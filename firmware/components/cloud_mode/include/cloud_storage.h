#pragma once

/* On-demand access to the removable SD card in cloud mode.
 *
 * Hardware observation (PhotoPainter ESP32-S3, stock 14.6 GiB SDHC):
 * mounting SDMMC before esp_wifi_start crashes in the Wi-Fi startup path with
 * an illegal instruction. The same mount is stable after Wi-Fi is running when
 * the card is unmounted before returning to the caller. Cloud mode therefore
 * never keeps the card mounted: every filesystem operation takes a short
 * reference-counted lease after network startup and releases it immediately.
 */

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool mounted;
    uint64_t total_bytes;
    uint64_t free_bytes;
    uint32_t sectors;
    uint32_t sector_size;
    char card_name[16];
    char card_type[16];
    char error_code[32];
} cloud_storage_info_t;

/* Acquire/release a mount lease. Nested acquire/release pairs are supported;
 * the physical card is mounted on the first acquire and unmounted on the last
 * release. NEVER call before cloud_net_init() / esp_wifi_start(). */
bool cloud_storage_acquire(void);
void cloud_storage_release(void);
bool cloud_storage_is_active(void);

/* Query card geometry and FAT capacity while a lease is held. Fill `out` even
 * on failure (mounted=false, error_code set). */
bool cloud_storage_info(cloud_storage_info_t *out);

#ifdef __cplusplus
}

/* C++ RAII helper. `ok()` is false when the card could not be mounted. */
class CloudStorageLease {
public:
    bool held = false;
    CloudStorageLease() { held = cloud_storage_acquire(); }
    ~CloudStorageLease() { if (held) cloud_storage_release(); }
    bool ok() const { return held; }
    CloudStorageLease(const CloudStorageLease &) = delete;
    CloudStorageLease &operator=(const CloudStorageLease &) = delete;
};
#endif
