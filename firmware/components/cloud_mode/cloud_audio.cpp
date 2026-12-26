#include "cloud_audio.h"
#include "sdkconfig.h"

#include <algorithm>
#include <cstdio>
#include <cstring>

#include "cloud_crypto.h"
#include "cloud_http.h"
#include "cloud_power.h"
#include "cloud_util.h"
#include "codec_bsp.h"
#include "esp_audio_dec_default.h"
#include "esp_audio_simple_dec.h"
#include "esp_audio_simple_dec_default.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "i2c_bsp.h"

extern I2cMasterBus I2cBus;

namespace {
const char *TAG = "cloud_audio";
constexpr size_t kMaxClipBytes = 2u * 1024u * 1024u;

uint8_t *g_clip = nullptr;
size_t g_clip_len = 0;
uint32_t g_clip_capacity = 0;
CodecPort *g_codec = nullptr;
SemaphoreHandle_t g_codec_mutex = nullptr;
bool g_decoders_registered = false;

void set_err(char *err, size_t cap, const char *token) {
    if (err && cap) snprintf(err, cap, "%s", token ? token : "");
}

esp_err_t download_sink(const uint8_t *data, size_t len, void *ctx) {
    auto *off = static_cast<size_t *>(ctx);
    if (g_clip == nullptr || len > g_clip_capacity - *off) return ESP_ERR_INVALID_SIZE;
    memcpy(g_clip + *off, data, len);
    *off += len;
    return ESP_OK;
}

bool sha_matches(const uint8_t *data, size_t len, const char *hex_expected) {
    if (!cloud_sha256_hex_valid(hex_expected)) return false;
    uint8_t digest[CLOUD_SHA256_LEN];
    cloud_sha256_ctx_t ctx;
    cloud_sha256_start(&ctx);
    if (!cloud_sha256_update(&ctx, data, len) || !cloud_sha256_finish(&ctx, digest)) {
        cloud_sha256_abort(&ctx);
        return false;
    }
    char got[CLOUD_SHA256_HEX_LEN + 1];
    cloud_bytes_to_hex(digest, sizeof(digest), got, sizeof(got));
    unsigned diff = 0;
    for (int i = 0; i < CLOUD_SHA256_HEX_LEN; ++i) {
        char e = hex_expected[i];
        if (e >= 'A' && e <= 'F') e = (char)(e - 'A' + 'a');
        diff |= (unsigned)(got[i] ^ e);
    }
    return diff == 0;
}

/* Caller must hold g_codec_mutex. */
bool ensure_codec_locked() {
    if (g_codec != nullptr) return true;
    g_codec = new CodecPort(I2cBus);
    return g_codec != nullptr;
}

#ifdef CONFIG_CLOUD_XIAOZHI_VOICE
/* Defined in main/cloud_voice.cpp. The voice manager lends the single I2S bus
 * to cloud cues only while no XiaoZhi session is using it. */
extern "C" bool cloud_voice_audio_acquire(void);
extern "C" void cloud_voice_audio_release(void);
struct CloudVoiceAudioGate {
    bool held = false;
    CloudVoiceAudioGate() { held = cloud_voice_audio_acquire(); }
    ~CloudVoiceAudioGate() {
        if (held) cloud_voice_audio_release();
    }
};
#endif

struct AudioActiveGuard {
    AudioActiveGuard() { cloud_power_active_begin(); }
    ~AudioActiveGuard() { cloud_power_active_end(); }
};

bool ensure_decoders() {
    if (g_decoders_registered) return true;
    esp_audio_err_t rc1 = esp_audio_dec_register_default();
    esp_audio_err_t rc2 = esp_audio_simple_dec_register_default();
    if (rc1 != ESP_AUDIO_ERR_OK || rc2 != ESP_AUDIO_ERR_OK) {
        ESP_LOGE(TAG, "decoder registration failed rc=%d/%d", (int)rc1, (int)rc2);
        return false;
    }
    g_decoders_registered = true;
    return true;
}

bool decode_and_play(const uint8_t *ogg, size_t len, int volume, char *error_code,
                     size_t error_size) {
    if (ogg == nullptr || len < 4 || memcmp(ogg, "OggS", 4) != 0) {
        set_err(error_code, error_size, "AUDIO_NOT_OGG");
        return false;
    }
    if (!cloud_audio_init() || !ensure_decoders()) {
        set_err(error_code, error_size, "AUDIO_DECODER_INIT");
        return false;
    }
#ifdef CONFIG_CLOUD_XIAOZHI_VOICE
    CloudVoiceAudioGate voice_gate;
    if (!voice_gate.held) {
        set_err(error_code, error_size, "AUDIO_VOICE_BUSY");
        return false;
    }
#endif
    /* Keep I2S clocks/DMA and the amplifier enable timing continuous while
     * this cue or voice clip is playing. The lock is only for playback. */
    AudioActiveGuard power_guard;
    if (volume < 0) volume = 0;
    if (volume > 100) volume = 100;

    esp_audio_simple_dec_cfg_t cfg = {};
    cfg.dec_type = ESP_AUDIO_SIMPLE_DEC_TYPE_OGG;
    cfg.dec_cfg = nullptr;
    cfg.cfg_size = 0; /* OGG simple decoder has no extra config (vendor test leaves defaults). */
    cfg.use_frame_dec = false;
    esp_audio_simple_dec_handle_t dec = nullptr;
    esp_audio_err_t ret = esp_audio_simple_dec_open(&cfg, &dec);
    if (ret != ESP_AUDIO_ERR_OK || dec == nullptr) {
        set_err(error_code, error_size, "AUDIO_OPEN_FAILED");
        return false;
    }

    constexpr size_t kReadChunk = 1024;
    constexpr size_t kOutInitial = 32768;
    uint8_t *in_buf = static_cast<uint8_t *>(heap_caps_malloc(kReadChunk, MALLOC_CAP_8BIT));
    uint8_t *out_buf = static_cast<uint8_t *>(heap_caps_malloc(kOutInitial, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    size_t out_cap = kOutInitial;
    uint8_t *stereo_buf = nullptr;
    size_t stereo_cap = 0;
    bool ok = false;
    bool opened = false;
    bool locked = false;
    bool got_pcm = false;
    uint32_t sample_rate = 0;
    uint8_t channels = 0;
    uint8_t bits = 0;
    size_t off = 0;

    if (in_buf == nullptr || out_buf == nullptr) {
        set_err(error_code, error_size, "AUDIO_OOM");
        goto done;
    }
    if (xSemaphoreTake(g_codec_mutex, portMAX_DELAY) != pdTRUE) {
        set_err(error_code, error_size, "AUDIO_CODEC_LOCK");
        goto done;
    }
    locked = true;
    if (!ensure_codec_locked()) {
        set_err(error_code, error_size, "AUDIO_CODEC_INIT");
        goto done;
    }
    while (off < len && ret == ESP_AUDIO_ERR_OK) {
        size_t n = std::min(kReadChunk, len - off);
        memcpy(in_buf, ogg + off, n);
        off += n;
        esp_audio_simple_dec_raw_t raw = {};
        raw.buffer = in_buf;
        raw.len = (uint32_t)n;
        raw.eos = off >= len;
        raw.consumed = 0;
        while (raw.len > 0) {
            esp_audio_simple_dec_out_t out = {};
            out.buffer = out_buf;
            out.len = (uint32_t)out_cap;
            ret = esp_audio_simple_dec_process(dec, &raw, &out);
            if (ret == ESP_AUDIO_ERR_BUFF_NOT_ENOUGH) {
                if (out.needed_size == 0 || out.needed_size > 512u * 1024u) {
                    set_err(error_code, error_size, "AUDIO_FRAME_TOO_LARGE");
                    goto done;
                }
                uint8_t *nb = static_cast<uint8_t *>(heap_caps_realloc(
                    out_buf, out.needed_size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
                if (nb == nullptr) {
                    set_err(error_code, error_size, "AUDIO_OOM");
                    goto done;
                }
                out_buf = nb;
                out_cap = out.needed_size;
                continue;
            }
            if (ret != ESP_AUDIO_ERR_OK) {
                set_err(error_code, error_size, "AUDIO_DECODE");
                goto done;
            }
            if (out.decoded_size > 0) {
                got_pcm = true;
                if (!opened) {
                    esp_audio_simple_dec_info_t info = {};
                    if (esp_audio_simple_dec_get_info(dec, &info) != ESP_AUDIO_ERR_OK) {
                        set_err(error_code, error_size, "AUDIO_INFO");
                        goto done;
                    }
                    sample_rate = info.sample_rate;
                    channels = info.channel;
                    bits = info.bits_per_sample;
                    if ((channels != 1 && channels != 2) || (bits != 16 && bits != 24 && bits != 32) ||
                        sample_rate < 8000 || sample_rate > 48000) {
                        set_err(error_code, error_size, "AUDIO_FORMAT_UNSUPPORTED");
                        goto done;
                    }
                    if (!g_codec->Codec_PlayOpen(sample_rate, 2, bits, (uint8_t)volume)) {
                        set_err(error_code, error_size, "AUDIO_CODEC_OPEN");
                        goto done;
                    }
                    opened = true;
                }
                if (channels == 1) {
                    size_t bytes_per_sample = (size_t)bits / 8;
                    size_t samples = out.decoded_size / bytes_per_sample;
                    size_t need = samples * 2 * bytes_per_sample;
                    if (need > stereo_cap) {
                        uint8_t *nb = static_cast<uint8_t *>(heap_caps_realloc(
                            stereo_buf, need, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
                        if (nb == nullptr) {
                            set_err(error_code, error_size, "AUDIO_OOM");
                            goto done;
                        }
                        stereo_buf = nb;
                        stereo_cap = need;
                    }
                    for (size_t i = 0; i < samples; ++i) {
                        const uint8_t *src = out.buffer + i * bytes_per_sample;
                        memcpy(stereo_buf + (i * 2) * bytes_per_sample, src, bytes_per_sample);
                        memcpy(stereo_buf + (i * 2 + 1) * bytes_per_sample, src, bytes_per_sample);
                    }
                    g_codec->Codec_PlayBackWrite(stereo_buf, (uint32_t)need);
                } else {
                    g_codec->Codec_PlayBackWrite(out.buffer, out.decoded_size);
                }
            }
            if (raw.consumed == 0) break;
            if (raw.consumed > raw.len) {
                set_err(error_code, error_size, "AUDIO_DECODE");
                goto done;
            }
            raw.len -= raw.consumed;
            raw.buffer += raw.consumed;
        }
        if (raw.eos) break;
    }
    if (ret == ESP_AUDIO_ERR_OK && got_pcm) {
        ok = true;
    } else if (error_code && error_code[0] == '\0') {
        set_err(error_code, error_size, "AUDIO_EMPTY");
    }

done:
    if (opened && g_codec != nullptr) g_codec->Codec_ClosePlay();
    esp_audio_simple_dec_close(dec);
    if (in_buf) heap_caps_free(in_buf);
    if (out_buf) heap_caps_free(out_buf);
    if (stereo_buf) heap_caps_free(stereo_buf);
    if (locked) xSemaphoreGive(g_codec_mutex);
    return ok;
}

} // namespace

bool cloud_audio_init(void) {
    if (g_codec_mutex == nullptr) g_codec_mutex = xSemaphoreCreateMutex();
    return g_codec_mutex != nullptr;
}

bool cloud_audio_codec_handles(void **playback, void **record) {
    if (playback == nullptr || record == nullptr) return false;
    if (!cloud_audio_init()) return false;
    if (xSemaphoreTake(g_codec_mutex, portMAX_DELAY) != pdTRUE) return false;
    bool ok = ensure_codec_locked();
    if (ok) {
        *playback = static_cast<void *>(g_codec->GetPlaybackHandle());
        *record = static_cast<void *>(g_codec->GetRecordHandle());
    }
    xSemaphoreGive(g_codec_mutex);
    return ok;
}

bool cloud_audio_has_last(void) { return g_clip != nullptr && g_clip_len > 0; }

bool cloud_audio_fetch_url(const char *url, uint32_t byte_size, const char *sha256,
                           char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (url == nullptr || !cloud_https_url_valid(url, true) || !cloud_sha256_hex_valid(sha256) ||
        byte_size < 4 || byte_size > kMaxClipBytes) {
        set_err(error_code, error_size, "AUDIO_DESC_INVALID");
        return false;
    }
    if (g_clip == nullptr || g_clip_capacity < byte_size) {
        uint8_t *nb = static_cast<uint8_t *>(
            heap_caps_realloc(g_clip, byte_size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (nb == nullptr) {
            set_err(error_code, error_size, "AUDIO_OOM");
            return false;
        }
        g_clip = nb;
        g_clip_capacity = byte_size;
        g_clip_len = 0;
    }
    size_t off = 0;
    int status = 0;
    size_t received = 0;
    esp_err_t rc = cloud_http_download(url, byte_size, download_sink, &off, &received, &status, 20000);
    if (rc != ESP_OK || status != 200 || received != byte_size || off != byte_size) {
        set_err(error_code, error_size, (status != 0 && status != 200) ? "AUDIO_HTTP" : "AUDIO_DOWNLOAD");
        g_clip_len = 0;
        return false;
    }
    if (!sha_matches(g_clip, byte_size, sha256)) {
        set_err(error_code, error_size, "AUDIO_SHA256");
        g_clip_len = 0;
        return false;
    }
    g_clip_len = byte_size;
    return true;
}

bool cloud_audio_play_url(const char *url, uint32_t byte_size, const char *sha256, int volume,
                          char *error_code, size_t error_size) {
    if (!cloud_audio_fetch_url(url, byte_size, sha256, error_code, error_size)) return false;
    return decode_and_play(g_clip, g_clip_len, volume, error_code, error_size);
}

bool cloud_audio_replay_last(int volume, char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (g_clip == nullptr || g_clip_len == 0) {
        set_err(error_code, error_size, "AUDIO_NONE");
        return false;
    }
    return decode_and_play(g_clip, g_clip_len, volume, error_code, error_size);
}

bool cloud_audio_play_pcm(uint32_t sample_rate, uint32_t frame_count,
                          cloud_audio_pcm_fill_t fill, void *ctx, int volume,
                          char *error_code, size_t error_size) {
    if (error_code && error_size) error_code[0] = '\0';
    if (fill == nullptr || frame_count == 0 || sample_rate < 8000 || sample_rate > 48000) {
        set_err(error_code, error_size, "PCM_ARGUMENT");
        return false;
    }
#ifdef CONFIG_CLOUD_XIAOZHI_VOICE
    CloudVoiceAudioGate voice_gate;
    if (!voice_gate.held) {
        set_err(error_code, error_size, "PCM_VOICE_BUSY");
        return false;
    }
#endif
    AudioActiveGuard power_guard;
    if (!cloud_audio_init()) {
        set_err(error_code, error_size, "PCM_LOCK");
        return false;
    }
    if (xSemaphoreTake(g_codec_mutex, portMAX_DELAY) != pdTRUE) {
        set_err(error_code, error_size, "PCM_LOCK");
        return false;
    }
    if (volume < 0) volume = 0;
    if (volume > 100) volume = 100;

    constexpr uint32_t kChannels = 2;
    constexpr uint32_t kChunkFrames = 128;
    int16_t frame_buf[kChunkFrames * kChannels];
    bool ok = false;
    bool opened = false;
    if (!ensure_codec_locked()) {
        set_err(error_code, error_size, "PCM_CODEC_INIT");
        goto done;
    }
    if (!g_codec->Codec_PlayOpen(sample_rate, kChannels, 16, (uint8_t)volume)) {
        set_err(error_code, error_size, "PCM_CODEC_OPEN");
        goto done;
    }
    opened = true;
    for (uint32_t off = 0; off < frame_count;) {
        uint32_t n = frame_count - off;
        if (n > kChunkFrames) n = kChunkFrames;
        if (!fill(ctx, off, frame_buf, n)) {
            set_err(error_code, error_size, "PCM_FILL");
            goto done;
        }
        g_codec->Codec_PlayBackWrite(frame_buf, n * kChannels * sizeof(int16_t));
        off += n;
    }
    ok = true;

done:
    if (opened) {
        /* I2S DMA may still hold the release tail after the last write. Keep
         * the amplifier open briefly so the short cue is not cut off. */
        vTaskDelay(pdMS_TO_TICKS(120));
        g_codec->Codec_ClosePlay();
    }
    xSemaphoreGive(g_codec_mutex);
    return ok;
}
