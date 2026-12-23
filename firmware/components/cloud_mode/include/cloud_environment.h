#pragma once

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Read the PhotoPainter's onboard SHTC3 temperature/humidity sensor.
 *
 * The sensor is already supported by the stock user BSP (and used by native
 * XiaoZhi MCP); cloud mode previously never sampled it.  Returns true only for
 * a fresh, CRC-checked reading in a physically plausible range.  The caller
 * must treat false as "hardware reading unavailable", never as zero.
 */
bool cloud_environment_read(float *temperature_c, float *humidity_rh);

#ifdef __cplusplus
}
#endif
