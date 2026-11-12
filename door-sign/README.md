# 4.2 寸三色墨水屏门牌（ESP32-C3）

目标板：`tools/eink-upload/resource/Fwd_ ESP32C3/ESP32C3墨水屏开发板`
屏幕：GDEQ042Z21 / UC8276，400x300 黑白红三色。

功能：

- 四个状态：`work` 工作中、`rest` 休息中、`game` 游戏中、`idle` 空。
- **四张状态图直接写在固件里**，设备不再下载图片；每次 API 只取一个状态。
- 默认每 10 分钟唤醒一次，轮询间隔由服务器页面设置。
- 状态没变就不刷屏，直接继续深睡。
- 电量默认每 24 小时自动采样一次；按 IO5 会立即采样并上报服务器。
- 电量低于 15% 时，状态图的白色背景变红，黑色文字/图标保留。
- 电池低于 3.4V 时进入低压保护：不联网、不刷屏，深睡等充电，避免低电刷新掉压重启。
- IO5 按键立即唤醒并强制刷新。
- 每次唤醒检查服务器固件版本，有新版本先 OTA。
- 服务器页面显示电量、上次在线、RSSI、设备固件版本。

## 目录

```text
door-sign/
├── platformio.ini
├── partitions_ota.csv
├── src/
│   ├── config.h        # Wi-Fi / 服务器 / Token / 版本
│   ├── main.cpp        # 深睡、Wi-Fi、manifest、刷屏、OTA
│   └── frames.h        # 四张 30000 字节状态帧（自动生成）
├── assets/svg/         # 四张状态图源文件（改图用）
├── tools/gen_frames.py # SVG -> src/frames.h
├── wifi/               # Windows bat 状态切换脚本
└── README.md
```

## 1. 服务器准备

门牌依赖 `homehub_server` 的门牌功能：

- `config.json` 要有：

```json
{
  "host": "0.0.0.0",
  "port": 8788,
  "doorSignToken": "change-this-door-sign-token"
}
```

- 服务器需要是包含门牌页面的版本；旧版没有 `/api/door-sign/*`。
- 登录账号必须是**超级管理员**，导航里才会出现「门牌」。
- 门牌页面可以：
  - 切换四张状态；
  - 修改轮询间隔（分钟）；
  - 查看电量/上次在线/RSSI/设备固件版本；
  - 上传 `firmware.bin` 并设置版本号。

设备令牌必须和固件 `src/config.h` 的 `DOOR_SIGN_TOKEN` 一致。

## 2. 固件配置

编辑 `src/config.h`：

| 配置 | 说明 |
|---|---|
| `WIFI_SSID` / `WIFI_PASS` | 家里 Wi-Fi |
| `USE_STATIC_IP` / `STATIC_IP` | 推荐固定 IP |
| `SERVER_BASE` | `http://<homehub_server IP>:8788` |
| `DOOR_SIGN_TOKEN` | 和服务器 `doorSignToken` 一致 |
| `FIRMWARE_VERSION` | 当前固件版本，整数；OTA 前 +1 |
| `POLL_MINUTES` | 服务器不可达时的兜底间隔 |
| `DEBUG_SERIAL` | 调试串口，量产可改 0 |
| `DEBUG_STAY_AWAKE` | 调试时保持不休眠 |
| `BATTERY_LOW_PERCENT` | 低电红色背景阈值，默认 15 |
| `BATTERY_SAMPLE_INTERVAL_SECONDS` | 电量自动采样间隔（秒），默认 86400；按 IO5 会强制采样 |
| `BATTERY_PROTECT_MV` | 低压保护阈值（mV），默认 3400；低于此值不联网/不刷屏 |
| `BATTERY_PROTECT_SLEEP_SECONDS` | 低压保护深睡时长（秒），默认 1800 |
| `LOW_BATTERY_RED_BACKGROUND` | 调试开关：1=低电背景变红，0=暂时关闭 |
| `OTA_MIN_BATTERY_PERCENT` | 低于此电量跳过 OTA，默认 20 |

