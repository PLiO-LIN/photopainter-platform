/*
 * Cloud-mode XiaoZhi voice assistant.
 *
 * Cloud mode previously only played cloud cues / cloud voice-notes through
 * the ES8311. This module adds the native XiaoZhi voice loop on top of the
 * same hardware, without starting the native Application or WifiBoard:
 *
 *   local wake word (ESP-SR WakeNet from the assets partition)
 *     -> WebSocket to the existing XiaoZhi service (NVS `websocket` /
 *        stock OTA endpoint config)
 *     -> continuous Opus uplink + server TTS downlink
 *
 * It installs a minimal CloudBoard before anything touches Board::GetInstance()
 * so the native WifiBoard constructor (legacy tasks, its own codec) never runs.
 * The cloud codec and voice share the single codec_board singleton and the
 * single I2S port; cloud_voice_audio_acquire()/release() arbitrate cue playback.
 */

#include "cloud_voice.h"
#include "sdkconfig.h"

#ifdef CONFIG_CLOUD_XIAOZHI_VOICE

#include <atomic>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

#include <cJSON.h>
#include <esp_codec_dev.h>
#include <esp_log.h>
#include <esp_partition.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include <time.h>

#include "audio/audio_codec.h"
#include "audio/audio_service.h"
#include "board.h"
#include "cloud_audio.h"
#include "cloud_wifi.h"
#include "esp_network.h"
#include "ota.h"
#include "protocols/websocket_protocol.h"
#include "settings.h"

#define TAG "CloudVoice"

namespace {

/* ------------------------------------------------------------------ */
/* Small state shared with callbacks running on other tasks             */
/* ------------------------------------------------------------------ */

enum VoiceEventType : uint8_t {
    VOICE_EVENT_WAKE = 1,
    VOICE_EVENT_SEND_AUDIO,
    VOICE_EVENT_TTS_START,
    VOICE_EVENT_TTS_STOP,
    VOICE_EVENT_CHANNEL_CLOSED,
    VOICE_EVENT_NETWORK_ERROR,
    VOICE_EVENT_PLAYBACK_DRAINED,
    VOICE_EVENT_TOGGLE,
};

struct VoiceEvent {
    uint8_t type;
    char text[40];
};

constexpr int kEventQueueLen = 24;
/* Same stack budget as the native main task: OpenAudioChannel() and the stock
 * OTA config check run TLS handshakes from this task. */
constexpr int kVoiceTaskStack = 16384;

std::atomic<int> g_state{CLOUD_VOICE_STATE_OFF};
std::atomic<bool> g_task_started{false};
std::atomic<bool> g_voice_ready{false};
std::atomic<bool> g_cloud_audio_active{false};
std::atomic<bool> g_wake_pending{false};
std::atomic<bool> g_wake_word_on{false};
std::atomic<bool> g_session_open{false};
std::atomic<uint32_t> g_wake_count{0};
std::atomic<uint32_t> g_tts_packets{0};
std::atomic<uint32_t> g_audio_tx_packets{0};
std::atomic<uint32_t> g_gate_busy{0};
std::atomic<uint32_t> g_gate_acquired{0};

struct VoiceCounters {
    uint32_t session_count = 0;
    uint32_t error_count = 0;
    uint32_t config_refresh_count = 0;
    uint8_t config_source = 0; /* 0 none, 1 cached websocket NVS, 2 refreshed from OTA */
    uint8_t activation_required = 0;
    char last_trigger[16] = "none";
    char last_wake_word[40] = "";
    char last_error[64] = "none";
    char last_stt[96] = "";
    char last_reply[96] = "";
};
std::mutex g_counters_mutex;
VoiceCounters g_counters;

/* Serialises wake-word arming against cloud cue playback (single I2S bus). */
std::mutex g_gate_mutex;

AudioService *s_audio = nullptr;
class CloudAudioCodec *s_codec = nullptr;
WebsocketProtocol *s_protocol = nullptr;
QueueHandle_t s_queue = nullptr;
TaskHandle_t s_task = nullptr;
srmodel_list_t *s_models = nullptr;
AudioCodec *g_codec_for_board = nullptr;

uint8_t s_volume = 55;
bool g_has_config = false;
bool g_tts_active = false;
bool g_pending_listening = false;
int64_t g_pending_listening_since = 0;
int64_t g_last_config_attempt_ms = 0;
int64_t g_last_status_log_ms = 0;
int64_t g_next_arm_attempt_ms = 0;

const char *state_name(int state) {
    switch (state) {
        case CLOUD_VOICE_STATE_OFF: return "off";
        case CLOUD_VOICE_STATE_STARTING: return "starting";
        case CLOUD_VOICE_STATE_UNAVAILABLE: return "unavailable";
        case CLOUD_VOICE_STATE_IDLE: return "idle";
        case CLOUD_VOICE_STATE_CONNECTING: return "connecting";
        case CLOUD_VOICE_STATE_LISTENING: return "listening";
        case CLOUD_VOICE_STATE_SPEAKING: return "speaking";
        default: return "unknown";
    }
}

int64_t now_ms() { return esp_timer_get_time() / 1000; }

void set_state(int state) {
    int old = g_state.exchange(state);
    if (old != state) {
        ESP_LOGI(TAG, "cloud_voice: state %s -> %s", state_name(old), state_name(state));
    }
}

void note_error(const char *code) {
    std::lock_guard<std::mutex> lock(g_counters_mutex);
    g_counters.error_count++;
    snprintf(g_counters.last_error, sizeof(g_counters.last_error), "%s",
             code != nullptr ? code : "error");
}

void set_counter_text(char *dst, size_t dst_size, const char *text) {
    if (text == nullptr) text = "";
    std::lock_guard<std::mutex> lock(g_counters_mutex);
    snprintf(dst, dst_size, "%s", text);
}

void post_event(uint8_t type, const char *text = nullptr) {
    if (s_queue == nullptr) return;
    VoiceEvent ev{};
    ev.type = type;
    if (text != nullptr) {
        snprintf(ev.text, sizeof(ev.text), "%s", text);
    }
    if (xQueueSend(s_queue, &ev, 0) != pdTRUE) {
        ESP_LOGD(TAG, "cloud_voice: event queue full (type=%u)", (unsigned)type);
    }
}

/* ------------------------------------------------------------------ */
/* CloudAudioCodec: AudioCodec facade over the codec_board singleton    */
/* ------------------------------------------------------------------ */

class CloudAudioCodec : public AudioCodec {
public:
    CloudAudioCodec(esp_codec_dev_handle_t playback, esp_codec_dev_handle_t record, int volume)
        : playback_(playback), record_(record) {
        // Mirrors the native BoxAudioCodec wiring on this board:
        // 24 kHz duplex, 1 mic channel + 1 hardware reference channel for AEC.
        duplex_ = true;
        input_reference_ = true;
        input_channels_ = 2;
        output_channels_ = 1;
        input_sample_rate_ = 24000;
        output_sample_rate_ = 24000;
        output_volume_ = (volume < 1) ? 55 : (volume > 100 ? 100 : volume);
        input_gain_ = 30.0f;
    }

