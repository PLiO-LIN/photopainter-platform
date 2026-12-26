#include <stdio.h>
#include <driver/gpio.h>
#include <esp_log.h>
#include "button_bsp.h"
#include <freertos/task.h>
#include "multi_button.h"

EventGroupHandle_t BootButtonGroups;
EventGroupHandle_t GP4ButtonGroups;
EventGroupHandle_t PWRButtonGroups;

static Button BootButton;   // Application button
#define BOOT_KEY_PIN 0      // Actual GPIO
#define BOOT_ID 1           // Button ID
#define BOOT_Active 0       // Valid level

static Button GP4Button; 
#define GP4_KEY_PIN 4    
#define GP4_ID 2         
#define GP4_Active 0     

static Button PWRButton; 
#define PWR_KEY_PIN 5     
#define PWR_ID 3         
#define PWR_Active 1     

static void (*s_gp4_long_callback)(void) = NULL;

static bool any_button_at_active_level(void) {
    return gpio_get_level(BOOT_KEY_PIN) == BOOT_Active ||
           gpio_get_level(GP4_KEY_PIN) == GP4_Active;
}

void Custom_SetGP4LongCallback(void (*callback)(void)) {
    s_gp4_long_callback = callback;
}

/*******************Callback event declaration***************/
static void on_boot_single_click(Button *btn_handle) {
    xEventGroupSetBits(BootButtonGroups, set_bit_button(0));
}

static void on_boot_double_click(Button *btn_handle) {
    xEventGroupSetBits(BootButtonGroups, set_bit_button(2));
}

static void on_boot_long_press_start(Button *btn_handle) {
    xEventGroupSetBits(BootButtonGroups, set_bit_button(1));
}

static void on_pwr_single_click(Button *btn_handle) {
    xEventGroupSetBits(PWRButtonGroups, set_bit_button(0));
}

static void on_gp4_single_click(Button *btn_handle) {
    xEventGroupSetBits(GP4ButtonGroups, set_bit_button(0));
}

static void on_gp4_double_click(Button *btn_handle) {
// Cloud mode maps KEY double-click to bit 3; bit 1 is KEY long-press start.
xEventGroupSetBits(GP4ButtonGroups, set_bit_button(3));
}

static void on_gp4_long_press_start(Button *btn_handle) {
xEventGroupSetBits(GP4ButtonGroups, set_bit_button(1));
    if (s_gp4_long_callback != NULL) s_gp4_long_callback();
}

static void on_gp4_press_up(Button *btn_handle) {
    xEventGroupSetBits(GP4ButtonGroups, set_bit_button(2));
}

/*********************************************/

/*
 * Scan buttons in a dedicated task instead of the shared esp_timer task.
 * ESP-IDF's esp_timer task defaults to a small stack and also services
 * Wi-Fi/TLS-related timers; the cloud firmware's button callback and the
 * shared timer callbacks must not be able to overflow each other's stack.
 */
static void button_tick_task(void *arg) {
    (void)arg;
    /*
     * multi_button is clocked by button_ticks() calls, not by wall time. While
     * no key is down, wake only ten times a second and feed it the elapsed
     * logical 5 ms ticks in one burst. A held key switches back to the exact
     * fast cadence; bursts continue to age press/release/double-click state.
     * The previous unconditional 5 ms wakeup prevented automatic light sleep
     * for almost every idle window on battery.
     */
    TickType_t delay_ticks = pdMS_TO_TICKS(5);
    unsigned scans_per_wakeup = 1;
    if (delay_ticks == 0) {
        delay_ticks = 1;
        scans_per_wakeup = (200u + (unsigned)configTICK_RATE_HZ - 1u) / (unsigned)configTICK_RATE_HZ;
        if (scans_per_wakeup == 0) scans_per_wakeup = 1;
    }
    constexpr unsigned kLogicalTickMs = 5;
    constexpr unsigned kIdlePeriodMs = 100;
    TickType_t idle_delay_ticks = pdMS_TO_TICKS(kIdlePeriodMs);
    if (idle_delay_ticks < delay_ticks) idle_delay_ticks = delay_ticks;
    unsigned idle_scans = (kIdlePeriodMs / kLogicalTickMs) / scans_per_wakeup;
    if (idle_scans == 0) idle_scans = 1;
    for (;;) {
        const bool held = any_button_at_active_level();
        const unsigned scans = held ? scans_per_wakeup : idle_scans;
        for (unsigned i = 0; i < scans; ++i) button_ticks();
        vTaskDelay(held ? delay_ticks : idle_delay_ticks);
    }
}

