#include "cloud_crypto.h"

#include <cstring>

#include "cloud_util.h"

static bool g_crypto_ready = false;

bool cloud_crypto_init(void) {
    if (!g_crypto_ready) {
        if (psa_crypto_init() != PSA_SUCCESS) {
            return false;
        }
        g_crypto_ready = true;
    }
    return true;
}

void cloud_sha256_start(cloud_sha256_ctx_t *ctx) {
    if (ctx == nullptr) return;
    ctx->op = psa_hash_operation_init();
    ctx->active = (psa_hash_setup(&ctx->op, PSA_ALG_SHA_256) == PSA_SUCCESS);
}

bool cloud_sha256_update(cloud_sha256_ctx_t *ctx, const void *data, size_t len) {
    if (ctx == nullptr || !ctx->active) return false;
    if (len == 0) return true;
    if (data == nullptr) return false;
    return psa_hash_update(&ctx->op, (const uint8_t *)data, len) == PSA_SUCCESS;
}

bool cloud_sha256_finish(cloud_sha256_ctx_t *ctx, uint8_t out[CLOUD_SHA256_LEN]) {
    if (ctx == nullptr || out == nullptr || !ctx->active) return false;
    size_t out_len = 0;
    psa_status_t st = psa_hash_finish(&ctx->op, out, CLOUD_SHA256_LEN, &out_len);
    ctx->active = false;
    return st == PSA_SUCCESS && out_len == CLOUD_SHA256_LEN;
}

void cloud_sha256_abort(cloud_sha256_ctx_t *ctx) {
    if (ctx == nullptr) return;
    if (ctx->active) {
        psa_hash_abort(&ctx->op);
    }
    ctx->active = false;
    ctx->op = psa_hash_operation_init();
}

bool cloud_ecdsa_p256_verify(const uint8_t *raw_public_key, size_t raw_key_len,
                             const uint8_t *message, size_t message_len,
                             const uint8_t *signature_der, size_t signature_len) {
    if (raw_public_key == nullptr || message == nullptr || signature_der == nullptr ||
        raw_key_len != CLOUD_P256_UNCOMPRESSED_KEY_LEN || signature_len == 0 ||
        signature_len > 256) {
        return false;
    }
    if (!cloud_crypto_init()) return false;

    uint8_t digest[CLOUD_SHA256_LEN];
    size_t digest_len = 0;
    if (psa_hash_compute(PSA_ALG_SHA_256, message, message_len, digest, sizeof(digest),
                         &digest_len) != PSA_SUCCESS ||
        digest_len != CLOUD_SHA256_LEN) {
        return false;
    }

    /* The platform signs canonical manifest bytes with ECDSA P-256/SHA-256 and
     * emits ASN.1 DER (the protocol's signature_b64). PSA's verify_hash takes
     * fixed-width r||s, so normalize the encoding before asking PSA to verify
     * the precomputed SHA-256 digest. */
    uint8_t raw_signature[64];
    if (!cloud_ecdsa_der_to_raw(signature_der, signature_len, raw_signature)) {
        return false;
    }

    psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attr, PSA_KEY_TYPE_ECC_PUBLIC_KEY(PSA_ECC_FAMILY_SECP_R1));
    psa_set_key_bits(&attr, 256);
    psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_VERIFY_HASH);
    psa_set_key_algorithm(&attr, PSA_ALG_ECDSA(PSA_ALG_SHA_256));
    mbedtls_svc_key_id_t key = MBEDTLS_SVC_KEY_ID_INIT;
    if (psa_import_key(&attr, raw_public_key, raw_key_len, &key) != PSA_SUCCESS) {
        psa_reset_key_attributes(&attr);
        return false;
    }
    psa_reset_key_attributes(&attr);

    psa_status_t st = psa_verify_hash(key, PSA_ALG_ECDSA(PSA_ALG_SHA_256), digest, digest_len,
                                      raw_signature, sizeof(raw_signature));
    psa_destroy_key(key);
    return st == PSA_SUCCESS;
}