    void Start() override {
        ESP_LOGI(TAG, "cloud_voice: codec up, %d Hz duplex, volume=%d", output_sample_rate_,
                 output_volume_);
        esp_codec_dev_set_out_vol(playback_, output_volume_);
    }

    void SetOutputVolume(int volume) override {
        if (volume < 0) volume = 0;
        if (volume > 100) volume = 100;
        output_volume_ = volume;
        esp_codec_dev_set_out_vol(playback_, output_volume_);
    }

    void SetInputGain(float gain) override {
        input_gain_ = gain;
        esp_codec_dev_set_in_channel_gain(record_, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0), gain);
    }

    void EnableInput(bool enable) override {
        std::lock_guard<std::mutex> lock(data_if_mutex_);
        if (enable == input_enabled_) return;
        if (enable) {
            esp_codec_dev_sample_info_t fs = {};
            fs.bits_per_sample = 16;
            fs.channel = 4; /* TDM RX has 4 slots; select mic + reference below. */
            fs.channel_mask = ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0) | ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1);
            fs.sample_rate = (uint32_t)output_sample_rate_;
            fs.mclk_multiple = 0;
            ESP_ERROR_CHECK(esp_codec_dev_open(record_, &fs));
            ESP_ERROR_CHECK(esp_codec_dev_set_in_channel_gain(
                record_, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0), input_gain_));
        } else {
            ESP_ERROR_CHECK(esp_codec_dev_close(record_));
        }
        AudioCodec::EnableInput(enable);
    }

    void EnableOutput(bool enable) override {
        std::lock_guard<std::mutex> lock(data_if_mutex_);
        if (enable == output_enabled_) return;
        if (enable) {
            esp_codec_dev_sample_info_t fs = {};
            fs.bits_per_sample = 16;
            fs.channel = 1;
            fs.channel_mask = 0;
            fs.sample_rate = (uint32_t)output_sample_rate_;
            fs.mclk_multiple = 0;
            ESP_ERROR_CHECK(esp_codec_dev_open(playback_, &fs));
            ESP_ERROR_CHECK(esp_codec_dev_set_out_vol(playback_, output_volume_));
        } else {
            ESP_ERROR_CHECK(esp_codec_dev_close(playback_));
        }
        AudioCodec::EnableOutput(enable);
    }

    int Read(int16_t *dest, int samples) override {
        if (input_enabled_) {
            ESP_ERROR_CHECK_WITHOUT_ABORT(
                esp_codec_dev_read(record_, (void *)dest, samples * sizeof(int16_t)));
        }
        return samples;
    }

    int Write(const int16_t *data, int samples) override {
        if (output_enabled_) {
            ESP_ERROR_CHECK_WITHOUT_ABORT(
                esp_codec_dev_write(playback_, (void *)data, samples * sizeof(int16_t)));
        }
        return samples;
    }

private:
    esp_codec_dev_handle_t playback_ = nullptr;
    esp_codec_dev_handle_t record_ = nullptr;
    std::mutex data_if_mutex_;
};

/* ------------------------------------------------------------------ */
/* Minimal board for the native protocol/OTA code paths                 */
/* ------------------------------------------------------------------ */

class CloudBoard : public Board {
public:
    CloudBoard() = default;

    std::string GetBoardType() override { return "wifi"; }

    AudioCodec *GetAudioCodec() override { return g_codec_for_board; }

    NetworkInterface *GetNetwork() override {
        // EspNetwork only creates TCP/TLS/WebSocket/HTTP clients. It does not
        // touch the Wi-Fi driver, which cloud mode already owns.
        static EspNetwork *network = new EspNetwork();
        return network;
    }

    void StartNetwork() override { /* Wi-Fi is managed by cloud_wifi */ }

    const char *GetNetworkStateIcon() override { return ""; }

    void SetPowerSaveLevel(PowerSaveLevel level) override { (void)level; }

    std::string GetBoardJson() override {
        return "{\"type\":\"photopainter-cloud-voice\",\"name\":\"PhotoPainter\"}";
    }

    std::string GetDeviceStatusJson() override { return "{}"; }
};

/* ------------------------------------------------------------------ */
/* ESP-SR models straight from the assets partition (no Assets object)  */
/* ------------------------------------------------------------------ */

struct MmapAssetEntry {
    char name[32];
    uint32_t size;
    uint32_t offset;
    uint16_t width;
    uint16_t height;
};

