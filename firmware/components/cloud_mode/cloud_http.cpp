#include "cloud_http.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <esp_log.h>

#include "cloud_config.h"
#include "cloud_util.h"

static const char *TAG = "cloud_http";

namespace {

constexpr size_t API_RESPONSE_MAX = 128 * 1024;
constexpr size_t API_REQUEST_MAX = 48 * 1024;

esp_err_t do_request(esp_http_client_method_t method, const char *url, const char *bearer,
                     const char *request_id, const char *json_body, bool download,
                     char *out, size_t out_cap, size_t *out_len, size_t expected_size,
                     cloud_http_sink_fn sink, void *sink_ctx, int timeout_ms,
                     int *status_out) {
    if (out_len) *out_len = 0;
    if (status_out) *status_out = 0;
    if (url == nullptr) return ESP_ERR_INVALID_ARG;
    if (json_body != nullptr && strlen(json_body) > API_REQUEST_MAX) return ESP_ERR_INVALID_SIZE;
    if (!cloud_https_url_valid(url, download)) {
        return ESP_ERR_INVALID_ARG;
    }

    esp_http_client_config_t cfg = {};
    cfg.url = url;
    cfg.method = method;
    cfg.timeout_ms = timeout_ms;
    cfg.disable_auto_redirect = true;
    cfg.max_redirection_count = 0;
    cfg.crt_bundle_attach = esp_crt_bundle_attach;
    cfg.skip_cert_common_name_check = false;
    cfg.buffer_size = 4096;
    cfg.buffer_size_tx = 2048;
    cfg.user_agent = "PhotoPainterCloud/" CLOUD_FW_VERSION;

    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (client == nullptr) return ESP_ERR_NO_MEM;

    esp_err_t err = ESP_OK;
    int write_len = 0;
    if (request_id != nullptr) {
        err = esp_http_client_set_header(client, "X-Request-Id", request_id);
    }
    if (err == ESP_OK && !download) {
        err = esp_http_client_set_header(client, "Accept", "application/json");
    }
    if (err == ESP_OK && json_body != nullptr) {
        err = esp_http_client_set_header(client, "Content-Type", "application/json");
        write_len = (int)strlen(json_body);
    }
    if (err == ESP_OK && bearer != nullptr) {
        std::string auth = std::string("Bearer ") + bearer;
        err = esp_http_client_set_header(client, "Authorization", auth.c_str());
        /* Overwrite stack representation; it is never logged. */
        memset(auth.data(), 0, auth.size());
    }
    if (err != ESP_OK) {
        esp_http_client_cleanup(client);
        return err;
    }

    err = esp_http_client_open(client, write_len);
    if (err != ESP_OK) {
        esp_http_client_cleanup(client);
        return err;
    }

    if (write_len > 0) {
        int sent = 0;
        while (sent < write_len) {
            int n = esp_http_client_write(client, json_body + sent, write_len - sent);
            if (n <= 0) {
                err = ESP_FAIL;
                break;
            }
            sent += n;
        }
    }

    if (err == ESP_OK) {
        int64_t content_len = esp_http_client_fetch_headers(client);
        err = (content_len < 0 && content_len != -1) ? ESP_FAIL : ESP_OK;
        int status = esp_http_client_get_status_code(client);
        if (status_out) *status_out = status;
        if (err == ESP_OK) {
            if (download) {
                if (status != 200) {
                    err = ESP_ERR_INVALID_RESPONSE;
                } else if (content_len >= 0 && (uint64_t)content_len != (uint64_t)expected_size) {
                    ESP_LOGE(TAG, "media content-length mismatch");
                    err = ESP_ERR_INVALID_SIZE;
                }
            } else if (status < 200 || status >= 600 || content_len > (int64_t)API_RESPONSE_MAX) {
                ESP_LOGE(TAG, "API response status=%d length=%lld", status, (long long)content_len);
                err = (content_len > (int64_t)API_RESPONSE_MAX) ? ESP_ERR_INVALID_SIZE
                                                                : ESP_FAIL;
            }
        }
        if (err == ESP_OK) {
            constexpr size_t kChunkBufSize = 4096;
            char *buf = (char *)malloc(kChunkBufSize);
            if (buf == nullptr) {
                err = ESP_ERR_NO_MEM;
            } else {
                size_t total = 0;
                bool overflow = false;
                for (;;) {
                    int want = (int)kChunkBufSize;
                    if (download) {
                        size_t remain = expected_size > total ? expected_size - total : 0;
                        if (remain == 0) {
                            /* Expected bytes are complete; a well-formed response has no more data.
                               Read one extra byte to detect an oversized chunked response. */
                            want = 1;
                        } else if (remain < kChunkBufSize) {
                            want = (int)remain;
                        }
                    } else {
                        size_t remain = out_cap > total + 1 ? out_cap - total - 1 : 0;
                        if (remain == 0) {
                            overflow = true;
                            break;
                        }
                        if (remain < kChunkBufSize) want = (int)remain;
                    }
                    int n = esp_http_client_read(client, buf, want);
                    if (n < 0) {
                        err = ESP_FAIL;
                        break;
                    }
                    if (n == 0) {
                        break;
                    }
                    total += (size_t)n;
                    if (download) {
                        if (total > expected_size) {
                            ESP_LOGE(TAG, "media body exceeded expected size");
                            err = ESP_ERR_INVALID_SIZE;
                            break;
                        }
                        if (sink && sink((const uint8_t *)buf, (size_t)n, sink_ctx) != ESP_OK) {
                            err = ESP_FAIL;
                            break;
                        }
                    } else {
                        if (total >= out_cap) {
                            overflow = true;
                            break;
                        }
                        memcpy(out + total - (size_t)n, buf, (size_t)n);
                    }
                }
                free(buf);
                if (err == ESP_OK && overflow) {
                    ESP_LOGE(TAG, "API response too large");
                    err = ESP_ERR_INVALID_SIZE;
                }
                if (err == ESP_OK && download && total != expected_size) {
                    ESP_LOGE(TAG, "media body incomplete (%u/%u)", (unsigned)total,
                             (unsigned)expected_size);
                    err = ESP_ERR_INVALID_SIZE;
                }
                if (err == ESP_OK && !download) {
                    out[total] = '\0';
                    if (out_len) *out_len = total;
                }
                if (err == ESP_OK && download && out_len) {
                    *out_len = total;
                }
            }
        }
    }
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    return err;
}

} // namespace

