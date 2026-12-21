#pragma once

/*
 * HTTPS-only transport helpers.
 * - Certificate + hostname verification via the ESP-IDF CA bundle.
 * - No automatic redirects (signed URLs must not leak to another host).
 * - Media downloads never carry the device Authorization header.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    int status;
    char *body;      /* NUL terminated; nullptr on transport failure */
    size_t body_len;
} cloud_http_response_t;

void cloud_http_response_free(cloud_http_response_t *resp);

/*
 * Send a JSON API request. `method` is "GET" or "POST". `bearer` may be null
 * for enrollment; it is only placed in the Authorization request header.
 * A 2xx or 4xx/5xx HTTP response is returned as ESP_OK (inspect resp->status).
 * Transport/TLS/allocation failures return an error and resp->status == 0.
 */
esp_err_t cloud_http_json(const char *method, const char *url, const char *bearer,
                          const char *request_id, const char *json_body,
                          cloud_http_response_t *resp, int timeout_ms);

typedef esp_err_t (*cloud_http_sink_fn)(const uint8_t *data, size_t len, void *ctx);

/*
 * Stream an HTTPS GET body (no auth header) into a sink.
 * Validates HTTP 200, optional Content-Length against expected_size, exact
 * total length, and never passes more than expected_size bytes to the sink.
 * `status_out` receives the HTTP status (0 on transport failure).
 */
esp_err_t cloud_http_download(const char *url, size_t expected_size,
                              cloud_http_sink_fn sink, void *ctx,
                              size_t *bytes_out, int *status_out, int timeout_ms);

#ifdef __cplusplus
}
#endif