bool load_srmodels_from_assets() {
    const esp_partition_t *part = esp_partition_find_first(
        ESP_PARTITION_TYPE_ANY, ESP_PARTITION_SUBTYPE_ANY, "assets");
    if (part == nullptr) {
        ESP_LOGE(TAG, "cloud_voice: no assets partition");
        note_error("assets_missing");
        return false;
    }

    uint8_t header[12] = {};
    if (esp_partition_read(part, 0, header, sizeof(header)) != ESP_OK) {
        note_error("assets_read");
        return false;
    }
    uint32_t stored_files = 0, stored_checksum = 0, stored_len = 0;
    memcpy(&stored_files, header + 0, 4);
    memcpy(&stored_checksum, header + 4, 4);
    memcpy(&stored_len, header + 8, 4);
    if (stored_len == 0 || stored_len > part->size - 12 || stored_files == 0 ||
        stored_files > 128) {
        ESP_LOGE(TAG, "cloud_voice: bad assets header (files=%u len=%u)", (unsigned)stored_files,
                 (unsigned)stored_len);
        note_error("assets_header");
        return false;
    }

    uint32_t map_size = (12 + stored_len + 0xFFFFu) & ~0xFFFFu;
    if (map_size > part->size) map_size = part->size;
    const void *root = nullptr;
    esp_partition_mmap_handle_t handle = 0;
    esp_err_t err = esp_partition_mmap(part, 0, map_size, ESP_PARTITION_MMAP_DATA, &root, &handle);
    if (err != ESP_OK || root == nullptr) {
        ESP_LOGE(TAG, "cloud_voice: assets mmap failed: %s", esp_err_to_name(err));
        note_error("assets_mmap");
        return false;
    }

    const uint8_t *bytes = static_cast<const uint8_t *>(root) + 12;
    uint32_t sum = 0;
    for (uint32_t i = 0; i < stored_len; ++i) sum += bytes[i];
    if ((sum & 0xFFFF) != (stored_checksum & 0xFFFF)) {
        ESP_LOGE(TAG, "cloud_voice: assets checksum mismatch");
        esp_partition_munmap(handle);
        note_error("assets_checksum");
        return false;
    }

    const MmapAssetEntry *table =
        reinterpret_cast<const MmapAssetEntry *>(static_cast<const uint8_t *>(root) + 12);
    const uint8_t *data_base = static_cast<const uint8_t *>(root) + 12 +
                               stored_files * sizeof(MmapAssetEntry);
    const uint32_t data_len = stored_len - stored_files * sizeof(MmapAssetEntry);

    auto entry_data = [&](const MmapAssetEntry &e, const uint8_t *&out) -> bool {
        if (e.offset > data_len || e.size > data_len - e.offset) return false;
        out = data_base + e.offset;
        return true;
    };

    char wanted[32] = "srmodels.bin";
    for (uint32_t i = 0; i < stored_files; ++i) {
        if (strncmp(table[i].name, "index.json", sizeof(table[i].name)) != 0) continue;
        const uint8_t *d = nullptr;
        if (!entry_data(table[i], d) || table[i].size < 2 || d[0] != 'Z' || d[1] != 'Z') break;
        cJSON *index = cJSON_ParseWithLength(reinterpret_cast<const char *>(d + 2), table[i].size);
        if (index != nullptr) {
            cJSON *srmodels = cJSON_GetObjectItem(index, "srmodels");
            if (cJSON_IsString(srmodels) && srmodels->valuestring[0] != '\0') {
                snprintf(wanted, sizeof(wanted), "%s", srmodels->valuestring);
            }
            cJSON_Delete(index);
        }
        break;
    }

    for (uint32_t i = 0; i < stored_files; ++i) {
        if (strncmp(table[i].name, wanted, sizeof(table[i].name)) != 0) continue;
        const uint8_t *d = nullptr;
        if (!entry_data(table[i], d) || table[i].size < 4 || d[0] != 'Z' || d[1] != 'Z') {
            ESP_LOGE(TAG, "cloud_voice: %s asset invalid", wanted);
            note_error("srmodels_bad_asset");
            esp_partition_munmap(handle);
            return false;
        }
        /* srmodel_load keeps pointing into this mapping; never unmap it. */
        s_models = srmodel_load(const_cast<uint8_t *>(d + 2));
        if (s_models == nullptr) {
            ESP_LOGE(TAG, "cloud_voice: srmodel_load failed for %s (%u bytes)", wanted,
                     (unsigned)table[i].size);
            note_error("srmodels_load");
            esp_partition_munmap(handle);
            return false;
        }
        ESP_LOGI(TAG, "cloud_voice: loaded %s (%u bytes), %d model(s)", wanted,
                 (unsigned)table[i].size, s_models->num);
        for (int m = 0; m < s_models->num; ++m) {
            ESP_LOGI(TAG, "cloud_voice: model[%d]=%s", m, s_models->model_name[m]);
        }
        return true;
    }

    ESP_LOGE(TAG, "cloud_voice: %s not found in assets", wanted);
    note_error("srmodels_missing");
    esp_partition_munmap(handle);
    return false;
}

/* ------------------------------------------------------------------ */
/* Config: stock Xiaozhi OTA endpoint -> websocket NVS                  */
/* ------------------------------------------------------------------ */

bool read_cached_websocket_config() {
    Settings settings("websocket", false);
    std::string url = settings.GetString("url");
    return !url.empty();
}

/* Returns g_has_config. Never upgrades firmware and never logs credentials. */
bool try_load_config() {
    g_has_config = read_cached_websocket_config();
    if (g_has_config) {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        if (g_counters.config_source == 0) g_counters.config_source = 1;
    }
    if (!cloud_wifi_is_connected()) {
        return g_has_config;
    }
    if (time(nullptr) < 1700000000LL) {
        ESP_LOGI(TAG, "cloud_voice: wall clock not ready, deferring OTA config check");
        return g_has_config;
    }

    Ota ota;
    auto check = ota.CheckVersion();
    int64_t now = now_ms();
    g_last_config_attempt_ms = now;
    if (!check) {
        ESP_LOGW(TAG, "cloud_voice: OTA config check failed: %s", check.error().Message());
        if (!g_has_config) note_error("ota_config_failed");
        return g_has_config;
    }
    bool ws = ota.HasWebsocketConfig();
    bool activation = ota.HasActivationChallenge() || ota.HasActivationCode();
    {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        g_counters.activation_required = activation ? 1 : 0;
        g_counters.config_refresh_count++;
    }
    ESP_LOGI(TAG,
             "cloud_voice: OTA check ok websocket=%d mqtt=%d activation_required=%d new_version=%d "
             "upgrade_skipped=1",
             (int)ws, (int)ota.HasMqttConfig(), (int)activation, (int)ota.HasNewVersion());
    if (ws) {
        g_has_config = read_cached_websocket_config();
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        if (g_has_config) g_counters.config_source = 2;
    } else if (!g_has_config && ota.HasMqttConfig()) {
        note_error("websocket_config_missing_mqtt_only");
    }
    return g_has_config;
}

