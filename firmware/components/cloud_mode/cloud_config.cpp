#include "cloud_config.h"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include <nvs.h>
#include <nvs_flash.h>

namespace {

constexpr const char *NS_MAIN = "ppcloud";
constexpr const char *NS_AUTH = "ppauth";
constexpr const char *NS_WIFI = "wifi";
constexpr const char *NS_STOCK = "PhotoPainter";

constexpr uint32_t SETTINGS_MAGIC = 0x50504346u; /* PPCF */
constexpr uint16_t SETTINGS_STORAGE_VERSION = 2;

struct SettingsBlob {
    uint32_t magic;
    uint16_t storage_version;
    uint16_t reserved;
    uint32_t applied_version;
    cloud_settings_t settings;
};

/* Layout written by cloud.2 and earlier. Keep this exact prefix so an OTA
 * does not discard buttons/display/audio choices before the next sync. */
struct SettingsV1 {
    cloud_button_map_t key;
    cloud_button_map_t boot;
    cloud_battery_widget_t battery_widget;
    uint32_t sleep_poll_minutes;
    bool usb_realtime;
    cloud_refresh_mode_t refresh_battery_mode;
    uint32_t refresh_battery_minutes;
    cloud_refresh_mode_t refresh_usb_mode;
    uint32_t refresh_usb_minutes;
    bool offline_enabled;
    uint32_t cache_count;
    bool audio_speaker_enabled;
    bool audio_auto_play_photo_voice;
    bool audio_prompt_tone;
    uint32_t audio_volume;
    char timezone[CLOUD_TZ_MAX];
};
struct SettingsBlobV1 {
    uint32_t magic;
    uint16_t storage_version;
    uint16_t reserved;
    uint32_t applied_version;
    SettingsV1 settings;
};
static_assert(offsetof(cloud_settings_t, audio_mic_enabled) == sizeof(SettingsV1),
              "v2 appended fields must not change the stored v1 prefix");
static_assert(offsetof(cloud_settings_t, ai_enabled) == sizeof(SettingsV1) + 1,
              "voice opt-in flags must stay adjacent");

void copy_str(char *dst, size_t dst_size, const char *src) {
    if (dst == nullptr || dst_size == 0) return;
    if (src == nullptr) {
        dst[0] = '\0';
        return;
    }
    snprintf(dst, dst_size, "%s", src);
}

bool nvs_read_str(const char *ns, const char *key, char *out, size_t out_size) {
    if (out == nullptr || out_size == 0) return false;
    out[0] = '\0';
    nvs_handle_t h;
    if (nvs_open(ns, NVS_READONLY, &h) != ESP_OK) return false;
    size_t len = out_size;
    esp_err_t err = nvs_get_str(h, key, out, &len);
    nvs_close(h);
    if (err != ESP_OK) {
        out[0] = '\0';
        return false;
    }
    out[out_size - 1] = '\0';
    return true;
}

bool nvs_write_str(const char *ns, const char *key, const char *value) {
    nvs_handle_t h;
    if (nvs_open(ns, NVS_READWRITE, &h) != ESP_OK) return false;
    esp_err_t err = nvs_set_str(h, key, value);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err == ESP_OK;
}

bool nvs_erase(const char *ns, const char *key) {
    nvs_handle_t h;
    if (nvs_open(ns, NVS_READWRITE, &h) != ESP_OK) return false;
    esp_err_t err = nvs_erase_key(h, key);
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err == ESP_OK;
}

const cJSON *obj_item(const cJSON *parent, const char *key) {
    if (!cJSON_IsObject(parent)) return nullptr;
    return cJSON_GetObjectItemCaseSensitive(parent, key);
}

bool read_bool(const cJSON *obj, const char *key, bool *out, bool *present) {
    const cJSON *it = obj_item(obj, key);
    if (present) *present = false;
    if (it == nullptr) return true;
    if (!cJSON_IsBool(it)) return false;
    *out = cJSON_IsTrue(it);
    if (present) *present = true;
    return true;
}

bool read_int(const cJSON *obj, const char *key, int min_v, int max_v, int *out, bool *present) {
    const cJSON *it = obj_item(obj, key);
    if (present) *present = false;
    if (it == nullptr) return true;
    if (!cJSON_IsNumber(it)) return false;
    double v = it->valuedouble;
    if (!std::isfinite(v) || std::floor(v) != v || v < min_v || v > max_v) return false;
    *out = (int)v;
    if (present) *present = true;
    return true;
}

bool parse_button_map(const cJSON *buttons, const char *name, cloud_button_map_t *map,
                      bool is_key) {
    const cJSON *obj = obj_item(buttons, name);
    if (obj == nullptr) return true; /* absent keeps defaults */
    if (!cJSON_IsObject(obj)) return false;
    struct Slot {
        const char *name;
        cloud_action_t *dst;
        bool long_slot;
    } slots[] = {
        {"short", &map->short_press, false},
        {"double", &map->double_press, false},
        {"long", &map->long_press, true},
    };
    for (const auto &slot : slots) {
        const cJSON *it = obj_item(obj, slot.name);
        if (it == nullptr) continue;
        if (!cJSON_IsString(it) || it->valuestring == nullptr) return false;
        cloud_action_t action = cloud_action_from_name(it->valuestring);
        if (action == CLOUD_ACTION_UNSUPPORTED) return false;
        if (action == CLOUD_ACTION_START_PROVISIONING && !(is_key && slot.long_slot)) {
            /* Provisioning must require the KEY long-press + on-screen confirmation. */
            return false;
        }
        *slot.dst = action;
    }
    return true;
}

bool timezone_text_ok(const char *s) {
    if (s == nullptr || s[0] == '\0' || strlen(s) >= CLOUD_TZ_MAX) return false;
    for (const char *p = s; *p; ++p) {
        unsigned char c = (unsigned char)*p;
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '+' || c == '/')) {
            return false;
        }
    }
    return true;
}

