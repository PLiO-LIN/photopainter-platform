#pragma once

/*
 * PhotoPainter OTA v1: verify the ES256 signed canonical manifest and check
 * the sync wrapper matches it.  Key material is public only.
 *
 * Trust anchor: deploy/keys/ota_public.pem, copied to firmware/keys/ and
 * embedded below as the 65-byte uncompressed P-256 public point.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cJSON.h"

#ifdef __cplusplus
extern "C" {
#endif

#define CLOUD_OTA_FORMAT "photopainter-ota-v1"
#define CLOUD_OTA_PARTITION_SIZE 0x5F0000u /* 6,225,920 bytes per Cloud OTA slot */

extern const char CLOUD_OTA_PUBLIC_KEY_HEX[131];

typedef struct {
    char release_id[96];
    char rollout_id[96];
    char version[64];
    char hardware_model[64];
    char partition[8];
    uint32_t size;
    char sha256[65];
    int min_battery_percent;
    bool require_charging;
    bool force;
    char url[1024]; /* presigned object URLs can approach the frame/audio limit */
    char expires_at[40];
    char release_notes[160];
} cloud_ota_offer_t;

/*
 * Verify signature_b64 over manifest_b64's exact decoded bytes, require the
 * canonical 9-field JSON, then cross-check the unsigned wrapper fields.
 * Returns false with a short machine-readable token in err (never secrets).
 */
bool cloud_ota_parse_and_verify(const cJSON *ota, cloud_ota_offer_t *out,
                                char *err, size_t err_size);

/*
 * Trusted-local preconditions before writing flash. Returns true if allowed;
 * otherwise sets `reason` token. A missing/invalid battery reading is never
 * treated as sufficient; `force` does not bypass power safety.
 */
bool cloud_ota_power_allowed(const cloud_ota_offer_t *offer, int battery_percent,
                             bool battery_valid, bool usb_present, bool charging,
                             char *reason, size_t reason_size);

#ifdef __cplusplus
}
#endif