/* ------------------------------------------------------------------ */
/* AudioService callbacks (run on audio / websocket tasks)              */
/* ------------------------------------------------------------------ */

void voice_on_wake_word(const std::string &wake_word) {
    g_wake_word_on.store(false); /* AudioService already cleared its running bit */
    g_wake_count.fetch_add(1);
    {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        snprintf(g_counters.last_wake_word, sizeof(g_counters.last_wake_word), "%s",
                 wake_word.c_str());
        snprintf(g_counters.last_trigger, sizeof(g_counters.last_trigger), "%s", "wake_word");
    }
    ESP_LOGI(TAG, "cloud_voice: wake word detected: %s", wake_word.c_str());
    if (g_cloud_audio_active.load()) {
        ESP_LOGW(TAG, "cloud_voice: wake during cloud cue ignored");
        return;
    }
    g_wake_pending.store(true);
    VoiceEvent ev{};
    ev.type = VOICE_EVENT_WAKE;
    snprintf(ev.text, sizeof(ev.text), "%s", wake_word.c_str());
    if (s_queue == nullptr || xQueueSend(s_queue, &ev, 0) != pdTRUE) {
        g_wake_pending.store(false);
        ESP_LOGW(TAG, "cloud_voice: wake event dropped (queue full)");
    }
}

void voice_on_incoming_audio(std::unique_ptr<AudioStreamPacket> packet) {
    if (g_state.load() != CLOUD_VOICE_STATE_SPEAKING) return;
    if (s_audio == nullptr) return;
    g_tts_packets.fetch_add(1);
    s_audio->PushPacketToDecodeQueue(std::move(packet));
}

void voice_on_json(const cJSON *root) {
    cJSON *type = cJSON_GetObjectItem(root, "type");
    if (!cJSON_IsString(type)) return;

    if (strcmp(type->valuestring, "tts") == 0) {
        cJSON *state = cJSON_GetObjectItem(root, "state");
        if (!cJSON_IsString(state)) return;
        if (strcmp(state->valuestring, "start") == 0) {
            int st = g_state.load();
            if (st == CLOUD_VOICE_STATE_LISTENING || st == CLOUD_VOICE_STATE_SPEAKING ||
                st == CLOUD_VOICE_STATE_CONNECTING) {
                /* Accept the following binary frames immediately (the native
                 * Application does this in its scheduled Speaking transition). */
                g_state.store(CLOUD_VOICE_STATE_SPEAKING);
                post_event(VOICE_EVENT_TTS_START);
            }
        } else if (strcmp(state->valuestring, "stop") == 0) {
            post_event(VOICE_EVENT_TTS_STOP);
        } else if (strcmp(state->valuestring, "sentence_start") == 0) {
            cJSON *text = cJSON_GetObjectItem(root, "text");
            if (cJSON_IsString(text)) {
                ESP_LOGI(TAG, "cloud_voice: reply: %s", text->valuestring);
                set_counter_text(g_counters.last_reply, sizeof(g_counters.last_reply),
                                 text->valuestring);
            }
        }
    } else if (strcmp(type->valuestring, "stt") == 0) {
        cJSON *text = cJSON_GetObjectItem(root, "text");
        if (cJSON_IsString(text)) {
            ESP_LOGI(TAG, "cloud_voice: stt: %s", text->valuestring);
            set_counter_text(g_counters.last_stt, sizeof(g_counters.last_stt), text->valuestring);
        }
    } else if (strcmp(type->valuestring, "llm") == 0) {
        /* emotion: cloud ePaper UI does not render it */
    } else if (strcmp(type->valuestring, "mcp") == 0) {
        ESP_LOGD(TAG, "cloud_voice: ignoring mcp message");
    } else if (strcmp(type->valuestring, "system") == 0) {
        cJSON *command = cJSON_GetObjectItem(root, "command");
        ESP_LOGW(TAG, "cloud_voice: ignoring XiaoZhi system command: %s",
                 cJSON_IsString(command) ? command->valuestring : "?");
    } else if (strcmp(type->valuestring, "alert") == 0 ||
               strcmp(type->valuestring, "notify") == 0) {
        ESP_LOGI(TAG, "cloud_voice: ignoring %s message", type->valuestring);
    }
}

void voice_on_channel_closed() { post_event(VOICE_EVENT_CHANNEL_CLOSED); }

void voice_on_network_error(const std::string &message) {
    ESP_LOGW(TAG, "cloud_voice: websocket error: %s", message.c_str());
    post_event(VOICE_EVENT_NETWORK_ERROR);
}

/* ------------------------------------------------------------------ */
/* Controller (single cloud_voice task context)                        */
/* ------------------------------------------------------------------ */

#if CONFIG_USE_DEVICE_AEC
constexpr ListeningMode kDefaultListeningMode = kListeningModeRealtime;
#else
constexpr ListeningMode kDefaultListeningMode = kListeningModeAutoStop;
#endif

void enter_idle(const char *reason);
void start_listening_audio();
bool try_arm_wake_word();

void drain_send_queue() {
    if (s_audio == nullptr || s_protocol == nullptr) return;
    int st = g_state.load();
    if (st != CLOUD_VOICE_STATE_LISTENING && st != CLOUD_VOICE_STATE_SPEAKING) return;
    if (!s_protocol->IsAudioChannelOpened()) return;
    uint32_t n = 0;
    while (auto packet = s_audio->PopPacketFromSendQueue()) {
        if (!s_protocol->SendAudio(std::move(packet))) break;
        n++;
    }
    if (n) g_audio_tx_packets.fetch_add(n);
}

