#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <ArduinoJson.h>
#include <GxEPD2_3C.h>
#include <esp_sleep.h>
#include <esp_system.h>
#include <cstdarg>
#include <cstring>

#include "config.h"
#include "frames.h"

// ---------------------------------------------------------------------------
// 硬件：Fwd_ ESP32C3 墨水屏开发板 + GDEQ042Z21 4.2" 三色屏
// ---------------------------------------------------------------------------
#define EPD_CS 7
#define EPD_DC 1
#define EPD_RST 2
#define EPD_BUSY 10
#define EPD_SCK 4
#define EPD_MOSI 6
#define EPD_RESET_MS 10

#define BAT_ADC_PIN 0
#define BAT_ADC_CTRL_PIN 8

using PanelDriver = GxEPD2_420c_Z21;
GxEPD2_3C<PanelDriver, PanelDriver::HEIGHT> display(
    PanelDriver(EPD_CS, EPD_DC, EPD_RST, EPD_BUSY));

static const uint32_t WIFI_TIMEOUT_MS = 15000;
static const uint32_t HTTP_TIMEOUT_MS = 15000;
static const uint32_t OTA_TIMEOUT_MS = 30000;

RTC_DATA_ATTR char g_lastState[16] = "";
RTC_DATA_ATTR uint32_t g_pollSeconds = (uint32_t)POLL_MINUTES * 60UL;
RTC_DATA_ATTR uint8_t g_failCount = 0;
RTC_DATA_ATTR bool g_hasImage = false;
RTC_DATA_ATTR bool g_lastLowBattery = false;
RTC_DATA_ATTR bool g_lowBatteryProtect = false;
RTC_DATA_ATTR uint32_t g_lastBatteryMv = 0;
RTC_DATA_ATTR uint8_t g_lastBatteryPct = 0;
RTC_DATA_ATTR uint32_t g_batteryElapsedSeconds = 0;
RTC_DATA_ATTR uint8_t g_wifiChannel = 0;
RTC_DATA_ATTR uint8_t g_wifiBssid[6] = {0, 0, 0, 0, 0, 0};

// 固件升级后如果 RTC 布局变化，递增这个版本号，让设备丢弃旧 RTC 状态。
#define RTC_STATE_VERSION 1UL
RTC_DATA_ATTR uint32_t g_rtcStateVersion = 0;

static void logPrintf(const char *format, ...);

static void resetRtcStateIfNeeded() {
    if (g_rtcStateVersion == RTC_STATE_VERSION) return;
    logPrintf("[rtc] reset state version %lu -> %lu\n",
              (unsigned long)g_rtcStateVersion, (unsigned long)RTC_STATE_VERSION);
    g_lastState[0] = '\0';
    g_pollSeconds = (uint32_t)POLL_MINUTES * 60UL;
    g_failCount = 0;
    g_hasImage = false;
    g_lastLowBattery = false;
    g_lowBatteryProtect = false;
    g_lastBatteryMv = 0;
    g_lastBatteryPct = 0;
    g_batteryElapsedSeconds = 0;
    g_wifiChannel = 0;
    memset(g_wifiBssid, 0, sizeof(g_wifiBssid));
    g_rtcStateVersion = RTC_STATE_VERSION;
}

static uint8_t g_frame[30000];

struct Manifest {
    bool ok = false;
    uint32_t pollSeconds = (uint32_t)POLL_MINUTES * 60UL;
    char state[16] = "idle";
    uint32_t firmwareVersion = 0;
    uint32_t firmwareSize = 0;
    String firmwareUrl;
};

static void logPrintf(const char *format, ...) {
#if DEBUG_SERIAL
    va_list args;
    va_start(args, format);
    char buffer[256];
    vsnprintf(buffer, sizeof(buffer), format, args);
    va_end(args);
    Serial.print(buffer);
    Serial.flush();
#endif
}

static uint32_t readBatteryMv() {
    logPrintf("[bat] enable divider (GPIO%d LOW)\n", BAT_ADC_CTRL_PIN);
    pinMode(BAT_ADC_CTRL_PIN, OUTPUT);
    digitalWrite(BAT_ADC_CTRL_PIN, LOW);
    delay(10);
    uint32_t sum = 0;
    for (int i = 0; i < 8; i++) {
        uint32_t sample = analogReadMilliVolts(BAT_ADC_PIN);
        sum += sample;
        logPrintf("[bat] sample[%d]=%lumV\n", i, (unsigned long)sample);
        delay(2);
    }
    pinMode(BAT_ADC_CTRL_PIN, INPUT);
    uint32_t average = sum / 8;
    uint32_t battery = average * 2;
    logPrintf("[bat] average=%lumV battery=%lumV (x2 divider)\n",
              (unsigned long)average, (unsigned long)battery);
    return battery;
}

