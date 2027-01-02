#include "cloud_app.h"

#include <sys/time.h>
#include <strings.h>
#include <ctime>
#include <cstdio>
#include <cstring>
#include <string>

#include "button_bsp.h"
#include "cJSON.h"
#include "cloud_audio.h"
#include "cloud_environment.h"
#include "cloud_config.h"
#include "cloud_crypto.h"
#include "cloud_display.h"
#include "cloud_storage.h"
#include "cloud_http.h"
#include "cloud_ota.h"
#include "cloud_power.h"
#include "cloud_sound.h"
#include "cloud_util.h"
#include "cloud_wifi.h"
#include "cloud_voice.h"
#include "cloud_ws.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_random.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "power_bsp.h"
#include "nvs.h"

namespace {

const char *TAG = "cloud_app";
constexpr int kMaxPendingAcks = 32;
constexpr int64_t kTrialGraceUs = 10LL * 60LL * 1000000LL;
constexpr int kConfirmTimeoutMs = 20000;

char g_base_url[CLOUD_URL_STORE_MAX] = {0};
char g_token[CLOUD_TOKEN_MAX] = {0};
bool g_token_valid = false;
char g_device_uid[32] = {0};
char g_boot_id[20] = {0};
uint32_t g_req_counter = 0;
char g_running_partition[20] = "ota_0";
uint32_t g_running_slot_size = CLOUD_OTA_PARTITION_SIZE;

cloud_settings_t g_settings;
uint32_t g_config_version = 0;
cloud_display_state_t g_display_state;
cloud_enrollment_t g_enrollment;
cloud_power_t g_power;

std::string g_acks[kMaxPendingAcks];
int g_ack_count = 0;

bool g_need_sync = true;
bool g_sync_requested = false;
bool g_display_redrawn_this_sync = false;
bool g_request_reboot = false;
bool g_request_provision_confirm = false;
bool g_enroll_error_notified = false;
int64_t g_next_sync_epoch = 0;
int64_t g_backoff_until = 0;
int g_failures = 0;
bool g_voice_runtime_enabled = false;
bool g_realtime_started = false;
bool g_ws_was_online = false;
/* Latched when a WS connection is established after the 60 s hint window has
 * closed. Such a reconnect may use the remaining 95 s sync/wake budget. */
bool g_ws_grace_after_window = false;
int64_t g_ws_attempt_us = 0;
int64_t g_battery_hint_armed_us = 0;
int64_t g_last_ws_heartbeat_us = 0;
int64_t g_last_power_poll_us = 0;
int64_t g_last_pm_dump_us = 0;
int64_t g_last_wifi_retry_us = 0;
bool g_dnd_active = false;

/* Home routers commonly take 60-90 s to reboot. The reconnect grace is
 * anchored to the last sync/wake and never refreshed by Wi-Fi recovery or a
 * WS loss, so one battery wake can stay up at most this long. */
constexpr int64_t kWsConnectGraceUs = CLOUD_WS_CONNECT_GRACE_US;
constexpr int64_t kStandbyPollUs = 1000000LL;
constexpr int64_t kPowerPollUs = 5LL * 1000000LL;
/* Single application-level keepalive. The server presence TTL is 135 s, so
 * one missed heartbeat is tolerated without two radio wake-ups per minute. */
constexpr int64_t kHeartbeatUs = 48LL * 1000000LL;
constexpr int64_t kWifiRetryIntervalUs = 5LL * 1000000LL;
constexpr int kWifiConnectTimeoutMs = 15000;

bool voice_policy_allowed(const cloud_settings_t &s) {
    /* Both switches are required: disabling native AI or the microphone must
       release the always-armed wake-word/audio path on the next boot. */
    return s.ai_enabled && s.audio_mic_enabled;
}

bool g_trial_pending = false;
bool g_trial_validated = false;
int64_t g_boot_us = 0;
char g_trial_release[96] = {0};
char g_trial_version[64] = {0};

bool g_report_present = false;
char g_report_release[96] = {0};
char g_report_version[64] = {0};
char g_report_state[32] = {0};
bool g_report_queued = false;

// Forward declarations (kept in one translation unit for a small link surface).
void queue_ack_json(cJSON *obj);
void queue_ota_ack(const char *release_id, const char *state, const char *version, int progress,
                   const char *error_code);
void queue_plan_ack(const char *plan_id, const char *frame_id, const char *status,
                    const char *started_at, const char *completed_at, uint32_t refresh_ms,
                    const char *error_code);
bool flush_acks(void);
bool ensure_device_token(void);
void service_provision_button(void);
bool prompt_provisioning_confirmation(void);
bool restore_after_overlay(void);
void handle_buttons(void);
bool process_sync_body(const std::string &body);
void handle_sync_cycle(void);
bool ota_begin_and_flash(const cJSON *ota);
void start_realtime_channel(bool arm_battery_hint);
void clamp_usb_realtime_sync_fallback(void);
void service_realtime_channel(void);
bool realtime_keeps_awake(void);
void maybe_finish_trial(void);
void maybe_rollback_trial(bool force);

std::string make_req_id(const char *prefix) {
    char buf[64];
    snprintf(buf, sizeof(buf), "%s-%s-%08lx-%u", prefix, g_boot_id,
             (unsigned long)esp_random(), (unsigned)(++g_req_counter));
    return std::string(buf);
}

const char *json_str(const cJSON *obj, const char *key) {
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    return cJSON_IsString(it) && it->valuestring != nullptr ? it->valuestring : nullptr;
}

bool json_int(const cJSON *obj, const char *key, int *out) {
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (!cJSON_IsNumber(it)) return false;
    *out = it->valueint;
    return true;
}

bool safe_copy(char *dst, size_t cap, const char *src) {
    if (dst == nullptr || cap == 0) return false;
    dst[0] = '\0';
    if (src == nullptr) return false;
    size_t n = strlen(src);
    if (n == 0 || n >= cap) return false;
    memcpy(dst, src, n + 1);
    return true;
}

bool id_chars_ok(const char *s, size_t max_len) {
    if (s == nullptr) return false;
    size_t n = strlen(s);
    if (n == 0 || n > max_len) return false;
    for (size_t i = 0; i < n; ++i) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
              c == '_' || c == '-' || c == '.' || c == ':')) {
            return false;
        }
    }
    return true;
}

void set_rtc_from_server(const char *iso) {
    int64_t epoch = 0;
    if (!cloud_iso8601_to_epoch(iso, &epoch) || epoch < 1735689600LL) return;
    int64_t now = (int64_t)time(nullptr);
    if (epoch > now + 2 || epoch < now - 2) {
        struct timeval tv = {};
        tv.tv_sec = (time_t)epoch;
        tv.tv_usec = 0;
        settimeofday(&tv, nullptr);
    }
}

int64_t parse_iso_or_zero(const char *iso) {
    int64_t epoch = 0;
    if (iso == nullptr || !cloud_iso8601_to_epoch(iso, &epoch)) return 0;
    return epoch;
}

std::string now_iso(void) {
    char buf[32] = {0};
    cloud_epoch_to_iso8601((int64_t)time(nullptr), buf, sizeof(buf));
    return std::string(buf);
}

bool read_power(bool include_environment = true) {
    PmicSafePower p = {};
    int rc = Custom_PmicReadPowerSafe(&p);
    cloud_power_t np = {};
    np.valid = (rc == 0 && p.status_valid);
    np.usb_present = np.valid && p.vbus_present;
    np.charging = np.valid && p.charging;
    np.battery_present = np.valid && p.battery_present;
    np.battery_percent = (np.valid && p.battery_present && p.battery_percent >= 0 && p.battery_percent <= 100)
                             ? p.battery_percent : -1;
    np.battery_mv = (np.valid && p.battery_present && p.battery_mv >= 2500 && p.battery_mv <= 5000)
                        ? p.battery_mv : -1;
    /* SHTC3 is on this board and is independent of PMIC validity. Reading it
     * takes a conversion and an I2C transaction, so the five-second battery
     * cable poll only refreshes PMIC state; sync snapshots still read env. */
    if (include_environment) {
        np.env_valid = cloud_environment_read(&np.temperature_c, &np.humidity_rh);
    } else {
        np.env_valid = g_power.env_valid;
        np.temperature_c = g_power.temperature_c;
        np.humidity_rh = g_power.humidity_rh;
    }
    if (!np.valid) {
        snprintf(np.error_code, sizeof(np.error_code), "POWER_READ_FAILED");
    } else if (np.battery_present && (np.battery_percent < 0 || np.battery_mv <= 0)) {
        snprintf(np.error_code, sizeof(np.error_code), "BATTERY_GAUGE_UNAVAILABLE");
    } else if (!np.battery_present) {
        snprintf(np.error_code, sizeof(np.error_code), "BATTERY_ABSENT");
    }
    g_power = np;
    return np.valid;
}

bool power_is_usb(void) { return g_power.usb_present || g_power.charging; }

/* ---------------- persistent OTA report (survives trial reboot/rollback) ---------------- */

bool report_save(const char *release_id, const char *version, const char *state) {
    nvs_handle_t h;
    if (nvs_open("ppcloud", NVS_READWRITE, &h) != ESP_OK) return false;
    bool ok = nvs_set_str(h, "rpt_rel", release_id ? release_id : "") == ESP_OK &&
              nvs_set_str(h, "rpt_ver", version ? version : "") == ESP_OK &&
              nvs_set_str(h, "rpt_state", state ? state : "") == ESP_OK;
    if (ok) ok = nvs_commit(h) == ESP_OK;
    nvs_close(h);
    return ok;
}

bool report_load(void) {
    nvs_handle_t h;
    g_report_present = false;
    g_report_queued = false;
    g_report_release[0] = g_report_version[0] = g_report_state[0] = '\0';
    if (nvs_open("ppcloud", NVS_READONLY, &h) != ESP_OK) return false;
    size_t len = sizeof(g_report_release);
    esp_err_t e1 = nvs_get_str(h, "rpt_rel", g_report_release, &len);
    len = sizeof(g_report_version);
    esp_err_t e2 = nvs_get_str(h, "rpt_ver", g_report_version, &len);
    len = sizeof(g_report_state);
    esp_err_t e3 = nvs_get_str(h, "rpt_state", g_report_state, &len);
    nvs_close(h);
    g_report_present = e1 == ESP_OK && e2 == ESP_OK && e3 == ESP_OK && g_report_state[0] != '\0';
    return g_report_present;
}

void report_clear(void) {
    nvs_handle_t h;
    if (nvs_open("ppcloud", NVS_READWRITE, &h) == ESP_OK) {
        nvs_erase_key(h, "rpt_rel");
        nvs_erase_key(h, "rpt_ver");
        nvs_erase_key(h, "rpt_state");
        nvs_commit(h);
        nvs_close(h);
    }
    g_report_present = false;
    g_report_queued = false;
    g_report_release[0] = g_report_version[0] = g_report_state[0] = '\0';
}

/* ---------------- ack queue ---------------- */

void queue_ack_json(cJSON *obj) {
    if (obj == nullptr) return;
    char *s = cJSON_PrintUnformatted(obj);
    cJSON_Delete(obj);
    if (s == nullptr) return;
    if (g_ack_count >= kMaxPendingAcks) {
        g_acks[0] = g_acks[1];
        for (int i = 1; i < kMaxPendingAcks - 1; ++i) g_acks[i] = g_acks[i + 1];
        g_acks[kMaxPendingAcks - 1].clear();
        g_ack_count = kMaxPendingAcks - 1;
    }
    g_acks[g_ack_count++] = s;
    cJSON_free(s);
}

void clear_acks(void) {
    for (int i = 0; i < g_ack_count; ++i) g_acks[i].clear();
    g_ack_count = 0;
}

void drop_sent_acks(int sent) {
    if (sent <= 0) return;
    if (sent > g_ack_count) sent = g_ack_count;
    for (int i = sent; i < g_ack_count; ++i) g_acks[i - sent] = g_acks[i];
    int new_count = g_ack_count - sent;
    for (int i = new_count; i < g_ack_count; ++i) g_acks[i].clear();
    g_ack_count = new_count;
}

void queue_plan_ack(const char *plan_id, const char *frame_id, const char *status,
                    const char *started_at, const char *completed_at, uint32_t refresh_ms,
                    const char *error_code) {
    cJSON *a = cJSON_CreateObject();
    if (a == nullptr) return;
    cJSON_AddStringToObject(a, "kind", "plan");
    cJSON_AddStringToObject(a, "plan_id", plan_id ? plan_id : "");
    cJSON_AddStringToObject(a, "frame_id", frame_id ? frame_id : "");
    cJSON_AddStringToObject(a, "status", status);
    if (started_at && *started_at) cJSON_AddStringToObject(a, "started_at", started_at);
    if (completed_at && *completed_at) cJSON_AddStringToObject(a, "completed_at", completed_at);
    cJSON_AddNumberToObject(a, "refresh_ms", (double)refresh_ms);
    if (error_code && *error_code) cJSON_AddStringToObject(a, "error_code", error_code);
    else cJSON_AddNullToObject(a, "error_code");
    queue_ack_json(a);
}

void queue_ota_ack(const char *release_id, const char *state, const char *version, int progress,
                   const char *error_code) {
    cJSON *a = cJSON_CreateObject();
    if (a == nullptr) return;
    cJSON_AddStringToObject(a, "kind", "ota");
    cJSON_AddStringToObject(a, "release_id", release_id ? release_id : "");
    cJSON_AddStringToObject(a, "state", state);
    cJSON_AddStringToObject(a, "version", version ? version : "");
    cJSON_AddNumberToObject(a, "progress", progress);
    if (error_code && *error_code) cJSON_AddStringToObject(a, "error_code", error_code);
    else cJSON_AddNullToObject(a, "error_code");
    queue_ack_json(a);
}

