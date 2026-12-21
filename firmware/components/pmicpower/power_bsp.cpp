#include <stdio.h>
#include <string.h>
#include <freertos/FreeRTOS.h>
#include <driver/gpio.h>
#include <esp_err.h>
#include <esp_log.h>
#include <esp_sleep.h>
#include "power_bsp.h"
#include "XPowersLib.h"

const char *TAG = "axp2101";

static XPowersPMU axp2101;

static I2cMasterBus           *i2cbus_   = NULL;
static i2c_master_dev_handle_t i2cPMICdev = NULL;
static uint8_t                 i2cPMICAddress;

static int AXP2101_SLAVE_Read(uint8_t devAddr, uint8_t regAddr, uint8_t *data, uint8_t len) {
    int ret;
    uint8_t count = 3;
    do
    {
        ret = (i2cbus_->i2c_read_buff(i2cPMICdev, regAddr, data, len) == ESP_OK) ? 0 : -1;
        if (ret == 0)
            break;
        vTaskDelay(pdMS_TO_TICKS(100));
        count--;
    } while (count);
    return ret;
}

static int AXP2101_SLAVE_Write(uint8_t devAddr, uint8_t regAddr, uint8_t *data, uint8_t len) {
    int ret;
    uint8_t count = 3;
    do
    {
        ret = (i2cbus_->i2c_write_buff(i2cPMICdev, regAddr, data, len) == ESP_OK) ? 0 : -1;
        if (ret == 0)
            break;
        vTaskDelay(pdMS_TO_TICKS(100));
        count--;
    } while (count);
    return ret;
}

void Custom_PmicPortGpioInit() {
    gpio_config_t io_conf = {};
    io_conf.intr_type    = GPIO_INTR_DISABLE;
    io_conf.mode         = GPIO_MODE_INPUT;
    io_conf.pin_bit_mask = (1ULL << AXP2101_iqr_PIN) | (1ULL << AXP2101_CHGLED_PIN);
    io_conf.pull_down_en = GPIO_PULLDOWN_DISABLE;
    io_conf.pull_up_en   = GPIO_PULLUP_ENABLE;
    gpio_config(&io_conf);
}

void Custom_PmicPortInit(I2cMasterBus *i2cbus,uint8_t dev_addr) {
    if(i2cbus_ == NULL) {
        i2cbus_ = i2cbus;
    }
    if(i2cPMICdev == NULL) {
        i2c_master_bus_handle_t BusHandle = i2cbus_->Get_I2cBusHandle();
        i2c_device_config_t     dev_cfg   = {};
        dev_cfg.dev_addr_length           = I2C_ADDR_BIT_LEN_7;
        dev_cfg.scl_speed_hz              = 100000;
        dev_cfg.device_address            = dev_addr;
        ESP_ERROR_CHECK(i2c_master_bus_add_device(BusHandle, &dev_cfg, &i2cPMICdev));
        i2cPMICAddress = dev_addr;
    }
    if (axp2101.begin(i2cPMICAddress, AXP2101_SLAVE_Read, AXP2101_SLAVE_Write)) {
        ESP_LOGI(TAG, "Init PMU SUCCESS!");
    } else {
        ESP_LOGE(TAG, "Init PMU FAILED!");
    }
    Custom_PmicPortGpioInit();
    Custom_PmicRegisterInit();
}

void Custom_PmicRegisterInit(void) {
    axp2101.setVbusCurrentLimit(XPOWERS_AXP2101_VBUS_CUR_LIM_2000MA);

    if(axp2101.getDC1Voltage() != 3300) {
        axp2101.setDC1Voltage(3300);
        ESP_LOGW("axp2101_init_log","Set DCDC1 to output 3V3");
    }
    if(axp2101.getALDO1Voltage() != 3300) {
        axp2101.setALDO1Voltage(3300);
        ESP_LOGW("axp2101_init_log","Set ALDO1 to output 3V3");
    }
    if(axp2101.getALDO2Voltage() != 3300) {
        axp2101.setALDO2Voltage(3300);
        ESP_LOGW("axp2101_init_log","Set ALDO2 to output 3V3");
    }
    if(axp2101.getALDO3Voltage() != 3300) {
        axp2101.setALDO3Voltage(3300);
        ESP_LOGW("axp2101_init_log","Set ALDO3 to output 3V3");
    }
    if(axp2101.getALDO4Voltage() != 3300) {
        axp2101.setALDO4Voltage(3300);
        ESP_LOGW("axp2101_init_log","Set ALDO4 to output 3V3");
    }

    axp2101.setPrechargeCurr(XPOWERS_AXP2101_PRECHARGE_50MA);
    axp2101.setChargerConstantCurr(XPOWERS_AXP2101_CHG_CUR_500MA);
    axp2101.setChargerTerminationCurr(XPOWERS_AXP2101_CHG_ITERM_25MA);
}