static uint8_t batteryPercent(uint32_t mv) {
    static const uint16_t volts[] = {4200, 4100, 4000, 3900, 3800, 3750, 3700, 3650, 3600, 3500, 3400, 3300};
    static const uint8_t percent[] = {100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 0};
    if (mv >= volts[0]) return 100;
    if (mv <= volts[11]) return 0;
    for (int i = 0; i < 11; i++) {
        if (mv >= volts[i + 1]) {
            uint32_t span = volts[i] - volts[i + 1];
            uint32_t offset = mv - volts[i + 1];
            uint32_t value = percent[i + 1] + (offset * (percent[i] - percent[i + 1])) / span;
            return (uint8_t)constrain(value, 0, 100);
        }
    }
    return 0;
}

static bool connectWiFi() {
    WiFi.mode(WIFI_STA);
    WiFi.persistent(false);
    WiFi.setAutoReconnect(false);
    WiFi.setSleep(true);
    WiFi.setTxPower(WIFI_POWER_8_5dBm);
#ifdef USE_STATIC_IP
    WiFi.config(STATIC_IP, STATIC_GW, STATIC_MASK, STATIC_DNS1, STATIC_DNS2);
#endif

    logPrintf("[wifi] begin ssid=%s timeout=%lums\n", WIFI_SSID, (unsigned long)WIFI_TIMEOUT_MS);
    bool attemptedFast = false;
    if (g_wifiChannel != 0) {
        attemptedFast = true;
        logPrintf("[wifi] fast connect channel=%u\n", g_wifiChannel);
        WiFi.begin(WIFI_SSID, WIFI_PASS, g_wifiChannel, g_wifiBssid, true);
    } else {
        WiFi.begin(WIFI_SSID, WIFI_PASS);
    }

    uint32_t start = millis();
    uint32_t lastLog = start;
    while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_TIMEOUT_MS) {
        delay(100);
        if (millis() - lastLog >= 1000) {
            logPrintf("[wifi] waiting status=%d\n", (int)WiFi.status());
            lastLog = millis();
        }
    }
    if (WiFi.status() != WL_CONNECTED && attemptedFast) {
        logPrintf("[wifi] fast connect failed, full scan\n");
        WiFi.disconnect(true);
        delay(100);
        WiFi.begin(WIFI_SSID, WIFI_PASS);
        start = millis();
        lastLog = start;
        while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_TIMEOUT_MS) {
            delay(100);
            if (millis() - lastLog >= 1000) {
                logPrintf("[wifi] scanning status=%d\n", (int)WiFi.status());
                lastLog = millis();
            }
        }
    }

    if (WiFi.status() != WL_CONNECTED) {
        logPrintf("[wifi] connect failed status=%d\n", (int)WiFi.status());
        return false;
    }

    g_wifiChannel = WiFi.channel();
    const uint8_t *bssid = WiFi.BSSID();
    if (bssid) memcpy(g_wifiBssid, bssid, 6);
    logPrintf("[wifi] connected ip=%s rssi=%d channel=%u\n",
              WiFi.localIP().toString().c_str(), WiFi.RSSI(), g_wifiChannel);
    return true;
}

static String buildTokenQuery() {
    return String("?token=") + DOOR_SIGN_TOKEN;
}