## 3. 编译烧录

```powershell
cd D:\MagicDoor\Reasonix\homehub\door-sign
pio run -t upload
```

第一次会写入 OTA 分区表。烧完如果串口没日志：

- 按一下板子的 **RST**（不要按 BOOT）；
- 或：

```powershell
& "$env:USERPROFILE\.platformio\penv\Scripts\python.exe" `
  "C:\Users\pizh\.platformio\packages\tool-esptoolpy\esptool.py" `
  --port COM11 --before no_reset --after watchdog_reset chip_id
```

烧录时不要按住 BOOT/IO9。

## 4. 运行流程

```text
定时/IO5 唤醒
  ├─ 电量：累计睡眠 ≥24h 自动读一次；IO5 或上电唤醒会强制读一次
  ├─ 连 Wi-Fi（静态 IP + 缓存信道/BSSID）
  ├─ GET /api/door-sign/manifest
  │    ├─ 上报 battery/batteryPct/rssi/wake/version
  │    ├─ 返回 state / pollSeconds / 固件版本
  │    └─ 有新固件且电量 ≥20% → OTA → 重启
  ├─ state 变了 / 按键 / 首次 / 低电状态变化
  │    └─ 从固件取本地帧 → 低电时白色背景变红 → 全刷
  └─ 关 Wi-Fi → deep sleep
```

服务器不可达：

- 保留屏幕最后一张图；
- 失败退避 2/4/8/16 分钟，最多到轮询间隔；
- 首次启动没有图时显示本地 `idle` 备用帧。

## 5. 低电红色背景

- 电量按 4.2V~3.3V 锂电曲线换算百分比；
- 低于 15% 时，把 400x300 状态图的白色背景改成红色，黑色文字和图标保留；
- 黑底状态图（如 rest）会先反色再变红，保证背景是红色、文字保持黑色；
- 低电状态变化会触发一次刷屏；
- 默认每 24 小时自动采样一次；按 IO5 会立即采样并上报，充电后可按键确认电量恢复。

### 低压保护

- 电池低于 `BATTERY_PROTECT_MV`（默认 3400mV）时，跳过 Wi-Fi 和屏幕刷新，直接深睡 `BATTERY_PROTECT_SLEEP_SECONDS`（默认 30 分钟）。
- 每次保护唤醒都会强制重新采样电量；电压回升到阈值以上后自动恢复正常工作。
- 这样避免电池 3.2V 左右带不动 Wi-Fi + 墨水屏全刷、反复掉压重启。
- 代价是低压充电期间服务器会显示离线，屏幕保持最后一张图；充满后自动恢复。

## 6. IO5 按键

- 低电平唤醒；
- 唤醒后立即采样一次电量，并随 manifest 请求上报服务器；
- 忽略“状态没变”，强制刷新当前状态；
- 刷新过程中再按不会重复触发。

## 7. OTA

1. 改 `src/config.h` 的 `FIRMWARE_VERSION`（例如 1 → 2）。
2. `pio run` 生成 `.pio\build\esp32c3\firmware.bin`。
3. 服务器「门牌」页面 → 固件 OTA：
   - 版本号填 **2**；
   - 选择 `firmware.bin`；
   - 上传。
4. 门牌下次唤醒看到服务器版本更高，会先 OTA；成功后重启，下一次唤醒刷新状态。

注意：

- 上传的是应用固件 `firmware.bin`，不是 bootloader/合并镜像。
- 服务器检查文件头 `0xE9`。
- 电量 <20% 会跳过 OTA。
- OTA 期间不要断电。

## 8. 修改状态图

四张源图在 `assets/svg/`。改完后重新生成 `src/frames.h`：

```powershell
cd D:\MagicDoor\Reasonix\homehub\door-sign
python tools\gen_frames.py
pio run -t upload
```

生成格式：

