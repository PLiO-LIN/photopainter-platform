#include "cloud_wifi.h"

#include <cstdio>
#include <cstring>
#include <string>
#include <ctime>
#include <atomic>

#include "button_bsp.h"
#include "cloud_config.h"
#include "cloud_display.h"
#include "cloud_sound.h"
#include "cloud_util.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "esp_wifi_default.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"

namespace {
const char *TAG = "cloud_wifi";
constexpr EventBits_t kGotIp = BIT0;
constexpr EventBits_t kFailed = BIT1;
constexpr uint32_t kProvisionTimeoutMs = 10u * 60u * 1000u;

EventGroupHandle_t s_events = nullptr;
esp_netif_t *s_sta_netif = nullptr;
esp_netif_t *s_ap_netif = nullptr;
bool s_net_inited = false;
char s_ip[16] = {0};
bool s_sntp_started = false;
std::atomic<bool> s_auto_reconnect{false};
std::atomic<bool> s_reconnect_pending{false};
std::atomic<int> s_reconnect_attempt{0};
esp_timer_handle_t s_reconnect_timer = nullptr;

constexpr int64_t kReconnectDelayUs[] = {1000000, 3000000, 10000000};

volatile bool s_prov_done = false;
volatile bool s_prov_ok = false;
char s_prov_nonce[33] = {0};
char s_ap_ssid[33] = {0};
char s_ap_pass[16] = {0};
httpd_handle_t s_server = nullptr;

void stop_reconnect_timer() {
    s_reconnect_pending.store(false);
    if (s_reconnect_timer != nullptr) esp_timer_stop(s_reconnect_timer);
}

void suspend_auto_reconnect() {
    s_auto_reconnect.store(false);
    s_reconnect_attempt.store(0);
    stop_reconnect_timer();
}

void reconnect_timer_cb(void *arg) {
    (void)arg;
    s_reconnect_pending.store(false);
    if (!s_auto_reconnect.load()) return;
    wifi_mode_t mode = WIFI_MODE_NULL;
    if (esp_wifi_get_mode(&mode) != ESP_OK || mode != WIFI_MODE_STA) return;
    if (cloud_wifi_is_connected()) return;
    esp_err_t rc = esp_wifi_connect();
    if (rc != ESP_OK && rc != ESP_ERR_WIFI_CONN) {
        ESP_LOGW(TAG, "STA reconnect call failed rc=%d", (int)rc);
    }
}

void schedule_sta_reconnect() {
    if (!s_auto_reconnect.load()) return;
    if (s_reconnect_pending.exchange(true)) return;
    int attempt = s_reconnect_attempt.fetch_add(1);
    if (attempt < 0) attempt = 0;
    const int idx = attempt > 2 ? 2 : attempt;
    if (s_reconnect_timer == nullptr) {
        s_reconnect_pending.store(false);
        return;
    }
    esp_err_t rc = esp_timer_start_once(s_reconnect_timer, kReconnectDelayUs[idx]);
    if (rc != ESP_OK) {
        s_reconnect_pending.store(false);
        ESP_LOGW(TAG, "STA reconnect timer failed rc=%d", (int)rc);
        return;
    }
    ESP_LOGW(TAG, "STA reconnect scheduled in %d ms (attempt %d)",
             (int)(kReconnectDelayUs[idx] / 1000), attempt + 1);
}

void apply_modem_sleep() {
#if CONFIG_CLOUD_WIFI_PS_MAX_MODEM
    esp_err_t rc = esp_wifi_set_ps(WIFI_PS_MAX_MODEM);
    ESP_LOGI(TAG, "esp_wifi_set_ps(MAX_MODEM, listen_interval=%d) rc=%d",
             (int)CONFIG_CLOUD_WIFI_LISTEN_INTERVAL, (int)rc);
#else
    esp_err_t rc = esp_wifi_set_ps(WIFI_PS_MIN_MODEM);
    ESP_LOGI(TAG, "esp_wifi_set_ps(MIN_MODEM, listen_interval=%d) rc=%d",
             (int)CONFIG_CLOUD_WIFI_LISTEN_INTERVAL, (int)rc);
#endif
    (void)rc;
}

void event_handler(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        auto *ev = static_cast<wifi_event_sta_disconnected_t *>(data);
        ESP_LOGW(TAG, "STA disconnected reason=%d rssi=%d", ev ? (int)ev->reason : -1,
                 ev ? (int)ev->rssi : 0);
        s_ip[0] = '\0';
        if (s_events) xEventGroupClearBits(s_events, kGotIp);
        if (s_events) xEventGroupSetBits(s_events, kFailed);
        schedule_sta_reconnect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        auto *ev = static_cast<ip_event_got_ip_t *>(data);
        if (ev) {
            snprintf(s_ip, sizeof(s_ip), IPSTR, IP2STR(&ev->ip_info.ip));
        }
        if (s_events) {
            xEventGroupClearBits(s_events, kFailed);
            xEventGroupSetBits(s_events, kGotIp);
        }
        s_reconnect_attempt.store(0);
        stop_reconnect_timer();
    }
}

