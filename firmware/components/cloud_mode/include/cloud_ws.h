#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Optional real-time hint channel (/device/v1/ws).
 *
 * It is a doorbell only: sync still carries state, config, display plans and
 * acknowledgements. The client runs only while the device is USB-powered and
 * delivery.usb_realtime is enabled. If the channel is down, HTTP sync remains
 * the source of truth and must never be blocked by WebSocket failures.
 */
bool cloud_ws_start(const char *base_url, const char *device_token);
void cloud_ws_stop(void);
bool cloud_ws_connected(void);
bool cloud_ws_take_sync_hint(void);

#ifdef __cplusplus
}
#endif
