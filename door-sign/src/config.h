#pragma once

#include <IPAddress.h>

// ============================================================
// 门牌固件配置：改完重新编译烧录
// ============================================================

// Wi-Fi
#define WIFI_SSID "20#702_2.4G"
#define WIFI_PASS "18056331291"

// 推荐固定 IP，方便服务器日志和排查
#define USE_STATIC_IP
#define STATIC_IP   IPAddress(192, 168, 10, 32)
#define STATIC_GW   IPAddress(192, 168, 10, 1)
#define STATIC_MASK IPAddress(255, 255, 255, 0)
#define STATIC_DNS1 IPAddress(223, 5, 5, 5)
#define STATIC_DNS2 IPAddress(119, 29, 29, 29)

// homehub_server 地址（局域网）
#define SERVER_BASE "http://192.168.10.11:8788"

// 必须和 homehub_server config.json 里的 doorSignToken 一致。
// 超级管理员门牌页面会显示这个令牌。
#define DOOR_SIGN_TOKEN "change-this-door-sign-token"

// 当前固件版本：每次上传新固件时 +1，并和服务器上的版本号保持一致。
#define FIRMWARE_VERSION 3

// 服务器不可达时的兜底轮询间隔；正常以服务器返回的 pollSeconds 为准。
#define POLL_MINUTES 10

// 调试串口。量产可以改成 0。
#define DEBUG_SERIAL 1

// 调试时保持不休眠（会一直打印日志），测试完改回 0。
#define DEBUG_STAY_AWAKE 0

// IO5：立即刷新按键（低电平唤醒）
#define BUTTON_PIN 5

// 低于这个电量：状态图白色背景变成红色
#define BATTERY_LOW_PERCENT 15

// 调试用：1=低电时把背景变红；0=暂时跳过红色背景，用于排查刷屏异常
#define LOW_BATTERY_RED_BACKGROUND 1

// 低压保护：低于此电压时不联网、不刷屏，直接深睡等电池充电。
// 3.4V 约对应 5%，避免 3.2V 左右带不动 Wi-Fi + 墨水屏全刷而反复掉压重启。
#define BATTERY_PROTECT_MV 3400

// 低压保护期间的深睡时长（秒），每 30 分钟醒来重新采样一次。
#define BATTERY_PROTECT_SLEEP_SECONDS 1800

// 电量自动采样间隔（秒）。默认 24 小时自动采一次；
// 按 IO5 按键唤醒时会强制立即采样并上报服务器。
#define BATTERY_SAMPLE_INTERVAL_SECONDS 86400

// 低于这个电量：跳过 OTA，避免升级中途掉电
#define OTA_MIN_BATTERY_PERCENT 20