bool net_init_locked() {
    if (s_net_inited) return true;
    ESP_LOGI(TAG, "net init: begin");
    esp_err_t rc = esp_netif_init();
    ESP_LOGI(TAG, "net init: esp_netif_init rc=%d", (int)rc);
    if (rc != ESP_OK && rc != ESP_ERR_INVALID_STATE) return false;
    rc = esp_event_loop_create_default();
    ESP_LOGI(TAG, "net init: create_default_loop rc=%d", (int)rc);
    if (rc != ESP_OK && rc != ESP_ERR_INVALID_STATE) return false;
    s_events = xEventGroupCreate();
    if (s_events == nullptr) return false;
    esp_timer_create_args_t timer_args = {};
    timer_args.callback = reconnect_timer_cb;
    timer_args.name = "wifi_reconnect";
    timer_args.dispatch_method = ESP_TIMER_TASK;
    rc = esp_timer_create(&timer_args, &s_reconnect_timer);
    ESP_LOGI(TAG, "net init: reconnect timer rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    s_sta_netif = esp_netif_create_default_wifi_sta();
    ESP_LOGI(TAG, "net init: default_wifi_sta=%p", (void *)s_sta_netif);
    if (s_sta_netif == nullptr) return false;
    esp_netif_set_hostname(s_sta_netif, "PhotoPainter-Cloud");
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    cfg.nvs_enable = 0; /* Credentials are explicitly loaded from NVS on each connect. */
    rc = esp_wifi_init(&cfg);
    ESP_LOGI(TAG, "net init: esp_wifi_init rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    rc = esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, event_handler, nullptr, nullptr);
    ESP_LOGI(TAG, "net init: register WIFI_EVENT rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    rc = esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, event_handler, nullptr, nullptr);
    ESP_LOGI(TAG, "net init: register IP_EVENT rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    rc = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    ESP_LOGI(TAG, "net init: set_storage rc=%d", (int)rc);
    rc = esp_wifi_set_mode(WIFI_MODE_STA);
    ESP_LOGI(TAG, "net init: set_mode rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    ESP_LOGI(TAG, "net init: before esp_wifi_start");
    rc = esp_wifi_start();
    ESP_LOGI(TAG, "net init: after esp_wifi_start rc=%d", (int)rc);
    if (rc != ESP_OK) return false;
    /* ESP32-S3 station modem sleep: RF/PHY sleep between DTIM beacons while
     * the AP buffers unicast TCP data (including WebSocket frames). MAX_MODEM
     * with a short listen interval is validated against the 2-3s hint wake
     * requirement; it is compatible with automatic CPU light sleep. */
    apply_modem_sleep();
    s_net_inited = true;
    ESP_LOGI(TAG, "net init: done");
    return true;
}

bool sta_apply_and_connect(const char *ssid, const char *password) {
    if (!s_net_inited || ssid == nullptr || password == nullptr) return false;
    wifi_config_t wc = {};
    size_t slen = strlen(ssid), plen = strlen(password);
    if (slen == 0 || slen > 32 || plen > 64) return false;
    memcpy(wc.sta.ssid, ssid, slen);
    memcpy(wc.sta.password, password, plen);
    wc.sta.threshold.authmode = plen ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wc.sta.pmf_cfg.capable = true;
    wc.sta.pmf_cfg.required = false;
    wc.sta.listen_interval = CONFIG_CLOUD_WIFI_LISTEN_INTERVAL;
    xEventGroupClearBits(s_events, kGotIp | kFailed);
    s_ip[0] = '\0';
    suspend_auto_reconnect();
    if (esp_wifi_set_config(WIFI_IF_STA, &wc) != ESP_OK) return false;
    s_auto_reconnect.store(true);
    esp_err_t rc = esp_wifi_connect();
    if (rc != ESP_OK && rc != ESP_ERR_WIFI_CONN) {
        suspend_auto_reconnect();
        return false;
    }
    return true;
}

std::string html_escape(const std::string &in) {
    std::string out;
    out.reserve(in.size() + 16);
    for (char c : in) {
        switch (c) {
            case '&': out += "&amp;"; break;
            case '<': out += "&lt;"; break;
            case '>': out += "&gt;"; break;
            case '"': out += "&quot;"; break;
            case '\'': out += "&#39;"; break;
            default: out += c; break;
        }
    }
    return out;
}

bool url_decode(const char *in, size_t len, char *out, size_t cap) {
    size_t o = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)in[i];
        if (o + 1 >= cap) return false;
        if (c == '+') {
            out[o++] = ' ';
        } else if (c == '%') {
            if (i + 2 >= len) return false;
            auto hexv = [](char h) -> int {
                if (h >= '0' && h <= '9') return h - '0';
                if (h >= 'a' && h <= 'f') return h - 'a' + 10;
                if (h >= 'A' && h <= 'F') return h - 'A' + 10;
                return -1;
            };
            int hi = hexv(in[i + 1]), lo = hexv(in[i + 2]);
            if (hi < 0 || lo < 0) return false;
            out[o++] = (char)((hi << 4) | lo);
            i += 2;
        } else {
            out[o++] = (char)c;
        }
    }
    out[o] = '\0';
    return true;
}

bool form_field(const char *body, const char *key, char *out, size_t cap) {
    if (body == nullptr || key == nullptr || out == nullptr || cap == 0) return false;
    out[0] = '\0';
    size_t klen = strlen(key);
    const char *p = body;
    while (*p) {
        const char *amp = strchr(p, '&');
        size_t entry_len = amp ? (size_t)(amp - p) : strlen(p);
        if (entry_len > klen + 1 && strncmp(p, key, klen) == 0 && p[klen] == '=') {
            return url_decode(p + klen + 1, entry_len - klen - 1, out, cap);
        }
        if (amp == nullptr) break;
        p = amp + 1;
    }
    return true;
}

std::string page_style() {
    return "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
           "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
           "<title>PhotoPainter 云端配网</title><style>"
           "body{font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#1b2430}"
           "h1{font-size:1.5rem}label{display:block;margin:1rem 0 .3rem;font-weight:600}"
           "input{width:100%;box-sizing:border-box;padding:.65rem;font-size:1rem;border:1px solid #8a96a3;border-radius:6px}"
           "button{margin-top:1.5rem;padding:.75rem 1.4rem;font-size:1rem;border:0;border-radius:6px;background:#17324d;color:#fff}"
           ".hint{color:#52606d;font-size:.92rem}.err{color:#a4161a;font-weight:600}</style></head><body>";
}

std::string render_form(const char *ssid, const char *base_url, const char *error) {
    std::string h = page_style();
    h += "<h1>PhotoPainter 云端配网</h1>";
    h += "<p class=\"hint\">填写这台相框要连接的 Wi-Fi，以及 PhotoPainter Cloud 服务器的 HTTPS 地址。"
         "设备会先测试连接，成功后才保存设置；原有设备令牌会保留。</p>";
    if (error && *error) {
        h += "<p class=\"err\">";
        h += html_escape(error);
        h += "</p>";
    }
    h += "<form method=\"post\" action=\"/save\" autocomplete=\"off\">";
    h += "<input type=\"hidden\" name=\"csrf\" value=\"";
    h += html_escape(s_prov_nonce);
    h += "\"><label for=\"ssid\">Wi-Fi 名称（SSID）</label>";
    h += "<input id=\"ssid\" name=\"ssid\" maxlength=\"32\" required value=\"";
    h += html_escape(ssid ? ssid : "");
    h += "\"><label for=\"password\">Wi-Fi 密码</label><input id=\"password\" name=\"password\" type=\"password\" maxlength=\"64\" autocomplete=\"new-password\">";
    h += "<label for=\"base_url\">云端服务器地址（HTTPS）</label><input id=\"base_url\" name=\"base_url\" type=\"url\" maxlength=\"511\" placeholder=\"https://your-server:11400\" value=\"";
    h += html_escape(base_url ? base_url : "");
    h += "\"><p class=\"hint\">服务器地址未变时请勿修改；不支持 HTTP。</p>";
    h += "<button type=\"submit\">连接并保存</button></form></body></html>";
    return h;
}

void send_html(httpd_req_t *req, const char *status, const std::string &html) {
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
    httpd_resp_send(req, html.c_str(), html.size());
}

/* Any rejected/failed form submission also gives audible feedback at the frame. */
esp_err_t send_save_error(httpd_req_t *req, const char *status, const char *ssid,
                          const char *base, const char *error) {
    cloud_sound_play(CLOUD_SOUND_FAILED);
    send_html(req, status, render_form(ssid, base, error));
    return ESP_OK;
}

esp_err_t root_handler(httpd_req_t *req) {
    char ssid[CLOUD_WIFI_SSID_MAX] = {0}, pass[CLOUD_WIFI_PASS_MAX] = {0}, base[CLOUD_URL_STORE_MAX] = {0};
    cloud_wifi_load(ssid, sizeof(ssid), pass, sizeof(pass));
    if (!cloud_base_url_load(base, sizeof(base))) base[0] = '\0';
    send_html(req, "200 OK", render_form(ssid, base, ""));
    return ESP_OK;
}

esp_err_t save_handler(httpd_req_t *req) {
    if (req->content_len <= 0 || req->content_len > 2048) {
        return send_save_error(req, "413 Payload Too Large", "", "", "表单内容过大。");
    }
    char body[2049] = {0};
    size_t got = 0;
    while (got < (size_t)req->content_len) {
        int n = httpd_req_recv(req, body + got, req->content_len - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) break;
        got += (size_t)n;
    }
    body[got] = '\0';
    char csrf[64] = {0}, ssid[CLOUD_WIFI_SSID_MAX] = {0}, pass[CLOUD_WIFI_PASS_MAX] = {0};
    char base_in[CLOUD_URL_STORE_MAX] = {0}, base_norm[CLOUD_URL_STORE_MAX] = {0};
    if (!form_field(body, "csrf", csrf, sizeof(csrf)) || !form_field(body, "ssid", ssid, sizeof(ssid)) ||
        !form_field(body, "password", pass, sizeof(pass)) || !form_field(body, "base_url", base_in, sizeof(base_in))) {
        return send_save_error(req, "400 Bad Request", "", "", "表单数据格式不正确。");
    }
    if (strlen(csrf) != strlen(s_prov_nonce) || strcmp(csrf, s_prov_nonce) != 0) {
        return send_save_error(req, "403 Forbidden", "", "", "配网会话已过期，请重新加载页面。");
    }
    size_t slen = strlen(ssid), plen = strlen(pass);
    if (slen < 1 || slen > 32 || (plen > 0 && plen < 8) || plen > 64) {
        return send_save_error(req, "400 Bad Request", ssid, base_in,
                               "SSID 长度需要为 1 到 32 个字符；密码可为空（开放网络）或至少 8 个字符。");
    }
    char existing_base[CLOUD_URL_STORE_MAX] = {0};
    if (!cloud_base_url_load(existing_base, sizeof(existing_base))) existing_base[0] = '\0';
    const char *base_use = existing_base;
    bool save_base = false;
    if (base_in[0] != '\0') {
        if (!cloud_normalize_base_url(base_in, base_norm, sizeof(base_norm)) ||
            !cloud_https_url_valid(base_norm, false)) {
            return send_save_error(req, "400 Bad Request", ssid, base_in,
                                   "云端服务器地址需要是有效的 https:// 根地址。");
        }
        base_use = base_norm;
        save_base = strcmp(base_norm, existing_base) != 0;
    }
    if (base_use[0] == '\0') {
        return send_save_error(req, "400 Bad Request", ssid, base_in,
                               "首次配网需要填写云端服务器地址。");
    }
    if (!s_net_inited) {
        return send_save_error(req, "500 Internal Server Error", ssid, base_use, "网络尚未就绪。");
    }
    suspend_auto_reconnect();
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(300));
    if (!sta_apply_and_connect(ssid, pass)) {
        return send_save_error(req, "400 Bad Request", ssid, base_use,
                               "无法发起连接，请检查填写内容后重试。");
    }
    EventBits_t bits = xEventGroupWaitBits(s_events, kGotIp | kFailed, pdFALSE, pdFALSE,
                                           pdMS_TO_TICKS(30000));
    if ((bits & kGotIp) == 0) {
        suspend_auto_reconnect();
        esp_wifi_disconnect();
        return send_save_error(req, "400 Bad Request", ssid, base_use,
                               "无法连接到该 Wi-Fi，请检查名称、密码和信号后重试。");
    }
    bool saved_wifi = cloud_wifi_save(ssid, pass);
    bool saved_base = !save_base || cloud_base_url_save(base_use);
    if (!saved_wifi || !saved_base) {
        return send_save_error(req, "500 Internal Server Error", ssid, base_use,
                               "已连接，但保存设置失败，请重试。");
    }
    s_prov_ok = true;
    s_prov_done = true;
    std::string ok = page_style();
    ok += "<h1>设置已保存</h1><p>已连接 Wi-Fi 并保存设置。相框正在重启，"
          "现在可以离开本页，并把手机切回常用网络。</p></body></html>";
    send_html(req, "200 OK", ok);
    return ESP_OK;
}

void stop_portal_server() {
    if (s_server != nullptr) {
        httpd_stop(s_server);
        s_server = nullptr;
    }
}

void random_password(char *out, size_t n) {
    static const char pool[] = "abcdefghjkmnpqrstuvwxyz23456789";
    const size_t pool_len = sizeof(pool) - 1;
    uint8_t bytes[16];
    size_t need = n < sizeof(bytes) ? n : sizeof(bytes);
    esp_fill_random(bytes, need);
    for (size_t i = 0; i < need; ++i) out[i] = pool[bytes[i] % pool_len];
    out[need] = '\0';
}

} // namespace

bool cloud_net_init(void) { return net_init_locked(); }

bool cloud_wifi_connect(int timeout_ms) {
    if (!net_init_locked()) return false;
    /* An established link must survive scheduled syncs and WebSocket
     * traffic. Re-applying credentials disconnects the AP and tears down
     * every TLS socket, so only reconnect when the link is really down. */
    if (cloud_wifi_is_connected()) return true;
    char ssid[CLOUD_WIFI_SSID_MAX] = {0}, pass[CLOUD_WIFI_PASS_MAX] = {0};
    if (!cloud_wifi_load(ssid, sizeof(ssid), pass, sizeof(pass)) || ssid[0] == '\0') return false;
    suspend_auto_reconnect();
    esp_wifi_disconnect();
    esp_err_t rc = esp_wifi_set_mode(WIFI_MODE_STA);
    if (rc != ESP_OK) return false;
    if (!sta_apply_and_connect(ssid, pass)) return false;
    EventBits_t bits = xEventGroupWaitBits(s_events, kGotIp | kFailed, pdFALSE, pdFALSE,
                                           pdMS_TO_TICKS(timeout_ms > 0 ? timeout_ms : 1));
    if ((bits & kGotIp) && s_ip[0]) {
        apply_modem_sleep();
        return true;
    }
    return false;
}

bool cloud_wifi_is_connected(void) {
    return s_events && (xEventGroupGetBits(s_events) & kGotIp) && s_ip[0] != '\0';
}

bool cloud_wifi_get_ip(char *out, size_t out_size) {
    if (out == nullptr || out_size == 0) return false;
    out[0] = '\0';
    if (s_ip[0] == '\0') return false;
    snprintf(out, out_size, "%s", s_ip);
    return true;
}

int cloud_wifi_rssi(void) {
    if (!cloud_wifi_is_connected()) return 0;
    wifi_ap_record_t ap = {};
    if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK) return 0;
    return (int)ap.rssi;
}

