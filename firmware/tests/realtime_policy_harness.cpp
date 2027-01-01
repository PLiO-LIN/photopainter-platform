// Host harness for the pure realtime/sleep pacing policy in cloud_ws.h.
// No ESP-IDF, radio or device is involved: it only evaluates the inline
// helpers with the numbers supplied on the command line.
#include "cloud_ws.h"

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace {

bool parse_i64(const char *text, int64_t *out) {
    errno = 0;
    char *end = nullptr;
    const long long value = std::strtoll(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0') return false;
    *out = static_cast<int64_t>(value);
    return true;
}

}  // namespace

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (std::strcmp(argv[1], "constants") == 0 && argc == 2) {
        std::printf("grace_us=%lld window_us=%lld budget_us=%lld usb_ws_s=%d usb_no_ws_s=%d\n",
                    static_cast<long long>(CLOUD_WS_CONNECT_GRACE_US),
                    static_cast<long long>(CLOUD_WS_BATTERY_HINT_WINDOW_US),
                    static_cast<long long>(CLOUD_WS_BATTERY_AWAKE_BUDGET_US),
                    CLOUD_WS_USB_SYNC_WS_FALLBACK_SECONDS,
                    CLOUD_WS_USB_SYNC_NO_WS_SECONDS);
        return 0;
    }
    if (std::strcmp(argv[1], "window") == 0 && argc == 4) {
        int64_t armed = 0, now = 0;
        if (!parse_i64(argv[2], &armed) || !parse_i64(argv[3], &now)) return 2;
        std::printf("%d\n", cloud_ws_battery_hint_window_open(armed, now) ? 1 : 0);
        return 0;
    }
    if (std::strcmp(argv[1], "grace") == 0 && argc == 4) {
        int64_t attempt = 0, now = 0;
        if (!parse_i64(argv[2], &attempt) || !parse_i64(argv[3], &now)) return 2;
        std::printf("%d\n", cloud_ws_reconnect_grace_active(attempt, now) ? 1 : 0);
        return 0;
    }
    if (std::strcmp(argv[1], "budget") == 0 && argc == 4) {
        int64_t armed = 0, now = 0;
        if (!parse_i64(argv[2], &armed) || !parse_i64(argv[3], &now)) return 2;
        std::printf("%d\n", cloud_ws_battery_awake_budget_open(armed, now) ? 1 : 0);
        return 0;
    }
    if (std::strcmp(argv[1], "arm") == 0 && argc == 7) {
        int64_t current = 0, now = 0;
        if (!parse_i64(argv[2], &current) || !parse_i64(argv[6], &now)) return 2;
        std::printf("%lld\n", static_cast<long long>(cloud_ws_battery_hint_arm_after_start(
            current, std::atoi(argv[3]) != 0, std::atoi(argv[4]) != 0,
            std::atoi(argv[5]) != 0, now)));
        return 0;
    }
    if (std::strcmp(argv[1], "keep") == 0 && argc == 8) {
        int64_t armed = 0, attempt = 0, now = 0;
        if (!parse_i64(argv[5], &armed) || !parse_i64(argv[6], &attempt) ||
            !parse_i64(argv[7], &now)) return 2;
        std::printf("%d\n", cloud_ws_realtime_keeps_awake(
            std::atoi(argv[2]) != 0, std::atoi(argv[3]) != 0, std::atoi(argv[4]) != 0,
            armed, attempt, now) ? 1 : 0);
        return 0;
    }
    if (std::strcmp(argv[1], "usbfallback") == 0 && argc == 7) {
        int64_t next = 0, now = 0;
        if (!parse_i64(argv[2], &next) || !parse_i64(argv[3], &now)) return 2;
        std::printf("%lld\n", static_cast<long long>(cloud_ws_usb_realtime_fallback_epoch(
            next, now, std::atoi(argv[4]) != 0, std::atoi(argv[5]) != 0,
            std::atoi(argv[6]) != 0)));
        return 0;
    }
    if (std::strcmp(argv[1], "usbcap") == 0 && argc == 3) {
        std::printf("%d\n", cloud_ws_usb_sync_cap_seconds(std::atoi(argv[2]) != 0));
        return 0;
    }
    if (std::strcmp(argv[1], "cap") == 0 && argc == 5) {
        int64_t next = 0, now = 0, cap = 0;
        if (!parse_i64(argv[2], &next) || !parse_i64(argv[3], &now) || !parse_i64(argv[4], &cap)) return 2;
        std::printf("%lld\n", static_cast<long long>(cloud_ws_cap_sync_epoch(next, now, static_cast<int>(cap))));
        return 0;
    }
    return 2;
}
