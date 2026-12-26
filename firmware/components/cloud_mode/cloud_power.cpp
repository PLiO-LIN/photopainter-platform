#include "cloud_power.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <esp_log.h>
#include <esp_pm.h>
#include <esp_timer.h>
#include <sdkconfig.h>

#ifdef CONFIG_CLOUD_POWER_DIAGNOSTICS
#include <esp_private/pm_impl.h>
#endif

namespace {
const char *TAG = "cloud_power";
esp_pm_lock_handle_t s_active_lock = nullptr;
bool s_pm_active = false;

#if defined(CONFIG_PM_ENABLE) && defined(CONFIG_FREERTOS_USE_TICKLESS_IDLE)
constexpr bool kExpected = true;
#else
constexpr bool kExpected = false;
#endif
} // namespace

extern "C" void cloud_power_init(void) {
    if (!kExpected) {
        ESP_LOGW(TAG, "automatic light sleep not compiled in (PM_ENABLE/tickless missing)");
        return;
    }
    esp_err_t err = esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "cloud_active", &s_active_lock);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "active PM lock create failed err=%d", (int)err);
        s_active_lock = nullptr;
        return;
    }
    /* Keep the CPU frequency ceiling required by Wi-Fi/TLS. DFS may still
     * drop to the XTAL clock when idle; automatic light sleep is gated by
     * drivers' locks and by cloud_active only around active work. */
    esp_pm_config_t config = {};
    config.max_freq_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ;
    config.min_freq_mhz = 40;
    config.light_sleep_enable = true;
    err = esp_pm_configure(&config);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_pm_configure failed err=%d", (int)err);
        esp_pm_lock_delete(s_active_lock);
        s_active_lock = nullptr;
        return;
    }
    s_pm_active = true;
    ESP_LOGI(TAG, "PM ready: auto light sleep, DFS %d..%d MHz, wifi modem sleep",
             (int)config.min_freq_mhz, (int)config.max_freq_mhz);
}

extern "C" bool cloud_power_pm_active(void) { return s_pm_active; }

extern "C" void cloud_power_active_begin(void) {
    if (s_active_lock != nullptr) esp_pm_lock_acquire(s_active_lock);
}

extern "C" void cloud_power_active_end(void) {
    if (s_active_lock != nullptr) esp_pm_lock_release(s_active_lock);
}

extern "C" void cloud_power_log_status(const char *where) {
    /* pm_profiling counters include both automatic light sleep and plain
     * run-time ticks; this is a software diagnostic, not a current reading. */
#ifdef CONFIG_CLOUD_POWER_DIAGNOSTICS
    ESP_LOGI(TAG, "PM profile (%s), uptime=%lu ms", where ? where : "-",
             (unsigned long)(esp_timer_get_time() / 1000));
    if (s_pm_active) esp_pm_dump_locks(stdout);
    char *runtime = (char *)malloc(4096);
    if (runtime != nullptr) {
        runtime[0] = '\0';
        vTaskGetRunTimeStats(runtime);
        ESP_LOGI(TAG, "task runtime (cumulative since boot):\n%s", runtime);
        free(runtime);
    }
#else
    (void)where;
#endif
}

extern "C" uint32_t cloud_power_diag_sample(void) {
#ifdef CONFIG_CLOUD_POWER_DIAGNOSTICS
    /* Validation-only bridge for a board powered by USB Serial/JTAG: the
     * console disappears during real light sleep, so put the IDF counters
     * into an existing integer telemetry field on the next normal sync.
     * This intentionally does not alter a production build's free-heap. */
    char buffer[8192];
    buffer[0] = '\0';
    FILE *out = fmemopen(buffer, sizeof(buffer) - 1, "w");
    if (out != nullptr) {
        esp_pm_impl_dump_stats(out);
        fflush(out);
        fclose(out);
        buffer[sizeof(buffer) - 1] = '\0';
    }
    unsigned long sleeps = 0, rejects = 0;
    const char *line = strstr(buffer, "light_sleep_counts:");
    if (line != nullptr) {
        if (sscanf(line, "light_sleep_counts:%lu light_sleep_reject_counts:%lu", &sleeps, &rejects) != 2) {
            sleeps = 0;
            rejects = 0;
        }
    }
    return (uint32_t)(((sleeps & 0x7FFFUL) << 16) | (rejects & 0xFFFFUL));
#else
    return (uint32_t)esp_get_free_heap_size();
#endif
}
