#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Create the shared codec mutex; the ES8311 path and decoders are brought up lazily. */
bool cloud_audio_init(void);
/*
 * Bring up the shared CodecPort lazily and return its raw ESP codec device
 * handles as (void *). Used by cloud voice to run the native AudioService on
 * the same single ES8311/ES7210 pair without a second I2S or codec init.
 */
bool cloud_audio_codec_handles(void **playback, void **record);

typedef bool (*cloud_audio_pcm_fill_t)(void *ctx, uint32_t frame_offset,
                                       int16_t *stereo_out, uint32_t frame_count);
/*
 * Play caller-generated interleaved 16-bit stereo PCM, serialised with
 * URL/replay audio through the same codec mutex. The fill callback supplies
 * frame_count frames per chunk; returning false aborts playback. Used by
 * cloud_sound for short UI cues. Returns true after every frame was written.
 */
bool cloud_audio_play_pcm(uint32_t sample_rate, uint32_t frame_count,
                          cloud_audio_pcm_fill_t fill, void *ctx, int volume,
                          char *error_code, size_t error_size);

/*
 * Download an Ogg/Opus clip from an HTTPS signed URL (no Authorization sent),
 * verify exact byte size and SHA-256, decode 16k mono/stereo PCM and play it
 * through the ES8311 via I2S. The verified compressed clip is retained in
 * PSRAM so the physical "play_voice" action can replay it while offline.
 * Returns true only if playback completed. error_code is a short token.
 */
bool cloud_audio_play_url(const char *url, uint32_t byte_size, const char *sha256, int volume,
                          char *error_code, size_t error_size);
/*
 * Download and integrity-check a clip without playing it, retaining it as the
 * latest clip for the physical play_voice action (play_when == "button").
 */
bool cloud_audio_fetch_url(const char *url, uint32_t byte_size, const char *sha256,
                           char *error_code, size_t error_size);
bool cloud_audio_replay_last(int volume, char *error_code, size_t error_size);
bool cloud_audio_has_last(void);

#ifdef __cplusplus
}
#endif
