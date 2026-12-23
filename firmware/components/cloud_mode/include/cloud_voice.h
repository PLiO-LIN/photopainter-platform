#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Cloud-mode XiaoZhi voice assistant (local wake word -> existing XiaoZhi
 * service -> TTS). This is a thin opt-in manager around the native
 * AudioService / AfeAudioEngine / WebsocketProtocol. It reuses the native
 * device identity and the credentials the stock firmware already stores in
 * the `websocket` NVS namespace (refreshed through the stock OTA endpoint).
 */

typedef enum {
    CLOUD_VOICE_STATE_OFF = 0,      /* compiled out, or not started yet */
    CLOUD_VOICE_STATE_STARTING = 1, /* loading codec / models / config */
    CLOUD_VOICE_STATE_UNAVAILABLE = 2, /* init failed or no usable config */
    CLOUD_VOICE_STATE_IDLE = 3,     /* wake word armed */
    CLOUD_VOICE_STATE_CONNECTING = 4,
    CLOUD_VOICE_STATE_LISTENING = 5,
    CLOUD_VOICE_STATE_SPEAKING = 6, /* server TTS is playing */
} cloud_voice_state_t;

typedef struct {
    uint8_t enabled;       /* built with the cloud voice feature */
    uint8_t started;       /* manager task started */
    uint8_t state;         /* cloud_voice_state_t */
    uint8_t wake_word_on;  /* local wake word detector currently armed */
    uint8_t session_open;  /* audio channel currently open */
    uint8_t config_source; /* 0=none 1=cached websocket NVS 2=refreshed from OTA */
    uint8_t cloud_audio_active; /* I2S lent to a cloud cue right now */
    uint8_t activation_required; /* stock OTA asked for activation/pairing */
    uint8_t audio_gate_busy; /* cloud cue skipped because voice owned the bus */
    uint32_t wake_count;    /* local wake word detections */
    uint32_t session_count; /* audio channels opened */
    uint32_t tts_packets;   /* server audio packets accepted */
    uint32_t audio_tx_packets; /* Opus packets sent to server */
    uint32_t error_count;
    uint32_t config_refresh_count;
    char last_trigger[16];
    char last_wake_word[40];
    char last_error[64];
    char last_stt[96];
    char last_reply[96];
} cloud_voice_status_t;

/* Non-blocking: injects the cloud board, creates the manager task and returns.
 * Call after cloud_net_init(). volume is the cloud setting audio_volume (0-100). */
bool cloud_voice_start(uint8_t volume_0_100);

/* Cheap periodic status log; safe to call from the cloud main loop. */
void cloud_voice_tick(void);

/* True while the voice manager needs the device awake (wake word armed or a
 * session in progress). False when disabled/unavailable so the caller can
 * keep its original deep-sleep behaviour. */
bool cloud_voice_should_stay_awake(void);

/* Single-I2S-bus arbitration between cloud cue playback and voice sessions.
 * acquire() returns false while a voice session owns the codec (caller should
 * skip the cue); on true the caller must call release() when done. */
bool cloud_voice_audio_acquire(void);
void cloud_voice_audio_release(void);

/* Immediate "start / stop talking" trigger for a future button binding. */
void cloud_voice_toggle(void);

/* Update speaker volume (0-100), e.g. when cloud settings change. */
void cloud_voice_set_volume(uint8_t volume_0_100);

void cloud_voice_get_status(cloud_voice_status_t *out);
const char *cloud_voice_state_name(uint8_t state);

#ifdef __cplusplus
}
#endif
