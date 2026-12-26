#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Configure ESP-IDF automatic light sleep + DFS. Safe to call once after
 * startup; PM failures leave the rest of the firmware fully functional. */
void cloud_power_init(void);
bool cloud_power_pm_active(void);

/* Keep the CPU out of automatic light sleep during short operations that
 * must not be interrupted (HTTP sync, e-paper/SD work, audio DMA). Balanced
 * begin/end calls; the lock is reference-counted by ESP-IDF. Never hold it
 * while waiting for a WebSocket hint or during the idle standby loop. */
void cloud_power_active_begin(void);
void cloud_power_active_end(void);

/* Concise one-line status, plus a full ESP-IDF PM lock/sleep profile only
 * when built with CONFIG_CLOUD_POWER_DIAGNOSTICS. */
void cloud_power_log_status(const char *where);
/* Validation builds pack IDF light-sleep/reject counters here. Production
 * builds return the ordinary free heap. */
uint32_t cloud_power_diag_sample(void);

#ifdef __cplusplus
}
#endif
