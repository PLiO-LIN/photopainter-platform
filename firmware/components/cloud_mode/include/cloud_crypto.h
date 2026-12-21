#pragma once

/* SHA-256 and ECDSA P-256 verification via the mbedTLS 4 PSA Crypto API. */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include <psa/crypto.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CLOUD_P256_UNCOMPRESSED_KEY_LEN 65u
#define CLOUD_SHA256_LEN 32u

typedef struct {
    psa_hash_operation_t op;
    bool active;
} cloud_sha256_ctx_t;

bool cloud_crypto_init(void);
void cloud_sha256_start(cloud_sha256_ctx_t *ctx);
bool cloud_sha256_update(cloud_sha256_ctx_t *ctx, const void *data, size_t len);
bool cloud_sha256_finish(cloud_sha256_ctx_t *ctx, uint8_t out[CLOUD_SHA256_LEN]);
void cloud_sha256_abort(cloud_sha256_ctx_t *ctx);

/*
 * Verify an ASN.1 DER ECDSA P-256 signature over `message` using the
 * uncompressed public point (0x04 || X || Y, 65 bytes).
 * Returns true only for a valid signature produced by the matching key.
 */
bool cloud_ecdsa_p256_verify(const uint8_t *raw_public_key, size_t raw_key_len,
                             const uint8_t *message, size_t message_len,
                             const uint8_t *signature_der, size_t signature_len);

#ifdef __cplusplus
}
#endif
