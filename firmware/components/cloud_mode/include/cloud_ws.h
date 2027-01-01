#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Optional real-time hint channel (/device/v1/ws).
 *
 * It is a doorbell only: sync still carries state, config, display plans and
 * acknowledgements. On battery (and charging with usb_realtime off), each
 * sync/wake arms one short bounded hint window: a live connection keeps the
 * device in automatic light sleep (Wi-Fi modem sleep) and wakes sync on server
 * hints only until that window ends; then the channel is stopped and the
 * device deep-sleeps until the next scheduled sync. USB with usb_realtime
 * keeps the channel always on. If the channel is down, HTTP sync remains the
 * source of truth and must never be blocked by WebSocket failures.
 */
bool cloud_ws_start(const char *base_url, const char *device_token);
void cloud_ws_stop(void);
bool cloud_ws_connected(void);
bool cloud_ws_take_sync_hint(void);
/* Application-level heartbeat (server only touches online on text input).
 * Returns bytes sent, or a negative value if the channel is down/busy. */
int cloud_ws_send_text(const char *text, int len, unsigned timeout_ms);

/*
 * Bounded realtime/sync policy shared with cloud_app.cpp.  These helpers are
 * pure (no I/O, no ESP-IDF) so firmware/tests can exercise them on a host.
 * Microsecond values use a monotonic clock; epoch values are wall-clock
 * seconds, matching g_ws_attempt_us / g_next_sync_epoch in cloud_app.cpp.
 */
#define CLOUD_WS_CONNECT_GRACE_US             (95LL * 1000000LL)
#define CLOUD_WS_BATTERY_HINT_WINDOW_US       (60LL * 1000000LL)
#define CLOUD_WS_USB_SYNC_WS_FALLBACK_SECONDS 300
#define CLOUD_WS_USB_SYNC_NO_WS_SECONDS       60

/* Battery / non-realtime charging: one bounded hint window is armed by each
 * sync or wake.  Being connected never extends this window. */
static inline bool cloud_ws_battery_hint_window_open(int64_t armed_us, int64_t now_us) {
    if (armed_us <= 0 || now_us < armed_us) return false;
    return (now_us - armed_us) < CLOUD_WS_BATTERY_HINT_WINDOW_US;
}

/* Bounded reconnect grace while the channel is not connected. */
static inline bool cloud_ws_reconnect_grace_active(int64_t attempt_us, int64_t now_us) {
    if (attempt_us <= 0 || now_us < attempt_us) return false;
    return (now_us - attempt_us) < CLOUD_WS_CONNECT_GRACE_US;
}

/* USB + usb_realtime HTTP safety-net cadence: 5 min only while the hint
 * channel is actually connected; otherwise the original 60 s fallback. */
static inline int cloud_ws_usb_sync_cap_seconds(bool ws_connected) {
    return ws_connected ? CLOUD_WS_USB_SYNC_WS_FALLBACK_SECONDS : CLOUD_WS_USB_SYNC_NO_WS_SECONDS;
}

/* Clamp a planned sync epoch to now + cap_seconds.  A sooner sync (OTA report
 * retry, 3 s floor, pending action) is never moved later. */
static inline int64_t cloud_ws_cap_sync_epoch(int64_t next_sync_epoch, int64_t now_epoch, int cap_seconds) {
    if (next_sync_epoch <= 0 || cap_seconds <= 0) return next_sync_epoch;
    const int64_t cap = now_epoch + (int64_t)cap_seconds;
    return next_sync_epoch > cap ? cap : next_sync_epoch;
}

#ifdef __cplusplus
}
#endif