bool cloud_time_sync(int timeout_ms) {
    if (time(nullptr) > 1735689600) return true;
    if (!s_sntp_started) {
        esp_sntp_config_t config = ESP_NETIF_SNTP_DEFAULT_CONFIG("ntp.aliyun.com");
        esp_err_t rc = esp_netif_sntp_init(&config);
        if (rc != ESP_OK && rc != ESP_ERR_INVALID_STATE) return false;
        s_sntp_started = true;
    }
    if (esp_netif_sntp_sync_wait(pdMS_TO_TICKS(timeout_ms > 0 ? timeout_ms : 1)) != ESP_OK) return false;
    return time(nullptr) > 1735689600;
}

cloud_prov_result_t cloud_provisioning_portal(int timeout_ms) {
    if (!net_init_locked()) return CLOUD_PROV_ERROR;
    char existing_base[CLOUD_URL_STORE_MAX] = {0};
    if (!cloud_base_url_load(existing_base, sizeof(existing_base))) existing_base[0] = '\0';
    if (existing_base[0] == '\0') {
#ifdef CONFIG_CLOUD_DEFAULT_BASE_URL
        if (strlen(CONFIG_CLOUD_DEFAULT_BASE_URL) > 0 &&
            cloud_normalize_base_url(CONFIG_CLOUD_DEFAULT_BASE_URL, existing_base, sizeof(existing_base))) {
            cloud_base_url_save(existing_base);
        }
#endif
    }
    s_prov_done = false;
    s_prov_ok = false;
    esp_fill_random(s_prov_nonce, sizeof(s_prov_nonce) - 1);
    s_prov_nonce[sizeof(s_prov_nonce) - 1] = '\0';
    for (size_t i = 0; i < sizeof(s_prov_nonce) - 1; ++i) {
        s_prov_nonce[i] = "0123456789abcdef"[((unsigned char)s_prov_nonce[i]) & 0x0F];
    }
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(s_ap_ssid, sizeof(s_ap_ssid), "PhotoPainter-%02X%02X", mac[4], mac[5]);
    random_password(s_ap_pass, 8);

    suspend_auto_reconnect();
    esp_wifi_disconnect();
    esp_wifi_stop();
    vTaskDelay(pdMS_TO_TICKS(150));
    if (s_ap_netif == nullptr) {
        s_ap_netif = esp_netif_create_default_wifi_ap();
        if (s_ap_netif == nullptr) return CLOUD_PROV_ERROR;
    }
    wifi_config_t ap = {};
    size_t slen = strlen(s_ap_ssid), plen = strlen(s_ap_pass);
    memcpy(ap.ap.ssid, s_ap_ssid, slen);
    ap.ap.ssid_len = (uint8_t)slen;
    memcpy(ap.ap.password, s_ap_pass, plen);
    ap.ap.channel = 1;
    ap.ap.authmode = WIFI_AUTH_WPA2_PSK;
    ap.ap.max_connection = 2;
    ap.ap.pmf_cfg.capable = true;
    ap.ap.pmf_cfg.required = false;
    esp_err_t rc = esp_wifi_set_mode(WIFI_MODE_APSTA);
    if (rc == ESP_OK) rc = esp_wifi_set_config(WIFI_IF_AP, &ap);
    if (rc == ESP_OK) rc = esp_wifi_start();
    if (rc != ESP_OK) {
        ESP_LOGE(TAG, "provisioning AP start failed: %d", (int)rc);
        return CLOUD_PROV_ERROR;
    }

    cloud_display_provisioning(s_ap_ssid, s_ap_pass);

    httpd_config_t hcfg = HTTPD_DEFAULT_CONFIG();
    hcfg.server_port = 80;
    /* save_handler has ~4 KiB of bounded form buffers plus std::string HTML. */
    hcfg.stack_size = 16384;
    hcfg.lru_purge_enable = true;
    hcfg.max_uri_handlers = 4;
    if (httpd_start(&s_server, &hcfg) != ESP_OK) {
        stop_portal_server();
        return CLOUD_PROV_ERROR;
    }
    httpd_uri_t root = {};
    root.uri = "/";
    root.method = HTTP_GET;
    root.handler = root_handler;
    httpd_register_uri_handler(s_server, &root);
    httpd_uri_t save = {};
    save.uri = "/save";
    save.method = HTTP_POST;
    save.handler = save_handler;
    httpd_register_uri_handler(s_server, &save);
    cloud_sound_play(CLOUD_SOUND_PROVISIONING_READY);

    TickType_t start = xTaskGetTickCount();
    TickType_t limit = pdMS_TO_TICKS(timeout_ms > 0 ? timeout_ms : (int)kProvisionTimeoutMs);
    cloud_prov_result_t result = CLOUD_PROV_TIMEOUT;
    while ((xTaskGetTickCount() - start) < limit) {
        if (s_prov_done) {
            result = s_prov_ok ? CLOUD_PROV_OK : CLOUD_PROV_ERROR;
            break;
        }
        if (GP4ButtonGroups != nullptr &&
            (xEventGroupGetBits(GP4ButtonGroups) & set_bit_button(1))) {
            result = CLOUD_PROV_CANCELLED;
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    stop_portal_server();
    esp_wifi_stop();
    return result;
}