void cloud_http_response_free(cloud_http_response_t *resp) {
    if (resp == nullptr) return;
    free(resp->body);
    resp->body = nullptr;
    resp->body_len = 0;
    resp->status = 0;
}

esp_err_t cloud_http_json(const char *method, const char *url, const char *bearer,
                          const char *request_id, const char *json_body,
                          cloud_http_response_t *resp, int timeout_ms) {
    if (resp == nullptr || method == nullptr) return ESP_ERR_INVALID_ARG;
    memset(resp, 0, sizeof(*resp));
    esp_http_client_method_t m;
    if (strcmp(method, "POST") == 0) {
        m = HTTP_METHOD_POST;
    } else if (strcmp(method, "GET") == 0) {
        m = HTTP_METHOD_GET;
    } else {
        return ESP_ERR_INVALID_ARG;
    }
    const size_t cap = API_RESPONSE_MAX + 1;
    char *buf = (char *)malloc(cap);
    if (buf == nullptr) return ESP_ERR_NO_MEM;
    buf[0] = '\0';
    size_t len = 0;
    int status = 0;
    esp_err_t err = do_request(m, url, bearer, request_id, json_body, false, buf, cap, &len,
                              0, nullptr, nullptr, timeout_ms, &status);
    if (err != ESP_OK) {
        free(buf);
        resp->status = status;
        return err;
    }
    resp->status = status;
    resp->body = buf;
    resp->body_len = len;
    return ESP_OK;
}

esp_err_t cloud_http_download(const char *url, size_t expected_size,
                              cloud_http_sink_fn sink, void *ctx,
                              size_t *bytes_out, int *status_out, int timeout_ms) {
    if (expected_size == 0 || expected_size > 32u * 1024u * 1024u) return ESP_ERR_INVALID_ARG;
    size_t len = 0;
    int status = 0;
    esp_err_t err = do_request(HTTP_METHOD_GET, url, nullptr, nullptr, nullptr, true, nullptr, 0,
                               &len, expected_size, sink, ctx, timeout_ms, &status);
    if (bytes_out) *bytes_out = len;
    if (status_out) *status_out = status;
    return err;
}
