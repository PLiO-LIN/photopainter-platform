#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Optional real-time hint channel (/device/v1/ws).
 *
 * It is a doorbell only: sync still carries state, config, display plans and
 * acknowledgements. While connected on battery it keeps the device in
 * automatic light sleep (Wi-Fi modem sleep) and wakes sync on server hints;
 * delivery.usb_realtime controls the always-on USB case. If the channel is
 * down, HTTP sync remains the source of truth and must never be blocked by
 * WebSocket failures.
 */
bool cloud_ws_start(const char *base_url, const char *device_token);
void cloud_ws_stop(void);
bool cloud_ws_connected(void);
bool cloud_ws_take_sync_hint(void);
/* Application-level heartbeat (server only touches online on text input).
 * Returns bytes sent, or a negative value if the channel is down/busy. */
int cloud_ws_send_text(const char *text, int len, unsigned timeout_ms);

#ifdef __cplusplus
}
#endif