void Axp2101_isChargingTask(void *arg) {
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(20000));
        ESP_LOGI(TAG, "isCharging: %s", axp2101.isCharging() ? "YES" : "NO");
        uint8_t charge_status = axp2101.getChargerStatus();
        if (charge_status == XPOWERS_AXP2101_CHG_TRI_STATE) {
            ESP_LOGI(TAG, "Charger Status: tri_charge");
        } else if (charge_status == XPOWERS_AXP2101_CHG_PRE_STATE) {
            ESP_LOGI(TAG, "Charger Status: pre_charge");
        } else if (charge_status == XPOWERS_AXP2101_CHG_CC_STATE) {
            ESP_LOGI(TAG, "Charger Status: constant charge");
        } else if (charge_status == XPOWERS_AXP2101_CHG_CV_STATE) {
            ESP_LOGI(TAG, "Charger Status: constant voltage");
        } else if (charge_status == XPOWERS_AXP2101_CHG_DONE_STATE) {
            ESP_LOGI(TAG, "Charger Status: charge done");
        } else if (charge_status == XPOWERS_AXP2101_CHG_STOP_STATE) {
            ESP_LOGI(TAG, "Charger Status: not charge");
        }
        ESP_LOGI(TAG, "getBattVoltage: %dmV", axp2101.getBattVoltage());
        ESP_LOGI(TAG, "getBatteryPercent: %d%%", axp2101.getBatteryPercent());
    }
}

PmicRegisterConfig Custom_PmicGetBatteryInfo(void) {
    PmicRegisterConfig config;
    int data = axp2101.readRegister(0x17);
    if(data > 0) {
        axp2101.writeRegister(0x17,(uint8_t)(data & 0xFB)); 
    }
    bool is_charging = axp2101.isCharging();
    if(is_charging) {
        strcpy(config.isCharging, "Battery Status : Charging");
    } else {
        strcpy(config.isCharging, "Battery Status : Not Charging");
    }
    uint8_t charge_status = axp2101.getChargerStatus();
    if (charge_status == XPOWERS_AXP2101_CHG_TRI_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Tri_Charge");
    } else if (charge_status == XPOWERS_AXP2101_CHG_PRE_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Pre_Charge");
    } else if (charge_status == XPOWERS_AXP2101_CHG_CC_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Constant_Charge");
    } else if (charge_status == XPOWERS_AXP2101_CHG_CV_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Constant_Voltage");
    } else if (charge_status == XPOWERS_AXP2101_CHG_DONE_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Charge_Done");
    } else if (charge_status == XPOWERS_AXP2101_CHG_STOP_STATE) {
        strcpy(config.chargeStatus, "Charging Status : Not_Charging");
    }
    uint16_t battery_voltage = axp2101.getBattVoltage();
    snprintf(config.batteryVoltage, sizeof(config.batteryVoltage), "Battery Voltage : %dmV", battery_voltage);
    int battery_percent = axp2101.getBatteryPercent();
    snprintf(config.batteryPercent, sizeof(config.batteryPercent), "Battery Percent : %d%%", battery_percent);
    return config;
}

namespace {
int pmic_read_reg_retry(uint8_t reg, uint8_t *out) {
    if (out == nullptr || i2cbus_ == nullptr || i2cPMICdev == nullptr) return -1;
    for (int attempt = 0; attempt < 3; ++attempt) {
        if (i2cbus_->i2c_read_buff(i2cPMICdev, reg, out, 1) == ESP_OK) return 0;
        vTaskDelay(pdMS_TO_TICKS(25));
    }
    return -1;
}
} // namespace

int Custom_PmicReadPowerSafe(PmicSafePower *out) {
    if (out == nullptr) return -1;
    memset(out, 0, sizeof(*out));
    out->battery_mv = -1;
    out->battery_percent = -1;
    uint8_t status1 = 0, status2 = 0;
    if (pmic_read_reg_retry(0x00, &status1) != 0 || pmic_read_reg_retry(0x01, &status2) != 0) {
        return -1;
    }
    out->status_valid = true;
    out->battery_present = (status1 & (1u << 3)) != 0; /* STATUS1 bit3: battery connected */
    bool vbus_good = (status1 & (1u << 5)) != 0;       /* STATUS1 bit5: VBUS good */
    bool vbus_absent = (status2 & (1u << 3)) != 0;     /* STATUS2 bit3: VBUS not present */
    out->vbus_present = vbus_good && !vbus_absent;
    out->charging = ((status2 >> 5) & 0x07) == 0x01;   /* STATUS2[7:5] charging state */
    if (!out->battery_present) {
        return 0;
    }
    uint8_t hi = 0, lo = 0, soc = 0;
    if (pmic_read_reg_retry(0x34, &hi) == 0 && pmic_read_reg_retry(0x35, &lo) == 0) {
        int mv = (((int)hi & 0x1F) << 8) | (int)lo;
        if (mv >= 2500 && mv <= 5000) out->battery_mv = mv;
    }
    if (pmic_read_reg_retry(0xA4, &soc) == 0 && soc <= 100) {
        out->battery_percent = (int)soc;
    }
    return 0;
}
