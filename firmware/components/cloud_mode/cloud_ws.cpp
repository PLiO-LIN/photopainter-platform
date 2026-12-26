#include "cloud_ws.h"

#include <atomic>
#include <cstdio>
#include <cstring>

#include <esp_crt_bundle.h>
#include <esp_event.h>
#include <esp_log.h>
#include <esp_websocket_client.h>
#include <freertos/FreeRTOS.h>

#include "cJSON.h"
#include "cloud_config.h"
#include "cloud_util.h"

namespace {

const char *TAG = "cloud_ws";
constexpr size_t kHintMax = 512;

esp_websocket_client_handle_t s_client = nullptr;
std::atomic<bool> s_connected{false};
std::atomic<bool> s_sync_hint{false};
char s_uri[CLOUD_URL_STORE_MAX + 32];
char s_headers[CLOUD_TOKEN_MAX + 64];
char s_message[kHintMax];

void handle_hint(const char *text, int len) {
    if (text == nullptr || len <= 0 || len >= (int)sizeof(s_message)) return;
    memcpy(s_message, text, (size_t)len);
    s_message[len] = '\0';
    if (strstr(s_message, "sync_now") == nullptr) return;
    cJSON *root = cJSON_Parse(s_message);
    if (root == nullptr) return;
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    if (cJSON_IsString(type) && type->valuestring != nullptr && strcmp(type->valuestring, "sync_now") == 0) {
        s_sync_hint.store(true);
        ESP_LOGI(TAG, "sync_now hint received");
    }
    cJSON_Delete(root);
}

void ws_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *event_data) {
    (void)arg;
    (void)base;
    auto *data = static_cast<esp_websocket_event_data_t *>(event_data);
    switch (event_id) {
        case WEBSOCKET_EVENT_CONNECTED:
            if (!s_connected.exchange(true)) ESP_LOGI(TAG, "connected");
            break;
        case WEBSOCKET_EVENT_DISCONNECTED:
            if (s_connected.exchange(false)) ESP_LOGI(TAG, "disconnected");
            break;
        case WEBSOCKET_EVENT_CLOSED:
            if (s_connected.exchange(false)) {
                ESP_LOGW(TAG, "closed code=%d", data ? data->close_status_code : -1);
            }
            break;
        case WEBSOCKET_EVENT_ERROR:
            if (data != nullptr) {
                ESP_LOGW(TAG, "error type=%d tls=%d http=%d socket=%d",
                         (int)data->error_handle.error_type,
                         (int)data->error_handle.esp_tls_last_esp_err,
                         data->error_handle.esp_ws_handshake_status_code,
                         data->error_handle.esp_transport_sock_errno);
            }
            break;
        case WEBSOCKET_EVENT_DATA:
            if (data == nullptr || data->op_code != 0x01 || data->data_ptr == nullptr ||
                data->data_len <= 0 || data->payload_len <= 0 || data->payload_offset < 0 ||
                data->payload_offset + data->data_len > (int)sizeof(s_message) - 1) {
                break;
            }
            if (data->payload_offset == 0) memset(s_message, 0, sizeof(s_message));
            memcpy(s_message + data->payload_offset, data->data_ptr, (size_t)data->data_len);
            if (data->payload_offset + data->data_len >= data->payload_len && data->fin) {
                handle_hint(s_message, data->payload_len);
            }
            break;
        default:
            break;
    }
}

} // namespace

extern "C" bool cloud_ws_start(const char *base_url, const char *device_token) {
    if (s_client != nullptr) return true;
    if (base_url == nullptr || device_token == nullptr || device_token[0] == '\0') return false;
    if (!cloud_https_url_valid(base_url, false)) {
        ESP_LOGW(TAG, "base URL is not HTTPS; realtime channel disabled");
        return false;
    }
    const size_t base_len = strlen(base_url);
    if (base_len < 9 || base_len + strlen("/device/v1/ws") + 1 > sizeof(s_uri)) return false;
    /* https://host[:port][/prefix] -> wss://host[:port][/prefix]/device/v1/ws */
    int n = snprintf(s_uri, sizeof(s_uri), "wss://%s/device/v1/ws", base_url + 8);
    if (n <= 0 || (size_t)n >= sizeof(s_uri)) return false;
    n = snprintf(s_headers, sizeof(s_headers), "Authorization: Bearer %s\r\n", device_token);
    if (n <= 0 || (size_t)n >= sizeof(s_headers)) {
        memset(s_headers, 0, sizeof(s_headers));
        return false;
    }

    esp_websocket_client_config_t cfg = {};
    cfg.uri = s_uri;
    cfg.headers = s_headers;
    cfg.crt_bundle_attach = esp_crt_bundle_attach;
    cfg.skip_cert_common_name_check = false;
    cfg.disable_auto_reconnect = false;
    cfg.enable_close_reconnect = true;
    /* Reconnect quickly after a brief AP hiccup, but do not hammer a router
     * that is still rebooting. cloud_app stops this client entirely while
     * the station has no IP and restarts it only after Wi-Fi returns. */
    cfg.reconnect_timeout_ms = 5000;
    cfg.network_timeout_ms = 10000;
    cfg.buffer_size = 1024;
    cfg.task_stack = 10240;
    cfg.task_prio = 5;
    /* Keep exactly one application heartbeat (cloud_app, ~48s). The server
     * refreshes presence on text frames only; a protocol-level ping would
     * add a second radio wake-up without refreshing ws_hub.last_activity. */
    cfg.ping_interval_sec = 0;
    cfg.pingpong_timeout_sec = 0;
    cfg.user_agent = "PhotoPainterCloud/" CLOUD_FW_VERSION;

    s_connected.store(false);
    s_sync_hint.store(false);
    esp_websocket_client_handle_t client = esp_websocket_client_init(&cfg);
    memset(s_headers, 0, sizeof(s_headers));
    if (client == nullptr) {
        ESP_LOGW(TAG, "client init failed");
        return false;
    }
    esp_err_t err = esp_websocket_register_events(client, WEBSOCKET_EVENT_ANY, ws_event_handler, nullptr);
    if (err == ESP_OK) err = esp_websocket_client_start(client);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "start failed err=%d", (int)err);
        esp_websocket_client_destroy(client);
        return false;
    }
    s_client = client;
    ESP_LOGI(TAG, "connecting realtime hint channel");
    return true;
}

extern "C" void cloud_ws_stop(void) {
    if (s_client == nullptr) return;
    s_connected.store(false);
    esp_websocket_client_handle_t client = s_client;
    s_client = nullptr;
    esp_websocket_client_stop(client);
    esp_websocket_client_destroy(client);
    ESP_LOGI(TAG, "stopped");
}

extern "C" bool cloud_ws_connected(void) {
    return s_connected.load();
}

extern "C" bool cloud_ws_take_sync_hint(void) {
    return s_sync_hint.exchange(false);
}

extern "C" int cloud_ws_send_text(const char *text, int len, unsigned timeout_ms) {
    if (s_client == nullptr || !s_connected.load() || text == nullptr || len <= 0) return -1;
    return esp_websocket_client_send_text(s_client, text, len, pdMS_TO_TICKS(timeout_ms));
}