void enter_idle(const char *reason) {
    int old = g_state.load();
    if (old == CLOUD_VOICE_STATE_IDLE) return;
    g_tts_active = false;
    g_pending_listening = false;
    g_session_open.store(false);
    if (s_audio != nullptr) s_audio->EnableVoiceProcessing(false);
    /* Do NOT reset the websocket here. This function can run right after the
     * disconnect callback fired on the SSL receive task: that callback only
     * posts an event, xQueueSend wakes this (higher priority) task and
     * preempts it. Destroying the WebSocket now would free the EspSsl/WebSocket
     * objects while the receive task is still returning through
     * WebSocket::OnTcpData()/EspSsl::ReceiveTask() -> use-after-free.
     * The stale socket is closed from this task at the start of the next
     * session instead (same as the native Application, which never closes the
     * channel from its disconnect path either). */
    set_state(CLOUD_VOICE_STATE_IDLE);
    ESP_LOGI(TAG, "cloud_voice: session ended (%s)", reason);
}

void handle_tts_start() {
    if (g_state.load() != CLOUD_VOICE_STATE_SPEAKING) return;
    if (g_tts_active) return; /* duplicate start for the same reply */
    g_tts_active = true;
    ESP_LOGI(TAG, "cloud_voice: TTS started");
    if (kDefaultListeningMode != kListeningModeRealtime) {
        if (s_audio != nullptr) s_audio->EnableVoiceProcessing(false);
        try_arm_wake_word();
    }
    if (s_audio != nullptr) s_audio->ResetDecoder();
}

void handle_tts_stop() {
    if (g_state.load() != CLOUD_VOICE_STATE_SPEAKING) return;
    g_tts_active = false;
    ESP_LOGI(TAG, "cloud_voice: TTS stopped");
    set_state(CLOUD_VOICE_STATE_LISTENING);
    if (kDefaultListeningMode == kListeningModeRealtime) {
        /* Full duplex (device AEC): the processor and uplink keep running.
         * Mirrors the native ConfigureWakeWordForListening() (wake word off). */
        return;
    }
    if (s_audio != nullptr && !s_audio->IsAudioProcessorRunning()) {
        if (!s_audio->IsPlaybackIdle()) {
            g_pending_listening = true;
            g_pending_listening_since = now_ms();
        } else {
            start_listening_audio();
        }
    }
}

void start_listening_audio() {
    if (g_state.load() != CLOUD_VOICE_STATE_LISTENING || s_audio == nullptr ||
        s_protocol == nullptr) {
        return;
    }
    s_protocol->SendStartListening(kDefaultListeningMode);
    s_audio->EnableVoiceProcessing(true);
    {
        std::lock_guard<std::mutex> lock(g_gate_mutex);
        if (!g_cloud_audio_active.load()) {
            s_audio->EnableWakeWordDetection(false);
            g_wake_word_on.store(false);
        }
    }
    ESP_LOGI(TAG, "cloud_voice: listening (mode=%s)",
             kDefaultListeningMode == kListeningModeRealtime ? "realtime" : "auto");
}

void begin_wake_invoke(const char *wake_word, const char *trigger) {
    {
        std::lock_guard<std::mutex> lock(g_gate_mutex);
        if (g_cloud_audio_active.load()) {
            ESP_LOGW(TAG, "cloud_voice: wake ignored, cloud cue owns audio");
            return;
        }
        if (g_state.load() != CLOUD_VOICE_STATE_IDLE) return;
        set_state(CLOUD_VOICE_STATE_CONNECTING);
    }
    {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        snprintf(g_counters.last_trigger, sizeof(g_counters.last_trigger), "%s", trigger);
        if (wake_word != nullptr && wake_word[0] != '\0') {
            snprintf(g_counters.last_wake_word, sizeof(g_counters.last_wake_word), "%s", wake_word);
        }
    }
    ESP_LOGI(TAG, "cloud_voice: connecting (trigger=%s)", trigger);

    if (!g_has_config) {
        note_error("no_websocket_config");
        enter_idle("no_config");
        return;
    }

    /* Drop the previous session's (dead or still lingering) socket from this
     * task. Never call this from enter_idle()/a protocol callback: the SSL
     * receive task may still be inside its disconnect callback there. */
    s_protocol->CloseAudioChannel();

#if CONFIG_SEND_WAKE_WORD_DATA
    s_audio->EncodeWakeWord();
#endif
    if (!s_protocol->OpenAudioChannel()) {
        note_error("open_audio_channel");
        enter_idle("open_failed");
        return;
    }

    g_session_open.store(true);
    {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        g_counters.session_count++;
    }
    ESP_LOGI(TAG, "cloud_voice: audio channel opened");

#if CONFIG_SEND_WAKE_WORD_DATA
    int sent = 0;
    while (auto packet = s_audio->PopWakeWordPacket()) {
        if (s_protocol->SendAudio(std::move(packet))) sent++;
    }
    if (sent > 0) ESP_LOGI(TAG, "cloud_voice: sent %d wake-word audio packet(s)", sent);
#endif
    if (wake_word != nullptr && wake_word[0] != '\0') {
        s_protocol->SendWakeWordDetected(wake_word);
    }

    if (g_state.load() == CLOUD_VOICE_STATE_CONNECTING) {
        set_state(CLOUD_VOICE_STATE_LISTENING);
    }
    start_listening_audio();
}

