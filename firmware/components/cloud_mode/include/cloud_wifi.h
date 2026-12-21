#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Initialise netif/event loop/Wi-Fi driver and the STA interface (idempotent). */
bool cloud_net_init(void);

/* Connect STA using credentials saved in the stock `wifi` NVS namespace. */
bool cloud_wifi_connect(int timeout_ms);
bool cloud_wifi_is_connected(void);
bool cloud_wifi_get_ip(char *out, size_t out_size);
int cloud_wifi_rssi(void); /* negative dBm, 0 when unavailable */

/* Wait for SNTP (wall clock > 2025) using public NTP pools. */
bool cloud_time_sync(int timeout_ms);

typedef enum {
    CLOUD_PROV_OK = 0,
    CLOUD_PROV_CANCELLED,
    CLOUD_PROV_TIMEOUT,
    CLOUD_PROV_ERROR,
} cloud_prov_result_t;

/*
 * Local, screen-confirmed provisioning:
 * - creates a WPA2 SoftAP with a per-session random password (shown on ePaper)
 * - serves a CSRF-protected HTML portal at http://192.168.4.1
 * - validates the candidate Wi-Fi + HTTPS server URL by actually connecting
 * - saves only after an IP is obtained; keeps the existing device token
 * - returns on success/cancel/timeout; caller restarts the device
 *
 * timeout_ms bounds the portal lifetime. KEY long-press cancels.
 */
cloud_prov_result_t cloud_provisioning_portal(int timeout_ms);

#ifdef __cplusplus
}
#endif