- 400x300，1 bit/像素，MSB-first，白=1 黑=0；
- 一帧 30000 字节：前 15000 黑白层，后 15000 红层（1=不上红，0=红）；
- 状态图本身是黑白的；红色只用于低电边框。

## 9. Windows bat

`wifi/` 下：

| 文件 | 作用 |
|---|---|
| `work.bat` / `rest.bat` / `game.bat` / `idle.bat` | 切换状态 |
| `set_state.bat work` | 通用入口 |
| `status.bat` | 查看服务器端门牌状态 |

先改 `wifi/set_state.bat` 和 `status.bat` 里的：

```bat
set "SERVER=http://192.168.10.11:8788"
set "TOKEN=change-this-door-sign-token"
```

状态切换只改服务器；门牌在下一次唤醒时生效（或按 IO5 立即刷新）。

## 10. 功耗

| 轮询 | 估算 | 2400mAh 续航 |
|---|---|---|
| 10 分钟 | 20~40 mAh/天 | 约 2~3 个月 |
| 15 分钟 | 13~27 mAh/天 | 约 2.5~5 个月 |
| 30 分钟 | 7~14 mAh/天 | 约 5~9 个月 |

- 不再下载 30KB 图片，每次唤醒只取一个小 JSON；
- 电量默认 24 小时自动采样一次；按 IO5 会额外采样并上报；
- 状态不变不刷屏；
- 4.2 寸三色全刷约 15~25 秒；
- 深睡底电流仍需实测（LDO/TP4054 静态电流 + 屏幕 hibernate）。

## 11. 常见问题

| 现象 | 处理 |
|---|---|
| manifest 401 | `DOOR_SIGN_TOKEN` 和服务器不一致，或服务器还是旧版 |
| 服务器页面没有「门牌」 | 当前账号不是超级管理员 |
| 状态不变但想立即刷新 | 按 IO5 |
| 电量一直不变 | 自动采样每 24 小时一次；按 IO5 会立即采样并上报 |
| 接电池 + USB 反复重启/没反应 | 电池电压过低，触发低压保护；保持 USB 充电，等电压回到 3.4V 以上 |
| 低电背景不消失 | 下一次采样电量恢复到 15% 以上才会重画 |
| OTA 不触发 | 服务器版本号没有大于 `FIRMWARE_VERSION`，或电量 <20% |
| 刷完没反应 | 接串口 115200 看 `[boot]` 日志；确认不是下载模式；保持 USB 供电 |
| 烧录后进下载模式 | 松开 BOOT，按 RST；不要按住 BOOT 上电 |
| 刷新很慢 | 4.2 寸三色全刷约 15~25 秒，属正常 |

## 12. 串口调试

`DEBUG_SERIAL` 为 1 时，串口会打印完整流程：

```text
[door] ===== boot =====
[boot] version=2 reset_reason=...
[door] boot ... wake=... cause=...
[bat] decision read=...
[bat] sample[0]=...mV
[bat] average=...mV battery=...mV (x2 divider)
[protect] battery ...mV ...% < ...mV, skip wifi/display, sleep ... s
[protect] battery recovered ...mV ..., continue
[wifi] begin ssid=...
[wifi] waiting status=...
[wifi] connected ip=... rssi=...
[http] manifest request wake=... battery=... pct=... rssi=...
[http] manifest code=200
[http] manifest state=... poll=... fw=... size=...
[ota] check current=2 server=... battery=...%
[door] needDraw=... low=...
[epd] draw start ... low=...
[epd] low battery: background -> red
[epd] refresh done in ...s
[sleep] enter seconds=... battery=...
```

查看串口：

```powershell
cd D:\MagicDoor\Reasonix\homehub\door-sign
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" device monitor -b 115200
```

如果完全没有 `[boot]` 输出，先检查串口端口、波特率和是否按了 RST；如果看到重启/复位但日志中断，优先怀疑供电或低电刷新时掉压。
