#pragma once

/*
 * PhotoPainter Cloud mode: persistent state and server-config validation.
 *
 * Secrets (device_token, enrollment_token) are stored only in NVS and are
 * never logged. Wi-Fi credentials reuse the stock firmware's `wifi` NVS
 * namespace so existing provisioning keeps working.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cJSON.h"
#include "esp_err.h"
#include "sdkconfig.h"

#ifdef __cplusplus
extern "C" {
#endif

#ifdef CONFIG_CLOUD_FIRMWARE_VERSION
#define CLOUD_FW_VERSION       CONFIG_CLOUD_FIRMWARE_VERSION
#else
#define CLOUD_FW_VERSION       "2.6.1-cloud.6"
#endif
#ifdef CONFIG_CLOUD_FIRMWARE_BUILD
#define CLOUD_FW_BUILD         CONFIG_CLOUD_FIRMWARE_BUILD
#else
#define CLOUD_FW_BUILD         "20261226.4"
#endif
#define CLOUD_HARDWARE_MODEL   "esp32s3-photopainter-e6"
#define CLOUD_DEVICE_MODEL     "PhotoPainter"
#define CLOUD_HARDWARE_REV     "v2"
#define CLOUD_PROTOCOL_VERSION 1

#define CLOUD_WIFI_SSID_MAX    33
#define CLOUD_WIFI_PASS_MAX    65
#define CLOUD_URL_STORE_MAX    512
#define CLOUD_TOKEN_MAX        384
#define CLOUD_ENROLL_ID_MAX    96
#define CLOUD_PAIR_CODE_MAX    16
#define CLOUD_EXPIRES_MAX      40
#define CLOUD_ID_MAX           96
#define CLOUD_SHA_HEX_MAX      65
#define CLOUD_TZ_MAX           64
#define CLOUD_CLAIM_URL_MAX    384
#define CLOUD_MEDIA_URL_MAX    1024

typedef enum {
    CLOUD_ACTION_NOTHING = 0,
    CLOUD_ACTION_NEXT,
    CLOUD_ACTION_PREVIOUS,
    CLOUD_ACTION_PLAY_VOICE,
    CLOUD_ACTION_SYNC_NOW,
    CLOUD_ACTION_SHOW_BATTERY,
    CLOUD_ACTION_START_PROVISIONING,
    CLOUD_ACTION_UNSUPPORTED,
} cloud_action_t;

typedef struct {
    cloud_action_t short_press;
    cloud_action_t double_press;
    cloud_action_t long_press;
} cloud_button_map_t;

typedef enum {
    CLOUD_BATTERY_WIDGET_ALWAYS = 0,
    CLOUD_BATTERY_WIDGET_LOW_ONLY,
    CLOUD_BATTERY_WIDGET_HIDDEN,
} cloud_battery_widget_t;

typedef enum {
    CLOUD_REFRESH_INTERVAL = 0,
    CLOUD_REFRESH_DAILY,
    CLOUD_REFRESH_MANUAL,
} cloud_refresh_mode_t;

typedef struct {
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
    /* Appended in storage v2. Native XiaoZhi voice is opt-in and only runs
       when BOTH the platform AI switch and microphone switch are on. */
    bool audio_mic_enabled;
    bool ai_enabled;
} cloud_settings_t;

typedef struct {
    bool valid;
    bool usb_present;
    bool charging;
    bool battery_present;
    int battery_percent; /* -1 when unavailable */
    int battery_mv;      /* -1 when unavailable */
    bool env_valid;
    float temperature_c;
    float humidity_rh;
    char error_code[32];
} cloud_power_t;

typedef struct {
    char enrollment_id[CLOUD_ENROLL_ID_MAX];
    char enrollment_token[CLOUD_TOKEN_MAX];
    char pairing_code[CLOUD_PAIR_CODE_MAX];
    char claim_url[CLOUD_CLAIM_URL_MAX];
    char expires_at[CLOUD_EXPIRES_MAX];
} cloud_enrollment_t;

typedef struct {
    char plan_id[CLOUD_ID_MAX];
    char frame_id[CLOUD_ID_MAX];
    char asset_id[CLOUD_ID_MAX];
    char sha256[CLOUD_SHA_HEX_MAX];
    char last_refresh_at[CLOUD_EXPIRES_MAX];
    int64_t last_refresh_epoch;
    uint32_t refresh_ms;
} cloud_display_state_t;

typedef enum {
    CLOUD_CONFIG_OK = 0,
    CLOUD_CONFIG_ERR_ARGUMENT,
    CLOUD_CONFIG_ERR_VERSION,
    CLOUD_CONFIG_ERR_SCHEMA,
    CLOUD_CONFIG_ERR_UNSUPPORTED,
    CLOUD_CONFIG_ERR_INVALID,
} cloud_config_result_t;

/* Initialise NVS (erases only when NVS itself reports an unusable layout). */
esp_err_t cloud_nvs_init(void);

void cloud_settings_defaults(cloud_settings_t *out);

/*
 * Parse and validate a `config` object from sync: {version,schema_version,settings}.
 * Returns CLOUD_CONFIG_OK only when every device-relevant value is supported.
 * Error token (CONFIG_UNSUPPORTED / CONFIG_INVALID) is provided for the ack.
 */
cloud_config_result_t cloud_config_parse(const cJSON *config, cloud_settings_t *out,
                                         uint32_t *version_out, const char **error_code);

const char *cloud_action_name(cloud_action_t action);
cloud_action_t cloud_action_from_name(const char *name);
bool cloud_sleep_poll_allowed(uint32_t minutes);

bool cloud_settings_load(cloud_settings_t *out, uint32_t *applied_version);
bool cloud_settings_save(const cloud_settings_t *in, uint32_t version);
uint32_t cloud_applied_config_version(void);
bool cloud_device_token_load(char *out, size_t out_size);
bool cloud_device_token_save(const char *token);
bool cloud_device_token_clear(void);
bool cloud_enrollment_load(cloud_enrollment_t *out);
bool cloud_enrollment_save(const cloud_enrollment_t *in);
void cloud_enrollment_clear(void);

bool cloud_wifi_load(char *ssid, size_t ssid_size, char *password, size_t password_size);
bool cloud_wifi_save(const char *ssid, const char *password);
bool cloud_base_url_load(char *out, size_t out_size);
bool cloud_base_url_save(const char *base_url);
bool cloud_clear_user_data(void); /* explicit factory reset: binds removed below */

bool cloud_display_state_load(cloud_display_state_t *out);
bool cloud_display_state_save(const cloud_display_state_t *in);

bool cloud_trial_load(char *release_id, size_t rid_size, char *version, size_t ver_size);
bool cloud_trial_save(const char *release_id, const char *version);
void cloud_trial_clear(void);

/* Apply-once migration so a freshly flashed/updated device boots Cloud mode. */
bool cloud_maybe_set_default_mode(uint8_t *mode_inout);

#ifdef __cplusplus
}
#endif