void queue_config_ack(uint32_t version, bool ok, const char *error_code) {
    cJSON *a = cJSON_CreateObject();
    if (a == nullptr) return;
    cJSON_AddStringToObject(a, "kind", "config");
    cJSON_AddNumberToObject(a, "version", (double)version);
    cJSON_AddStringToObject(a, "status", ok ? "applied" : "failed");
    if (!ok && error_code && *error_code) cJSON_AddStringToObject(a, "error_code", error_code);
    else cJSON_AddNullToObject(a, "error_code");
    queue_ack_json(a);
}

cJSON *acks_array(int count) {
    cJSON *arr = cJSON_CreateArray();
    if (arr == nullptr) return nullptr;
    if (count > g_ack_count) count = g_ack_count;
    for (int i = 0; i < count; ++i) {
        cJSON *it = cJSON_Parse(g_acks[i].c_str());
        if (it != nullptr) cJSON_AddItemToArray(arr, it);
    }
    return arr;
}

/* ---------------- HTTP helpers ---------------- */

struct HttpResult {
    int status = 0;
    std::string body;
};

std::string api_url(const char *path) { return std::string(g_base_url) + path; }

std::string error_field(const std::string &body, const char *key) {
    cJSON *root = cJSON_Parse(body.c_str());
    if (root == nullptr) return std::string();
    std::string out;
    const cJSON *err = cJSON_GetObjectItemCaseSensitive(root, "error");
    if (cJSON_IsObject(err)) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(err, key);
        if (cJSON_IsString(v) && v->valuestring != nullptr) {
            out.assign(v->valuestring);
            if (out.size() > 80) out.resize(80);
        }
    }
    cJSON_Delete(root);
    return out;
}

int retry_after_ms(const std::string &body) {
    cJSON *root = cJSON_Parse(body.c_str());
    if (root == nullptr) return -1;
    int out = -1;
    const cJSON *err = cJSON_GetObjectItemCaseSensitive(root, "error");
    if (cJSON_IsObject(err)) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(err, "retry_after_ms");
        if (cJSON_IsNumber(v)) out = v->valueint;
    }
    cJSON_Delete(root);
    return out;
}

HttpResult api_request(const char *method, const char *path, const char *bearer,
                       const char *request_id, const char *body, int timeout_ms, int retries) {
    HttpResult result;
    std::string url = api_url(path);
    for (int attempt = 0; attempt <= retries; ++attempt) {
        cloud_http_response_t resp = {};
        esp_err_t rc = cloud_http_json(method, url.c_str(), bearer, request_id, body, &resp, timeout_ms);
        if (rc == ESP_OK) {
            result.status = resp.status;
            result.body.assign(resp.body ? resp.body : "", resp.body_len);
            cloud_http_response_free(&resp);
            if (result.status == 429 || result.status == 408 || result.status >= 500) {
                if (attempt < retries) {
                    int wait_ms = 800 * (attempt + 1);
                    if (result.status == 429) {
                        int ra = retry_after_ms(result.body);
                        if (ra > 0) wait_ms = ra > 5000 ? 5000 : ra;
                        if (wait_ms < 300) wait_ms = 300;
                    }
                    vTaskDelay(pdMS_TO_TICKS(wait_ms));
                    continue;
                }
            }
            return result;
        }
        cloud_http_response_free(&resp);
        result.status = 0;
        result.body.clear();
        if (attempt < retries) vTaskDelay(pdMS_TO_TICKS(1000 * (attempt + 1)));
    }
    return result;
}

bool handle_auth_response(const HttpResult &r, int64_t *next_retry_epoch) {
    if (r.status == 401) {
        std::string code = error_field(r.body, "code");
        ESP_LOGW(TAG, "auth rejected code=%s", code.c_str());
        if (code == "DEVICE_REVOKED" || code == "AUTH_INVALID") {
            /* Backend unbind clears device_token_hash, so the next request is
             * AUTH_INVALID rather than DEVICE_REVOKED. Neither token can ever
             * authenticate again: drop it and allow fresh enrollment after the
             * server-side unbind. */
            cloud_device_token_clear();
            g_token[0] = '\0';
            g_token_valid = false;
            clear_acks();
            if (g_report_present) g_report_queued = false;
            ESP_LOGW(TAG, "device token rejected (%s); token cleared for re-enrollment", code.c_str());
        }
        if (next_retry_epoch) *next_retry_epoch = (int64_t)time(nullptr) + 30;
        return true;
    }
    if (r.status == 403) {
        std::string code = error_field(r.body, "code");
        ESP_LOGW(TAG, "device rejected status=403 code=%s; token retained", code.c_str());
        if (next_retry_epoch) *next_retry_epoch = (int64_t)time(nullptr) + 900;
        return true;
    }
    return false;
}

bool flush_acks(void) {
    if (g_ack_count == 0) return true;
    if (!g_token_valid || g_base_url[0] == '\0') return false;
    cJSON *root = cJSON_CreateObject();
    if (root == nullptr) return false;
    std::string rid = make_req_id("ack");
    cJSON_AddNumberToObject(root, "protocol", CLOUD_PROTOCOL_VERSION);
    cJSON_AddStringToObject(root, "request_id", rid.c_str());
    cJSON *arr = acks_array(g_ack_count);
    if (arr) cJSON_AddItemToObject(root, "acks", arr);
    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (body == nullptr) return false;
    int sent = g_ack_count;
    HttpResult r = api_request("POST", "/device/v1/ack", g_token, rid.c_str(), body, 15000, 1);
    cJSON_free(body);
    if (r.status == 200) {
        drop_sent_acks(sent);
        cJSON *ack_resp = cJSON_Parse(r.body.c_str());
        if (ack_resp != nullptr) {
            if (cJSON_IsObject(ack_resp)) {
                set_rtc_from_server(json_str(ack_resp, "server_time"));
                int64_t next_epoch = parse_iso_or_zero(json_str(ack_resp, "next_sync_at"));
                if (next_epoch > 0) {
                    g_next_sync_epoch = next_epoch;
                }
            }
            cJSON_Delete(ack_resp);
        }
        return true;
    }
    if (r.status == 401 || r.status == 403) {
        int64_t retry = 0;
        handle_auth_response(r, &retry);
        if (g_token_valid) g_backoff_until = retry;
    }
    ESP_LOGW(TAG, "ack flush failed status=%d; %d ack(s) retained", r.status, g_ack_count);
    return false;
}

void add_capabilities(cJSON *parent) {
    cJSON *caps = cJSON_CreateObject();
    if (caps == nullptr) return;
    cJSON_AddBoolToObject(caps, "e6r1", true);
    cJSON_AddBoolToObject(caps, "ogg_opus", true);
    cJSON_AddBoolToObject(caps, "wss_hint", true);
    cJSON_AddBoolToObject(caps, "ota", true);
    cJSON_AddNumberToObject(caps, "max_frame_bytes", 192032);
    cJSON_AddNumberToObject(caps, "ota_slot_bytes", (double)g_running_slot_size);
    cJSON_AddItemToObject(parent, "capabilities", caps);
}

void add_firmware(cJSON *parent) {
    cJSON *fw = cJSON_CreateObject();
    if (fw == nullptr) return;
    cJSON_AddStringToObject(fw, "version", CLOUD_FW_VERSION);
    cJSON_AddStringToObject(fw, "build", CLOUD_FW_BUILD);
    cJSON_AddStringToObject(fw, "partition", g_running_partition);
    cJSON_AddStringToObject(fw, "boot_id", g_boot_id);
    cJSON_AddItemToObject(parent, "firmware", fw);
}

std::string build_sync_body(const char *request_id, int *acks_added, bool include_report) {
    cJSON *root = cJSON_CreateObject();
    if (root == nullptr) return std::string();
    cJSON_AddNumberToObject(root, "protocol", CLOUD_PROTOCOL_VERSION);
    cJSON_AddStringToObject(root, "request_id", request_id);
    add_firmware(root);
    add_capabilities(root);

    cJSON *power = cJSON_CreateObject();
    cJSON_AddStringToObject(power, "source", power_is_usb() ? "usb" : "battery");
    if (g_power.battery_percent >= 0) cJSON_AddNumberToObject(power, "battery_percent", g_power.battery_percent);
    else cJSON_AddNullToObject(power, "battery_percent");
    if (g_power.battery_mv > 0) cJSON_AddNumberToObject(power, "battery_mv", g_power.battery_mv);
    else cJSON_AddNullToObject(power, "battery_mv");
    if (g_power.valid) cJSON_AddBoolToObject(power, "charging", g_power.charging);
    else cJSON_AddNullToObject(power, "charging");
    if (g_power.error_code[0]) cJSON_AddStringToObject(power, "error_code", g_power.error_code);
    cJSON_AddItemToObject(root, "power", power);
    if (g_power.env_valid) {
        cJSON *environment = cJSON_CreateObject();
        cJSON_AddNumberToObject(environment, "temperature_c", g_power.temperature_c);
        cJSON_AddNumberToObject(environment, "humidity_rh", g_power.humidity_rh);
        cJSON_AddStringToObject(environment, "source", "shtc3");
        cJSON_AddItemToObject(root, "environment", environment);
    }

    cJSON *network = cJSON_CreateObject();
    cJSON_AddNumberToObject(network, "wifi_rssi", cloud_wifi_rssi());
    char ip[16] = {0};
    cloud_wifi_get_ip(ip, sizeof(ip));
    cJSON_AddStringToObject(network, "ip", ip);
    cJSON_AddItemToObject(root, "network", network);

    cJSON *state = cJSON_CreateObject();
    cJSON_AddNumberToObject(state, "config_applied_version", g_config_version);
    if (g_display_state.plan_id[0]) cJSON_AddStringToObject(state, "current_plan_id", g_display_state.plan_id);
    else cJSON_AddNullToObject(state, "current_plan_id");
    if (g_display_state.frame_id[0]) cJSON_AddStringToObject(state, "current_frame_id", g_display_state.frame_id);
    else cJSON_AddNullToObject(state, "current_frame_id");
    if (g_display_state.asset_id[0]) cJSON_AddStringToObject(state, "current_asset_id", g_display_state.asset_id);
    else cJSON_AddNullToObject(state, "current_asset_id");
    if (g_display_state.last_refresh_at[0]) cJSON_AddStringToObject(state, "last_refresh_at", g_display_state.last_refresh_at);
    else cJSON_AddNullToObject(state, "last_refresh_at");
    cJSON_AddStringToObject(state, "display", "idle");
    cJSON_AddNumberToObject(state, "uptime_s", (double)(esp_timer_get_time() / 1000000LL));
#if CONFIG_CLOUD_POWER_DIAGNOSTICS
    cJSON_AddNumberToObject(state, "free_heap_bytes", (double)cloud_power_diag_sample());
#else
    cJSON_AddNumberToObject(state, "free_heap_bytes", (double)esp_get_free_heap_size());
#endif
    cJSON_AddItemToObject(root, "state", state);
    cJSON *storage = static_cast<cJSON *>(cloud_display_storage_report_json());
    if (storage != nullptr) cJSON_AddItemToObject(root, "storage", storage);

    int added = 0;
    if (include_report && g_report_present && !g_report_queued && !g_trial_pending) {
        queue_ota_ack(g_report_release, g_report_state, g_report_version, 100, nullptr);
        g_report_queued = true;
    }
    cJSON *acks = acks_array(g_ack_count);
    if (acks) {
        added = cJSON_GetArraySize(acks);
        cJSON_AddItemToObject(root, "acks", acks);
    }
    cJSON_AddItemToObject(root, "telemetry", cJSON_CreateArray());
    if (acks_added) *acks_added = added;
    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (body == nullptr) return std::string();
    std::string s(body);
    cJSON_free(body);
    return s;
}

/* ---------------- screen overlays ---------------- */

bool restore_after_overlay(void) {
    if (g_display_state.frame_id[0] == '\0' || g_display_state.sha256[0] == '\0') return false;
    char err[48] = {0};
    uint32_t ms = 0;
    if (cloud_display_reapply_stage(g_display_state.frame_id, g_display_state.sha256, &ms, err, sizeof(err))) return true;
    if (cloud_display_cached_show(g_display_state.frame_id, g_display_state.sha256, &ms, err, sizeof(err))) return true;
    /* A card-library frame is durable on SD but is not part of the rolling
     * offline cache. After an OTA trial/pairing overlay it must be restored
     * from the verified library copy, otherwise the "正在验证新固件" screen
     * would remain on the panel until the next scheduled picture change. */
    cloud_frame_t library_frame = {};
    snprintf(library_frame.frame_id, sizeof(library_frame.frame_id), "%s", g_display_state.frame_id);
    snprintf(library_frame.asset_id, sizeof(library_frame.asset_id), "%s", g_display_state.asset_id);
    snprintf(library_frame.sha256, sizeof(library_frame.sha256), "%s", g_display_state.sha256);
    library_frame.byte_size = 192032;
    if (cloud_display_library_show(&library_frame, &ms, err, sizeof(err))) {
        ESP_LOGI(TAG, "overlay restored from verified card library");
        return true;
    }
    ESP_LOGW(TAG, "overlay restore failed (%s); keeping current screen", err);
    return false;
}