static uint8_t read_button_GPIO(uint8_t Button_ID) {
    switch (Button_ID) {
    case BOOT_ID:
        return gpio_get_level(BOOT_KEY_PIN);
    case PWR_ID:
        return gpio_get_level(PWR_KEY_PIN);
    case GP4_ID:
        return gpio_get_level(GP4_KEY_PIN);
    default:
        break;
    }
    return 1;
}

static void gpio_init(void) {
    gpio_config_t gpio_conf = {};
    gpio_conf.intr_type     = GPIO_INTR_DISABLE;
    gpio_conf.mode          = GPIO_MODE_INPUT;
    gpio_conf.pin_bit_mask  = (0x1ULL << BOOT_KEY_PIN) | (0x1ULL << GP4_KEY_PIN) | (0x1ULL << PWR_KEY_PIN);
    gpio_conf.pull_down_en  = GPIO_PULLDOWN_DISABLE;
    gpio_conf.pull_up_en    = GPIO_PULLUP_ENABLE;

    ESP_ERROR_CHECK_WITHOUT_ABORT(gpio_config(&gpio_conf));
}

void Custom_ButtonInit(void) {
    BootButtonGroups = xEventGroupCreate();
    PWRButtonGroups = xEventGroupCreate();
    GP4ButtonGroups = xEventGroupCreate();
    gpio_init();

    button_init(&BootButton, read_button_GPIO, BOOT_Active, BOOT_ID);           // Initialization: Initialize object, callback function, trigger level, key ID
    button_attach(&BootButton, BTN_SINGLE_CLICK, on_boot_single_click);         // Single click event
    button_attach(&BootButton, BTN_DOUBLE_CLICK, on_boot_double_click);         // Double click event
    button_attach(&BootButton, BTN_LONG_PRESS_START, on_boot_long_press_start); // Long press event
    
    button_init(&PWRButton, read_button_GPIO, PWR_Active, PWR_ID);           
    button_attach(&PWRButton, BTN_SINGLE_CLICK, on_pwr_single_click);         
    //button_attach(&PWRButton, BTN_DOUBLE_CLICK, on_pwr_double_click);         
    //button_attach(&PWRButton, BTN_LONG_PRESS_START, on_pwr_long_press_start);

    button_init(&GP4Button, read_button_GPIO, GP4_Active, GP4_ID);           
    button_attach(&GP4Button, BTN_SINGLE_CLICK, on_gp4_single_click);         
    button_attach(&GP4Button, BTN_DOUBLE_CLICK, on_gp4_double_click);         
    button_attach(&GP4Button, BTN_LONG_PRESS_START, on_gp4_long_press_start);
    button_attach(&GP4Button, BTN_PRESS_UP, on_gp4_press_up);

    BaseType_t task_ok = xTaskCreate(button_tick_task, "button_tick", 4096, NULL, 6, NULL);
    if (task_ok != pdPASS) {
        ESP_LOGE("button", "failed to create button tick task");
    }
    button_start(&BootButton);
    button_start(&PWRButton);
    button_start(&GP4Button);
}

uint8_t user_boot_get_repeat_count(void) {
    return (button_get_repeat_count(&BootButton));
}
