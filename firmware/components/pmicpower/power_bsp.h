#pragma once

#include "i2c_bsp.h"

#define AXP2101_iqr_PIN             GPIO_NUM_21
#define AXP2101_CHGLED_PIN          GPIO_NUM_3

typedef struct {
    char isCharging[32];
    char chargeStatus[45];
    char batteryVoltage[30];
    char batteryPercent[30];
} PmicRegisterConfig;

typedef struct {
    bool status_valid;
    bool battery_present;
    bool vbus_present;
    bool charging;
    int battery_mv;      /* -1 if unreadable/absent */
    int battery_percent; /* -1 if unreadable/absent */
} PmicSafePower;

void Custom_PmicPortInit(I2cMasterBus *i2cbus,uint8_t dev_addr);
void Custom_PmicRegisterInit(void);
void Axp2101_isChargingTask(void *arg);
PmicRegisterConfig Custom_PmicGetBatteryInfo(void);

/*
 * Cloud-safe AXP2101 read: bounded retries, no ESP_ERROR_CHECK, no interrupt
 * side effects and no fabricated values. Returns 0 when status registers were
 * read; absent/unreadable ADC fields are left at -1.
 */
int Custom_PmicReadPowerSafe(PmicSafePower *out);