bool hhmm_valid(const char *s) {
    if (s == nullptr || strlen(s) != 5 || s[2] != ':') return false;
    if (s[0] < '0' || s[0] > '2' || s[1] < '0' || s[1] > '9' ||
        s[3] < '0' || s[3] > '5' || s[4] < '0' || s[4] > '9') return false;
    int h = (s[0] - '0') * 10 + (s[1] - '0');
    int m = (s[3] - '0') * 10 + (s[4] - '0');
    return h <= 23 && m <= 59;
}

bool parse_refresh_slot(const cJSON *refresh, const char *name, cloud_refresh_mode_t *mode,
                        uint32_t *minutes) {
    const cJSON *obj = obj_item(refresh, name);
    if (obj == nullptr) return true;
    if (!cJSON_IsObject(obj)) return false;
    const cJSON *mode_it = obj_item(obj, "mode");
    if (mode_it != nullptr) {
        if (!cJSON_IsString(mode_it) || mode_it->valuestring == nullptr) return false;
        const char *m = mode_it->valuestring;
        if (strcmp(m, "interval") == 0) {
            *mode = CLOUD_REFRESH_INTERVAL;
        } else if (strcmp(m, "daily") == 0) {
            *mode = CLOUD_REFRESH_DAILY;
        } else if (strcmp(m, "manual") == 0) {
            *mode = CLOUD_REFRESH_MANUAL;
        } else {
            return false;
        }
    }
    int interval = 0;
    bool has_interval = false;
    if (!read_int(obj, "interval_minutes", 15, 10080, &interval, &has_interval)) return false;
    if (has_interval) *minutes = (uint32_t)interval;
    if (*mode == CLOUD_REFRESH_INTERVAL &&
        (!has_interval || *minutes < 15 || *minutes > 10080)) {
        return false;
    }
    if (*mode == CLOUD_REFRESH_DAILY) {
        const cJSON *times = obj_item(obj, "daily_times");
        if (!cJSON_IsArray(times)) return false;
        int n = cJSON_GetArraySize(times);
        if (n < 1 || n > 12) return false;
        for (int i = 0; i < n; ++i) {
            const cJSON *t = cJSON_GetArrayItem(times, i);
            if (!cJSON_IsString(t) || !hhmm_valid(t->valuestring)) return false;
        }
    }
    return true;
}

} // namespace

