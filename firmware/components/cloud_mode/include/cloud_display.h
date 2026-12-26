#pragma once

/* Cloud display, local SD cache and pairing/provisioning screens. */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cloud_config.h"
#include "cloud_util.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    char frame_id[CLOUD_ID_MAX];
    char asset_id[CLOUD_ID_MAX];
    char sha256[CLOUD_SHA_HEX_MAX];
    uint32_t byte_size;
    char url[CLOUD_MEDIA_URL_MAX];
} cloud_frame_t;

bool cloud_display_init(void);

/* Lock the ePaper port and show a full-width UTF-8 message (Chinese/ASCII, wrapped). */
void cloud_display_message(const char *title, const char *const *lines, int line_count,
                           const char *footer);
void cloud_display_status(const char *title, const char *l1, const char *l2, const char *l3,
                          const char *l4, const char *l5, const char *footer);
void cloud_display_pairing(const cloud_enrollment_t *enrollment, const char *device_uid);
void cloud_display_provisioning(const char *ssid, const char *password);
void cloud_display_confirm_provisioning(void);
void cloud_display_battery(const cloud_power_t *power, const char *footer);
/* Show a local six-colour calibration screen. Returns true after the commit
 * completed; the caller restores the saved frame afterwards. */
bool cloud_display_test_pattern(void);

/*
 * Download a signed-URL E6R1 frame into the staging buffer, verify exact size,
 * SHA-256 and E6R1 structure, commit it to the ePaper with bounded BUSY waits,
 * then store it in the local SD cache. On any failure the existing panel image
 * and saved display state are left untouched.
 */
bool cloud_display_download_show(const cloud_frame_t *frame, uint32_t *refresh_ms,
                                 char *error_code, size_t error_size);
/* Load, verify and commit a cached frame. */
bool cloud_display_cached_show(const char *frame_id, const char *sha256, uint32_t *refresh_ms,
                               char *error_code, size_t error_size);
/* Restore the frame still held in staging (if sha256 matches) after an overlay. */
bool cloud_display_reapply_stage(const char *frame_id, const char *sha256, uint32_t *refresh_ms,
                                 char *error_code, size_t error_size);
/* Download/verify one server-requested photo into the durable, user-managed SD
 * library without touching the panel. Never auto-evicts library files. */
bool cloud_display_library_upload(const cloud_frame_t *frame, char *error_code, size_t error_size);
/* If frame_id+sha256 is already durable in the SD library, load it directly
 * without HTTPS and show it. Returns false with LIBRARY_MISS when absent so
 * the caller can fall back to download. */
bool cloud_display_library_show(const cloud_frame_t *frame, uint32_t *refresh_ms,
                                char *error_code, size_t error_size);
bool cloud_display_prefetch_cache(const cloud_frame_t *frame, uint32_t max_count,
                                  char *error_code, size_t error_size);
/* Offline physical button cycle. direction +1 next, -1 previous. */
bool cloud_display_cycle_cache(int direction, cloud_display_state_t *state, uint32_t *refresh_ms,
                               char *error_code, size_t error_size);
/* Offline physical button cycle over the durable SD library. */
bool cloud_display_cycle_library(int direction, cloud_display_state_t *state,
                                 uint32_t *refresh_ms, char *error_code, size_t error_size);
/* Store the just-displayed staging frame into the SD cache; trims to max_count. */
bool cloud_cache_store_current(const char *frame_id, const char *asset_id, const char *sha256,
                               uint32_t max_count);
void cloud_cache_clear(void);
/* Apply offline.cache_count (0 disables storing new frames); trims oldest entries. */
void cloud_display_set_cache_limit(uint32_t max_count);

/* Managed library operations. Only frame IDs in the private library index and
 * their <frame_id>.e6r1 files can be removed; other card files are untouched. */
bool cloud_display_library_delete(const char *frame_id, const char *expected_sha256,
                                  char *error_code, size_t error_size);
/* Returns number of managed files removed; -1 when the card could not be mounted. */
int cloud_display_library_clear(char *error_code, size_t error_size);
/* Build the storage report embedded in the next sync. Ownership passes to the
 * caller (cJSON_Delete). Reports actual files, not merely desired uploads. */
void *cloud_display_storage_report_json(void);

/* Exposed for host-independent unit checks / diagnostics. */
bool cloud_display_sd_ready(void);
bool cloud_display_is_ready(void);
/* True iff the most recent screen commit completed within its BUSY timeout. */
bool cloud_display_last_ok(void);

#ifdef __cplusplus
}
#endif