/* ---------------- display descriptors ---------------- */

bool parse_frame_desc(const cJSON *f, cloud_frame_t *out, char *err, size_t err_size) {
    if (err && err_size) err[0] = '\0';
    memset(out, 0, sizeof(*out));
    if (!cJSON_IsObject(f)) {
        if (err) snprintf(err, err_size, "FRAME_DESC_INVALID");
        return false;
    }
    const char *frame_id = json_str(f, "frame_id");
    const char *asset_id = json_str(f, "asset_id");
    const char *format = json_str(f, "format");
    const char *sha = json_str(f, "sha256");
    const char *url = json_str(f, "url");
    const char *exp = nullptr;
    int width = 0, height = 0, bpp = 0, byte_size = 0;
    if (frame_id == nullptr || !cloud_frame_id_valid(frame_id)) goto bad;
    if (asset_id != nullptr && !id_chars_ok(asset_id, CLOUD_ID_MAX - 1)) goto bad;
    if (format == nullptr || strcmp(format, "E6R1") != 0) goto bad;
    if (!json_int(f, "width", &width) || width != 800 || !json_int(f, "height", &height) || height != 480 ||
        !json_int(f, "bpp", &bpp) || bpp != 4 || !json_int(f, "byte_size", &byte_size) ||
        byte_size != 192032) goto bad;
    if (sha == nullptr || !cloud_sha256_hex_valid(sha)) goto bad;
    if (url == nullptr || strlen(url) >= CLOUD_MEDIA_URL_MAX || !cloud_https_url_valid(url, true)) goto bad;
    exp = json_str(f, "expires_at");
    if (exp != nullptr && *exp) {
        int64_t e = parse_iso_or_zero(exp);
        if (e <= 0) goto bad;
        if ((int64_t)time(nullptr) > e + 5) {
            if (err) snprintf(err, err_size, "FRAME_URL_EXPIRED");
            return false;
        }
    }
    if (!safe_copy(out->frame_id, sizeof(out->frame_id), frame_id) ||
        !safe_copy(out->sha256, sizeof(out->sha256), sha) ||
        !safe_copy(out->url, sizeof(out->url), url)) goto bad;
    if (asset_id != nullptr) safe_copy(out->asset_id, sizeof(out->asset_id), asset_id);
    out->byte_size = (uint32_t)byte_size;
    return true;
bad:
    if (err) snprintf(err, err_size, "FRAME_DESC_INVALID");
    return false;
}

void apply_config(const cJSON *config) {
    if (!cJSON_IsObject(config)) return;
    cloud_settings_t ns = {};
    uint32_t ver = 0;
    const char *err = "CONFIG_INVALID";
    cloud_config_result_t r = cloud_config_parse(config, &ns, &ver, &err);
    if (r == CLOUD_CONFIG_OK) {
        if (!cloud_settings_save(&ns, ver)) {
            /* Do not claim the config is applied if the new settings did not
             * reach NVS. Keep the previous runtime settings and ask the server
             * to retry; claiming success here would strand a reboot at old
             * values while the server believed the new version was active. */
            queue_config_ack(ver, false, "CONFIG_PERSIST_FAILED");
            ESP_LOGE(TAG, "config v%lu save failed; old settings retained",
                     (unsigned long)ver);
            return;
        }
        g_settings = ns;
        g_config_version = ver;
        cloud_sound_set_policy(ns.audio_speaker_enabled, ns.audio_prompt_tone, ns.audio_volume);
        bool voice_now = voice_policy_allowed(ns);
        if (voice_now != g_voice_runtime_enabled) {
            g_voice_runtime_enabled = voice_now;
            g_request_reboot = true;
            ESP_LOGI(TAG, "voice policy changed (ai=%d mic=%d); restarting to apply audio power state",
                     (int)ns.ai_enabled, (int)ns.audio_mic_enabled);
        } else if (g_voice_runtime_enabled) {
            uint8_t voice_vol = ns.audio_speaker_enabled
                                    ? (uint8_t)(ns.audio_volume > 100 ? 100 : ns.audio_volume)
                                    : 0;
            cloud_voice_set_volume(voice_vol);
        }
        cloud_display_set_cache_limit(g_settings.offline_enabled ? g_settings.cache_count : 0);
        queue_config_ack(ver, true, nullptr);
        ESP_LOGI(TAG, "config v%lu applied (cache=%lu)", (unsigned long)ver,
                 (unsigned long)g_settings.cache_count);
    } else {
        uint32_t v = 0;
        const cJSON *vv = cJSON_GetObjectItemCaseSensitive(config, "version");
        if (cJSON_IsNumber(vv) && vv->valuedouble >= 0 && vv->valuedouble <= 4294967295.0 &&
            vv->valuedouble == (double)(uint32_t)vv->valuedouble) {
            v = (uint32_t)vv->valuedouble;
        }
        const char *token = (r == CLOUD_CONFIG_ERR_UNSUPPORTED) ? "CONFIG_UNSUPPORTED" : "CONFIG_INVALID";
        if (err && (!strcmp(err, "CONFIG_UNSUPPORTED") || !strcmp(err, "CONFIG_INVALID"))) token = err;
        queue_config_ack(v, false, token);
        ESP_LOGW(TAG, "config v%lu rejected: %s; old settings retained", (unsigned long)v, token);
    }
}

void process_display(const cJSON *display) {
    if (!cJSON_IsObject(display)) return;
    const char *action = json_str(display, "action");
    const char *plan_id = json_str(display, "plan_id");
    if (action == nullptr) return;
    if (strcmp(action, "keep") == 0) return;
    if (plan_id == nullptr || !id_chars_ok(plan_id, CLOUD_ID_MAX - 1)) {
        ESP_LOGW(TAG, "display action=%s without a valid plan_id; ignored", action);
        return;
    }
    const cJSON *frame_obj = cJSON_GetObjectItemCaseSensitive(display, "frame");
    bool is_render = strcmp(action, "render") == 0;
    if (is_render) {
        const cJSON *job = cJSON_GetObjectItemCaseSensitive(display, "render_job");
        const char *job_id = json_str(job, "job_id");
        if (job_id == nullptr || !id_chars_ok(job_id, 90)) {
            queue_plan_ack(plan_id, nullptr, "failed", nullptr, nullptr, 0, "RENDER_JOB_INVALID");
            return;
        }
        char path[160];
        snprintf(path, sizeof(path), "/device/v1/render-jobs/%s", job_id);
        int64_t deadline = (int64_t)time(nullptr) + 9;
        bool got = false;
        for (int i = 0; i < 6; ++i) {
            std::string rid = make_req_id("rend");
            HttpResult rr = api_request("GET", path, g_token, rid.c_str(), nullptr, 8000, 0);
            if (rr.status == 200) {
                cJSON *root = cJSON_Parse(rr.body.c_str());
                const char *st = json_str(root, "status");
                if (st && strcmp(st, "ready") == 0) {
                    frame_obj = cJSON_GetObjectItemCaseSensitive(root, "frame");
                    if (frame_obj == nullptr) {
                        cJSON_Delete(root);
                        queue_plan_ack(plan_id, nullptr, "failed", nullptr, nullptr, 0, "RENDER_FRAME_MISSING");
                        return;
                    }
                    /* Keep the parsed root alive through download by copying into a detached tree. */
                    cJSON *copy = cJSON_Duplicate(frame_obj, 1);
                    cJSON_Delete(root);
                    frame_obj = copy;
                    got = true;
                    break;
                }
                int pa = 1000;
                json_int(root, "poll_after_ms", &pa);
                cJSON_Delete(root);
                if (st == nullptr || strcmp(st, "pending") != 0) break;
                if (pa < 300) pa = 300;
                if (pa > 2000) pa = 2000;
                if ((int64_t)time(nullptr) >= deadline) break;
                vTaskDelay(pdMS_TO_TICKS(pa));
                continue;
            }
            if (rr.status == 404 || rr.status == 410) break;
            vTaskDelay(pdMS_TO_TICKS(700));
        }
        if (!got) {
            queue_plan_ack(plan_id, nullptr, "failed", nullptr, nullptr, 0,
                           "RENDER_TIMEOUT");
            return;
        }
        /* frame_obj owns a duplicate; freed below. */
    }
    if (frame_obj == nullptr || !cJSON_IsObject(frame_obj)) {
        if (is_render && frame_obj) cJSON_Delete(const_cast<cJSON *>(frame_obj));
        queue_plan_ack(plan_id, nullptr, "failed", nullptr, nullptr, 0, "FRAME_DESC_MISSING");
        return;
    }

    cloud_frame_t frame = {};
    char ferr[48] = {0};
    bool desc_ok = parse_frame_desc(frame_obj, &frame, ferr, sizeof(ferr));
    if (is_render) cJSON_Delete(const_cast<cJSON *>(frame_obj));
    if (!desc_ok) {
        queue_plan_ack(plan_id, nullptr, "failed", nullptr, nullptr, 0, ferr);
        return;
    }

    bool same = g_display_state.frame_id[0] && strcmp(g_display_state.frame_id, frame.frame_id) == 0 &&
                strcmp(g_display_state.sha256, frame.sha256) == 0;
    std::string started = now_iso();
    uint32_t refresh_ms = 0;
    bool ok = same;
    char err[48] = {0};
    if (!same) {
        /* A frame already durable in the user-managed card library is loaded
         * locally after SHA-256 verification: zero network traffic and no
         * repeated HTTPS download of the same 192 KiB payload. */
        ok = cloud_display_library_show(&frame, &refresh_ms, err, sizeof(err));
        if (ok) {
            ESP_LOGI(TAG, "plan %s applied from card library (no download)", plan_id);
        } else {
            if (strcmp(err, "LIBRARY_MISS") != 0 && strcmp(err, "LIBRARY_SD_UNAVAILABLE") != 0) {
                ESP_LOGW(TAG, "card library read rejected (%s); falling back to HTTPS", err);
            }
            for (int attempt = 0; attempt < 2; ++attempt) {
                err[0] = '\0';
                ok = cloud_display_download_show(&frame, &refresh_ms, err, sizeof(err));
                if (ok) break;
                if (strcmp(err, "FRAME_HTTP") != 0 && strcmp(err, "FRAME_DOWNLOAD") != 0) break;
                vTaskDelay(pdMS_TO_TICKS(700));
            }
        }
    } else {
        refresh_ms = 0;
        ESP_LOGI(TAG, "plan %s reuses already-applied frame; no panel refresh", plan_id);
    }
    if (ok && !same) g_display_redrawn_this_sync = true;
    std::string completed = now_iso();
    if (ok) {
        snprintf(g_display_state.plan_id, sizeof(g_display_state.plan_id), "%s", plan_id);
        snprintf(g_display_state.frame_id, sizeof(g_display_state.frame_id), "%s", frame.frame_id);
        snprintf(g_display_state.asset_id, sizeof(g_display_state.asset_id), "%s", frame.asset_id);
        snprintf(g_display_state.sha256, sizeof(g_display_state.sha256), "%s", frame.sha256);
        g_display_state.last_refresh_epoch = (int64_t)time(nullptr);
        cloud_epoch_to_iso8601(g_display_state.last_refresh_epoch, g_display_state.last_refresh_at,
                               sizeof(g_display_state.last_refresh_at));
        g_display_state.refresh_ms = refresh_ms;
        bool saved = cloud_display_state_save(&g_display_state);
        queue_plan_ack(plan_id, frame.frame_id, "applied", started.c_str(), completed.c_str(),
                       refresh_ms, nullptr);
        ESP_LOGI(TAG, "plan %s applied refresh_ms=%lu saved=%d", plan_id, (unsigned long)refresh_ms, (int)saved);
    } else {
        queue_plan_ack(plan_id, frame.frame_id, "failed", started.c_str(), completed.c_str(), 0,
                       err[0] ? err : "FRAME_DOWNLOAD");
        ESP_LOGW(TAG, "plan %s failed: %s (old frame retained)", plan_id, err[0] ? err : "FRAME_DOWNLOAD");
    }
}

void process_prefetch(const cJSON *prefetch) {
    /* Explicit card uploads are independent of the rolling offline display
     * cache. They live in a separate durable library and are never evicted. */
    if (!cJSON_IsObject(prefetch)) return;
    const cJSON *frames = cJSON_GetObjectItemCaseSensitive(prefetch, "frames");
    if (!cJSON_IsArray(frames)) return;
    int limit = 4;
    int n = cJSON_GetArraySize(frames);
    if (n > limit) n = limit;
    for (int i = 0; i < n; ++i) {
        const cJSON *fo = cJSON_GetArrayItem(frames, i);
        cloud_frame_t f = {};
        char err[48] = {0};
        if (!parse_frame_desc(fo, &f, err, sizeof(err))) continue;
        const cJSON *target = cJSON_GetObjectItemCaseSensitive(fo, "target");
        if (!cJSON_IsString(target) || strcmp(target->valuestring, "library") != 0) {
            int cache_count = 8;
            json_int(prefetch, "cache_count", &cache_count);
            char legacy_err[48] = {0};
            if (!cloud_display_prefetch_cache(&f, (uint32_t)(cache_count < 1 ? 1 : cache_count),
                                              legacy_err, sizeof(legacy_err))) {
                ESP_LOGW(TAG, "offline cache prefetch skipped frame (reason=%s)", legacy_err);
            }
            continue;
        }
        char perr[48] = {0};
        bool stored = cloud_display_library_upload(&f, perr, sizeof(perr));
        cJSON *ack = cJSON_CreateObject();
        if (ack != nullptr) {
            cJSON_AddStringToObject(ack, "kind", "card");
            cJSON_AddStringToObject(ack, "frame_id", f.frame_id);
            cJSON_AddStringToObject(ack, "asset_id", f.asset_id);
            cJSON_AddStringToObject(ack, "sha256", f.sha256);
            cJSON_AddStringToObject(ack, "status", stored ? "stored" : "failed");
            if (!stored) cJSON_AddStringToObject(ack, "error_code", perr[0] ? perr : "CARD_STORE_FAILED");
            queue_ack_json(ack);
        }
        if (!stored) {
            ESP_LOGW(TAG, "prefetch skipped frame (reason=%s)", perr);
        }
    }
}

