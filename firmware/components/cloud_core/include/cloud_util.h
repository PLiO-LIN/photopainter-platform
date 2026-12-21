#pragma once

/*
 * Small, pure-C helpers shared by the Cloud firmware and host tests.
 * No allocations, no dynamic memory, no ESP-IDF dependency.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CLOUD_URL_MAX 511
#define CLOUD_SHA256_HEX_LEN 64

/* Hex / base64url ---------------------------------------------------------- */
bool cloud_sha256_hex_valid(const char *hex);
bool cloud_hex_to_bytes(const char *hex, uint8_t *out, size_t out_len);
void cloud_bytes_to_hex(const uint8_t *in, size_t len, char *out, size_t out_size);

/* Strict unpadded base64url. Returns false on invalid chars/length/overflow. */
bool cloud_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap,
                         size_t *out_len);
size_t cloud_b64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap);

/* URLs --------------------------------------------------------------------- */
/*
 * HTTPS only. Rejects whitespace/control characters, userinfo, empty hosts,
 * invalid ports and fragments. allow_query may be true for signed media URLs;
 * base URLs must not contain a query or fragment.
 */
bool cloud_https_url_valid(const char *url, bool allow_query);
bool cloud_normalize_base_url(const char *in, char *out, size_t out_size);

/* Versions ----------------------------------------------------------------- */
bool cloud_semver_valid(const char *version);
/* Returns <0 if a<b, 0 if equal (build metadata ignored), >0 if a>b. Invalid input sorts low. */
int cloud_semver_compare(const char *a, const char *b);

typedef enum {
    CLOUD_OTA_ALLOW = 0,
    CLOUD_OTA_REJECT_INVALID = -1,
    CLOUD_OTA_REJECT_DOWNGRADE = -2,
    CLOUD_OTA_REJECT_SAME = -3,
} cloud_ota_decision_t;

/*
 * Never allows a downgrade. An equal version is allowed only when force=true;
 * that is intended for explicit same-version recovery re-installs.
 */
cloud_ota_decision_t cloud_ota_version_decision(const char *current, const char *offered,
                                                 bool force);

/*
 * Converts a strict ASN.1 DER ECDSA signature (the wire format used by the
 * backend) into the fixed 64-byte r||s form required by PSA/mbedTLS.
 * Accepts only canonical DER for a P-256 signature (each integer 1..32 bytes
 * after removing the one mandatory sign-padding zero).
 */
bool cloud_ecdsa_der_to_raw(const uint8_t *der, size_t der_len, uint8_t raw[64]);

/* Time --------------------------------------------------------------------- */
/* Parses YYYY-MM-DDTHH:MM:SS[.fraction](Z|+HH:MM|-HH:MM) to Unix seconds. */
bool cloud_iso8601_to_epoch(const char *text, int64_t *epoch_out);
/* Formats Unix seconds as YYYY-MM-DDTHH:MM:SSZ. */
bool cloud_epoch_to_iso8601(int64_t epoch, char *out, size_t out_size);

/* Frame IDs become SD filenames; only these characters are accepted. */
bool cloud_frame_id_valid(const char *frame_id);

#ifdef __cplusplus
}
#endif
