#include "cloud_storage.h"

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <sys/stat.h>

#include "esp_err.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"
#include "sdmmc_cmd.h"
#include "sd_protocol_defs.h"
#include "driver/sdmmc_host.h"
#include "driver/sdmmc_types.h"
#include "driver/sdspi_host.h"
#include "driver/spi_master.h"

namespace {
const char *TAG = "cloud_storage";
const char *MOUNT_POINT = "/sdcard";

int g_lease_count = 0;
sdmmc_card_t *g_card = nullptr;
int g_last_mount_error = 0;
bool g_last_unmount_failed = false;

void set_error(cloud_storage_info_t *out, const char *code) {
    if (out != nullptr) snprintf(out->error_code, sizeof(out->error_code), "%s", code);
}

const char *mount_error_code(esp_err_t rc) {
    /* Compact, stable error vocabulary for the platform; full numeric rc is logged. */
    if (rc == ESP_ERR_NOT_FOUND) return "SD_NOT_PRESENT";
    if (rc == ESP_ERR_TIMEOUT) return "SD_TIMEOUT";
    if (rc == ESP_FAIL) return "SD_MOUNT_FAILED";
    if (rc == ESP_ERR_NO_MEM) return "SD_NO_MEMORY";
    return "SD_MOUNT_FAILED";
}
} // namespace

bool cloud_storage_acquire(void) {
    if (g_lease_count > 0) {
        ++g_lease_count;
        return true;
    }
    if (g_card != nullptr) {
        ESP_LOGE(TAG, "stale card handle while not leased; refusing to remount");
        g_last_mount_error = ESP_ERR_INVALID_STATE;
        return false;
    }
    esp_vfs_fat_sdmmc_mount_config_t mount_config = {};
    mount_config.format_if_mount_failed = false;
    mount_config.max_files = 8;
    mount_config.allocation_unit_size = 16 * 1024 * 3;

    /* SD-over-SPI on the same card pads. The slower, simpler host path avoids
     * the high-speed four-bit transfer mode while Wi-Fi and voice are active;
     * its throughput is sufficient for explicit 192 KiB photo transfers. */
    sdmmc_host_t host = SDSPI_HOST_DEFAULT();
    host.max_freq_khz = SDMMC_FREQ_DEFAULT;
    host.unaligned_multi_block_rw_max_chunk_size = 8;
    spi_bus_config_t bus_cfg = {};
    bus_cfg.mosi_io_num = 41;
    bus_cfg.miso_io_num = 40;
    bus_cfg.sclk_io_num = 39;
    bus_cfg.quadwp_io_num = -1;
    bus_cfg.quadhd_io_num = -1;
    bus_cfg.max_transfer_sz = 4000;
    esp_err_t bus_rc = spi_bus_initialize(static_cast<spi_host_device_t>(host.slot), &bus_cfg, SDSPI_DEFAULT_DMA);
    if (bus_rc != ESP_OK) {
        ESP_LOGW(TAG, "SDSPI bus init failed rc=%d", static_cast<int>(bus_rc));
        g_last_mount_error = static_cast<int>(bus_rc);
        return false;
    }
    sdspi_device_config_t slot_config = SDSPI_DEVICE_CONFIG_DEFAULT();
    slot_config.host_id = static_cast<spi_host_device_t>(host.slot);
    slot_config.gpio_cs = static_cast<gpio_num_t>(38);

    sdmmc_card_t *card = nullptr;
    esp_err_t rc = esp_vfs_fat_sdspi_mount(MOUNT_POINT, &host, &slot_config, &mount_config, &card);
    if (rc != ESP_OK || card == nullptr) {
        /* esp_vfs_fat_sdmmc_mount cleans up its VFS/driver on failure. */
        ESP_LOGW(TAG, "on-demand SD mount failed rc=%d (%s)", static_cast<int>(rc), esp_err_to_name(rc));
        g_last_mount_error = static_cast<int>(rc) != 0 ? static_cast<int>(rc) : ESP_FAIL;
        g_card = nullptr;
        spi_bus_free(static_cast<spi_host_device_t>(host.slot));
        return false;
    }
    g_card = card;
    g_last_mount_error = 0;
    g_last_unmount_failed = false;
    g_lease_count = 1;
    ESP_LOGI(TAG, "SD mounted on demand after network start");
    return true;
}

void cloud_storage_release(void) {
    if (g_lease_count <= 0) return;
    --g_lease_count;
    if (g_lease_count > 0) return;
    if (g_card == nullptr) return;
    esp_err_t rc = esp_vfs_fat_sdcard_unmount(MOUNT_POINT, g_card);
    if (rc != ESP_OK) {
        ESP_LOGW(TAG, "SD unmount returned rc=%d (%s)", static_cast<int>(rc), esp_err_to_name(rc));
        g_last_unmount_failed = true;
    } else {
        ESP_LOGI(TAG, "SD unmounted after operation");
    }
    g_card = nullptr;
    spi_bus_free(SPI2_HOST);
}

bool cloud_storage_is_active(void) { return g_lease_count > 0 && g_card != nullptr; }

bool cloud_storage_info(cloud_storage_info_t *out) {
    if (out == nullptr) return false;
    memset(out, 0, sizeof(*out));
    if (!cloud_storage_is_active()) {
        if (g_last_unmount_failed) set_error(out, "SD_UNMOUNT_FAILED");
        else if (g_last_mount_error != 0) set_error(out, mount_error_code(static_cast<esp_err_t>(g_last_mount_error)));
        else set_error(out, "SD_NOT_MOUNTED");
        return false;
    }
    struct stat st {};
    if (stat(MOUNT_POINT, &st) != 0 || !S_ISDIR(st.st_mode)) {
        set_error(out, "SD_MOUNT_PATH_MISSING");
        return false;
    }
    out->sectors = static_cast<uint32_t>(g_card->csd.capacity);
    out->sector_size = static_cast<uint32_t>(g_card->csd.sector_size);
    snprintf(out->card_name, sizeof(out->card_name), "%s", g_card->cid.name);
    if (g_card->is_sdio) snprintf(out->card_type, sizeof(out->card_type), "SDIO");
    else if (g_card->is_mmc) snprintf(out->card_type, sizeof(out->card_type), "MMC");
    else if ((g_card->ocr & SD_OCR_SDHC_CAP) == 0) snprintf(out->card_type, sizeof(out->card_type), "SDSC");
    else if (g_card->ocr & SD_OCR_S18_RA) snprintf(out->card_type, sizeof(out->card_type), "SDHC/SDXC");
    else snprintf(out->card_type, sizeof(out->card_type), "SDHC");
    uint64_t total = 0;
    uint64_t free_bytes = 0;
    esp_err_t rc = esp_vfs_fat_info(MOUNT_POINT, &total, &free_bytes);
    if (rc != ESP_OK) {
        set_error(out, "SD_FS_INFO_FAILED");
        return false;
    }
    out->mounted = true;
    out->total_bytes = total;
    out->free_bytes = free_bytes;
    return true;
}