void handle_wake_event(const char *wake_word) {
    g_wake_pending.store(false);
    int st = g_state.load();
    if (st == CLOUD_VOICE_STATE_IDLE) {
        begin_wake_invoke(wake_word, "wake_word");
        return;
    }
    if (st == CLOUD_VOICE_STATE_SPEAKING || st == CLOUD_VOICE_STATE_LISTENING) {
        /* Barge-in is reachable only when the wake detector is armed while
         * busy (auto-stop mode). With device AEC (realtime) it is not armed. */
        if (s_protocol != nullptr && s_protocol->IsAudioChannelOpened()) {
            s_protocol->SendAbortSpeaking(kAbortReasonWakeWordDetected);
        }
        while (s_audio != nullptr && s_audio->PopPacketFromSendQueue()) {
        }
        if (st == CLOUD_VOICE_STATE_LISTENING) {
            if (s_protocol != nullptr) s_protocol->SendStartListening(kDefaultListeningMode);
            if (s_audio != nullptr) s_audio->ResetDecoder();
            try_arm_wake_word();
        } else {
            g_tts_active = false;
            set_state(CLOUD_VOICE_STATE_LISTENING);
            if (kDefaultListeningMode != kListeningModeRealtime) {
                g_pending_listening = true;
                g_pending_listening_since = now_ms();
            } else if (s_audio != nullptr) {
                s_audio->ResetDecoder();
            }
        }
        return;
    }
    ESP_LOGI(TAG, "cloud_voice: wake event in state=%s ignored", state_name(st));
}

void handle_channel_closed() {
    int st = g_state.load();
    if (st == CLOUD_VOICE_STATE_IDLE || st == CLOUD_VOICE_STATE_STARTING ||
        st == CLOUD_VOICE_STATE_UNAVAILABLE) {
        return;
    }
    /* A disconnect callback belonging to the previous socket can still be
     * queued after a new channel has been opened; ignore that stale event. */
    if (s_protocol != nullptr && s_protocol->IsAudioChannelOpened()) {
        return;
    }
    enter_idle("channel_closed");
}

void handle_network_error() {
    int st = g_state.load();
    if (st == CLOUD_VOICE_STATE_IDLE || st == CLOUD_VOICE_STATE_STARTING ||
        st == CLOUD_VOICE_STATE_UNAVAILABLE) {
        return;
    }
    /* Same stale-event guard as above; a network error sets error_occurred_
     * so a current, healthy channel never looks "opened" here. */
    if (s_protocol != nullptr && s_protocol->IsAudioChannelOpened()) {
        return;
    }
    note_error("network_error");
    enter_idle("network_error");
}

void handle_toggle() {
    int st = g_state.load();
    if (st == CLOUD_VOICE_STATE_IDLE) {
        begin_wake_invoke("", "manual");
    } else if (st == CLOUD_VOICE_STATE_LISTENING || st == CLOUD_VOICE_STATE_SPEAKING) {
        if (s_protocol != nullptr && s_protocol->IsAudioChannelOpened()) {
            s_protocol->SendAbortSpeaking(kAbortReasonNone);
        }
        enter_idle("manual_stop");
        /* This is the voice task (not a receive callback); it is safe to
         * really tear the channel down here. */
        if (s_protocol != nullptr) s_protocol->CloseAudioChannel();
    }
}

void dispatch_event(const VoiceEvent &ev) {
    switch (ev.type) {
        case VOICE_EVENT_WAKE: handle_wake_event(ev.text); break;
        case VOICE_EVENT_SEND_AUDIO: drain_send_queue(); break;
        case VOICE_EVENT_TTS_START: handle_tts_start(); break;
        case VOICE_EVENT_TTS_STOP: handle_tts_stop(); break;
        case VOICE_EVENT_CHANNEL_CLOSED: handle_channel_closed(); break;
        case VOICE_EVENT_NETWORK_ERROR: handle_network_error(); break;
        case VOICE_EVENT_PLAYBACK_DRAINED: break;
        case VOICE_EVENT_TOGGLE: handle_toggle(); break;
        default: break;
    }
}

bool try_arm_wake_word() {
    if (!g_voice_ready.load() || s_audio == nullptr) return false;
    if (g_wake_word_on.load()) return true;
    if (g_wake_pending.load() || g_cloud_audio_active.load()) return false;
    if (now_ms() < g_next_arm_attempt_ms) return false;
    std::lock_guard<std::mutex> lock(g_gate_mutex);
    if (g_wake_pending.load() || g_wake_word_on.load() || g_cloud_audio_active.load()) {
        return g_wake_word_on.load();
    }
    int st = g_state.load();
    if (st != CLOUD_VOICE_STATE_IDLE) return false;
    if (st == CLOUD_VOICE_STATE_SPEAKING && !s_audio->IsAfeWakeWord()) return false;
    s_audio->EnableWakeWordDetection(true);
    bool running = s_audio->IsWakeWordRunning();
    g_wake_word_on.store(running);
    if (running) {
        g_next_arm_attempt_ms = 0;
        ESP_LOGI(TAG, "cloud_voice: wake word armed");
    } else {
        /* Engine init can fail (e.g. AFE allocation). Do not retry in a tight
         * 100 ms loop; give it a few seconds and try again. */
        g_next_arm_attempt_ms = now_ms() + 5000;
        ESP_LOGW(TAG, "cloud_voice: wake word did not arm (models/engine)");
        note_error("wake_word_arm");
    }
    return running;
}

void voice_housekeeping() {
    int st = g_state.load();

    /* End a session if the channel died without an event (120 s timeout, TCP
     * reset, ...). IsAudioChannelOpened() is safe to call from this task. */
    if ((st == CLOUD_VOICE_STATE_LISTENING || st == CLOUD_VOICE_STATE_SPEAKING) &&
        s_protocol != nullptr && !s_protocol->IsAudioChannelOpened()) {
        ESP_LOGI(TAG, "cloud_voice: audio channel no longer open, returning to idle");
        enter_idle("channel_lost");
        st = g_state.load();
    }

    if (st == CLOUD_VOICE_STATE_LISTENING && g_pending_listening) {
        if ((s_audio != nullptr && s_audio->IsPlaybackIdle()) ||
            now_ms() - g_pending_listening_since > 4000) {
            g_pending_listening = false;
            start_listening_audio();
        }
    }

    if (st == CLOUD_VOICE_STATE_IDLE) {
        try_arm_wake_word();
    }

    if (st == CLOUD_VOICE_STATE_UNAVAILABLE && !g_has_config &&
        now_ms() - g_last_config_attempt_ms > 15000) {
        g_last_config_attempt_ms = now_ms();
        if (try_load_config()) {
            set_state(CLOUD_VOICE_STATE_IDLE);
            ESP_LOGI(TAG, "cloud_voice: websocket config now available");
        }
    }
}