/*
 * phase before_display: play_when=="now" clips (voice-only takeovers /
 * announcements) are played before the e-paper refresh.
 * phase after display: "after_display" clips and "button"-only clips are
 * handled after the display outcome is known. Button-only clips are fetched
 * and retained but not played; they are available to the physical play_voice
 * action and are acknowledged skipped so the server does not reoffer them.
 */
void process_audio(const cJSON *clips, bool before_display) {
    if (!cJSON_IsArray(clips)) return;
    int n = cJSON_GetArraySize(clips);
    if (n > 8) n = 8;
    for (int i = 0; i < n; ++i) {
        const cJSON *clip = cJSON_GetArrayItem(clips, i);
        if (!cJSON_IsObject(clip)) continue;
        const char *delivery_id = json_str(clip, "delivery_id");
        const char *url = json_str(clip, "url");
        const char *fmt = json_str(clip, "format");
        const char *sha = json_str(clip, "sha256");
        const char *play_when = json_str(clip, "play_when");
        const char *attach = json_str(clip, "attach_frame_id");
        const char *exp = json_str(clip, "expires_at");
        int byte_size = 0;
        json_int(clip, "byte_size", &byte_size);
        bool is_now = play_when && strcmp(play_when, "now") == 0;
        bool is_after = play_when && strcmp(play_when, "after_display") == 0;
        bool is_button = play_when && strcmp(play_when, "button") == 0;
        if (before_display != is_now) continue;
        if (delivery_id == nullptr || !id_chars_ok(delivery_id, 90)) continue;
        cJSON *ack = cJSON_CreateObject();
        if (ack == nullptr) continue;
        cJSON_AddStringToObject(ack, "kind", "audio");
        cJSON_AddStringToObject(ack, "delivery_id", delivery_id);
        const char *status = "failed";
        const char *err_token = nullptr;
        if (!is_now && !is_after && !is_button) {
            err_token = "AUDIO_DESCRIPTOR_INVALID";
        } else if (!g_settings.audio_speaker_enabled) {
            status = "skipped";
            err_token = "SPEAKER_DISABLED";
        } else if (is_after && attach && *attach &&
                   strcmp(attach, g_display_state.frame_id) != 0) {
            status = "skipped";
            err_token = "FRAME_MISMATCH";
        } else if (is_after && attach && *attach &&
                   !g_settings.audio_auto_play_photo_voice) {
            status = "skipped";
            err_token = "AUTO_PLAY_DISABLED";
        } else if (is_button && attach && *attach &&
                   strcmp(attach, g_display_state.frame_id) != 0) {
            status = "skipped";
            err_token = "FRAME_MISMATCH";
        } else if (fmt == nullptr || strcmp(fmt, "ogg_opus") != 0 || url == nullptr ||
                   !cloud_https_url_valid(url, true) || byte_size < 4 || byte_size > 2 * 1024 * 1024 ||
                   sha == nullptr || !cloud_sha256_hex_valid(sha)) {
            err_token = "AUDIO_DESCRIPTOR_INVALID";
        } else if (exp && *exp && parse_iso_or_zero(exp) > 0 && (int64_t)time(nullptr) > parse_iso_or_zero(exp) + 5) {
            err_token = "AUDIO_EXPIRED";
        } else if (is_button) {
            char aerr[32] = {0};
            if (cloud_audio_fetch_url(url, (uint32_t)byte_size, sha, aerr, sizeof(aerr))) {
                status = "skipped";
                err_token = "PLAY_ON_BUTTON";
            } else {
                err_token = aerr[0] ? aerr : "AUDIO_FETCH_FAILED";
            }
        } else {
            char aerr[32] = {0};
            bool played = cloud_audio_play_url(url, (uint32_t)byte_size, sha,
                                               (int)g_settings.audio_volume, aerr, sizeof(aerr));
            if (played) {
                status = "played";
            } else {
                status = "failed";
                err_token = aerr[0] ? aerr : "AUDIO_PLAY_FAILED";
            }
        }
        cJSON_AddStringToObject(ack, "status", status);
        if (err_token && *err_token) cJSON_AddStringToObject(ack, "error_code", err_token);
        else cJSON_AddNullToObject(ack, "error_code");
        queue_ack_json(ack);
        if (strcmp(status, "played") == 0) ESP_LOGI(TAG, "audio delivery played");
        else ESP_LOGW(TAG, "audio delivery %s (%s)", status, err_token ? err_token : "");
    }
}

/* ---------------- commands ---------------- */

std::string g_seen_commands[16];
int g_seen_count = 0;

bool command_seen(const char *id) {
    for (int i = 0; i < g_seen_count; ++i)
        if (g_seen_commands[i] == id) return true;
    if (g_seen_count >= 16) {
        for (int i = 1; i < 16; ++i) g_seen_commands[i - 1] = g_seen_commands[i];
        g_seen_count = 15;
    }
    g_seen_commands[g_seen_count++] = id;
    return false;
}

void process_commands(const cJSON *commands) {
    if (!cJSON_IsArray(commands)) return;
    int n = cJSON_GetArraySize(commands);
    if (n > 16) n = 16;
    for (int i = 0; i < n; ++i) {
        const cJSON *cmd = cJSON_GetArrayItem(commands, i);
        if (!cJSON_IsObject(cmd)) continue;
        const char *id = json_str(cmd, "id");
        const char *type = json_str(cmd, "type");
        const char *expires = json_str(cmd, "expires_at");
        if (id == nullptr || !id_chars_ok(id, 90) || type == nullptr) continue;
        if (command_seen(id)) continue;
        const cJSON *payload = cJSON_GetObjectItemCaseSensitive(cmd, "payload");
        cJSON *ack = cJSON_CreateObject();
        if (ack == nullptr) continue;
        cJSON_AddStringToObject(ack, "kind", "command");
        cJSON_AddStringToObject(ack, "command_id", id);
        cJSON *result = cJSON_CreateObject();
        cJSON_AddItemToObject(ack, "result", result);
        bool expired = false;
        if (expires && *expires) {
            int64_t e = parse_iso_or_zero(expires);
            if (e > 0 && (int64_t)time(nullptr) > e) expired = true;
        }
        if (expired) {
            cJSON_AddStringToObject(ack, "status", "expired");
            cJSON_AddStringToObject(ack, "error_code", "COMMAND_EXPIRED");
        } else if (strcmp(type, "display.refresh") == 0) {
            bool redrawn = false;
            if (g_display_state.frame_id[0] && !g_display_redrawn_this_sync) {
                redrawn = restore_after_overlay();
            }
            cJSON_AddStringToObject(ack, "status", "ok");
            cJSON_AddBoolToObject(result, "refreshed", redrawn);
            g_sync_requested = true;
            g_need_sync = true;
            g_next_sync_epoch = 0;
        } else if (strcmp(type, "display.test_pattern") == 0) {
            if (cloud_display_test_pattern()) {
                cJSON_AddStringToObject(ack, "status", "ok");
                cJSON_AddBoolToObject(result, "shown", true);
                /* Keep the six-colour bars visible briefly, then restore the
                 * frame that was on screen before the overlay. */
                vTaskDelay(pdMS_TO_TICKS(5000));
                restore_after_overlay();
                g_sync_requested = true;
                g_need_sync = true;
                g_next_sync_epoch = 0;
            } else {
                cJSON_AddStringToObject(ack, "status", "failed");
                cJSON_AddStringToObject(result, "reason", "DISPLAY_UNAVAILABLE");
                cJSON_AddStringToObject(ack, "error_code", "DISPLAY_UNAVAILABLE");
            }
        } else if (strcmp(type, "cache.clear") == 0) {
            CloudStorageLease sd;
            cloud_cache_clear();
            if (sd.ok()) {
                cJSON_AddStringToObject(ack, "status", "ok");
                cJSON_AddBoolToObject(result, "cleared", true);
            } else {
                cJSON_AddStringToObject(ack, "status", "failed");
                cJSON_AddBoolToObject(result, "cleared", false);
                cJSON_AddStringToObject(ack, "error_code", "SD_UNAVAILABLE");
            }
            g_next_sync_epoch = (int64_t)time(nullptr) + 2;
        } else if (strcmp(type, "storage.delete") == 0) {
            const char *frame_id = json_str(payload, "frame_id");
            const char *sha = json_str(payload, "sha256");
            char derr[48] = {0};
            bool deleted = frame_id != nullptr && sha != nullptr &&
                           cloud_display_library_delete(frame_id, sha, derr, sizeof(derr));
            if (deleted) {
                cJSON_AddStringToObject(ack, "status", "ok");
                cJSON_AddBoolToObject(result, "deleted", true);
                if (frame_id) cJSON_AddStringToObject(result, "frame_id", frame_id);
            } else {
                cJSON_AddStringToObject(ack, "status", "failed");
                cJSON_AddBoolToObject(result, "deleted", false);
                cJSON_AddStringToObject(ack, "error_code", derr[0] ? derr : "SD_DELETE_FAILED");
            }
            g_next_sync_epoch = (int64_t)time(nullptr) + 2;
        } else if (strcmp(type, "storage.clear") == 0) {
            char cerr[48] = {0};
            int removed = cloud_display_library_clear(cerr, sizeof(cerr));
            if (removed >= 0) {
                cJSON_AddStringToObject(ack, "status", "ok");
                cJSON_AddNumberToObject(result, "removed", removed);
            } else {
                cJSON_AddStringToObject(ack, "status", "failed");
                cJSON_AddStringToObject(ack, "error_code", cerr[0] ? cerr : "SD_CLEAR_FAILED");
            }
            g_next_sync_epoch = (int64_t)time(nullptr) + 2;
        } else if (strcmp(type, "diagnostics.ping") == 0) {
            cJSON_AddStringToObject(ack, "status", "ok");
            const char *token = json_str(payload, "token");
            if (token) cJSON_AddStringToObject(result, "token", token);
            cJSON_AddNumberToObject(result, "rssi", cloud_wifi_rssi());
            cJSON_AddNumberToObject(result, "uptime_s", (double)(esp_timer_get_time() / 1000000LL));
            cJSON_AddNumberToObject(result, "free_heap", (double)esp_get_free_heap_size());
            cJSON_AddNumberToObject(result, "free_psram", (double)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
        } else if (strcmp(type, "provisioning.start") == 0 || strcmp(type, "network.provision") == 0) {
            cJSON_AddStringToObject(ack, "status", "ok");
            cJSON_AddBoolToObject(result, "confirmation_required", true);
            cJSON_AddNumberToObject(result, "timeout_ms", kConfirmTimeoutMs);
            g_request_provision_confirm = true;
        } else if (strcmp(type, "reboot") == 0 || strcmp(type, "device.reboot") == 0) {
            cJSON_AddStringToObject(ack, "status", "ok");
            cJSON_AddBoolToObject(result, "rebooting", true);
            g_request_reboot = true;
        } else {
            cJSON_AddStringToObject(ack, "status", "failed");
            cJSON_AddStringToObject(result, "reason", "UNSUPPORTED_COMMAND");
            cJSON_AddStringToObject(ack, "error_code", "UNSUPPORTED_COMMAND");
        }
        queue_ack_json(ack);
    }
}

/* ---------------- OTA installation and trial ---------------- */

struct OtaSinkCtx {
    esp_ota_handle_t handle;
    size_t written;
    size_t expected;
    bool failed;
    esp_err_t err;
    cloud_sha256_ctx_t hash;
};

esp_err_t ota_http_sink(const uint8_t *data, size_t len, void *ctxp) {
    auto *ctx = static_cast<OtaSinkCtx *>(ctxp);
    if (ctx->failed || ctx->written + len > ctx->expected) {
        ctx->failed = true;
        return ESP_ERR_INVALID_SIZE;
    }
    esp_err_t err = esp_ota_write(ctx->handle, data, len);
    if (err != ESP_OK) {
        ctx->failed = true;
        ctx->err = err;
        return err;
    }
    if (!cloud_sha256_update(&ctx->hash, data, len)) {
        ctx->failed = true;
        return ESP_FAIL;
    }
    ctx->written += len;
    return ESP_OK;
}

bool ota_begin_and_flash(const cJSON *ota_obj) {
    if (g_trial_pending) return false;
    cloud_ota_offer_t offer = {};
    char verr[48] = {0};
    if (!cloud_ota_parse_and_verify(ota_obj, &offer, verr, sizeof(verr))) {
        ESP_LOGE(TAG, "OTA offer rejected: %s", verr);
        const char *rid = json_str(ota_obj, "release_id");
        queue_ota_ack(rid ? rid : "", "failed", json_str(ota_obj, "version") ? json_str(ota_obj, "version") : "",
                      0, verr[0] ? verr : "OTA_VERIFY_FAILED");
        return false;
    }
    if (offer.expires_at[0]) {
        int64_t e = parse_iso_or_zero(offer.expires_at);
        if (e > 0 && (int64_t)time(nullptr) > e + 5) {
            queue_ota_ack(offer.release_id, "deferred", offer.version, 0, "OTA_URL_EXPIRED");
            return true;
        }
    }
    cloud_ota_decision_t decision = cloud_ota_version_decision(CLOUD_FW_VERSION, offer.version, offer.force);
    if (decision != CLOUD_OTA_ALLOW) {
        const char *tok = decision == CLOUD_OTA_REJECT_DOWNGRADE ? "OTA_DOWNGRADE_REJECTED" : "OTA_SAME_VERSION_REJECTED";
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, tok);
        return true;
    }
    if (!read_power() || !g_power.valid ||
        !cloud_ota_power_allowed(&offer, g_power.battery_percent, g_power.battery_percent >= 0,
                                 g_power.usb_present, g_power.charging, verr, sizeof(verr))) {
        char reason[48] = {0};
        if (!read_power() || !g_power.valid) snprintf(reason, sizeof(reason), "POWER_READ_UNAVAILABLE");
        else if (!cloud_ota_power_allowed(&offer, g_power.battery_percent, g_power.battery_percent >= 0,
                                          g_power.usb_present, g_power.charging, reason, sizeof(reason))) {
            if (!reason[0]) snprintf(reason, sizeof(reason), "POWER_NOT_ALLOWED");
        }
        ESP_LOGW(TAG, "OTA deferred: %s", reason);
        queue_ota_ack(offer.release_id, "deferred", offer.version, 0, reason);
        return false;
    }
    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_partition_t *update = esp_ota_get_next_update_partition(nullptr);
    if (running == nullptr || update == nullptr) {
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_NO_UPDATE_PARTITION");
        return false;
    }
    if (strcmp(offer.partition, update->label) != 0 || update->size < offer.size ||
        update->size > g_running_slot_size + 64 * 1024) {
        ESP_LOGE(TAG, "OTA partition mismatch manifest=%s target=%s", offer.partition, update->label);
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_PARTITION_MISMATCH");
        return false;
    }

    queue_ota_ack(offer.release_id, "downloading", offer.version, 0, nullptr);
    flush_acks();

    OtaSinkCtx ctx = {};
    ctx.expected = offer.size;
    esp_err_t err = esp_ota_begin(update, OTA_SIZE_UNKNOWN, &ctx.handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_ota_begin failed: %d", (int)err);
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_BEGIN_FAILED");
        return false;
    }
    cloud_sha256_start(&ctx.hash);
    size_t received = 0;
    int status = 0;
    err = cloud_http_download(offer.url, offer.size, ota_http_sink, &ctx, &received, &status, 60000);
    if (err != ESP_OK || status != 200 || received != offer.size || ctx.written != offer.size || ctx.failed) {
        cloud_sha256_abort(&ctx.hash);
        esp_ota_abort(ctx.handle);
        bool mismatch = received > 0 && received != offer.size && status == 200;
        queue_ota_ack(offer.release_id, mismatch ? "failed" : "deferred", offer.version, 0,
                      mismatch ? "OTA_SIZE_MISMATCH" : "OTA_DOWNLOAD_FAILED");
        ESP_LOGW(TAG, "OTA download failed status=%d received=%lu expected=%lu", status,
                 (unsigned long)received, (unsigned long)offer.size);
        return false;
    }
    uint8_t digest[CLOUD_SHA256_LEN] = {0};
    char hex[CLOUD_SHA256_HEX_LEN + 1] = {0};
    bool hash_ok = cloud_sha256_finish(&ctx.hash, digest);
    if (hash_ok) cloud_bytes_to_hex(digest, sizeof(digest), hex, sizeof(hex));
    if (!hash_ok || strcasecmp(hex, offer.sha256) != 0) {
        esp_ota_abort(ctx.handle);
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_SHA256_MISMATCH");
        ESP_LOGE(TAG, "OTA SHA-256 mismatch; image aborted");
        return false;
    }
    err = esp_ota_end(ctx.handle);
    if (err != ESP_OK) {
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_IMAGE_INVALID");
        ESP_LOGE(TAG, "esp_ota_end failed: %d", (int)err);
        return false;
    }
    /* Persist trial identity before making the new slot bootable. Without it a
     * pending-verify boot cannot report trial_ok/rolled_back, so fail closed
     * here instead of creating an untracked update. */
    if (!cloud_trial_save(offer.release_id, offer.version)) {
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_TRIAL_STATE_SAVE_FAILED");
        ESP_LOGE(TAG, "trial metadata save failed; boot slot left unchanged");
        return false;
    }
    err = esp_ota_set_boot_partition(update);
    if (err != ESP_OK) {
        cloud_trial_clear();
        queue_ota_ack(offer.release_id, "failed", offer.version, 0, "OTA_SET_BOOT_FAILED");
        ESP_LOGE(TAG, "esp_ota_set_boot_partition failed: %d", (int)err);
        return false;
    }
    queue_ota_ack(offer.release_id, "verified", offer.version, 100, nullptr);
    queue_ota_ack(offer.release_id, "rebooting", offer.version, 100, nullptr);
    flush_acks();
    ESP_LOGI(TAG, "OTA image verified and boot slot set; rebooting in 1.5s");
    vTaskDelay(pdMS_TO_TICKS(1500));
    esp_restart();
    return true;
}

