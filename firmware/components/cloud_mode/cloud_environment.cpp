#include "cloud_environment.h"

#include <cmath>

#include "esp_log.h"
#include "i2c_bsp.h"
#include "i2c_equipment.h"

extern I2cMasterBus I2cBus;

namespace {
constexpr const char *TAG = "cloud_env";
Shtc3Port *g_sensor = nullptr;
bool g_sensor_attempted = false;
}

bool cloud_environment_read(float *temperature_c, float *humidity_rh) {
    if (temperature_c == nullptr || humidity_rh == nullptr) return false;
    if (!g_sensor_attempted) {
        g_sensor_attempted = true;
        g_sensor = new Shtc3Port(I2cBus);
        if (g_sensor != nullptr) {
            uint16_t id = g_sensor->Shtc3_GetShtc3Id();
            ESP_LOGI(TAG, "SHTC3 sensor id=0x%04x", (unsigned)id);
        }
    }
    if (g_sensor == nullptr) return false;
    float t = 0.0f, h = 0.0f;
    if (!g_sensor->Shtc3_ReadTempHumi(&t, &h)) {
        ESP_LOGW(TAG, "SHTC3 read failed; no environmental reading reported");
        return false;
    }
    if (!std::isfinite(t) || !std::isfinite(h) || t < -30.0f || t > 85.0f || h < 0.0f || h > 100.0f) {
        ESP_LOGW(TAG, "SHTC3 reading out of range; discarded");
        return false;
    }
    *temperature_c = t;
    *humidity_rh = h;
    ESP_LOGI(TAG, "SHTC3 reading temp=%.2fC humidity=%.1f%%", (double)t, (double)h);
    return true;
}
