# sgcc-fetcher

HomeHub 的「网上国网」取数 sidecar。它只做三件事：登录、接收一次短信验证码、把
账户数据规范化后通过 HTTP 返回给 HomeHub。

- 走 **网上国网 App 接口**，不需要浏览器、Playwright 或验证码识别。
- 登录态（约 15 天）和合成设备身份保存在 `SGCC_STATE_DIR`（默认 `/data`）。
- **不保存账号密码**；HomeHub 在每次取数时通过内网请求传入，密码在 HomeHub 的
  SQLite 中加密保存。
- 只建议在 Docker 内网使用，不要直接映射端口到公网。

协议实现来自 [stevenjoezhang/hass-state-grid](https://github.com/stevenjoezhang/hass-state-grid)
（MIT，见 `protocol/LICENSE`）。接口为非公开接口，可能随服务端升级失效。

协议失效时，可从上游 `custom_components/state_grid/` 重新复制
`api.py`、`crypto.py`、`login.py`、`models.py`、`synthetic_device.py`、`const.py`
和 `turing/` 覆盖 `protocol/`，然后重建 sidecar 镜像。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SGCC_FETCHER_TOKEN` | 空 | 共享令牌；设置后所有请求需带 `Authorization: Bearer <token>` |
| `SGCC_STATE_DIR` | Docker `/data`，本地 `./data` | 设备身份与登录 token 的保存目录 |
| `SGCC_FETCHER_HOST` | `0.0.0.0` | 监听地址 |
| `SGCC_FETCHER_PORT` | `8789` | 监听端口 |
| `SGCC_TLS_INSECURE` | `1` | 国网网关使用自签名证书，默认关闭 TLS 校验；设为 `0` 可开启校验 |

## HTTP 接口

除 `GET /health` 外都需要 Bearer 令牌（如果设置了）。

### `POST /fetch`

```json
{ "phone": "13800138000", "password": "网上国网登录密码", "months": 2 }
```

成功返回：

```json
{
  "status": "ok",
  "fetchedAt": "2026-11-12T08:00:00+08:00",
  "months": 2,
  "accounts": [
    {
      "id": "...",
      "name": "用电户号",
      "numberMasked": "********1234",
      "latestDate": "2026-11-10",
      "latestUsage": 5.2,
      "currentMonthUsage": 123.4,
      "currentYearUsage": 1234,
      "currentYearCharge": 567.8,
      "latestMonth": { "month": "2026-10", "usage": 150, "charge": 80 },
      "balance": 100,
      "amountDue": null,
      "accountType": "prepaid",
      "daily": [{ "day": "2026-11-10", "usage": 5.2, "peak": 1.2, "valley": 2.1 }],
      "monthlyBills": []
    }
  ]
}
```

需要新设备短信验证时返回 HTTP 409：

```json
{ "status": "sms_required", "loginId": "...", "phoneSuffix": "8000" }
```

### `POST /verify`

```json
{ "loginId": "...", "code": "123456" }
```

验证成功后返回 `{ "status": "ok", "accounts": [...] }`，随后再次调用 `/fetch` 即可。

### `POST /login`

只验证账号密码并返回户号列表；HomeHub 正常流程不需要调用它。

### `POST /logout`

```json
{ "phone": "13800138000" }
```

清除登录 token，保留设备身份。

## 本地运行

```sh
pip install -r requirements.txt
python server.py
curl http://127.0.0.1:8789/health
```

## Docker

```sh
docker build -t homehub-sgcc-fetcher .
docker run --rm -p 127.0.0.1:8789:8789 \
  -e SGCC_FETCHER_TOKEN=change-me \
  -v "$PWD/data:/data" homehub-sgcc-fetcher
```

`docker-compose.yml` 已把该服务接到 HomeHub 的内网，无需手动映射端口。