static bool fetchManifest(const char *wake, uint32_t batteryMv, uint8_t batteryPct, Manifest &out) {
    String url = String(SERVER_BASE) + "/api/door-sign/manifest" + buildTokenQuery() +
                 "&battery=" + String(batteryMv) +
                 "&batteryPct=" + String(batteryPct) +
                 "&rssi=" + String(WiFi.RSSI()) +
                 "&version=" + String(FIRMWARE_VERSION) +
                 "&wake=" + wake;

    logPrintf("[http] manifest request wake=%s battery=%lumV pct=%u%% rssi=%d\n",
              wake, (unsigned long)batteryMv, batteryPct, WiFi.RSSI());

    WiFiClient client;
    HTTPClient http;
    http.setTimeout(HTTP_TIMEOUT_MS);
    http.setConnectTimeout(5000);
    if (!http.begin(client, url)) {
        logPrintf("[http] manifest begin failed\n");
        return false;
    }
    int code = http.GET();
    logPrintf("[http] manifest code=%d\n", code);
    if (code != HTTP_CODE_OK) {
        logPrintf("[http] manifest failed code=%d\n", code);
        http.end();
        return false;
    }
    String payload = http.getString();
    http.end();

    JsonDocument doc;
    DeserializationError error = deserializeJson(doc, payload);
    if (error) {
        logPrintf("[http] manifest json error: %s\n", error.c_str());
        return false;
    }
    if (!doc["ok"].as<bool>()) {
        logPrintf("[http] manifest ok=false\n");
        return false;
    }

    out.ok = true;
    out.pollSeconds = doc["pollSeconds"] | ((uint32_t)POLL_MINUTES * 60UL);
    const char *state = doc["state"] | "idle";
    strncpy(out.state, state, sizeof(out.state) - 1);
    out.state[sizeof(out.state) - 1] = '\0';
    out.firmwareVersion = doc["firmware"]["version"] | 0;
    out.firmwareSize = doc["firmware"]["size"] | 0;
    const char *firmwareUrl = doc["firmware"]["url"] | "";
    out.firmwareUrl = firmwareUrl ? firmwareUrl : "";
    logPrintf("[http] manifest state=%s poll=%lu fw=%lu size=%lu\n",
              out.state,
              (unsigned long)out.pollSeconds,
              (unsigned long)out.firmwareVersion,
              (unsigned long)out.firmwareSize);
    return true;
}

static bool performOta(const Manifest &manifest, uint8_t batteryPct) {
    logPrintf("[ota] check current=%lu server=%lu battery=%u%%\n",
              (unsigned long)FIRMWARE_VERSION,
              (unsigned long)manifest.firmwareVersion,
              batteryPct);
    if (manifest.firmwareVersion <= FIRMWARE_VERSION) {
        logPrintf("[ota] no update\n");
        return false;
    }
    if (batteryPct < OTA_MIN_BATTERY_PERCENT) {
        logPrintf("[ota] skipped: battery %u%% < %u%%\n", batteryPct, OTA_MIN_BATTERY_PERCENT);
        return false;
    }
    if (manifest.firmwareUrl.length() == 0) {
        logPrintf("[ota] no firmware url\n");
        return false;
    }

    String url = String(SERVER_BASE) + manifest.firmwareUrl;
    logPrintf("[ota] start v%lu -> v%lu size=%lu\n",
              (unsigned long)FIRMWARE_VERSION,
              (unsigned long)manifest.firmwareVersion,
              (unsigned long)manifest.firmwareSize);

    WiFiClient client;
    HTTPUpdate updater(OTA_TIMEOUT_MS);
    updater.rebootOnUpdate(true);
    t_httpUpdate_return result = updater.update(client, url, String(FIRMWARE_VERSION));
    if (result == HTTP_UPDATE_OK) {
        logPrintf("[ota] success, rebooting\n");
        delay(200);
        ESP.restart();
        return true;
    }
    logPrintf("[ota] failed result=%d error=%s\n", (int)result, updater.getLastErrorString().c_str());
    return false;
}

static void applyLowBatteryBackground() {
    const size_t planeBytes = 15000;
    // 左上角是状态图背景。白底图直接把白色改成红色；
    // 黑底图先反色，让背景变白、文字变黑，再把背景改成红色。
    bool whiteBackground = (g_frame[0] & 0x80) != 0;
    if (!whiteBackground) {
        for (size_t i = 0; i < planeBytes; i++) {
            g_frame[i] = (uint8_t)~g_frame[i];
        }
    }
    for (size_t i = 0; i < planeBytes; i++) {
        // 黑白层为 1 的像素是白色/已有红色；把红层清 0 即变红。
        // 黑白层为 0 的黑色文字和图标保持原样。
        uint8_t white = g_frame[i];
        g_frame[planeBytes + i] &= ~white;
    }
}

static const uint8_t *frameForState(const char *state) {
    for (int i = 0; i < DOOR_FRAME_COUNT; i++) {
        if (strcmp(state, DOOR_FRAMES[i].state) == 0) return DOOR_FRAMES[i].data;
    }
    return FRAME_IDLE;
}