void maybe_finish_trial(void) {
    if (!g_trial_pending || g_trial_validated) return;
    if (g_trial_release[0] == '\0' || g_trial_version[0] == '\0') {
        ESP_LOGE(TAG, "trial identity missing; refusing to validate pending image");
        return;
    }
    if (!g_token_valid || g_base_url[0] == '\0') return;
    if (!cloud_wifi_is_connected() || (int64_t)time(nullptr) < 1735689600LL) return;
    if (!cloud_display_last_ok()) return;
    esp_err_t rc = esp_ota_mark_app_valid_cancel_rollback();
    if (rc != ESP_OK) {
        ESP_LOGE(TAG, "mark app valid failed: %d", (int)rc);
        return;
    }
    g_trial_validated = true;
    g_trial_pending = false;
    if (g_trial_release[0]) {
        report_save(g_trial_release, g_trial_version, "trial_ok");
        queue_ota_ack(g_trial_release, "trial_ok", g_trial_version, 100, nullptr);
        if (flush_acks()) {
            report_clear();
            cloud_trial_clear();
        } else {
            g_report_present = true;
            g_report_queued = true;
            snprintf(g_report_release, sizeof(g_report_release), "%s", g_trial_release);
            snprintf(g_report_version, sizeof(g_report_version), "%s", g_trial_version);
            snprintf(g_report_state, sizeof(g_report_state), "trial_ok");
        }
    } else {
        cloud_trial_clear();
    }
    ESP_LOGI(TAG, "OTA trial validated (network+TLS+clock+display)");
}

void maybe_rollback_trial(bool force) {
    if (!g_trial_pending || g_trial_validated) return;
    if (!force && (esp_timer_get_time() - g_boot_us) < kTrialGraceUs) return;
    ESP_LOGE(TAG, "OTA trial failed/timed out; rolling back boot slot");
    if (g_trial_release[0]) report_save(g_trial_release, g_trial_version, "rolled_back");
    cloud_trial_clear();
    esp_ota_mark_app_invalid_rollback_and_reboot();
    /* If rollback API returns, never validate this image. */
    vTaskDelay(pdMS_TO_TICKS(5000));
    esp_restart();
}

/* ---------------- sync response processing ---------------- */

uint32_t fallback_minutes(bool usb) {
    uint32_t m = 60;
    uint32_t poll = g_settings.sleep_poll_minutes;
    if (usb) {
        if (g_settings.refresh_usb_mode == CLOUD_REFRESH_INTERVAL) m = g_settings.refresh_usb_minutes;
        else if (g_settings.refresh_usb_mode == CLOUD_REFRESH_DAILY) m = 60;
        else m = poll ? poll : 60;
        if (poll > 0 && poll < m) m = poll;
    } else {
        if (g_settings.refresh_battery_mode == CLOUD_REFRESH_INTERVAL) m = g_settings.refresh_battery_minutes;
        else if (g_settings.refresh_battery_mode == CLOUD_REFRESH_DAILY) m = 360;
        else m = poll ? poll : 360;
        if (poll > 0 && poll < m) m = poll;
    }
    if (m < 1) m = 1;
    if (m > 24 * 60) m = 24 * 60;
    return m;
}

bool process_sync_body(const std::string &body) {
    cJSON *root = cJSON_Parse(body.c_str());
    if (root == nullptr) {
        ESP_LOGE(TAG, "sync 200 with invalid JSON");
        return false;
    }
    int proto = 0;
    if (!json_int(root, "protocol", &proto) || proto != CLOUD_PROTOCOL_VERSION) {
        cJSON_Delete(root);
        ESP_LOGE(TAG, "sync response protocol mismatch");
        return false;
    }
    const char *server_time = json_str(root, "server_time");
    if (server_time) set_rtc_from_server(server_time);

    g_next_sync_epoch = 0;
    const cJSON *next = cJSON_GetObjectItemCaseSensitive(root, "next_sync_at");
    if (cJSON_IsString(next) && next->valuestring) {
        int64_t e = parse_iso_or_zero(next->valuestring);
        if (e > 0) g_next_sync_epoch = e;
    }
    const char *reason = json_str(root, "next_sync_reason");
    if (reason) ESP_LOGI(TAG, "sync ok; next_reason=%s", reason);

    const cJSON *config = cJSON_GetObjectItemCaseSensitive(root, "config");
    if (cJSON_IsObject(config)) apply_config(config);

    g_display_redrawn_this_sync = false;
    bool display_was_redrawn = false;
    const cJSON *audio_clips = cJSON_GetObjectItemCaseSensitive(root, "audio_clips");
    process_audio(audio_clips, true);
    const cJSON *display = cJSON_GetObjectItemCaseSensitive(root, "display");
    process_display(display);
    const char *display_reason = json_str(display, "reason");
    g_dnd_active = display_reason != nullptr && strcmp(display_reason, "dnd") == 0;
    if (g_display_redrawn_this_sync) display_was_redrawn = true;
    (void)display_was_redrawn;

    process_audio(audio_clips, false);
    process_commands(cJSON_GetObjectItemCaseSensitive(root, "commands"));
    process_prefetch(cJSON_GetObjectItemCaseSensitive(root, "prefetch"));

    const cJSON *ota = cJSON_GetObjectItemCaseSensitive(root, "ota");
    if (cJSON_IsObject(ota) && !g_request_reboot && !g_trial_pending) {
        ota_begin_and_flash(ota);
    }
    const cJSON *notices = cJSON_GetObjectItemCaseSensitive(root, "notices");
    if (cJSON_IsArray(notices)) {
        int n = cJSON_GetArraySize(notices);
        ESP_LOGI(TAG, "sync notices=%d", n);
    }
    cJSON_Delete(root);
    return true;
}

void schedule_after_failure(int retry_after_ms_value) {
    g_failures++;
    int64_t now = (int64_t)time(nullptr);
    int64_t delay_s = 30;
    if (retry_after_ms_value > 0) {
        delay_s = retry_after_ms_value / 1000;
        if (delay_s < 5) delay_s = 5;
        if (delay_s > 900) delay_s = 900;
    } else if (g_backoff_until > now) {
        delay_s = g_backoff_until - now;
        if (delay_s > 3600) delay_s = 3600;
    } else {
        int shift = g_failures - 1;
        if (shift > 5) shift = 5;
        delay_s = 30LL << shift;
        if (delay_s > 900) delay_s = 900;
    }
    g_next_sync_epoch = now + delay_s;
    g_need_sync = false;
    g_backoff_until = 0;
    ESP_LOGW(TAG, "sync retry scheduled in %lds (failures=%d)", (long)delay_s, g_failures);
}

