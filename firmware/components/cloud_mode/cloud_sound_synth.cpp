#include "cloud_sound.h"

#include <cmath>
#include <cstddef>
#include <cstring>

namespace {

constexpr uint32_t kRate = CLOUD_SOUND_SAMPLE_RATE;
constexpr float kPi = 3.14159265358979323846f;
constexpr float kPeak = 15000.0f;  /* ~46% full scale; short, clearly audible */
constexpr float kAttackMs = 7.0f;
constexpr float kReleaseMs = 22.0f;
constexpr float kHarmonic2 = 0.22f;
constexpr float kHarmonic3 = 0.08f;

struct Note {
    uint16_t hz;
    uint16_t ms;
    uint16_t gap_ms;
    uint8_t level_percent;
};

struct CueDef {
    const Note *notes;
    size_t count;
};

/*
 * These motifs are deliberately short (0.11-0.62 s) and use notes between
 * 262 Hz and 1568 Hz plus a little second/third harmonic so they remain
 * audible on the small PhotoPainter speaker. Level is intentionally fixed:
 * operational feedback should not disappear because server audio volume was
 * turned down. Changing a motif requires no image/font regeneration.
 */
const Note kKeyLong[] = {
    {1047, 90, 20, 90},
};
const Note kConfirmPrompt[] = {
    {1175, 120, 25, 90},
    {880, 180, 0, 95},
};
const Note kProvisioningReady[] = {
    {784, 90, 25, 90},
    {988, 90, 25, 90},
    {1175, 170, 0, 95},
};
const Note kWifiOk[] = {
    {659, 95, 25, 90},
    {784, 95, 25, 90},
    {988, 95, 25, 90},
    {1319, 260, 0, 95},
};
const Note kPairingReady[] = {
    {880, 95, 25, 90},
    {1175, 190, 0, 95},
};
const Note kPairingOk[] = {
    {784, 85, 20, 90},
    {988, 85, 20, 90},
    {1175, 85, 20, 90},
    {1568, 300, 0, 95},
};
const Note kFailed[] = {
    {349, 150, 40, 95},
    {262, 240, 0, 95},
};
const Note kCancelled[] = {
    {660, 110, 30, 85},
    {494, 180, 0, 85},
};
const Note kKeyShort[] = {
    {1319, 100, 15, 85},
};

const CueDef kCues[] = {
    {kKeyLong, sizeof(kKeyLong) / sizeof(kKeyLong[0])},
    {kConfirmPrompt, sizeof(kConfirmPrompt) / sizeof(kConfirmPrompt[0])},
    {kProvisioningReady, sizeof(kProvisioningReady) / sizeof(kProvisioningReady[0])},
    {kWifiOk, sizeof(kWifiOk) / sizeof(kWifiOk[0])},
    {kPairingReady, sizeof(kPairingReady) / sizeof(kPairingReady[0])},
    {kPairingOk, sizeof(kPairingOk) / sizeof(kPairingOk[0])},
    {kFailed, sizeof(kFailed) / sizeof(kFailed[0])},
    {kCancelled, sizeof(kCancelled) / sizeof(kCancelled[0])},
    {kKeyShort, sizeof(kKeyShort) / sizeof(kKeyShort[0])},
};

const char *const kNames[] = {
    "key_long", "confirm_prompt", "provisioning_ready", "wifi_ok",
    "pairing_ready", "pairing_ok", "failed", "cancelled",
    "key_short",
};

const CueDef *cue_def(cloud_sound_cue_t cue) {
    if ((int)cue < 0 || cue >= CLOUD_SOUND_COUNT) return nullptr;
    return &kCues[(size_t)cue];
}

uint32_t ms_to_frames(uint32_t ms) {
    return (ms * kRate + 500u) / 1000u;
}

}  // namespace

uint32_t cloud_sound_cue_frames(cloud_sound_cue_t cue) {
    const CueDef *def = cue_def(cue);
    if (def == nullptr) return 0;
    uint32_t frames = 0;
    for (size_t n = 0; n < def->count; ++n) {
        frames += ms_to_frames(def->notes[n].ms) + ms_to_frames(def->notes[n].gap_ms);
    }
    return frames;
}

const char *cloud_sound_cue_name(cloud_sound_cue_t cue) {
    if ((int)cue < 0 || cue >= CLOUD_SOUND_COUNT) return "invalid";
    return kNames[(size_t)cue];
}

bool cloud_sound_render_pcm(cloud_sound_cue_t cue, uint32_t start_frame,
                            int16_t *stereo_out, uint32_t frame_count) {
    const CueDef *def = cue_def(cue);
    if (def == nullptr) return false;
    if (stereo_out == nullptr) return frame_count == 0;
    if (frame_count == 0) return true;

    memset(stereo_out, 0, (size_t)frame_count * CLOUD_SOUND_CHANNELS * sizeof(int16_t));
    const uint32_t req_end = start_frame + frame_count;
    uint32_t pos = 0;
    for (size_t n = 0; n < def->count; ++n) {
        const Note &note = def->notes[n];
        const uint32_t dur_frames = ms_to_frames(note.ms);
        const uint32_t span_frames = dur_frames + ms_to_frames(note.gap_ms);
        const uint32_t note_end = pos + dur_frames;
        if (note_end > start_frame && pos < req_end) {
            const uint32_t a = pos > start_frame ? pos : start_frame;
            const uint32_t b = note_end < req_end ? note_end : req_end;
            const float attack = kAttackMs * (float)kRate / 1000.0f;
            const float release = kReleaseMs * (float)kRate / 1000.0f;
            const float level = (float)note.level_percent / 100.0f;
            const float fold = 1.0f / (1.0f + kHarmonic2 + kHarmonic3);
            for (uint32_t abs_frame = a; abs_frame < b; ++abs_frame) {
                const uint32_t i = abs_frame - pos;
                float env = 1.0f;
                if ((float)i < attack) env = (float)i / attack;
                const uint32_t left = dur_frames - 1u - i;
                if ((float)left < release) {
                    const float r = (float)left / release;
                    if (r < env) env = r;
                }
                if (env <= 0.0f) continue;
                const float t = (float)i / (float)kRate;
                const float phase = 2.0f * kPi * (float)note.hz * t;
                const float wave = (std::sin(phase) + kHarmonic2 * std::sin(2.0f * phase) +
                                    kHarmonic3 * std::sin(3.0f * phase)) * fold;
                float sample = kPeak * level * env * wave;
                if (sample > 32767.0f) sample = 32767.0f;
                if (sample < -32767.0f) sample = -32767.0f;
                const int16_t pcm = (int16_t)(sample >= 0.0f ? sample + 0.5f : sample - 0.5f);
                const uint32_t out_frame = abs_frame - start_frame;
                stereo_out[out_frame * CLOUD_SOUND_CHANNELS] = pcm;
                stereo_out[out_frame * CLOUD_SOUND_CHANNELS + 1] = pcm;
            }
        }
        pos += span_frames;
    }
    return true;
}