static void drawFrame(const uint8_t *source) {
    bool lowBattery = g_lastBatteryPct < BATTERY_LOW_PERCENT;
    logPrintf("[epd] draw start battery=%u%% low=%d free_heap=%lu\n",
              g_lastBatteryPct, lowBattery ? 1 : 0, (unsigned long)ESP.getFreeHeap());
    memcpy(g_frame, source, sizeof(g_frame));
    if (lowBattery && LOW_BATTERY_RED_BACKGROUND) {
        logPrintf("[epd] low battery: background -> red\n");
        applyLowBatteryBackground();
    }
    g_lastLowBattery = lowBattery;
    g_hasImage = true;

    logPrintf("[epd] refresh start battery=%u%% low=%d\n", g_lastBatteryPct, lowBattery ? 1 : 0);
    uint32_t started = millis();
#if DEBUG_SERIAL
    display.init(115200, true, EPD_RESET_MS, false);
#else
    display.init(0, true, EPD_RESET_MS, false);
#endif
    display.setRotation(0);
    display.drawImage(g_frame, g_frame + 15000, 0, 0, 400, 300, false, false, false);
    display.hibernate();
    logPrintf("[epd] refresh done in %.1fs free_heap=%lu\n",
              (millis() - started) / 1000.0, (unsigned long)ESP.getFreeHeap());
}

static uint32_t failureSleepSeconds() {
    uint32_t backoff = 120UL << (g_failCount > 4 ? 4 : g_failCount);
    uint32_t limit = g_pollSeconds > 60 ? g_pollSeconds : 60;
    return backoff < limit ? backoff : limit;
}

static void sleepNow(uint32_t seconds) {
    pinMode(BUTTON_PIN, INPUT_PULLUP);
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    g_batteryElapsedSeconds += seconds;
    logPrintf("[sleep] enter seconds=%lu battery=%lumV %u%% low=%d state=%s heap=%lu\n",
              (unsigned long)seconds,
              (unsigned long)g_lastBatteryMv,
              g_lastBatteryPct,
              g_lastBatteryPct < BATTERY_LOW_PERCENT ? 1 : 0,
              g_lastState,
              (unsigned long)ESP.getFreeHeap());
    if (g_lowBatteryProtect) {
        logPrintf("[sleep] low battery protection: battery sample on next wake\n");
    } else {
        logPrintf("[sleep] %lu seconds (battery sample in %lu s)\n",
                  (unsigned long)seconds,
                  (unsigned long)(g_batteryElapsedSeconds >= BATTERY_SAMPLE_INTERVAL_SECONDS
                                     ? 0
                                     : BATTERY_SAMPLE_INTERVAL_SECONDS - g_batteryElapsedSeconds));
    }
#if DEBUG_STAY_AWAKE
    logPrintf("[sleep] DEBUG_STAY_AWAKE, staying awake\n");
    while (true) delay(1000);
#endif
    esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);
    esp_err_t gpioWake = esp_deep_sleep_enable_gpio_wakeup(1ULL << BUTTON_PIN, ESP_GPIO_WAKEUP_GPIO_LOW);
    if (gpioWake != ESP_OK) {
        logPrintf("[sleep] gpio wake enable failed: %d\n", (int)gpioWake);
    }
#if DEBUG_SERIAL
    Serial.flush();
#endif
    esp_deep_sleep_start();
}