const char *cloud_action_name(cloud_action_t action) {
    switch (action) {
        case CLOUD_ACTION_NOTHING: return "nothing";
        case CLOUD_ACTION_NEXT: return "next";
        case CLOUD_ACTION_PREVIOUS: return "previous";
        case CLOUD_ACTION_PLAY_VOICE: return "play_voice";
        case CLOUD_ACTION_SYNC_NOW: return "sync_now";
        case CLOUD_ACTION_SHOW_BATTERY: return "show_battery";
        case CLOUD_ACTION_START_PROVISIONING: return "start_provisioning";
        default: return "unsupported";
    }
}

cloud_action_t cloud_action_from_name(const char *name) {
    if (name == nullptr) return CLOUD_ACTION_UNSUPPORTED;
    if (strcmp(name, "nothing") == 0) return CLOUD_ACTION_NOTHING;
    if (strcmp(name, "next") == 0) return CLOUD_ACTION_NEXT;
    if (strcmp(name, "previous") == 0) return CLOUD_ACTION_PREVIOUS;
    if (strcmp(name, "play_voice") == 0) return CLOUD_ACTION_PLAY_VOICE;
    if (strcmp(name, "sync_now") == 0) return CLOUD_ACTION_SYNC_NOW;
    if (strcmp(name, "show_battery") == 0) return CLOUD_ACTION_SHOW_BATTERY;
    if (strcmp(name, "start_provisioning") == 0) return CLOUD_ACTION_START_PROVISIONING;
    return CLOUD_ACTION_UNSUPPORTED;
}

bool cloud_sleep_poll_allowed(uint32_t minutes) {
    return minutes == 0 || minutes == 15 || minutes == 30 || minutes == 60 ||
           minutes == 120 || minutes == 240 || minutes == 360;
}

void cloud_settings_defaults(cloud_settings_t *out) {
    if (out == nullptr) return;
    memset(out, 0, sizeof(*out));
    out->key.short_press = CLOUD_ACTION_NEXT;
    out->key.double_press = CLOUD_ACTION_PLAY_VOICE;
    out->key.long_press = CLOUD_ACTION_START_PROVISIONING;
    out->boot.short_press = CLOUD_ACTION_SYNC_NOW;
    out->boot.double_press = CLOUD_ACTION_SHOW_BATTERY;
    out->boot.long_press = CLOUD_ACTION_NOTHING;
    out->battery_widget = CLOUD_BATTERY_WIDGET_LOW_ONLY;
    out->sleep_poll_minutes = 30;
    out->usb_realtime = true;
    out->refresh_battery_mode = CLOUD_REFRESH_INTERVAL;
    out->refresh_battery_minutes = 360;
    out->refresh_usb_mode = CLOUD_REFRESH_INTERVAL;
    out->refresh_usb_minutes = 60;
    out->offline_enabled = true;
    out->cache_count = 8;
    out->audio_speaker_enabled = true;
    out->audio_auto_play_photo_voice = true;
    out->audio_prompt_tone = true;
    out->audio_volume = 55;
    out->audio_mic_enabled = true;
    out->ai_enabled = false;
    copy_str(out->timezone, sizeof(out->timezone), "Asia/Shanghai");
}

