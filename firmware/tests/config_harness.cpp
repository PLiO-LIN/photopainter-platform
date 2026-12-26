/* Host harness for cloud_config_parse(). Reads one JSON document on stdin:
 *   {"config": <sync.config object>}
 * and prints the parser result plus the effective device fields as JSON. */
#include <cstdio>
#include <iostream>
#include <iterator>
#include <string>

#include "cJSON.h"
#include "cloud_config.h"

int main() {
    std::string input((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
    cJSON *root = cJSON_Parse(input.c_str());
    const cJSON *config = root ? cJSON_GetObjectItemCaseSensitive(root, "config") : nullptr;
    cloud_settings_t s;
    cloud_settings_defaults(&s);
    uint32_t version = 424242;
    const char *error = nullptr;
    cloud_config_result_t rc = cloud_config_parse(config, &s, &version, &error);

    cJSON *out = cJSON_CreateObject();
    cJSON_AddNumberToObject(out, "rc", (double)rc);
    cJSON_AddStringToObject(out, "error", error ? error : "");
    cJSON_AddNumberToObject(out, "version", (double)version);
    cJSON_AddStringToObject(out, "timezone", s.timezone);
    cJSON_AddStringToObject(out, "key_short", cloud_action_name(s.key.short_press));
    cJSON_AddStringToObject(out, "key_double", cloud_action_name(s.key.double_press));
    cJSON_AddStringToObject(out, "key_long", cloud_action_name(s.key.long_press));
    cJSON_AddStringToObject(out, "boot_short", cloud_action_name(s.boot.short_press));
    cJSON_AddStringToObject(out, "boot_double", cloud_action_name(s.boot.double_press));
    cJSON_AddStringToObject(out, "boot_long", cloud_action_name(s.boot.long_press));
    cJSON_AddNumberToObject(out, "battery_widget", (double)s.battery_widget);
    cJSON_AddNumberToObject(out, "sleep_poll_minutes", (double)s.sleep_poll_minutes);
    cJSON_AddBoolToObject(out, "usb_realtime", s.usb_realtime);
    cJSON_AddNumberToObject(out, "refresh_battery_mode", (double)s.refresh_battery_mode);
    cJSON_AddNumberToObject(out, "refresh_battery_minutes", (double)s.refresh_battery_minutes);
    cJSON_AddNumberToObject(out, "refresh_usb_mode", (double)s.refresh_usb_mode);
    cJSON_AddNumberToObject(out, "refresh_usb_minutes", (double)s.refresh_usb_minutes);
    cJSON_AddBoolToObject(out, "offline_enabled", s.offline_enabled);
    cJSON_AddNumberToObject(out, "cache_count", (double)s.cache_count);
    cJSON_AddBoolToObject(out, "audio_speaker_enabled", s.audio_speaker_enabled);
    cJSON_AddBoolToObject(out, "audio_auto_play_photo_voice", s.audio_auto_play_photo_voice);
    cJSON_AddBoolToObject(out, "audio_prompt_tone", s.audio_prompt_tone);
    cJSON_AddNumberToObject(out, "audio_volume", (double)s.audio_volume);
    cJSON_AddBoolToObject(out, "audio_mic_enabled", s.audio_mic_enabled);
    cJSON_AddBoolToObject(out, "ai_enabled", s.ai_enabled);
    cJSON_AddStringToObject(out, "firmware_version", CLOUD_FW_VERSION);
    cJSON_AddStringToObject(out, "firmware_build", CLOUD_FW_BUILD);
    char *printed = cJSON_PrintUnformatted(out);
    if (printed) {
        std::fputs(printed, stdout);
        cJSON_free(printed);
    }
    cJSON_Delete(out);
    cJSON_Delete(root);
    return 0;
}
