#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Short synthesized UI cues for physical cloud-mode operations. */
#define CLOUD_SOUND_SAMPLE_RATE 16000u
#define CLOUD_SOUND_CHANNELS 2u

typedef enum {
    CLOUD_SOUND_KEY_LONG = 0,      /* short high blip: KEY long hold was recognised */
    CLOUD_SOUND_CONFIRM_PROMPT,    /* high->low chime: confirmation page is ready */
    CLOUD_SOUND_PROVISIONING_READY,/* rising triad: hotspot + Wi-Fi QR are ready */
    CLOUD_SOUND_WIFI_OK,           /* bright ascending phrase: Wi-Fi saved */
    CLOUD_SOUND_PAIRING_READY,     /* gentle rising pair: pairing QR is ready */
    CLOUD_SOUND_PAIRING_OK,        /* bright four-note fanfare: pairing claimed */
    CLOUD_SOUND_FAILED,            /* low descending pair: operation failed */
    CLOUD_SOUND_CANCELLED,         /* soft descending pair: cancelled / timed out */
    CLOUD_SOUND_KEY_SHORT,         /* short mid blip: KEY/BOOT short or double press */
    CLOUD_SOUND_COUNT
} cloud_sound_cue_t;

/*
 * Pure synthesis (no ESP-IDF dependencies): interleaved signed 16-bit stereo
 * PCM at CLOUD_SOUND_SAMPLE_RATE. The test harness uses the same functions.
 */
uint32_t cloud_sound_cue_frames(cloud_sound_cue_t cue);
const char *cloud_sound_cue_name(cloud_sound_cue_t cue);
/* Render [start_frame, start_frame + frame_count); frames past the end are 0. */
bool cloud_sound_render_pcm(cloud_sound_cue_t cue, uint32_t start_frame,
                            int16_t *stereo_out, uint32_t frame_count);

/*
 * ESP-IDF runtime: initialize a dedicated audio-cue task. cloud_audio_init()
 * is called here so the cue and URL audio paths share one codec mutex; the
 * ES8311 itself is still brought up lazily on the first playback.
 */
bool cloud_sound_init(void);
/* Apply the real device audio policy (speaker switch, prompt-tone switch,
 * volume 0..100). Disabled or zero-volume cues are dropped without touching
 * the codec, so the hardware switches actually mean silence. */
void cloud_sound_set_policy(bool speaker_enabled, bool prompt_tone, uint32_t volume);
/* Enqueue a cue without blocking the button/UI/network task. */
bool cloud_sound_play(cloud_sound_cue_t cue);
/* Wait until queued cues finish playing; used before a planned restart. */
bool cloud_sound_wait_idle(uint32_t timeout_ms);

#ifdef __cplusplus
}
#endif