void setup() {
#if DEBUG_SERIAL
    Serial.begin(115200);
    delay(300);
    logPrintf("\n\n[door] ===== boot =====\n");
    logPrintf("[boot] version=%d reset_reason=%d\n", FIRMWARE_VERSION, (int)esp_reset_reason());
    logPrintf("[boot] free_heap=%lu\n", (unsigned long)ESP.getFreeHeap());
#endif

    esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
    bool buttonWake = (cause == ESP_SLEEP_WAKEUP_GPIO);
    bool powerWake = (cause == ESP_SLEEP_WAKEUP_UNDEFINED);
    resetRtcStateIfNeeded();
    logPrintf("[door] boot version=%d wake=%s cause=%d button=%d power=%d\n",
              FIRMWARE_VERSION,
              buttonWake ? "button" : (cause == ESP_SLEEP_WAKEUP_TIMER ? "timer" : "power"),
              (int)cause, buttonWake ? 1 : 0, powerWake ? 1 : 0);

    bool readBatteryNow = (g_lastBatteryMv == 0) ||
                          (g_batteryElapsedSeconds >= BATTERY_SAMPLE_INTERVAL_SECONDS) ||
                          buttonWake || powerWake || g_lowBatteryProtect;
    logPrintf("[bat] decision read=%d cached=%lumV pct=%u%% elapsed=%lu interval=%lu\n",
              readBatteryNow ? 1 : 0,
              (unsigned long)g_lastBatteryMv,
              g_lastBatteryPct,
              (unsigned long)g_batteryElapsedSeconds,
              (unsigned long)BATTERY_SAMPLE_INTERVAL_SECONDS);
    uint32_t batteryMv = g_lastBatteryMv;
    if (readBatteryNow) {
        batteryMv = readBatteryMv();
        g_lastBatteryMv = batteryMv;
        g_lastBatteryPct = batteryPercent(batteryMv);
        g_batteryElapsedSeconds = 0;
        logPrintf("[door] battery sampled %lumV %u%%\n", (unsigned long)batteryMv, g_lastBatteryPct);
    } else {
        logPrintf("[door] battery cached %lumV %u%% (sample in %lu s)\n",
                  (unsigned long)batteryMv,
                  g_lastBatteryPct,
                  (unsigned long)(86400UL - g_batteryElapsedSeconds));
    }

    if (batteryMv < BATTERY_PROTECT_MV) {
        g_lowBatteryProtect = true;
        logPrintf("[protect] battery %lumV %u%% < %lumV, skip wifi/display, sleep %lu s\n",
                  (unsigned long)batteryMv,
                  g_lastBatteryPct,
                  (unsigned long)BATTERY_PROTECT_MV,
                  (unsigned long)BATTERY_PROTECT_SLEEP_SECONDS);
        sleepNow(BATTERY_PROTECT_SLEEP_SECONDS);
        return;
    }
    if (g_lowBatteryProtect) {
        g_lowBatteryProtect = false;
        logPrintf("[protect] battery recovered %lumV %u%%, continue\n",
                  (unsigned long)batteryMv, g_lastBatteryPct);
    }

    if (!connectWiFi()) {
        logPrintf("[door] wifi failed, fail_count=%u\n", g_failCount);
        g_failCount++;
        if (!g_hasImage) drawFrame(FRAME_IDLE);
        sleepNow(failureSleepSeconds());
        return;
    }
    logPrintf("[door] wifi ok\n");

    Manifest manifest;
    if (!fetchManifest(buttonWake ? "button" : "timer", batteryMv, g_lastBatteryPct, manifest)) {
        logPrintf("[door] manifest failed, fail_count=%u\n", g_failCount);
        g_failCount++;
        if (!g_hasImage) drawFrame(FRAME_IDLE);
        sleepNow(failureSleepSeconds());
        return;
    }
    logPrintf("[door] manifest ok state=%s\n", manifest.state);

    uint32_t poll = manifest.pollSeconds;
    if (poll < 60) poll = 60;
    if (poll > 86400UL) poll = 86400UL;
    g_pollSeconds = poll;
    logPrintf("[door] poll=%lu s\n", (unsigned long)g_pollSeconds);

    performOta(manifest, g_lastBatteryPct);

    bool lowBattery = g_lastBatteryPct < BATTERY_LOW_PERCENT;
    bool needDraw = buttonWake || !g_hasImage ||
                    strcmp(manifest.state, g_lastState) != 0 ||
                    lowBattery != g_lastLowBattery;
    logPrintf("[door] needDraw=%d hasImage=%d lastState=%s state=%s low=%d lastLow=%d\n",
              needDraw ? 1 : 0, g_hasImage ? 1 : 0, g_lastState, manifest.state,
              lowBattery ? 1 : 0, g_lastLowBattery ? 1 : 0);
    if (needDraw) {
        drawFrame(frameForState(manifest.state));
        strncpy(g_lastState, manifest.state, sizeof(g_lastState) - 1);
        g_lastState[sizeof(g_lastState) - 1] = '\0';
        g_failCount = 0;
        logPrintf("[door] draw done state=%s\n", g_lastState);
    } else {
        g_failCount = 0;
        logPrintf("[door] state unchanged (%s), skip refresh\n", manifest.state);
    }

    if (!g_hasImage) {
        logPrintf("[door] no image yet, draw idle\n");
        drawFrame(FRAME_IDLE);
    }

    uint32_t sleepSeconds = g_failCount ? failureSleepSeconds() : g_pollSeconds;
    logPrintf("[door] going to sleep for %lu s\n", (unsigned long)sleepSeconds);
    sleepNow(sleepSeconds);
}

void loop() {
    // setup() 结束前会 deep sleep，不会到这里。
}