void log_status_line(const char *source) {
    cloud_voice_status_t st;
    cloud_voice_get_status(&st);
    ESP_LOGI(TAG,
             "cloud_voice: status(%s) state=%s ready=%u wake_word_on=%u session_open=%u "
             "config_source=%u wake=%lu sessions=%lu tts_packets=%lu tx_packets=%lu errors=%lu "
             "activation_required=%u gate_acquired=%lu gate_busy=%lu trigger=%s last_error=%s "
             "stt=\"%s\" reply=\"%s\"",
             source, cloud_voice_state_name(st.state),
             (unsigned)(st.started && st.state != CLOUD_VOICE_STATE_UNAVAILABLE),
             (unsigned)st.wake_word_on, (unsigned)st.session_open,
             (unsigned)st.config_source, (unsigned long)st.wake_count,
             (unsigned long)st.session_count, (unsigned long)st.tts_packets,
             (unsigned long)st.audio_tx_packets, (unsigned long)st.error_count,
             (unsigned)st.activation_required, (unsigned long)g_gate_acquired.load(),
             (unsigned long)g_gate_busy.load(), st.last_trigger, st.last_error, st.last_stt,
             st.last_reply);
}

/* ------------------------------------------------------------------ */
/* Manager task                                                        */
/* ------------------------------------------------------------------ */