void handle_sync_cycle(void) {
    g_backoff_until = 0;
    read_power();
    if (!cloud_wifi_is_connected()) {
        if (!cloud_wifi_connect(25000)) {
            ESP_LOGW(TAG, "Wi-Fi connect failed");
            schedule_after_failure(-1);
            maybe_rollback_trial(false);
            return;
        }
    }
    if (!cloud_time_sync(12000)) {
        ESP_LOGW(TAG, "SNTP sync failed; refusing TLS without valid wall clock");
        schedule_after_failure(-1);
        maybe_rollback_trial(false);
        return;
    }
    read_power();
    std::string rid = make_req_id("sync");
    int sent = 0;
    std::string body = build_sync_body(rid.c_str(), &sent, true);
    if (body.empty()) {
        schedule_after_failure(-1);
        return;
    }
    HttpResult r = api_request("POST", "/device/v1/sync", g_token, rid.c_str(), body.c_str(), 30000, 2);
    if (r.status == 0) {
        ESP_LOGW(TAG, "sync transport failure");
        schedule_after_failure(-1);
        maybe_rollback_trial(false);
        return;
    }
    if (r.status == 401 || r.status == 403) {
        handle_auth_response(r, &g_backoff_until);
        schedule_after_failure(-1);
        maybe_rollback_trial(false);
        return;
    }
    if (r.status != 200) {
        std::string code = error_field(r.body, "code");
        ESP_LOGW(TAG, "sync HTTP %d code=%s", r.status, code.c_str());
        schedule_after_failure(retry_after_ms(r.body));
        maybe_rollback_trial(false);
        return;
    }
    bool report_in_flight = g_report_queued;
    drop_sent_acks(sent);
    bool parsed = process_sync_body(r.body);
    if (!parsed) {
        /* HTTP 200 may have consumed our report ack even if the body was
         * unreadable. Re-send it idempotently next sync; do not lose it. */
        if (report_in_flight) g_report_queued = false;
        schedule_after_failure(-1);
        return;
    }
    if (report_in_flight) {
        /* The 200 response acknowledges every ack carried in the sync body. */
        if (g_report_present && g_report_queued) {
            report_clear();
            cloud_trial_clear();
        }
    }
    if (g_request_reboot) {
        g_need_sync = false;
        return;
    }
    flush_acks();
    if (g_trial_pending) {
        if (!g_display_redrawn_this_sync) restore_after_overlay();
        maybe_finish_trial();
    }
    g_failures = 0;
    if (!g_request_reboot) start_realtime_channel(true);
    int64_t now = (int64_t)time(nullptr);
    if (g_next_sync_epoch <= 0) {
        g_next_sync_epoch = now + (int64_t)fallback_minutes(power_is_usb()) * 60;
    }
    /* Record what the sync actually observed.  A connection that was healthy
     * at this sample is marked online even if it drops before the next
     * service_realtime_channel() poll; USB clamping does not depend on this
     * transition flag anyway. */
    const bool ws_up = g_realtime_started && cloud_ws_connected();
    g_ws_was_online = ws_up;
    if (power_is_usb() && g_settings.usb_realtime) {
        /* USB realtime used to force a full sync every 60 s even while the
         * hint channel was healthy. HTTP stays a bounded 5-minute safety net
         * only while WS is actually connected; if WS is not up yet or was
         * lost, keep the original 60 s fallback so changes still arrive
         * promptly. cloud_ws_connected() is sampled per sync, never used to
         * extend a deadline indefinitely. */
        g_next_sync_epoch = cloud_ws_cap_sync_epoch(g_next_sync_epoch, now, cloud_ws_usb_sync_cap_seconds(ws_up));
    }
    /* Retry an unacknowledged OTA trial/rollback report promptly while USB is
     * attached, but never pin the main loop awake or wake every minute on
     * battery for it. NVS keeps the report until the next scheduled sync. */
    if (g_report_present && power_is_usb() && g_next_sync_epoch > now + 60) {
        g_next_sync_epoch = now + 60;
    }
    if (g_next_sync_epoch < now + 3) g_next_sync_epoch = now + 3;
    g_need_sync = false;
}

/* ---------------- buttons and provisioning ---------------- */

void run_provisioning_portal_and_restart(void) {
    /* Stop auto-reconnect before switching the radio to SoftAP. Otherwise the
       old TLS client would fight the provisioning network and keep wakeups. */
    cloud_ws_stop();
    g_realtime_started = false;
    g_ws_was_online = false;
    g_ws_grace_after_window = false;
    g_ws_attempt_us = 0;
    g_battery_hint_armed_us = 0;
    cloud_prov_result_t r = cloud_provisioning_portal(10 * 60 * 1000);
    ESP_LOGI(TAG, "provisioning portal finished result=%d; restarting", (int)r);
    cloud_sound_cue_t cue = CLOUD_SOUND_FAILED;
    if (r == CLOUD_PROV_OK) cue = CLOUD_SOUND_WIFI_OK;
    else if (r == CLOUD_PROV_CANCELLED) cue = CLOUD_SOUND_CANCELLED;
    if (cloud_sound_play(cue) && !cloud_sound_wait_idle(3000)) {
        ESP_LOGW(TAG, "restart cue did not finish before timeout");
    }
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
}

void show_pairing_screen(void) {
    if (g_enrollment.enrollment_id[0] && g_enrollment.enrollment_token[0]) {
        cloud_display_pairing(&g_enrollment, g_device_uid);
    }
}

void clear_button_bits(void) {
    if (GP4ButtonGroups) xEventGroupClearBits(GP4ButtonGroups, 0x0F);
    if (BootButtonGroups) xEventGroupClearBits(BootButtonGroups, 0x07);
    if (PWRButtonGroups) xEventGroupClearBits(PWRButtonGroups, 0x0F);
}

