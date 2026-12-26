#include "cloud_sound.h"

#include <atomic>
#include <cstdint>

#include "button_bsp.h"
#include "cloud_audio.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

namespace {

const char *TAG = "cloud_sound";
constexpr UBaseType_t kQueueDepth = 8;
constexpr UBaseType_t kSoundTaskStack = 8192;
constexpr UBaseType_t kSoundTaskPriority = 4;
constexpr uint8_t kDefaultCueVolume = 55;
constexpr EventBits_t kIdleBit = BIT0;

QueueHandle_t s_queue = nullptr;
EventGroupHandle_t s_idle = nullptr;
SemaphoreHandle_t s_state_lock = nullptr;
bool s_inited = false;
std::atomic<bool> s_cue_enabled{true};
std::atomic<uint8_t> s_cue_volume{kDefaultCueVolume};

bool fill_cue_pcm(void *ctx, uint32_t frame_offset, int16_t *stereo_out,
                  uint32_t frame_count) {
    const auto cue = static_cast<cloud_sound_cue_t>(*static_cast<uint8_t *>(ctx));
    return cloud_sound_render_pcm(cue, frame_offset, stereo_out, frame_count);
}

void play_cue(cloud_sound_cue_t cue) {
    if (!s_cue_enabled.load()) return;
    const uint8_t volume = s_cue_volume.load();
    if (volume == 0) return;
    uint8_t raw = static_cast<uint8_t>(cue);
    const uint32_t frames = cloud_sound_cue_frames(cue);
    char err[32] = {0};
    const bool ok = cloud_audio_play_pcm(CLOUD_SOUND_SAMPLE_RATE, frames, fill_cue_pcm, &raw,
                                         (int)volume, err, sizeof(err));
    if (ok) {
        ESP_LOGI(TAG, "cue=%s frames=%lu ok=1", cloud_sound_cue_name(cue),
                 (unsigned long)frames);
    } else {
        ESP_LOGW(TAG, "cue=%s frames=%lu ok=0 err=%s", cloud_sound_cue_name(cue),
                 (unsigned long)frames, err[0] ? err : "unknown");
    }
}

void sound_task(void *arg) {
    (void)arg;
    uint8_t raw = 0;
    for (;;) {
        if (xQueueReceive(s_queue, &raw, portMAX_DELAY) == pdTRUE) {
            play_cue(static_cast<cloud_sound_cue_t>(raw));
        }
        /* Publish idle only under the same lock cloud_sound_play uses to
         * enqueue+clear it, so a cue arriving in this window cannot be missed. */
        if (xSemaphoreTake(s_state_lock, portMAX_DELAY) == pdTRUE) {
            if (uxQueueMessagesWaiting(s_queue) == 0) xEventGroupSetBits(s_idle, kIdleBit);
            xSemaphoreGive(s_state_lock);
        }
    }
}

/* Runs in the button driver's esp_timer callback: enqueue only, never block
 * on the codec or display. The audio task plays the cue while KEY is held. */
void on_gp4_long_press(void) {
    cloud_sound_play(CLOUD_SOUND_KEY_LONG);
}

}  // namespace

extern "C" bool cloud_sound_init(void) {
    if (s_inited) return true;
    if (!cloud_audio_init()) {
        ESP_LOGE(TAG, "audio lock init failed");
        return false;
    }
    s_idle = xEventGroupCreate();
    s_state_lock = xSemaphoreCreateMutex();
    s_queue = xQueueCreate(kQueueDepth, sizeof(uint8_t));
    if (s_idle == nullptr || s_state_lock == nullptr || s_queue == nullptr) {
        ESP_LOGE(TAG, "cue queue allocation failed");
        return false;
    }
    xEventGroupSetBits(s_idle, kIdleBit);
    if (xTaskCreate(sound_task, "cloud_sound", kSoundTaskStack, nullptr, kSoundTaskPriority,
                    nullptr) != pdPASS) {
        ESP_LOGE(TAG, "sound task allocation failed");
        return false;
    }
    s_inited = true;
    Custom_SetGP4LongCallback(on_gp4_long_press);
    ESP_LOGI(TAG, "cues ready: %d motifs, default volume=%d", (int)CLOUD_SOUND_COUNT,
             (int)kDefaultCueVolume);
    return true;
}

extern "C" void cloud_sound_set_policy(bool speaker_enabled, bool prompt_tone, uint32_t volume) {
    if (volume > 100) volume = 100;
    const bool enabled = speaker_enabled && prompt_tone && volume > 0;
    s_cue_enabled.store(enabled);
    s_cue_volume.store((uint8_t)volume);
    ESP_LOGI(TAG, "cue policy enabled=%d volume=%lu", (int)enabled, (unsigned long)volume);
}

extern "C" bool cloud_sound_play(cloud_sound_cue_t cue) {
    if (!s_inited || s_queue == nullptr) return false;
    if ((int)cue < 0 || cue >= CLOUD_SOUND_COUNT) return false;
    if (!s_cue_enabled.load() || s_cue_volume.load() == 0) return false;
    bool sent = false;
    if (xSemaphoreTake(s_state_lock, pdMS_TO_TICKS(20)) == pdTRUE) {
        const uint8_t raw = static_cast<uint8_t>(cue);
        sent = xQueueSend(s_queue, &raw, 0) == pdTRUE;
        if (sent) xEventGroupClearBits(s_idle, kIdleBit);
        xSemaphoreGive(s_state_lock);
    }
    if (!sent) ESP_LOGW(TAG, "cue=%s dropped (queue busy/full)", cloud_sound_cue_name(cue));
    return sent;
}

extern "C" bool cloud_sound_wait_idle(uint32_t timeout_ms) {
    if (!s_inited || s_idle == nullptr) return true;
    if (timeout_ms > 60000u) timeout_ms = 60000u;
    const EventBits_t bits = xEventGroupWaitBits(s_idle, kIdleBit, pdFALSE, pdTRUE,
                                                 pdMS_TO_TICKS(timeout_ms));
    return (bits & kIdleBit) != 0;
}