cloud_config_result_t cloud_config_parse(const cJSON *config, cloud_settings_t *out,
                                         uint32_t *version_out, const char **error_code) {
    if (error_code) *error_code = nullptr;
    if (config == nullptr || out == nullptr || version_out == nullptr) {
        if (error_code) *error_code = "CONFIG_INVALID";
        return CLOUD_CONFIG_ERR_ARGUMENT;
    }
    if (!cJSON_IsObject(config)) {
        if (error_code) *error_code = "CONFIG_INVALID";
        return CLOUD_CONFIG_ERR_INVALID;
    }
    const cJSON *ver_it = obj_item(config, "version");
    if (!cJSON_IsNumber(ver_it) || !std::isfinite(ver_it->valuedouble) ||
        std::floor(ver_it->valuedouble) != ver_it->valuedouble ||
        ver_it->valuedouble <= 0 || ver_it->valuedouble > 9007199254740991.0) {
        if (error_code) *error_code = "CONFIG_INVALID";
        return CLOUD_CONFIG_ERR_VERSION;
    }
    const cJSON *schema = obj_item(config, "schema_version");
    if (!cJSON_IsNumber(schema) || schema->valuedouble != 1.0) {
        if (error_code) *error_code = "CONFIG_UNSUPPORTED";
        return CLOUD_CONFIG_ERR_SCHEMA;
    }
    const cJSON *settings = obj_item(config, "settings");
    if (!cJSON_IsObject(settings)) {
        if (error_code) *error_code = "CONFIG_INVALID";
        return CLOUD_CONFIG_ERR_INVALID;
    }

    cloud_settings_t s;
    cloud_settings_defaults(&s);

    const cJSON *buttons = obj_item(settings, "buttons");
    if (buttons != nullptr) {
        if (!cJSON_IsObject(buttons)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (!parse_button_map(buttons, "KEY", &s.key, true) ||
            !parse_button_map(buttons, "BOOT", &s.boot, false)) {
            /* Distinguish an unsupported action from a malformed type. */
            bool unsupported = false;
            for (const char *btn : {"KEY", "BOOT"}) {
                const cJSON *obj = obj_item(buttons, btn);
                for (const char *slot : {"short", "double", "long"}) {
                    const cJSON *it = obj_item(obj, slot);
                    if (cJSON_IsString(it) &&
                        cloud_action_from_name(it->valuestring) == CLOUD_ACTION_UNSUPPORTED) {
                        unsupported = true;
                    }
                }
            }
            if (error_code) *error_code = unsupported ? "CONFIG_UNSUPPORTED" : "CONFIG_INVALID";
            return unsupported ? CLOUD_CONFIG_ERR_UNSUPPORTED : CLOUD_CONFIG_ERR_INVALID;
        }
    }

    const cJSON *display = obj_item(settings, "display");
    if (display != nullptr) {
        if (!cJSON_IsObject(display)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        const cJSON *widgets = obj_item(display, "widgets");
        if (widgets != nullptr) {
            if (!cJSON_IsObject(widgets)) {
                if (error_code) *error_code = "CONFIG_INVALID";
                return CLOUD_CONFIG_ERR_INVALID;
            }
            const cJSON *batt = obj_item(widgets, "battery");
            if (batt != nullptr) {
                if (!cJSON_IsObject(batt)) {
                    if (error_code) *error_code = "CONFIG_INVALID";
                    return CLOUD_CONFIG_ERR_INVALID;
                }
                const cJSON *mode = obj_item(batt, "mode");
                if (mode != nullptr) {
                    if (!cJSON_IsString(mode) || mode->valuestring == nullptr) {
                        if (error_code) *error_code = "CONFIG_INVALID";
                        return CLOUD_CONFIG_ERR_INVALID;
                    }
                    if (strcmp(mode->valuestring, "always") == 0) {
                        s.battery_widget = CLOUD_BATTERY_WIDGET_ALWAYS;
                    } else if (strcmp(mode->valuestring, "low_only") == 0) {
                        s.battery_widget = CLOUD_BATTERY_WIDGET_LOW_ONLY;
                    } else if (strcmp(mode->valuestring, "hidden") == 0) {
                        s.battery_widget = CLOUD_BATTERY_WIDGET_HIDDEN;
                    } else {
                        if (error_code) *error_code = "CONFIG_INVALID";
                        return CLOUD_CONFIG_ERR_INVALID;
                    }
                }
            }
        }
    }

    const cJSON *refresh = obj_item(settings, "refresh");
    if (refresh != nullptr) {
        if (!cJSON_IsObject(refresh)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        const cJSON *tz = obj_item(refresh, "timezone");
        if (tz != nullptr) {
            if (!cJSON_IsString(tz) || !timezone_text_ok(tz->valuestring)) {
                if (error_code) *error_code = "CONFIG_INVALID";
                return CLOUD_CONFIG_ERR_INVALID;
            }
            copy_str(s.timezone, sizeof(s.timezone), tz->valuestring);
        }
        if (!parse_refresh_slot(refresh, "battery", &s.refresh_battery_mode,
                                &s.refresh_battery_minutes) ||
            !parse_refresh_slot(refresh, "usb", &s.refresh_usb_mode, &s.refresh_usb_minutes)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
    }

    const cJSON *delivery = obj_item(settings, "delivery");
    if (delivery != nullptr) {
        if (!cJSON_IsObject(delivery)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        int poll = (int)s.sleep_poll_minutes;
        bool present = false;
        if (!read_int(delivery, "sleep_poll_minutes", 0, 360, &poll, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (present && !cloud_sleep_poll_allowed((uint32_t)poll)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (present) s.sleep_poll_minutes = (uint32_t)poll;
        bool dummy = false;
        if (!read_bool(delivery, "usb_realtime", &s.usb_realtime, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        /* airdrop_enabled and wake_for_reminders are server-side policy; validate type only. */
        if (!read_bool(delivery, "airdrop_enabled", &dummy, &present) ||
            !read_bool(delivery, "wake_for_reminders", &dummy, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
    }

    const cJSON *offline = obj_item(settings, "offline");
    if (offline != nullptr) {
        if (!cJSON_IsObject(offline)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (!read_bool(offline, "enabled", &s.offline_enabled, nullptr)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        int cc = (int)s.cache_count;
        bool present = false;
        if (!read_int(offline, "cache_count", 1, 20, &cc, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (present) s.cache_count = (uint32_t)cc;
        const cJSON *fallback = obj_item(offline, "fallback");
        if (fallback != nullptr) {
            if (!cJSON_IsString(fallback) || fallback->valuestring == nullptr) {
                if (error_code) *error_code = "CONFIG_INVALID";
                return CLOUD_CONFIG_ERR_INVALID;
            }
            if (strcmp(fallback->valuestring, "cycle_cached") != 0) {
                if (error_code) *error_code = "CONFIG_UNSUPPORTED";
                return CLOUD_CONFIG_ERR_UNSUPPORTED;
            }
        }
    }

    const cJSON *audio = obj_item(settings, "audio");
    if (audio != nullptr) {
        if (!cJSON_IsObject(audio)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        bool present = false;
        if (!read_bool(audio, "speaker_enabled", &s.audio_speaker_enabled, &present) ||
            !read_bool(audio, "auto_play_photo_voice", &s.audio_auto_play_photo_voice, &present) ||
            !read_bool(audio, "prompt_tone", &s.audio_prompt_tone, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        int vol = (int)s.audio_volume;
        if (!read_int(audio, "volume", 0, 100, &vol, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        if (present) s.audio_volume = (uint32_t)vol;
        if (!read_bool(audio, "mic_enabled", &s.audio_mic_enabled, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
    }
    /* Native XiaoZhi is an always-armed microphone service when enabled.
       Honor the platform master switch so turning AI off also releases the
       microphone/codec and allows automatic light sleep. The firmware only
       arms the local wake-word detector, so an enabled service still uses
       wake_word mode; ai.enabled is the power master switch. */
    const cJSON *ai = obj_item(settings, "ai");
    if (ai != nullptr) {
        if (!cJSON_IsObject(ai)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
        bool present = false;
        if (!read_bool(ai, "enabled", &s.ai_enabled, &present)) {
            if (error_code) *error_code = "CONFIG_INVALID";
            return CLOUD_CONFIG_ERR_INVALID;
        }
    }

    *out = s;
    *version_out = (uint32_t)ver_it->valuedouble;
    return CLOUD_CONFIG_OK;
}

esp_err_t cloud_nvs_init(void) {
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ret = nvs_flash_erase();
        if (ret == ESP_OK) ret = nvs_flash_init();
    }
    return ret;
}

bool cloud_settings_load(cloud_settings_t *out, uint32_t *applied_version) {
    if (out == nullptr) return false;
    cloud_settings_defaults(out);
    if (applied_version) *applied_version = 0;
    nvs_handle_t h;
    if (nvs_open(NS_MAIN, NVS_READONLY, &h) != ESP_OK) return false;
    uint8_t raw[sizeof(SettingsBlob)] = {0};
    size_t len = 0;
    esp_err_t err = nvs_get_blob(h, "settings", nullptr, &len);
    if (err == ESP_OK && len <= sizeof(raw)) {
        size_t actual = sizeof(raw);
        err = nvs_get_blob(h, "settings", raw, &actual);
        if (err == ESP_OK) len = actual;
    } else if (err == ESP_OK) {
        err = ESP_FAIL;
    }
    nvs_close(h);
    if (err != ESP_OK) return false;
    uint32_t applied = 0;
    if (len == sizeof(SettingsBlob)) {
        SettingsBlob blob;
        memcpy(&blob, raw, sizeof(blob));
        if (blob.magic != SETTINGS_MAGIC || blob.storage_version != SETTINGS_STORAGE_VERSION) {
            return false;
        }
        *out = blob.settings;
        applied = blob.applied_version;
    } else if (len == sizeof(SettingsBlobV1)) {
        SettingsBlobV1 old;
        memcpy(&old, raw, sizeof(old));
        if (old.magic != SETTINGS_MAGIC || old.storage_version != 1) return false;
        /* Defaults already set the new booleans: keep microphone enabled in
           settings, but native AI stays off until the platform enables it. */
        memcpy(out, &old.settings, sizeof(old.settings));
        applied = old.applied_version;
    } else {
        return false;
    }
    /* Defensive clamp: a stale/corrupt blob must not produce an unsafe map. */
    cloud_settings_t def;
    cloud_settings_defaults(&def);
    if (out->key.long_press == CLOUD_ACTION_START_PROVISIONING ||
        out->key.long_press == CLOUD_ACTION_UNSUPPORTED) {
        /* allowed */
    }
    if (out->boot.long_press == CLOUD_ACTION_START_PROVISIONING ||
        out->boot.long_press == CLOUD_ACTION_UNSUPPORTED) {
        out->boot.long_press = CLOUD_ACTION_NOTHING;
    }
    if (!cloud_sleep_poll_allowed(out->sleep_poll_minutes)) out->sleep_poll_minutes = 30;
    if (out->cache_count < 1 || out->cache_count > 20) out->cache_count = 8;
    if (out->audio_volume > 100) out->audio_volume = 55;
    if (!timezone_text_ok(out->timezone)) copy_str(out->timezone, sizeof(out->timezone), def.timezone);
    if (applied_version) *applied_version = applied;
    return true;
}

bool cloud_settings_save(const cloud_settings_t *in, uint32_t version) {
    if (in == nullptr) return false;
    SettingsBlob blob;
    memset(&blob, 0, sizeof(blob));
    blob.magic = SETTINGS_MAGIC;
    blob.storage_version = SETTINGS_STORAGE_VERSION;
    blob.applied_version = version;
    blob.settings = *in;
    nvs_handle_t h;
    if (nvs_open(NS_MAIN, NVS_READWRITE, &h) != ESP_OK) return false;
    esp_err_t err = nvs_set_blob(h, "settings", &blob, sizeof(blob));
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err == ESP_OK;
}

uint32_t cloud_applied_config_version(void) {
    uint32_t v = 0;
    cloud_settings_t s;
    if (!cloud_settings_load(&s, &v)) return 0;
    return v;
}

bool cloud_device_token_load(char *out, size_t out_size) {
    if (!nvs_read_str(NS_AUTH, "dev_token", out, out_size)) return false;
    size_t len = strlen(out);
    return len >= 8 && len < CLOUD_TOKEN_MAX;
}

bool cloud_device_token_save(const char *token) {
    if (token == nullptr || strlen(token) < 8 || strlen(token) >= CLOUD_TOKEN_MAX) return false;
    return nvs_write_str(NS_AUTH, "dev_token", token);
}

bool cloud_device_token_clear(void) {
    bool ok = nvs_erase(NS_AUTH, "dev_token");
    cloud_trial_clear();
    return ok;
}

bool cloud_enrollment_load(cloud_enrollment_t *out) {
    if (out == nullptr) return false;
    memset(out, 0, sizeof(*out));
    bool ok = nvs_read_str(NS_AUTH, "enr_token", out->enrollment_token, sizeof(out->enrollment_token)) &&
              nvs_read_str(NS_AUTH, "enr_id", out->enrollment_id, sizeof(out->enrollment_id)) &&
              nvs_read_str(NS_AUTH, "enr_code", out->pairing_code, sizeof(out->pairing_code)) &&
              nvs_read_str(NS_AUTH, "enr_url", out->claim_url, sizeof(out->claim_url)) &&
              nvs_read_str(NS_AUTH, "enr_exp", out->expires_at, sizeof(out->expires_at));
    if (!ok || out->enrollment_token[0] == '\0') {
        memset(out, 0, sizeof(*out));
        return false;
    }
    return true;
}

bool cloud_enrollment_save(const cloud_enrollment_t *in) {
    if (in == nullptr || in->enrollment_token[0] == '\0') return false;
    bool ok = nvs_write_str(NS_AUTH, "enr_token", in->enrollment_token) &&
              nvs_write_str(NS_AUTH, "enr_id", in->enrollment_id) &&
              nvs_write_str(NS_AUTH, "enr_code", in->pairing_code) &&
              nvs_write_str(NS_AUTH, "enr_url", in->claim_url) &&
              nvs_write_str(NS_AUTH, "enr_exp", in->expires_at);
    return ok;
}

void cloud_enrollment_clear(void) {
    for (const char *key : {"enr_token", "enr_id", "enr_code", "enr_url", "enr_exp"}) {
        nvs_erase(NS_AUTH, key);
    }
}

bool cloud_wifi_load(char *ssid, size_t ssid_size, char *password, size_t password_size) {
    if (ssid == nullptr || password == nullptr) return false;
    char s[CLOUD_WIFI_SSID_MAX] = {0};
    char p[CLOUD_WIFI_PASS_MAX] = {0};
    nvs_handle_t h;
    bool ok = false;
    if (nvs_open(NS_WIFI, NVS_READONLY, &h) == ESP_OK) {
        size_t sl = sizeof(s), pl = sizeof(p);
        if (nvs_get_str(h, "ssid", s, &sl) == ESP_OK && s[0] != '\0' &&
            nvs_get_str(h, "password", p, &pl) == ESP_OK) {
            ok = true;
        }
        nvs_close(h);
    }
    if (ok) {
        copy_str(ssid, ssid_size, s);
        copy_str(password, password_size, p);
    }
    return ok;
}

bool cloud_wifi_save(const char *ssid, const char *password) {
    if (ssid == nullptr || password == nullptr || ssid[0] == '\0') return false;
    return nvs_write_str(NS_WIFI, "ssid", ssid) && nvs_write_str(NS_WIFI, "password", password);
}

bool cloud_base_url_load(char *out, size_t out_size) {
    return nvs_read_str(NS_MAIN, "base_url", out, out_size) && out[0] != '\0';
}

bool cloud_base_url_save(const char *base_url) {
    if (base_url == nullptr || base_url[0] == '\0') return false;
    return nvs_write_str(NS_MAIN, "base_url", base_url);
}

bool cloud_clear_user_data(void) {
    bool ok = cloud_device_token_clear();
    cloud_enrollment_clear();
    nvs_erase(NS_MAIN, "disp_plan");
    nvs_erase(NS_MAIN, "disp_frame");
    nvs_erase(NS_MAIN, "disp_asset");
    nvs_erase(NS_MAIN, "disp_sha");
    nvs_erase(NS_MAIN, "disp_ref_at");
    nvs_erase(NS_MAIN, "disp_ref_ep");
    nvs_erase(NS_MAIN, "disp_ref_ms");
    nvs_erase(NS_MAIN, "trial_rel");
    nvs_erase(NS_MAIN, "trial_ver");
    return ok;
}

bool cloud_display_state_load(cloud_display_state_t *out) {
    if (out == nullptr) return false;
    memset(out, 0, sizeof(*out));
    nvs_handle_t h;
    if (nvs_open(NS_MAIN, NVS_READONLY, &h) != ESP_OK) return false;
    size_t len = sizeof(out->plan_id);
    nvs_get_str(h, "disp_plan", out->plan_id, &len);
    len = sizeof(out->frame_id);
    nvs_get_str(h, "disp_frame", out->frame_id, &len);
    len = sizeof(out->asset_id);
    nvs_get_str(h, "disp_asset", out->asset_id, &len);
    len = sizeof(out->sha256);
    nvs_get_str(h, "disp_sha", out->sha256, &len);
    len = sizeof(out->last_refresh_at);
    nvs_get_str(h, "disp_ref_at", out->last_refresh_at, &len);
    nvs_get_i64(h, "disp_ref_ep", &out->last_refresh_epoch);
    nvs_get_u32(h, "disp_ref_ms", &out->refresh_ms);
    nvs_close(h);
    return true;
}

bool cloud_display_state_save(const cloud_display_state_t *in) {
    if (in == nullptr) return false;
    nvs_handle_t h;
    if (nvs_open(NS_MAIN, NVS_READWRITE, &h) != ESP_OK) return false;
    esp_err_t err = ESP_OK;
    auto put = [&](const char *key, const char *val) {
        if (err == ESP_OK) err = nvs_set_str(h, key, val ? val : "");
    };
    put("disp_plan", in->plan_id);
    put("disp_frame", in->frame_id);
    put("disp_asset", in->asset_id);
    put("disp_sha", in->sha256);
    put("disp_ref_at", in->last_refresh_at);
    if (err == ESP_OK) err = nvs_set_i64(h, "disp_ref_ep", in->last_refresh_epoch);
    if (err == ESP_OK) err = nvs_set_u32(h, "disp_ref_ms", in->refresh_ms);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err == ESP_OK;
}

bool cloud_trial_load(char *release_id, size_t rid_size, char *version, size_t ver_size) {
    if (release_id == nullptr || rid_size == 0 || version == nullptr || ver_size == 0) return false;
    release_id[0] = '\0';
    version[0] = '\0';
    return nvs_read_str(NS_MAIN, "trial_rel", release_id, rid_size) && release_id[0] != '\0' &&
           nvs_read_str(NS_MAIN, "trial_ver", version, ver_size);
}

bool cloud_trial_save(const char *release_id, const char *version) {
    if (release_id == nullptr || version == nullptr) return false;
    return nvs_write_str(NS_MAIN, "trial_rel", release_id) &&
           nvs_write_str(NS_MAIN, "trial_ver", version);
}

void cloud_trial_clear(void) {
    nvs_erase(NS_MAIN, "trial_rel");
    nvs_erase(NS_MAIN, "trial_ver");
}

bool cloud_maybe_set_default_mode(uint8_t *mode_inout) {
    if (mode_inout == nullptr) return false;
    nvs_handle_t h;
    if (nvs_open(NS_MAIN, NVS_READWRITE, &h) != ESP_OK) return false;
    uint8_t migrated = 0;
    bool first = (nvs_get_u8(h, "mode_set_v1", &migrated) != ESP_OK);
    if (first) {
        /* Commit the stock namespace first: if that fails, leave the migration
         * marker unset so the next boot retries instead of stranding the frame
         * in the old mode forever. */
        nvs_handle_t stock;
        esp_err_t err = nvs_open(NS_STOCK, NVS_READWRITE, &stock);
        if (err == ESP_OK) {
            err = nvs_set_u8(stock, "PhotPainterMode", 5);
            if (err == ESP_OK) err = nvs_set_u8(stock, "Mode_Flag", 1);
            if (err == ESP_OK) err = nvs_commit(stock);
            nvs_close(stock);
        }
        if (err != ESP_OK) {
            nvs_close(h);
            return false;
        }
        err = nvs_set_u8(h, "mode_set_v1", 1);
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
        *mode_inout = 5;
        if (err != ESP_OK) {
            /* Stock namespace already says Cloud; retry the marker next boot. */
            return true;
        }
        return true;
    }
    nvs_close(h);
    return false;
}