void cloud_voice_task(void *arg) {
    (void)arg;
    ESP_LOGI(TAG, "cloud_voice: task started");

    void *playback = nullptr;
    void *record = nullptr;
    if (!cloud_audio_codec_handles(&playback, &record) || playback == nullptr ||
        record == nullptr) {
        ESP_LOGE(TAG, "cloud_voice: shared codec handles unavailable");
        note_error("codec_handles");
        set_state(CLOUD_VOICE_STATE_UNAVAILABLE);
        vTaskDelete(nullptr);
        return;
    }

    if (!load_srmodels_from_assets()) {
        set_state(CLOUD_VOICE_STATE_UNAVAILABLE);
        vTaskDelete(nullptr);
        return;
    }

    s_codec = new CloudAudioCodec(static_cast<esp_codec_dev_handle_t>(playback),
                                  static_cast<esp_codec_dev_handle_t>(record), s_volume);
    g_codec_for_board = s_codec;

    s_audio = new AudioService();
    s_audio->Initialize(s_codec);
    s_audio->SetModelsList(s_models);

    AudioServiceCallbacks callbacks;
    callbacks.on_send_queue_available = []() { post_event(VOICE_EVENT_SEND_AUDIO); };
    callbacks.on_wake_word_detected = [](const std::string &wake_word) {
        voice_on_wake_word(wake_word);
    };
    callbacks.on_vad_change = [](bool speaking) {
        ESP_LOGD(TAG, "cloud_voice: vad %s", speaking ? "speech" : "silence");
    };
    callbacks.on_playback_drained = []() { post_event(VOICE_EVENT_PLAYBACK_DRAINED); };
    s_audio->SetCallbacks(callbacks);
    s_audio->Start();
    ESP_LOGI(TAG, "cloud_voice: audio service started");

    s_protocol = new WebsocketProtocol();
    s_protocol->OnIncomingAudio(voice_on_incoming_audio);
    s_protocol->OnIncomingJson(voice_on_json);
    s_protocol->OnAudioChannelClosed(voice_on_channel_closed);
    s_protocol->OnNetworkError(voice_on_network_error);
    s_protocol->Start();
    g_voice_ready.store(true);

    /* Wait for Wi-Fi + wall clock so the stock OTA TLS check can succeed.
     * Wi-Fi/time are brought up by the cloud sync loop running alongside. */
    bool ready_for_check = false;
    for (int i = 0; i < 300; ++i) {
        if (cloud_wifi_is_connected() && time(nullptr) >= 1700000000LL) {
            ready_for_check = true;
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    if (ready_for_check) {
        ESP_LOGI(TAG, "cloud_voice: network and clock ready, refreshing stock config");
    } else {
        ESP_LOGW(TAG, "cloud_voice: network/clock not ready after 60s, trying cached config");
    }
    g_last_config_attempt_ms = now_ms();
    try_load_config();

    if (g_has_config) {
        set_state(CLOUD_VOICE_STATE_IDLE);
    } else {
        ESP_LOGE(TAG, "cloud_voice: no usable websocket config (will retry)");
        note_error("no_websocket_config");
        set_state(CLOUD_VOICE_STATE_UNAVAILABLE);
    }

    for (;;) {
        VoiceEvent ev;
        if (xQueueReceive(s_queue, &ev, pdMS_TO_TICKS(100)) == pdTRUE) {
            dispatch_event(ev);
        }
        voice_housekeeping();
        if (now_ms() - g_last_status_log_ms >= 10000) {
            g_last_status_log_ms = now_ms();
            log_status_line("task");
        }
    }
}

} /* namespace */

/* ------------------------------------------------------------------ */
/* Public C API                                                         */
/* ------------------------------------------------------------------ */

bool cloud_voice_start(uint8_t volume_0_100) {
    if (g_task_started.load()) return true;
    /* Install the minimal cloud board before anything calls Board::GetInstance(). */
    static CloudBoard *board = new CloudBoard();
    Board::InjectInstance(board);

    s_volume = volume_0_100 > 100 ? 100 : volume_0_100;
    s_queue = xQueueCreate(kEventQueueLen, sizeof(VoiceEvent));
    if (s_queue == nullptr) {
        ESP_LOGE(TAG, "cloud_voice: could not create event queue");
        return false;
    }
    g_task_started.store(true);
    set_state(CLOUD_VOICE_STATE_STARTING);
    if (xTaskCreate(cloud_voice_task, "cloud_voice", kVoiceTaskStack, nullptr, 5, &s_task) !=
        pdPASS) {
        ESP_LOGE(TAG, "cloud_voice: could not create task");
        g_task_started.store(false);
        set_state(CLOUD_VOICE_STATE_OFF);
        return false;
    }
    ESP_LOGI(TAG, "cloud_voice: manager started (enabled=1)");
    return true;
}

void cloud_voice_tick(void) {
    static int64_t last = 0;
    int64_t now = esp_timer_get_time();
    if (now - last < 20000000LL) return; /* at most every 20 s, from the cloud loop */
    last = now;
    log_status_line("tick");
}

bool cloud_voice_should_stay_awake(void) {
    int st = g_state.load();
    return st != CLOUD_VOICE_STATE_OFF && st != CLOUD_VOICE_STATE_UNAVAILABLE;
}

bool cloud_voice_audio_acquire(void) {
    if (!g_task_started.load()) return true; /* voice feature not running */
    std::lock_guard<std::mutex> lock(g_gate_mutex);
    if (g_cloud_audio_active.load()) return true;
    int st = g_state.load();
    if (st == CLOUD_VOICE_STATE_STARTING || st == CLOUD_VOICE_STATE_CONNECTING ||
        st == CLOUD_VOICE_STATE_LISTENING || st == CLOUD_VOICE_STATE_SPEAKING) {
        g_gate_busy.fetch_add(1);
        ESP_LOGI(TAG, "cloud_voice: cloud cue skipped, voice owns audio (state=%s)", state_name(st));
        return false;
    }

    g_cloud_audio_active.store(true);
    if (g_voice_ready.load() && s_audio != nullptr && s_codec != nullptr) {
        if (g_wake_word_on.load()) {
            s_audio->EnableWakeWordDetection(false);
            g_wake_word_on.store(false);
        }
        s_audio->RequestAudioInputStop();
        int waited = 0;
        while (s_codec->input_enabled() && waited < 800) {
            vTaskDelay(pdMS_TO_TICKS(10));
            waited += 10;
        }
        if (s_codec->input_enabled()) {
            ESP_LOGW(TAG, "cloud_voice: mic input did not close in %d ms, cue skipped", waited);
            g_cloud_audio_active.store(false);
            g_gate_busy.fetch_add(1);
            return false;
        }
        waited = 0;
        while (!s_audio->IsPlaybackIdle() && waited < 500) {
            vTaskDelay(pdMS_TO_TICKS(10));
            waited += 10;
        }
        if (!s_audio->IsPlaybackIdle()) {
            ESP_LOGW(TAG, "cloud_voice: voice playback still busy, cue skipped");
            g_cloud_audio_active.store(false);
            g_gate_busy.fetch_add(1);
            return false;
        }
        /* The voice codec keeps its 24 kHz mono output open while duplex;
         * close it so cloud cue playback can reopen the shared codec at its
         * own 16 kHz stereo format. */
        if (s_codec->output_enabled()) s_codec->EnableOutput(false);
    }
    g_gate_acquired.fetch_add(1);
    ESP_LOGI(TAG, "cloud_voice: I2S lent to cloud cue (state=%s)", state_name(st));
    return true;
}

void cloud_voice_audio_release(void) {
    if (!g_cloud_audio_active.exchange(false)) return;
    ESP_LOGI(TAG, "cloud_voice: cloud cue finished");
}

void cloud_voice_toggle(void) { post_event(VOICE_EVENT_TOGGLE); }

void cloud_voice_set_volume(uint8_t volume_0_100) {
    uint8_t clamped = volume_0_100 > 100 ? 100 : volume_0_100;
    s_volume = clamped;
    if (s_codec != nullptr) s_codec->SetOutputVolume(clamped);
}

void cloud_voice_get_status(cloud_voice_status_t *out) {
    if (out == nullptr) return;
    memset(out, 0, sizeof(*out));
    out->enabled = 1;
    out->started = g_task_started.load() ? 1 : 0;
    out->state = (uint8_t)g_state.load();
    out->wake_word_on = g_wake_word_on.load() ? 1 : 0;
    out->session_open = g_session_open.load() ? 1 : 0;
    out->cloud_audio_active = g_cloud_audio_active.load() ? 1 : 0;
    out->audio_gate_busy = (uint8_t)(g_gate_busy.load() > 255 ? 255 : g_gate_busy.load());
    out->wake_count = g_wake_count.load();
    out->tts_packets = g_tts_packets.load();
    out->audio_tx_packets = g_audio_tx_packets.load();
    {
        std::lock_guard<std::mutex> lock(g_counters_mutex);
        out->config_source = g_counters.config_source;
        out->activation_required = g_counters.activation_required;
        out->error_count = g_counters.error_count;
        out->config_refresh_count = g_counters.config_refresh_count;
        snprintf(out->last_trigger, sizeof(out->last_trigger), "%s", g_counters.last_trigger);
        snprintf(out->last_wake_word, sizeof(out->last_wake_word), "%s", g_counters.last_wake_word);
        snprintf(out->last_error, sizeof(out->last_error), "%s", g_counters.last_error);
        snprintf(out->last_stt, sizeof(out->last_stt), "%s", g_counters.last_stt);
        snprintf(out->last_reply, sizeof(out->last_reply), "%s", g_counters.last_reply);
        out->session_count = g_counters.session_count;
    }
}

const char *cloud_voice_state_name(uint8_t state) { return state_name((int)state); }

#else /* !CONFIG_CLOUD_XIAOZHI_VOICE */

bool cloud_voice_start(uint8_t volume_0_100) {
    (void)volume_0_100;
    return false;
}
void cloud_voice_tick(void) {}
bool cloud_voice_should_stay_awake(void) { return false; }
bool cloud_voice_audio_acquire(void) { return true; }
void cloud_voice_audio_release(void) {}
void cloud_voice_toggle(void) {}
void cloud_voice_set_volume(uint8_t volume_0_100) { (void)volume_0_100; }
void cloud_voice_get_status(cloud_voice_status_t *out) {
    if (out != nullptr) memset(out, 0, sizeof(*out));
}
const char *cloud_voice_state_name(uint8_t state) {
    (void)state;
    return "off";
}

#endif
