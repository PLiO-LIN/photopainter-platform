#pragma once

/* Pure drawing routines for the cloud-mode e-paper overlays.
 *
 * Every function writes an 800x480, 4-bit-per-pixel E6R1 staging buffer (two
 * pixels per byte, high nibble first). They do not touch Wi-Fi, NVS, the panel
 * driver or the display mutex, so the same code can be rendered and decoded in
 * host tests. cloud_display.cpp locks the panel, calls these functions and
 * commits the result. */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void cloud_ui_canvas_message(uint8_t *buf, const char *title, const char *const *lines,
                             int line_count, const char *footer);
void cloud_ui_canvas_confirm_provisioning(uint8_t *buf);
/* Returns whether the Wi-Fi join QR was generated and drawn. */
bool cloud_ui_canvas_provisioning(uint8_t *buf, const char *ssid, const char *password);
void cloud_ui_canvas_pairing(uint8_t *buf, const char *claim_url, const char *pairing_code,
                             bool has_expiry);
void cloud_ui_canvas_test_pattern(uint8_t *buf);

/* Build a standard Wi-Fi join QR payload:
 *   WIFI:T:WPA;S:<escaped SSID>;P:<escaped password>;;
 * Android/iOS system cameras join the access point after scanning it. */
bool cloud_ui_wifi_qr_payload(char *out, size_t out_size, const char *ssid, const char *password);

#ifdef __cplusplus
}
#endif
