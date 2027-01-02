#include "cloud_ota.h"

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "cloud_config.h"
#include "cloud_crypto.h"
#include "cloud_util.h"

/* 0x04 || X || Y, derived from firmware/keys/ota_public.pem (P-256 SPKI).
 * Tests assert this equals the PEM point so the trust anchor cannot drift. */
const char CLOUD_OTA_PUBLIC_KEY_HEX[131] =
    "04433c5ea49a23b120dd0d9888fe4c00a193b0492ddb579efba7ecb063fe924753"
    "9ce6e3c03e97fd8e3e3c63aaa3735156e5e04ae2fd7abbecd4e88a9b8506e91c";

namespace {

bool get_str(const cJSON *obj, const char *key, const char **out, bool required, size_t max_len) {
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (it == nullptr) {
        if (required) return false;
        *out = "";
        return true;
    }
    if (!cJSON_IsString(it) || it->valuestring == nullptr) return false;
    size_t len = strlen(it->valuestring);
    if (len > max_len) return false;
    *out = it->valuestring;
    return true;
}

bool get_bool(const cJSON *obj, const char *key, bool *out) {
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (!cJSON_IsBool(it)) return false;
    *out = cJSON_IsTrue(it);
    return true;
}

bool get_int(const cJSON *obj, const char *key, int min_v, int max_v, int *out) {
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (!cJSON_IsNumber(it)) return false;
    double v = it->valuedouble;
    if (v < min_v || v > max_v || (double)(int)v != v) return false;
    *out = (int)v;
    return true;
}

bool fail(char *err, size_t err_size, const char *token) {
    if (err && err_size) snprintf(err, err_size, "%s", token);
    return false;
}

} // namespace