bool prompt_provisioning_confirmation(void) {
    cloud_display_confirm_provisioning();
    cloud_sound_play(CLOUD_SOUND_CONFIRM_PROMPT);
    g_enroll_error_notified = false;
    clear_button_bits();
    TickType_t start = xTaskGetTickCount();
    bool confirmed = false;
    while ((xTaskGetTickCount() - start) < pdMS_TO_TICKS(kConfirmTimeoutMs)) {
        if (GP4ButtonGroups && (xEventGroupGetBits(GP4ButtonGroups) & set_bit_button(1))) {
            confirmed = true;
            break;
        }
        if (BootButtonGroups && (xEventGroupGetBits(BootButtonGroups) & set_bit_button(0))) {
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    clear_button_bits();
    if (confirmed) {
        run_provisioning_portal_and_restart();
    } else {
        ESP_LOGI(TAG, "provisioning confirmation cancelled or timed out");
        cloud_sound_play(CLOUD_SOUND_CANCELLED);
        restore_after_overlay();
    }
    return confirmed;
}

void emit_action(cloud_action_t action) {
    switch (action) {
        case CLOUD_ACTION_NEXT:
        case CLOUD_ACTION_PREVIOUS: {
            /* The durable card library is the primary offline carousel: a
             * physical KEY press switches locally with no Wi-Fi or server. */
            uint32_t ms = 0;
            char err[32] = {0};
            if (cloud_display_cycle_library(action == CLOUD_ACTION_NEXT ? 1 : -1,
                                            &g_display_state, &ms, err, sizeof(err))) {
                ESP_LOGI(TAG, "card library cycle ok refresh_ms=%lu", (unsigned long)ms);
                return;
            }
            if (strcmp(err, "LIBRARY_EMPTY") != 0 && strcmp(err, "LIBRARY_SINGLE") != 0 &&
                strcmp(err, "LIBRARY_SD_UNAVAILABLE") != 0) {
                ESP_LOGW(TAG, "card library cycle failed: %s", err);
            }
            if (g_settings.offline_enabled) {
                ms = 0;
                err[0] = '\0';
                if (cloud_display_cycle_cache(action == CLOUD_ACTION_NEXT ? 1 : -1,
                                              &g_display_state, &ms, err, sizeof(err))) {
                    ESP_LOGI(TAG, "offline cache cycle ok refresh_ms=%lu", (unsigned long)ms);
                    return;
                }
                ESP_LOGW(TAG, "offline cache cycle failed: %s", err);
            }
            g_sync_requested = true;
            break;
        }
        case CLOUD_ACTION_PLAY_VOICE: {
            char err[32] = {0};
            if (g_settings.audio_speaker_enabled && cloud_audio_has_last() &&
                cloud_audio_replay_last((int)g_settings.audio_volume, err, sizeof(err))) {
                return;
            }
            g_sync_requested = true;
            break;
        }
        case CLOUD_ACTION_SYNC_NOW:
            g_sync_requested = true;
            break;
        case CLOUD_ACTION_SHOW_BATTERY:
            read_power();
            cloud_display_battery(&g_power, nullptr);
            vTaskDelay(pdMS_TO_TICKS(5000));
            restore_after_overlay();
            break;
        case CLOUD_ACTION_START_PROVISIONING:
            prompt_provisioning_confirmation();
            break;
        case CLOUD_ACTION_NOTHING:
        case CLOUD_ACTION_UNSUPPORTED:
        default:
            break;
    }
}

void handle_buttons(void) {
    EventBits_t k = GP4ButtonGroups ? xEventGroupGetBits(GP4ButtonGroups) : 0;
    EventBits_t b = BootButtonGroups ? xEventGroupGetBits(BootButtonGroups) : 0;
    if (PWRButtonGroups) xEventGroupClearBits(PWRButtonGroups, 0x0F);
    if ((k & 0x0B) == 0 && (b & 0x07) == 0) return;
    const bool short_press_feedback = (k & (set_bit_button(0) | set_bit_button(3))) != 0 ||
                                      (b & (set_bit_button(0) | set_bit_button(2))) != 0;
    if (GP4ButtonGroups) xEventGroupClearBits(GP4ButtonGroups, 0x0F);
    if (BootButtonGroups) xEventGroupClearBits(BootButtonGroups, 0x07);
    /* Every accepted physical short/double press gets an immediate blip, even
     * if the configured action is "nothing" or needs a network round-trip.
     * KEY long has its own early cue from the button timer callback. */
    if (short_press_feedback) cloud_sound_play(CLOUD_SOUND_KEY_SHORT);
    if (k & set_bit_button(1)) {
        if (g_settings.key.long_press == CLOUD_ACTION_START_PROVISIONING) {
            emit_action(CLOUD_ACTION_START_PROVISIONING);
        }
    } else if (k & set_bit_button(0)) {
        emit_action(g_settings.key.short_press);
    }
    if (k & set_bit_button(3)) emit_action(g_settings.key.double_press);
    if (b & set_bit_button(1)) {
        /* BOOT long is hard-wired to nothing: never provisioning/download mode. */
    } else if (b & set_bit_button(0)) {
        emit_action(g_settings.boot.short_press);
    }
    if (b & set_bit_button(2)) emit_action(g_settings.boot.double_press);
}

void service_provision_button(void) {
    if (GP4ButtonGroups && (xEventGroupGetBits(GP4ButtonGroups) & set_bit_button(1))) {
        ESP_LOGI(TAG, "KEY long during setup/pairing: confirmation required");
        if (prompt_provisioning_confirmation()) return; /* restarts */
        if (g_token_valid) restore_after_overlay();
        else show_pairing_screen();
    } else if (BootButtonGroups) {
        xEventGroupClearBits(BootButtonGroups, 0x07); /* BOOT long must not provision */
    }
}

/* ---------------- enrollment ---------------- */

void show_setup_required_screen(void) {
    static int64_t last_shown = 0;
    int64_t now = (int64_t)time(nullptr);
    if (last_shown != 0 && now - last_shown < 15) return;
    last_shown = now;
    const char *lines[] = {
        "还没有设置云端服务器。",
        "长按机身 KEY，直到屏幕出现确认提示。",
        "请在 20 秒内再次长按 KEY 确认。",
        "随后会开启临时配网热点并显示二维码，",
        "用手机相机扫码即可连接。",
    };
    cloud_display_message("连接 Wi-Fi 配网", lines, 5,
                          "配网需要长按 KEY 两次确认；成功后会自动重启。");
}

void show_enroll_error_screen(const char *title, const char *l1, const char *l2) {
    cloud_display_status(title, l1, l2, nullptr, nullptr, nullptr, "长按 KEY 可重新配网");
}

/* One low cue per failed pairing attempt, not every retry/backoff tick. */
void notify_enroll_error_once(void) {
    if (g_enroll_error_notified) return;
    g_enroll_error_notified = true;
    cloud_sound_play(CLOUD_SOUND_FAILED);
}

bool enroll_new_request(void) {
    std::string rid = make_req_id("enr");
    cJSON *root = cJSON_CreateObject();
    if (root == nullptr) return false;
    cJSON_AddNumberToObject(root, "protocol", CLOUD_PROTOCOL_VERSION);
    cJSON_AddStringToObject(root, "request_id", rid.c_str());
    cJSON_AddStringToObject(root, "device_uid", g_device_uid);
    cJSON_AddStringToObject(root, "model", CLOUD_DEVICE_MODEL);
    cJSON_AddStringToObject(root, "hardware_rev", CLOUD_HARDWARE_REV);
    cJSON *fw = cJSON_CreateObject();
    cJSON_AddStringToObject(fw, "version", CLOUD_FW_VERSION);
    cJSON_AddStringToObject(fw, "build", CLOUD_FW_BUILD);
    cJSON_AddItemToObject(root, "firmware", fw);
    add_capabilities(root);
    cJSON_AddBoolToObject(root, "factory_clock_valid", (int64_t)time(nullptr) > 1735689600LL);
    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (body == nullptr) return false;
    HttpResult r = api_request("POST", "/device/v1/enroll", nullptr, rid.c_str(), body, 15000, 2);
    cJSON_free(body);
    if (r.status != 201) {
        std::string code = error_field(r.body, "code");
        ESP_LOGW(TAG, "enroll HTTP %d code=%s", r.status, code.c_str());
        if (r.status == 409) {
            show_enroll_error_screen("云端绑定", "这台相框已经绑定。", code.c_str());
            /* A server-side unbind is required before a new code can be issued.
             * Wait instead of burning the per-device enroll rate limit. */
            vTaskDelay(pdMS_TO_TICKS(60000));
        } else if (r.status == 429) {
            int ra = retry_after_ms(r.body);
            if (ra < 5000) ra = 5000;
            if (ra > 120000) ra = 120000;
            vTaskDelay(pdMS_TO_TICKS(ra));
        }
        notify_enroll_error_once();
        return false;
    }
    cJSON *resp = cJSON_Parse(r.body.c_str());
    if (resp == nullptr) {
        notify_enroll_error_once();
        return false;
    }
    cloud_enrollment_t e = {};
    const cJSON *pairing = cJSON_GetObjectItemCaseSensitive(resp, "pairing");
    bool ok = false;
    int proto = 0;
    if (!json_int(resp, "protocol", &proto) || proto != CLOUD_PROTOCOL_VERSION || !cJSON_IsObject(pairing)) {
        cJSON_Delete(resp);
        notify_enroll_error_once();
        return false;
    }
    const char *eid = json_str(resp, "enrollment_id");
    const char *etok = json_str(resp, "enrollment_token");
    const char *code = json_str(pairing, "code");
    const char *claim = json_str(pairing, "claim_url");
    const char *exp = json_str(pairing, "expires_at");
    if (eid && etok && code && claim && exp && id_chars_ok(eid, CLOUD_ENROLL_ID_MAX - 1) &&
        strlen(etok) >= 16 && strlen(etok) < CLOUD_TOKEN_MAX && strlen(code) < CLOUD_PAIR_CODE_MAX &&
        strlen(claim) < CLOUD_CLAIM_URL_MAX && cloud_https_url_valid(claim, true) &&
        strlen(exp) < CLOUD_EXPIRES_MAX && parse_iso_or_zero(exp) > 0) {
        snprintf(e.enrollment_id, sizeof(e.enrollment_id), "%s", eid);
        snprintf(e.enrollment_token, sizeof(e.enrollment_token), "%s", etok);
        snprintf(e.pairing_code, sizeof(e.pairing_code), "%s", code);
        snprintf(e.claim_url, sizeof(e.claim_url), "%s", claim);
        snprintf(e.expires_at, sizeof(e.expires_at), "%s", exp);
        ok = cloud_enrollment_save(&e);
        if (ok) {
            g_enrollment = e;
            g_enroll_error_notified = false;
            cloud_display_pairing(&g_enrollment, g_device_uid);
            cloud_sound_play(CLOUD_SOUND_PAIRING_READY);
            ESP_LOGI(TAG, "enrollment created; pairing QR displayed");
        }
    }
    cJSON_Delete(resp);
    if (!ok) {
        ESP_LOGE(TAG, "enrollment response rejected");
        notify_enroll_error_once();
    }
    return ok;
}

bool enroll_poll_claimed(const std::string &body) {
    cJSON *resp = cJSON_Parse(body.c_str());
    if (resp == nullptr) return false;
    const char *token = json_str(resp, "device_token");
    bool ok = false;
    if (token != nullptr && strlen(token) >= 16 && strlen(token) < CLOUD_TOKEN_MAX) {
        if (cloud_device_token_save(token)) {
            snprintf(g_token, sizeof(g_token), "%s", token);
            g_token_valid = true;
            const char *st = json_str(resp, "server_time");
            if (st) set_rtc_from_server(st);
            cloud_enrollment_clear();
            memset(&g_enrollment, 0, sizeof(g_enrollment));
            g_enroll_error_notified = false;
            cloud_sound_play(CLOUD_SOUND_PAIRING_OK);
            ESP_LOGI(TAG, "enrollment claimed; device token stored");
            if (!g_display_state.frame_id[0]) {
                const char *lines[] = {"相框已绑定成功。", "正在获取第一张照片..."};
                cloud_display_message("绑定成功", lines, 2, "PhotoPainter 云相框");
            }
            ok = true;
        }
    }
    cJSON_Delete(resp);
    return ok;
}

bool ensure_device_token(void) {
    for (;;) {
        service_provision_button();
        if (g_base_url[0] == '\0') {
            show_setup_required_screen();
            vTaskDelay(pdMS_TO_TICKS(500));
            continue;
        }
        if (g_token_valid) return true;
        if (cloud_device_token_load(g_token, sizeof(g_token)) && g_token[0]) {
            g_token_valid = true;
            return true;
        }
        if (!cloud_wifi_is_connected()) {
            if (!cloud_wifi_connect(25000)) {
                ESP_LOGW(TAG, "enrollment: Wi-Fi unavailable; retrying");
                vTaskDelay(pdMS_TO_TICKS(3000));
                continue;
            }
        }
        if (!cloud_time_sync(12000)) {
            ESP_LOGW(TAG, "enrollment: clock not synchronized; retrying");
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }
        if (g_enrollment.enrollment_id[0] == '\0') cloud_enrollment_load(&g_enrollment);
        if (g_enrollment.enrollment_id[0] == '\0') {
            if (g_enrollment.enrollment_token[0] == '\0') {
                if (!enroll_new_request()) {
                    vTaskDelay(pdMS_TO_TICKS(5000));
                    continue;
                }
            }
        }
        /* Poll the pending enrollment. */
        std::string rid = make_req_id("enq");
        cJSON *req = cJSON_CreateObject();
        cJSON_AddNumberToObject(req, "protocol", CLOUD_PROTOCOL_VERSION);
        cJSON_AddStringToObject(req, "request_id", rid.c_str());
        char *body = cJSON_PrintUnformatted(req);
        cJSON_Delete(req);
        HttpResult r = api_request("POST", "/device/v1/enroll/status", g_enrollment.enrollment_token,
                                   rid.c_str(), body, 15000, 1);
        cJSON_free(body);
        if (r.status != 200) {
            std::string code = error_field(r.body, "code");
            ESP_LOGW(TAG, "enroll status HTTP %d code=%s", r.status, code.c_str());
            if (r.status == 410) {
                cloud_enrollment_clear();
                memset(&g_enrollment, 0, sizeof(g_enrollment));
                show_enroll_error_screen("配对已过期", "正在生成新的配对码。", "即将重新发起配对...");
                notify_enroll_error_once();
                vTaskDelay(pdMS_TO_TICKS(2000));
            } else if (r.status == 409) {
                cloud_enrollment_clear();
                memset(&g_enrollment, 0, sizeof(g_enrollment));
                if (cloud_device_token_load(g_token, sizeof(g_token)) && g_token[0]) {
                    g_token_valid = true;
                    return true;
                }
                show_enroll_error_screen("云端绑定", "这台相框已经绑定。", code.c_str());
                notify_enroll_error_once();
                vTaskDelay(pdMS_TO_TICKS(60000));
            } else if (r.status == 401) {
                cloud_enrollment_clear();
                memset(&g_enrollment, 0, sizeof(g_enrollment));
                vTaskDelay(pdMS_TO_TICKS(2000));
            } else if (r.status == 429) {
                int ra = retry_after_ms(r.body);
                if (ra < 1500) ra = 3000;
                if (ra > 30000) ra = 30000;
                vTaskDelay(pdMS_TO_TICKS(ra));
            } else {
                vTaskDelay(pdMS_TO_TICKS(3000));
            }
            continue;
        }
        cJSON *resp = cJSON_Parse(r.body.c_str());
        if (resp == nullptr) {
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }
        const char *st = json_str(resp, "status");
        if (st && strcmp(st, "claimed") == 0) {
            cJSON_Delete(resp);
            if (enroll_poll_claimed(r.body)) return true;
            vTaskDelay(pdMS_TO_TICKS(3000));
            continue;
        }
        int poll_ms = 3000;
        json_int(resp, "poll_after_ms", &poll_ms);
        const char *exp = json_str(resp, "expires_at");
        if (exp && strlen(exp) < CLOUD_EXPIRES_MAX) {
            snprintf(g_enrollment.expires_at, sizeof(g_enrollment.expires_at), "%s", exp);
            cloud_enrollment_save(&g_enrollment);
        }
        cJSON_Delete(resp);
        if (poll_ms < 1500) poll_ms = 1500;
        if (poll_ms > 10000) poll_ms = 10000;
        service_provision_button();
        vTaskDelay(pdMS_TO_TICKS(poll_ms));
    }
}

/* ---------------- runtime loop ---------------- */

void init_trial_state(void) {
    esp_ota_img_states_t st = ESP_OTA_IMG_UNDEFINED;
    const esp_partition_t *run = esp_ota_get_running_partition();
    bool pending = run != nullptr && esp_ota_get_state_partition(run, &st) == ESP_OK &&
                   st == ESP_OTA_IMG_PENDING_VERIFY;
    g_trial_pending = pending;
    if (pending) {
        if (!cloud_trial_load(g_trial_release, sizeof(g_trial_release), g_trial_version,
                              sizeof(g_trial_version))) {
            g_trial_release[0] = '\0';
            g_trial_version[0] = '\0';
        }
    }
    /* Load any persisted trial/rollback outcome. On a pending boot it is not
     * sent while pending (build_sync_body gates on !g_trial_pending); this
     * boot's trial_ok or rolled_back outcome overwrites it before sending. */
    report_load();
}

void stop_realtime_channel(const char *why) {
    if (!g_realtime_started && !cloud_ws_connected()) return;
    cloud_ws_stop();
    g_realtime_started = false;
    g_ws_was_online = false;
    g_last_ws_heartbeat_us = 0;
    /* Deliberately keep g_battery_hint_armed_us and g_ws_attempt_us: Wi-Fi
     * loss/recovery stops the client but must not reset or extend the
     * sync/wake-anchored battery budget. Deep sleep and USB realtime clear
     * them through their explicit paths. */
    ESP_LOGI(TAG, "realtime channel stopped (%s)", why ? why : "unspecified");
}

void enter_deep_sleep(int64_t wake_epoch) {
    int64_t now = (int64_t)time(nullptr);
    int64_t secs = wake_epoch > now ? wake_epoch - now : 10;
    if (secs < 5) secs = 5;
    if (secs > 24LL * 3600LL) secs = 24LL * 3600LL;
    /* Close the TLS socket before the radio powers down. Leaving the socket
     * half-open makes the server keep a ghost device session until its
     * receive timeout, which also delays the next real connection. */
    stop_realtime_channel("deep_sleep");
    g_ws_attempt_us = 0;
    g_battery_hint_armed_us = 0;
    g_ws_grace_after_window = false;
    cloud_sound_wait_idle(1000);
    esp_sleep_enable_timer_wakeup((uint64_t)secs * 1000000ULL);
    /* KEY (GPIO4), BOOT (GPIO0) and PWR (GPIO5) are active-low RTC inputs on this board. */
    esp_sleep_enable_ext1_wakeup_io((1ULL << 0) | (1ULL << 4) | (1ULL << 5), ESP_EXT1_WAKEUP_ANY_LOW);
    ESP_LOGI(TAG, "deep sleep for %lds (button wake enabled)", (long)secs);
    vTaskDelay(pdMS_TO_TICKS(150));
    esp_deep_sleep_start();
}

/* USB realtime fallback guard: while the hint channel is not actually up,
 * pull any far HTTP safety-net plan back to <= now+60.  This is independent
 * of transition flags such as g_ws_was_online, so Wi-Fi loss, a failed start
 * or a drop before the first poll can never leave a 300 s plan in place. */
void clamp_usb_realtime_sync_fallback(void) {
    const int64_t now_epoch = (int64_t)time(nullptr);
    if (now_epoch <= 0) return;
    const bool ws_up = g_realtime_started && cloud_ws_connected();
    g_next_sync_epoch = cloud_ws_usb_realtime_fallback_epoch(
        g_next_sync_epoch, now_epoch, power_is_usb(), g_settings.usb_realtime, ws_up);
}

/* The WebSocket is a wake channel, not a replacement for HTTP sync. Keep its
 * lifetime independent from sync failures and use one bounded standby budget:
 * a missing server/AP must not hold a battery device awake indefinitely. */
void start_realtime_channel(bool arm_battery_hint) {
    const int64_t now_us = esp_timer_get_time();
    /* Battery (and charging with usb_realtime off): only a successful
     * sync/wake passes arm_battery_hint=true and sets one new anchor.  Wi-Fi
     * recovery passes false: it restarts the client without re-arming the
     * 60 s hint window or moving the 95 s awake budget/reconnect grace.  USB
     * realtime clears the anchor and stays always on. */
    g_battery_hint_armed_us = cloud_ws_battery_hint_arm_after_start(
        g_battery_hint_armed_us, power_is_usb(), g_settings.usb_realtime,
        arm_battery_hint, now_us);
    if (g_realtime_started) {
        if (arm_battery_hint) {
            /* A fresh sync/wake starts exactly one new bounded budget and
             * reconnect-grace anchor. */
            g_ws_attempt_us = now_us;
            g_ws_grace_after_window = false;
        }
        if (!cloud_ws_connected()) {
            ESP_LOGI(TAG, "realtime channel still reconnecting; deadline anchored to last sync/wake");
            clamp_usb_realtime_sync_fallback();
        }
        return;
    }
    if (!cloud_wifi_is_connected()) {
        ESP_LOGW(TAG, "realtime channel deferred: Wi-Fi has no IP");
        clamp_usb_realtime_sync_fallback();
        return;
    }
    if (cloud_ws_start(g_base_url, g_token)) {
        g_realtime_started = true;
        g_ws_was_online = false;
        g_ws_grace_after_window = false;
        if (arm_battery_hint) g_ws_attempt_us = now_us;
        g_last_ws_heartbeat_us = 0;
        ESP_LOGI(TAG, "realtime channel starting; battery standby uses light sleep");
    } else {
        ESP_LOGW(TAG, "realtime channel unavailable; scheduled sync remains active");
        clamp_usb_realtime_sync_fallback();
    }
}

void service_realtime_channel(void) {
    const int64_t now_us = esp_timer_get_time();
    /* Universal USB guard sampled on every service pass, before any early
     * return and independent of loss-transition observation. */
    if (!(g_realtime_started && cloud_ws_connected())) {
        clamp_usb_realtime_sync_fallback();
    }
    if (g_realtime_started && !cloud_wifi_is_connected()) {
        /* No IP means every esp_websocket_client handshake would fail after a
         * timeout, burning power and radio time. Stop the client until the
         * station is back, then let it reconnect once.  The sync/wake budget
         * is deliberately preserved: this loss must not extend it. */
        stop_realtime_channel("wifi_lost");
        clamp_usb_realtime_sync_fallback();
        return;
    }
    if (!g_realtime_started) return;
    if (cloud_ws_connected()) {
        if (!g_ws_was_online) {
            g_ws_was_online = true;
            /* A connection inside the hint window follows that window only;
             * a reconnect after it may consume the remaining 95 s budget. */
            g_ws_grace_after_window = !cloud_ws_battery_hint_window_open(g_battery_hint_armed_us, now_us);
            g_last_ws_heartbeat_us = 0;
            ESP_LOGI(TAG, "realtime channel connected; entering connected standby");
        }
        if (g_last_ws_heartbeat_us == 0 || now_us - g_last_ws_heartbeat_us >= kHeartbeatUs) {
            char heartbeat[64];
            /* Keep the heartbeat marker in seconds: a 32-bit unsigned
             * millisecond value would wrap every ~71 minutes on nano-newlib. */
            int n = snprintf(heartbeat, sizeof(heartbeat), "{\"type\":\"ping\",\"ts\":%lu}",
                             (unsigned long)(now_us / 1000000));
            g_last_ws_heartbeat_us = now_us;
            if (n <= 0 || n >= (int)sizeof(heartbeat) ||
                cloud_ws_send_text(heartbeat, n, 500) < 0) {
                ESP_LOGW(TAG, "application heartbeat send failed");
            }
        }
    } else if (g_ws_was_online) {
        g_ws_was_online = false;
        /* Grace stays anchored to the last sync/wake.  Never refresh it here:
         * repeated WS loss must not extend the battery awake budget.  USB
         * realtime still clamps immediately (again guarded against races). */
        clamp_usb_realtime_sync_fallback();
        ESP_LOGW(TAG, "realtime channel lost; grace remains anchored to last sync/wake (%lds max)",
                 (long)(kWsConnectGraceUs / 1000000LL));
    }
    if (cloud_ws_take_sync_hint()) {
        ESP_LOGI(TAG, "realtime hint -> immediate sync");
        g_sync_requested = true;
    }
}

bool realtime_keeps_awake(void) {
    const int64_t now_us = esp_timer_get_time();
    /* Battery / non-realtime charging: one sync/wake-anchored budget.  The
     * helper bounds both the hint window and the total awake time, so neither
     * a live connection nor Wi-Fi recovery/repeated reconnects can renew it. */
    return cloud_ws_realtime_keeps_awake(
        g_realtime_started, cloud_ws_connected(), g_ws_grace_after_window,
        g_battery_hint_armed_us, g_ws_attempt_us, now_us);
}

bool service_wifi_recovery(void) {
    if (cloud_wifi_is_connected()) return true;
    if (g_realtime_started) {
        stop_realtime_channel("wifi_lost");
        clamp_usb_realtime_sync_fallback();
    }
    const int64_t now_us = esp_timer_get_time();
    if (g_last_wifi_retry_us != 0 && now_us - g_last_wifi_retry_us < kWifiRetryIntervalUs) {
        return false;
    }
    g_last_wifi_retry_us = now_us;
    ESP_LOGW(TAG, "Wi-Fi lost; restoring STA before WebSocket reconnect");
    if (cloud_wifi_connect(kWifiConnectTimeoutMs)) {
        g_last_wifi_retry_us = 0;
        /* Restart-only: arm_battery_hint=false preserves both the hint anchor
         * and the reconnect-grace anchor from the last sync/wake. */
        start_realtime_channel(false);
        if (!(g_realtime_started && cloud_ws_connected())) {
            clamp_usb_realtime_sync_fallback();
        }
        return true;
    }
    ESP_LOGW(TAG, "Wi-Fi reconnect attempt failed; retry after backoff");
    return false;
}

bool standby_should_stay_awake(void) {
    if (g_trial_pending) return true;
    if (cloud_voice_should_stay_awake()) return true;
    const bool usb = power_is_usb();
    if (usb && g_settings.usb_realtime) return true;
    /* Without the USB-always-on preference, charging uses the same bounded
       hint window as battery: after a sync/wake it stays up only for the armed
       window or reconnect grace, then stops WS and deep-sleeps until the next
       scheduled sync. It remains a hint path, never the source of truth. */
    return realtime_keeps_awake();
}

void cloud_main_loop(void) {
    /* Balance the startup guard acquired immediately after cloud_power_init.
     * It keeps the USB console reliable through boot (and prevents early
     * light sleep racing driver initialization). The loop below acquires
     * and releases its own refcount only around active/standby phases. */
    cloud_power_active_end();
    for (;;) {
        /* Active work (HTTP, SNTP, e-paper, SD, button-triggered changes)
         * runs with automatic light sleep held off. The lock is dropped for
         * the connected-standby wait below, where Wi-Fi modem sleep and CPU
         * light sleep do the power saving. */
        cloud_power_active_begin();
        bool restart = false;
        do {
            restart = false;
            service_realtime_channel();
        if (!g_token_valid) {
            ensure_device_token();
            g_need_sync = true;
            g_next_sync_epoch = 0;
            handle_buttons();
        }
        if (g_request_reboot) {
            g_request_reboot = false;
            flush_acks();
            ESP_LOGI(TAG, "reboot command acknowledged; restarting");
            vTaskDelay(pdMS_TO_TICKS(1400));
            esp_restart();
        }
        if (g_request_provision_confirm) {
            g_request_provision_confirm = false;
            prompt_provisioning_confirmation(); /* restarts if confirmed */
        }
        handle_buttons();
        service_realtime_channel();
        if (g_sync_requested) {
            g_sync_requested = false;
            g_need_sync = true;
            g_next_sync_epoch = 0;
        }
        int64_t now = (int64_t)time(nullptr);
        if (g_need_sync || g_next_sync_epoch <= 0 || now >= g_next_sync_epoch) {
            if (!g_token_valid) {
                restart = true;
                break;
            }
            handle_sync_cycle();
            service_realtime_channel();
            if (g_request_reboot || g_request_provision_confirm) {
                restart = true;
                break;
            }
            if (g_trial_pending) maybe_rollback_trial(false);
            g_need_sync = false;
            /* During configured DND the server has already moved next_sync_at
             * to the quiet-window end (or the next critical wake). Keeping a
             * radio + WebSocket alive all night would waste the battery for
             * no usable hint path. OTA trial and native voice always win. */
            if (g_dnd_active && !g_trial_pending && !g_voice_runtime_enabled &&
                !(power_is_usb() && g_settings.usb_realtime) &&
                g_next_sync_epoch > (int64_t)time(nullptr) + 3) {
                ESP_LOGI(TAG, "DND active; RTC deep sleep until %ld",
                         (long)g_next_sync_epoch);
                cloud_power_active_end();
                enter_deep_sleep(g_next_sync_epoch);
                cloud_power_active_begin();
                restart = true;
                break;
            }
        }
        if (g_request_reboot || g_request_provision_confirm || g_sync_requested) {
            restart = true;
            break;
        }
        read_power();
        if (g_voice_runtime_enabled) cloud_voice_tick();
        service_realtime_channel();
        if (g_sync_requested) {
            restart = true;
            break;
        }
        now = (int64_t)time(nullptr);
        if (g_next_sync_epoch <= 0) g_next_sync_epoch = now + 15;
        if (g_next_sync_epoch <= now) {
            g_need_sync = true;
            restart = true;
            break;
        }
        if (standby_should_stay_awake()) {
            while ((int64_t)time(nullptr) < g_next_sync_epoch) {
                if (g_trial_pending) maybe_rollback_trial(false);
                handle_buttons();
                if (!cloud_wifi_is_connected()) service_wifi_recovery();
                service_realtime_channel();
                if (g_request_reboot || g_request_provision_confirm || g_sync_requested) {
                    restart = true;
                    break;
                }
                if (g_voice_runtime_enabled) cloud_voice_tick();
                int64_t now_us = esp_timer_get_time();
                if (now_us - g_last_power_poll_us >= kPowerPollUs) {
                    const bool was_usb = power_is_usb();
                    read_power(false);
                    g_last_power_poll_us = now_us;
                    if (power_is_usb() != was_usb) {
                        /* Re-evaluate the USB realtime / battery standby mode
                         * immediately and sync the new power_source schedule
                         * when the cable is attached or removed. */
                        g_need_sync = true;
                        restart = true;
                        break;
                    }
                }
                if (!standby_should_stay_awake()) {
                    restart = true;
                    break;
                }
                int64_t left = g_next_sync_epoch - (int64_t)time(nullptr);
                if (left <= 0) break;
                /* USB Serial/JTAG cannot stay connected through automatic
                 * light sleep. More importantly, usb_realtime=true promises
                 * continuous hints even while the link is reconnecting, so
                 * keep the active lock in that mode. Battery and charging
                 * with the preference off release it for real CPU sleep. */
                const bool hold_active_for_usb = power_is_usb() && g_settings.usb_realtime;
                if (!hold_active_for_usb) cloud_power_active_end();
                if (now_us - g_last_pm_dump_us >= 60LL * 1000000LL) {
                    g_last_pm_dump_us = now_us;
                    cloud_power_log_status("connected standby");
                }
                const int delay_ms = (power_is_usb() && g_settings.usb_realtime) ? 200 : 1000;
                vTaskDelay(pdMS_TO_TICKS(delay_ms));
                if (!hold_active_for_usb) cloud_power_active_begin();
                service_realtime_channel();
                if (g_sync_requested) {
                    g_need_sync = true;
                    restart = true;
                    break;
                }
            }
            if (restart) break;
            g_need_sync = true;
            restart = true;
            break;
        } else {
            cloud_power_active_end();
            enter_deep_sleep(g_next_sync_epoch);
            /* esp_deep_sleep_start does not return on success. Keep the
             * accounting balanced if a platform stub ever does. */
            cloud_power_active_begin();
            restart = true;
        }
        } while (restart);
        cloud_power_active_end();
    }
}

} // namespace

void cloud_app_start(void) {
    cloud_nvs_init();
    g_boot_us = esp_timer_get_time();
    uint32_t rnd = esp_random();
    snprintf(g_boot_id, sizeof(g_boot_id), "%08lx", (unsigned long)rnd);
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(g_device_uid, sizeof(g_device_uid), "pp-%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    const esp_partition_t *run = esp_ota_get_running_partition();
    if (run != nullptr) {
        snprintf(g_running_partition, sizeof(g_running_partition), "%s", run->label);
        g_running_slot_size = (uint32_t)run->size;
    }
    cloud_settings_defaults(&g_settings);
    g_config_version = 0;
    cloud_settings_load(&g_settings, &g_config_version);
    g_voice_runtime_enabled = voice_policy_allowed(g_settings);
    memset(&g_display_state, 0, sizeof(g_display_state));
    cloud_display_state_load(&g_display_state);
    if (cloud_base_url_load(g_base_url, sizeof(g_base_url)) == false) g_base_url[0] = '\0';
#ifdef CONFIG_CLOUD_DEFAULT_BASE_URL
    if (g_base_url[0] == '\0' && strlen(CONFIG_CLOUD_DEFAULT_BASE_URL) > 0) {
        if (cloud_normalize_base_url(CONFIG_CLOUD_DEFAULT_BASE_URL, g_base_url, sizeof(g_base_url))) {
            cloud_base_url_save(g_base_url);
        }
    }
#endif
    g_token_valid = cloud_device_token_load(g_token, sizeof(g_token)) && g_token[0];
    if (!cloud_sound_init()) ESP_LOGW(TAG, "sound cue init failed; continuing silent");
    cloud_sound_set_policy(g_settings.audio_speaker_enabled, g_settings.audio_prompt_tone,
                           g_settings.audio_volume);
    cloud_power_init();
    /* Hold automatic light sleep off until initialization is complete. The
     * first cloud_main_loop iteration takes over with its own balanced
     * begin/end reference. */
    cloud_power_active_begin();
    cloud_display_init();
    init_trial_state();
    if (g_trial_pending) {
        const char *lines[] = {
            "新固件已经启动。",
            "正在检查网络、时间与显示。",
            "请勿断电或重启。",
        };
        cloud_display_message("正在验证新固件", lines, 3, "验证失败会自动回滚到旧固件");
    }
    if (!cloud_net_init()) ESP_LOGE(TAG, "network init failed");
    /* SD is touched only after Wi-Fi startup. cloud_display_set_cache_limit
     * takes a short lease; normal operations use the same on-demand helper. */
    cloud_display_set_cache_limit(g_settings.offline_enabled ? g_settings.cache_count : 0);
    ESP_LOGI(TAG, "cloud app start fw=%s partition=%s token=%d trial=%d", CLOUD_FW_VERSION,
             g_running_partition, (int)g_token_valid, (int)g_trial_pending);
    if (g_voice_runtime_enabled) {
        ESP_LOGI(TAG, "native voice enabled by platform settings (ai=1 mic=1)");
        uint8_t voice_vol = g_settings.audio_speaker_enabled
                                ? (uint8_t)(g_settings.audio_volume > 100 ? 100 : g_settings.audio_volume)
                                : 0;
        cloud_voice_start(voice_vol);
    } else {
        /* Do not start the audio service at all: no wake-word model, no
         * armed microphone, no I2S input clock and no always-awake voice PM
         * locks. Operational sound cues remain available on demand. */
        ESP_LOGI(TAG, "native voice off (ai=%d mic=%d); microphone/wake-word path not started",
                 (int)g_settings.ai_enabled, (int)g_settings.audio_mic_enabled);
    }
    cloud_main_loop();
}
