#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Lazily initialise the ES8311 playback path and software decoders. */
bool cloud_audio_init(void);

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
