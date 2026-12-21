#pragma once

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Entry point for PhotoPainter Cloud mode (NVS "PhotoPainter"/PhotPainterMode == 5).
 * Owns the display, Wi-Fi/SNTP, enrollment, sync, audio, OTA, buttons and sleep loop.
 * Does not return during normal operation. main() calls it instead of legacy User_*_app_init().
 */
void cloud_app_start(void);

#ifdef __cplusplus
}
#endif