bool cloud_ota_parse_and_verify(const cJSON *ota, cloud_ota_offer_t *out,
                                char *err, size_t err_size) {
    if (err && err_size) err[0] = '\0';
    if (ota == nullptr || out == nullptr || !cJSON_IsObject(ota)) {
        return fail(err, err_size, "OTA_INVALID");
    }
    memset(out, 0, sizeof(*out));

    const char *manifest_b64 = nullptr;
    const char *signature_b64 = nullptr;
    const char *signature_alg = nullptr;
    if (!get_str(ota, "manifest_b64", &manifest_b64, true, 2048) ||
        !get_str(ota, "signature_b64", &signature_b64, true, 512) ||
        !get_str(ota, "signature_alg", &signature_alg, true, 16)) {
        return fail(err, err_size, "OTA_INVALID");
    }
    if (strcmp(signature_alg, "ES256") != 0) {
        return fail(err, err_size, "OTA_SIGNATURE_ALG");
    }

    constexpr size_t kManifestCap = 2048;
    std::vector<uint8_t> manifest(kManifestCap);
    size_t manifest_len = 0;
    if (!cloud_b64url_decode(manifest_b64, strlen(manifest_b64), manifest.data(), manifest.size(),
                             &manifest_len) ||
        manifest_len == 0) {
        return fail(err, err_size, "OTA_MANIFEST_ENCODING");
    }
    uint8_t signature[256];
    size_t signature_len = 0;
    if (!cloud_b64url_decode(signature_b64, strlen(signature_b64), signature, sizeof(signature),
                             &signature_len) ||
        signature_len < 8) {
        return fail(err, err_size, "OTA_SIGNATURE_ENCODING");
    }

    /* Verify signature BEFORE trusting any manifest fields. */
    uint8_t raw_key[CLOUD_P256_UNCOMPRESSED_KEY_LEN];
    if (!cloud_hex_to_bytes(CLOUD_OTA_PUBLIC_KEY_HEX, raw_key, sizeof(raw_key)) ||
        !cloud_crypto_init()) {
        return fail(err, err_size, "OTA_CRYPTO_INIT");
    }
    if (!cloud_ecdsa_p256_verify(raw_key, sizeof(raw_key), manifest.data(), manifest_len, signature,
                                 signature_len)) {
        return fail(err, err_size, "OTA_SIGNATURE_INVALID");
    }

    std::string json((const char *)manifest.data(), manifest_len);
    cJSON *root = cJSON_ParseWithLength(json.c_str(), json.size());
    if (root == nullptr || !cJSON_IsObject(root)) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_MANIFEST_JSON");
    }

    const char *format = nullptr, *version = nullptr, *hardware = nullptr;
    const char *partition = nullptr, *sha256 = nullptr;
    int size = 0, min_battery = 0;
    bool require_charging = false, force = false;
    bool ok = get_str(root, "format", &format, true, 63) &&
              get_str(root, "version", &version, true, 63) &&
              get_str(root, "hardware_model", &hardware, true, 63) &&
              get_str(root, "partition", &partition, true, 7) &&
              get_str(root, "sha256", &sha256, true, 64) &&
              get_int(root, "size", 1, (int)CLOUD_OTA_PARTITION_SIZE, &size) &&
              get_int(root, "min_battery_percent", 0, 100, &min_battery) &&
              get_bool(root, "require_charging", &require_charging) &&
              get_bool(root, "force", &force);
    if (!ok) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_MANIFEST_FIELDS");
    }
    if (strcmp(format, CLOUD_OTA_FORMAT) != 0) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_FORMAT");
    }
    if (strcmp(hardware, CLOUD_HARDWARE_MODEL) != 0) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_HARDWARE_MISMATCH");
    }
    if (strcmp(partition, "ota_0") != 0 && strcmp(partition, "ota_1") != 0) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_PARTITION_INVALID");
    }
    if (!cloud_semver_valid(version) || !cloud_sha256_hex_valid(sha256)) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_MANIFEST_FIELDS");
    }

    /* Enforce the exact canonical 9-field JSON.  Reconstructing from validated
     * typed values guarantees sorted keys, no whitespace, no extra fields, and
     * exact integer/boolean spelling. */
    constexpr size_t kCanonicalCap = 1024;
    std::string canonical(kCanonicalCap, '\0');
    int n = snprintf(canonical.data(), canonical.size(),
                     "{\"force\":%s,\"format\":\"%s\",\"hardware_model\":\"%s\","
                     "\"min_battery_percent\":%d,\"partition\":\"%s\","
                     "\"require_charging\":%s,\"sha256\":\"%s\",\"size\":%d,"
                     "\"version\":\"%s\"}",
                     force ? "true" : "false", format, hardware, min_battery, partition,
                     require_charging ? "true" : "false", sha256, size, version);
    if (n <= 0 || (size_t)n >= canonical.size() || (size_t)n != manifest_len ||
        memcmp(canonical.data(), manifest.data(), manifest_len) != 0) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_MANIFEST_NOT_CANONICAL");
    }

    /* Wrapper consistency checks (unsigned metadata may be displayed, but every
     * security-relevant duplicate must equal its signed manifest value). */
    const char *w_format = nullptr, *w_release = nullptr, *w_rollout = nullptr;
    const char *w_version = nullptr, *w_hardware = nullptr, *w_partition = nullptr;
    const char *w_sha = nullptr, *w_url = nullptr, *w_expires = nullptr, *w_notes = nullptr;
    int w_size = 0, w_min_battery = 0;
    bool w_require_charging = false, w_force = false;
    ok = get_str(ota, "format", &w_format, true, 63) &&
         get_str(ota, "release_id", &w_release, true, 95) &&
         get_str(ota, "rollout_id", &w_rollout, false, 95) &&
         get_str(ota, "version", &w_version, true, 63) &&
         get_str(ota, "hardware_model", &w_hardware, true, 63) &&
         get_str(ota, "partition", &w_partition, true, 7) &&
         get_str(ota, "url", &w_url, true, sizeof(out->url) - 1) &&
         get_str(ota, "expires_at", &w_expires, false, 39) &&
         /* Backend publishes up to 2000 chars of display-only notes. This is
          * unsigned metadata and must never make an otherwise valid signed
          * offer fail parsing; the output field below safely truncates it. */
         get_str(ota, "release_notes", &w_notes, false, 2000) &&
         get_str(ota, "sha256", &w_sha, true, 64) &&
         get_int(ota, "byte_size", 1, (int)CLOUD_OTA_PARTITION_SIZE, &w_size) &&
         get_int(ota, "min_battery_percent", 0, 100, &w_min_battery) &&
         get_bool(ota, "require_charging", &w_require_charging) &&
         get_bool(ota, "force", &w_force);
    if (!ok || w_release[0] == '\0' ||
        strcmp(w_format, format) != 0 || strcmp(w_version, version) != 0 ||
        strcmp(w_hardware, hardware) != 0 || strcmp(w_partition, partition) != 0 ||
        w_size != size || strcmp(w_sha, sha256) != 0 ||
        w_min_battery != min_battery || w_require_charging != require_charging ||
        w_force != force) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_WRAPPER_MISMATCH");
    }
    if (!cloud_https_url_valid(w_url, true)) {
        cJSON_Delete(root);
        return fail(err, err_size, "OTA_URL_INVALID");
    }
    if (w_expires[0] != '\0') {
        int64_t epoch = 0;
        if (!cloud_iso8601_to_epoch(w_expires, &epoch)) {
            cJSON_Delete(root);
            return fail(err, err_size, "OTA_EXPIRES_INVALID");
        }
    }

    snprintf(out->release_id, sizeof(out->release_id), "%s", w_release);
    snprintf(out->rollout_id, sizeof(out->rollout_id), "%s", w_rollout);
    snprintf(out->version, sizeof(out->version), "%s", version);
    snprintf(out->hardware_model, sizeof(out->hardware_model), "%s", hardware);
    snprintf(out->partition, sizeof(out->partition), "%s", partition);
    out->size = (uint32_t)size;
    snprintf(out->sha256, sizeof(out->sha256), "%s", sha256);
    out->min_battery_percent = min_battery;
    out->require_charging = require_charging;
    out->force = force;
    snprintf(out->url, sizeof(out->url), "%s", w_url);
    snprintf(out->expires_at, sizeof(out->expires_at), "%s", w_expires);
    snprintf(out->release_notes, sizeof(out->release_notes), "%s", w_notes);
    /* The manifest pointers above alias this tree; keep it alive until every
     * field has been compared and copied into the caller-owned offer. */
    cJSON_Delete(root);
    return true;
}

bool cloud_ota_power_allowed(const cloud_ota_offer_t *offer, int battery_percent,
                             bool battery_valid, bool usb_present, bool charging,
                             char *reason, size_t reason_size) {
    auto reject = [&](const char *token) {
        if (reason && reason_size) snprintf(reason, reason_size, "%s", token);
        return false;
    };
    if (reason && reason_size) reason[0] = '\0';
    if (offer == nullptr) return reject("OTA_INVALID");
    if (usb_present || charging) return true;
    if (!battery_valid || battery_percent < 0) return reject("OTA_POWER_UNKNOWN");
    if (offer->require_charging) return reject("OTA_CHARGING_REQUIRED");
    if (battery_percent < offer->min_battery_percent) return reject("OTA_BATTERY_LOW");
    return true;
}
