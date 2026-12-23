#include "cloud_sound.h"

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

int cmd_info() {
    for (int i = 0; i < CLOUD_SOUND_COUNT; ++i) {
        const auto cue = static_cast<cloud_sound_cue_t>(i);
        std::printf("cue %d %s %u\n", i, cloud_sound_cue_name(cue), cloud_sound_cue_frames(cue));
    }
    std::printf("rate %u channels %u\n", CLOUD_SOUND_SAMPLE_RATE, CLOUD_SOUND_CHANNELS);
    return 0;
}

int cmd_render(const std::string &dir) {
    for (int i = 0; i < CLOUD_SOUND_COUNT; ++i) {
        const auto cue = static_cast<cloud_sound_cue_t>(i);
        const uint32_t frames = cloud_sound_cue_frames(cue);
        std::vector<int16_t> pcm((size_t)frames * CLOUD_SOUND_CHANNELS, 0);
        if (!cloud_sound_render_pcm(cue, 0, pcm.data(), frames)) {
            std::fprintf(stderr, "render failed for %d\n", i);
            return 1;
        }
        char name[64];
        std::snprintf(name, sizeof(name), "%02d-%s.pcm", i, cloud_sound_cue_name(cue));
        const std::string path = dir + "/" + name;
        FILE *f = std::fopen(path.c_str(), "wb");
        if (f == nullptr) {
            std::perror(path.c_str());
            return 1;
        }
        const size_t n = std::fwrite(pcm.data(), sizeof(int16_t), pcm.size(), f);
        std::fclose(f);
        if (n != pcm.size()) return 1;
        std::printf("%s %u %u\n", name, frames, (unsigned)pcm.size());
    }
    return 0;
}

int cmd_selftest() {
    bool chunked_ok = true;
    bool invalid_ok = true;
    bool tail_ok = true;
    bool null_ok = true;

    for (int i = 0; i < CLOUD_SOUND_COUNT; ++i) {
        const auto cue = static_cast<cloud_sound_cue_t>(i);
        const uint32_t frames = cloud_sound_cue_frames(cue);
        if (frames == 0) {
            invalid_ok = false;
            continue;
        }
        std::vector<int16_t> full((size_t)frames * CLOUD_SOUND_CHANNELS, 0);
        if (!cloud_sound_render_pcm(cue, 0, full.data(), frames)) chunked_ok = false;

        for (uint32_t step : {1u, 7u, 128u, 1024u}) {
            std::vector<int16_t> part((size_t)frames * CLOUD_SOUND_CHANNELS, 0);
            for (uint32_t off = 0; off < frames; off += step) {
                uint32_t n = frames - off;
                if (n > step) n = step;
                if (!cloud_sound_render_pcm(cue, off,
                                            part.data() + (size_t)off * CLOUD_SOUND_CHANNELS, n)) {
                    chunked_ok = false;
                }
            }
            if (part != full) chunked_ok = false;
        }

        std::vector<int16_t> tail(64 * CLOUD_SOUND_CHANNELS, 1);
        if (!cloud_sound_render_pcm(cue, frames - 16, tail.data(), 64)) tail_ok = false;
        for (size_t k = 0; k < (size_t)16 * CLOUD_SOUND_CHANNELS; ++k) {
            if (tail[k] != full[(size_t)(frames - 16) * CLOUD_SOUND_CHANNELS + k]) tail_ok = false;
        }
        for (size_t k = (size_t)16 * CLOUD_SOUND_CHANNELS; k < tail.size(); ++k) {
            if (tail[k] != 0) tail_ok = false;
        }

        std::vector<int16_t> beyond(32 * CLOUD_SOUND_CHANNELS, 1);
        if (!cloud_sound_render_pcm(cue, frames + 10, beyond.data(), 32)) tail_ok = false;
        for (int16_t s : beyond) {
            if (s != 0) tail_ok = false;
        }
    }

    std::vector<int16_t> scratch(32 * CLOUD_SOUND_CHANNELS, 0);
    const auto bad = static_cast<cloud_sound_cue_t>(CLOUD_SOUND_COUNT);
    if (cloud_sound_cue_frames(bad) != 0) invalid_ok = false;
    if (cloud_sound_render_pcm(bad, 0, scratch.data(), 32)) invalid_ok = false;
    if (std::strcmp(cloud_sound_cue_name(bad), "invalid") != 0) invalid_ok = false;
    if (cloud_sound_render_pcm(CLOUD_SOUND_KEY_LONG, 0, nullptr, 0) != true) null_ok = false;
    if (cloud_sound_render_pcm(CLOUD_SOUND_KEY_LONG, 0, nullptr, 4) != false) null_ok = false;
    if (cloud_sound_render_pcm(CLOUD_SOUND_KEY_LONG, 0, scratch.data(), 0) != true) null_ok = false;

    std::printf("chunked_ok=%d tail_ok=%d invalid_ok=%d null_ok=%d\n",
                (int)chunked_ok, (int)tail_ok, (int)invalid_ok, (int)null_ok);
    return (chunked_ok && tail_ok && invalid_ok && null_ok) ? 0 : 1;
}

}  // namespace

int main(int argc, char **argv) {
    if (argc >= 2 && std::strcmp(argv[1], "info") == 0) return cmd_info();
    if (argc >= 3 && std::strcmp(argv[1], "render") == 0) return cmd_render(argv[2]);
    if (argc >= 2 && std::strcmp(argv[1], "selftest") == 0) return cmd_selftest();
    std::fprintf(stderr, "usage: cloud_sound_harness info|render DIR|selftest\n");
    return 2;
}
