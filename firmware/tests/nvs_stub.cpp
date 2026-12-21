#include <cstring>

#include "nvs.h"
#include "nvs_flash.h"

/* The config parser never touches NVS. These stubs only satisfy the linker
 * for the persistence functions that live in the same translation unit. */
extern "C" {
esp_err_t nvs_open(const char *, nvs_open_mode_t, nvs_handle_t *out) {
    if (out) *out = 1;
    return ESP_OK;
}
void nvs_close(nvs_handle_t) {}
esp_err_t nvs_commit(nvs_handle_t) { return ESP_OK; }
esp_err_t nvs_get_str(nvs_handle_t, const char *, char *out, size_t *len) {
    if (out && len && *len) out[0] = '\0';
    return ESP_ERR_NVS_NOT_FOUND;
}
esp_err_t nvs_set_str(nvs_handle_t, const char *, const char *) { return ESP_OK; }
esp_err_t nvs_get_blob(nvs_handle_t, const char *, void *, size_t *) { return ESP_ERR_NVS_NOT_FOUND; }
esp_err_t nvs_set_blob(nvs_handle_t, const char *, const void *, size_t) { return ESP_OK; }
esp_err_t nvs_get_u8(nvs_handle_t, const char *, uint8_t *out) {
    if (out) *out = 0;
    return ESP_ERR_NVS_NOT_FOUND;
}
esp_err_t nvs_set_u8(nvs_handle_t, const char *, uint8_t) { return ESP_OK; }
esp_err_t nvs_get_u32(nvs_handle_t, const char *, uint32_t *out) {
    if (out) *out = 0;
    return ESP_ERR_NVS_NOT_FOUND;
}
esp_err_t nvs_set_u32(nvs_handle_t, const char *, uint32_t) { return ESP_OK; }
esp_err_t nvs_get_i64(nvs_handle_t, const char *, int64_t *out) {
    if (out) *out = 0;
    return ESP_ERR_NVS_NOT_FOUND;
}
esp_err_t nvs_set_i64(nvs_handle_t, const char *, int64_t) { return ESP_OK; }
esp_err_t nvs_erase_key(nvs_handle_t, const char *) { return ESP_OK; }
esp_err_t nvs_flash_init(void) { return ESP_OK; }
esp_err_t nvs_flash_erase(void) { return ESP_OK; }
}
