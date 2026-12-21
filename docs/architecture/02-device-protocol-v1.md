# PhotoPainter 设备—云端协议 v1.1（已批准）

- 状态：**已批准，实施契约 v1.1**（2026-12-22）；不是现有固件的既有接口，也不代表已实现或已上机验证。
- 适用：新 Cloud 模式固件（ESP32-S3 PhotoPainter，800×480 六色）↔ 平台 Device Gateway。
- 约定：除特别说明，JSON 字段用 `snake_case`，时间为 UTC ISO-8601（`2026-12-22T00:00:00Z`）或 Unix 秒；`HTTPS` 只允许 TLS 1.2+ 且校验证书与主机名。公开入口默认 `https://<SERVER_HOST>:11400/`，所有路径都在根下（`/device/v1/...`、`/api/v1/...`、`/healthz`），**使用根路径、无旧版前缀**；`PUBLIC_BASE_URL` 保持可配置，未来迁移域名/子路径不改协议。**示例中的 `//` 行内注释仅用于说明，真实请求/响应必须是合法 JSON，不得包含注释。**
- 对应评审：[架构与实施评审 v1.1](01-review.md)；数据结构见 [数据模型与配额 v1.1](03-data-model-v1.md)。

## v1.1 批准记录（2026-12-22）

**v1.1 Approved（2026-12-22）**。本协议与架构评审、数据模型及 ADR 一起构成实施契约。

- 架构决策记录：[ADR-0001 技术栈与内存](../adr/0001-stack-and-memory.md)（不直接约束协议格式）；协议相关决策见 [ADR-0002 入口/TLS/时间](../adr/0002-network-entry-and-time.md)、[ADR-0003 固件分区与回滚](../adr/0003-firmware-partition-ota-rollback.md)、[ADR-0004 存储/配额/保留期](../adr/0004-storage-quota-retention.md)、[ADR-0005 AI 路线](../adr/0005-ai-route-and-provider-adapters.md)、[ADR-0006 无 Key 回退](../adr/0006-no-key-fallback-honest-states.md)、[ADR-0007 设计系统与无头运维](../adr/0007-design-system-and-headless-ops.md)。
- v1.0 → v1.1 主要变更：
  1. **入口根路径化**：所有端点改为 `https://<SERVER_HOST>:11400/` 根下（`/device/v1/...`、`/api/v1/...`、`/f/{token}`、`/d/{token}`、`/api/v1/public/f/{token}`、`/api/v1/public/d/{token}`），移除旧版路径前缀；Nginx 使用独立 `:11400` server block 反代 `127.0.0.1:8140`，不动现有 443/80。
  2. **时间引导**：只保留双 SNTP（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试）；删除旧 HTTP 时间接口（不再有任何 HTTP 时间端点）；11400 仅 HTTPS；设备本地 AP 门户是唯一 HTTP 例外；SNTP 失败退避重试，不关闭证书校验。
  3. **生命周期**：已绑定设备重新配网只更新 Wi-Fi/`server_base_url` 并保留 `device_token`；`401 DEVICE_REVOKED` 或显式解绑/恢复出厂才清 token；**首次带 `device_token` 的认证 `POST /device/v1/sync` 成功后才激活并关闭 enrollment**，此前 `enroll/status` 可重发/轮换 token。
  4. **按键与默认值**：`KEY` 长按 `start_provisioning`（屏幕安全确认）；`BOOT` 长按 `nothing`，不得配网或进入下载模式；冻结刷新最小 15 分钟（电池默认 360、USB 默认 60）、`sleep_poll_minutes` 默认 30（0/15/30/60/120/240/360）、离线缓存默认 8/最大 20、语音 ≤60 s、图片 ≤25 MiB、音频 ≤10 MiB、自动压缩默认 OFF（4096 px/Q90）、`widgets.battery.mode` 默认 `low_only`、`dnd.allow_critical` 默认 false。
  5. **提醒与语义**：在线（USB/WSS）到点即尽快送达；睡眠在下一次唤醒/轮询执行；可选主动唤醒（默认关）把最早到期提醒纳入 `next_sync_at`（`next_sync_reason="reminder"`），UI 必须如实。
  6. **固件/OTA 与 AI 边界**：Cloud 模式使用双 OTA 槽 `0x5F0000` + 4 MiB assets，首次切换前完整备份并 USB 重刷；修复回滚自检；ES256 OTA；`firmware_rollout_devices` 是唯一 rollout 目标/状态明细表；停用官方第三方 OTA、原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`，移除 SD Ark 密钥；电池常态安装、AXP2101 读取重试保护。AI 为小智 v0.9.9 单模块 + 外部 API（无本地 FunASR、全局单人设）；默认天气 Keyless Open-Meteo，付费 provider 加密配置、mock/contract tests，无 Key 基线可运行。

---

## 1. 角色、鉴权与版本

| 角色/凭据 | 谁持有 | 用途 / 说明 |
|---|---|---|
| `enrollment_token` | 未绑定/待激活设备；短时（建议 30 分钟，最长至首次认证 sync 成功） | `POST /device/v1/enroll/status` 轮询绑定结果；**首次认证 sync 成功前保持有效**，期间可重发/轮换 `device_token`；关闭后立即失效 |
| 6 位 `pairing_code` | 设备屏幕/用户输入 | 仅短时人工配对；服务端按 pepper HMAC 查询，绝不存明文 |
| `claim_token` | 配对二维码 URL 中 | 与 6 位码等价的高熵一次性认领凭据；扫码用，不在日志/前端分析中泄漏 |
| `device_token` | 已认领/已绑定设备的 NVS；服务端只存 SHA-256 | 所有 `/device/v1/*` 业务接口 `Authorization: Bearer <token>`；首次 sync 前仅用于完成激活；**重新配网保留**；仅 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂失效 |
| 用户会话 cookie | 浏览器 | Web 登录；`HttpOnly; Secure; SameSite=Lax`，写请求需 `X-CSRF-Token` |
| `api_token` | 用户创建的外部脚本/Webhook | `Authorization: Bearer pp_live_…`；按 scope 限制，库中只存哈希 |

- 设备消息带 `protocol: 1`、`firmware.version`；用户/管理员接口不依赖设备协议。
- 配置带 `schema_version`；设备在 sync 时上报可理解的最高 `schema_version` 与能力（E6R1、Ogg/Opus、WSS 等）。服务端不向老固件发送未声明支持的字段/动作。
- 旧固件（无 Cloud 模式）不能调用此协议。首次 Cloud 固件由 USB 刷写。
- 所有云端端点均在根路径下（`/device/v1/...`、`/api/v1/...`、`/api/v1/public/...`、`/healthz`），无旧版路径前缀；设备本地 AP 门户是唯一 HTTP 例外。

---

## 2. 配网、时间引导与绑定

### 2.1 设备热点 / Captive Portal（设备本地，不经云端）

1. 未配网、或用户/owner 主动要求重新配网时，进入 Cloud 模式的配网状态：2.4 GHz AP `PhotoPainter-XXXX`（后 4 位来自设备随机标识；WPA2，随机口令显示在设备屏幕与二维码里，每次进入配网重新生成）。旧 Network 模式的固定 AP 口令与无鉴权 `/dataUP` 不属于 Cloud 模式。进入配网可由网页请求或 **KEY 长按 `start_provisioning`（需屏幕安全确认）**触发；**BOOT 长按不得触发配网或进入下载模式**。
2. 设备运行本地 DNS 通配劫持 + HTTP 门户，并显示 `http://192.168.4.1` 作为备用入口；手机连热点后应自动弹出（不同系统行为需实测）。
3. 门户表单：
   - `ssid`（仅扫描到的 2.4 GHz 网络，支持手动输入隐藏 SSID）、`password`（Wi-Fi 凭据）、可选 `remember`；
   - 高级折叠：`server_base_url`（默认 `https://<SERVER_HOST>:11400`，根路径、仅 `https://`；也允许局域网地址/自定义端口，**不带旧版路径前缀**）、时区（可由浏览器时区预填，默认 `Asia/Shanghai`）、HTTP 代理（可不做）；
   - 提交后设备连接 Wi-Fi，并按 §2.2 完成双 SNTP 校时，再校验 HTTPS 健康检查/可达性；成功才显示“已连接”；失败停留门户并显示可读错误（Wi-Fi 凭据错误、找不到网络、SNTP 失败、TLS 失败、服务器不可达），可重试/改填。
4. 配网成功立即关闭 AP 门户。尚未绑定的设备显示绑定页；**已绑定设备保留 NVS 中的 `device_token`，直接以原 token 进入 sync，不重新 enrollment**。若用户取消/5 分钟无操作，超时关闭 AP 回到可再次进入配网的状态。
5. `server_base_url` 持久化在 NVS（仅 HTTPS 基址，不保存任何平台账号/口令）；Wi-Fi 凭据使用 NVS 加密存储（如当前框架可用）；设备端不得把 Wi-Fi 凭据回传云端或写日志。
6. **重新配网与解绑分离**：已绑定设备重新配网只更新 Wi-Fi 与 `server_base_url`，保留 `device_token`；不得因为重新配网而清 token 或重新绑定。只有收到 `401 DEVICE_REVOKED`，或用户显式解绑/恢复出厂，才清除 token 并重新走 enrollment（见 §2.3 D）。

门户接口仅设备本地使用（具体实现自定，不在云端协议中）；安全要求：所有表单 POST 带会话/CSRF 或一次性表单 nonce，限制并发，禁止把用户输入直接拼入 HTML，HTTP 仅局域网临时开启。

### 2.2 时间引导（必须先于 TLS）

设备没有 RTC 时，上电时钟不可信。**11400 只提供 HTTPS；云端时间引导只有双 SNTP，不存在 HTTP 时间接口**。现有主机的 `:80` 配置属于同机其他站点，保持不动，不为时间引导修改。

1. Wi-Fi 连上后，先做 **双 SNTP**：`ntp.aliyun.com` 与 `ntp.tencent.com`（UDP 123），**每次 3 秒超时，最多 2 次尝试**（可依次尝试两个主机）。以可信响应校准 UTC；两个响应差异异常时保留可信结果并重试，具体一致性策略在实机验证中细化。
2. **SNTP 失败时退避重试**（如 5 s / 15 s / 60 s 加抖动，上限可配），不发起依赖可信时钟的业务请求；仍失败则停留在配网/等待网络，屏幕给出可读错误（`SNTP_FAILED`）。**绝不为绕过时间问题关闭 TLS 证书/主机名校验，不降级到 HTTP enroll/sync，也没有 HTTP 时间接口兜底。**设备本地 AP 门户是唯一 HTTP 例外，与云端时间引导无关。
3. **首次 TLS 必须有可信时钟**。SNTP 成功后发起 TLS 与 enroll，并始终校验证书与主机名。每次 sync 响应都带 `server_time`；设备在漂移超过阈值（如 5 秒）或日切时校正，并保留 `last_sync_at` 以便离线时推算时间。
4. 断电后没有 RTC 的时间会丢失；深睡期间系统时间通常延续，但仍需实测。若未来要求断电后准点闹铃，需要硬件 RTC/纽扣电池或另行设计。

### 2.3 注册、展示配对码与认领

**A. 设备创建 enrollment**（未绑定，或解绑/撤销/恢复出厂后无 `device_token` 的设备；不需要 token）：

```http
POST /device/v1/enroll
Content-Type: application/json

{
  "protocol": 1,
  "request_id": "uuid",
  "device_uid": "opaque-stable-device-id",       // 建议：芯片 eFuse MAC 派生＋可重置的安装 ID；不直接当密钥
  "model": "PhotoPainter",
  "hardware_rev": "v2",
  "firmware": {"version": "2.6.0-cloud.1", "build": "20261222.1"},
  "capabilities": {"e6r1": true, "ogg_opus": true, "wss_hint": true, "ota": true},
  "factory_clock_valid": false
}
```

成功 `201`：

```json
{
  "protocol": 1,
  "enrollment_id": "enr_…",
  "enrollment_token": "opaque-256bit-secret",
  "pairing": {
    "code": "482913",
    "claim_url": "https://<SERVER_HOST>:11400/pair?t=…高熵一次性token…",
    "expires_at": "2026-12-22T00:40:00Z"
  },
  "poll_after_ms": 3000
}
```

- 设备立即在屏幕显示 6 位码 + 二维码（内含 `claim_url`，QR 内容不直接包含 `device_uid` 或 token）；同时以 `enrollment_token` 轮询。
- 同一 `device_uid` 只允许一个未关闭 enrollment（`pending` 或 `claimed`）；重复调用返回同一 enrollment 或轮换码（旧码失效）。按 IP/设备 UID 限流，未绑定设备创建频率也受限。
- `pairing.expires_at` 建议默认 10 分钟；二维码/6 位码属于临时凭据，设备端仅内存保留，不写日志。

**B. 设备轮询**：

```http
POST /device/v1/enroll/status
Authorization: Bearer <enrollment_token>
{"protocol": 1, "request_id": "uuid"}
```

- `200 {"status":"pending","expires_at":"…","poll_after_ms":3000}`；
- `200 {"status":"claimed","device_id":"…","device_token":"opaque-256bit-secret","server_time":"…","config":{...},"next_sync_at":"…"}`：用户 accept 后下发/可重发 token。**在首次带该 `device_token` 的认证 `POST /device/v1/sync` 成功前，enrollment 保持 `claimed` 开放**；若认领响应丢失，设备再次轮询 `enroll/status` 可重新签发并轮换 `device_token`（每次轮换旧 token 立即失效）。设备拿到 token 后写 NVS 并立即发起首次 sync。
- **关闭条件**：首次认证成功的 `POST /device/v1/sync`（请求带有效 device_token）成功后，在同一事务中把 `devices.status` 从 `pending` 置为 `active`、`device_enrollments.status` 从 `claimed` 置为 `active`，并立即使 `enrollment_token` 失效；之后该 `enrollment_token` 再调用 `enroll/status` 返回 `409 {"code":"ENROLLMENT_CLOSED"}`。只有该首次 sync 成功后才算绑定完成；此后的 sync 才是普通业务同步。
- `410 {"status":"expired"}`：设备重新创建 enrollment 并刷新屏幕；`410 ENROLL_REVOKED`：未激活的 enrollment 已被撤销，需重新发起 enrollment/配网；`409`（已被其他用户认领 / `ENROLLMENT_CLOSED`）；`429` 带 `retry_after_ms`。
- 设备收到 token 后先写入 NVS 并发起首次 sync；屏幕可显示“已认领，等待首次同步”，成功后显示“已绑定”。**网络失败不得清 token**；设备保留 token 重试首次 sync，必要时继续用 `enrollment_token` 轮询重取 token。

**C. 用户认领（Web API，登录后）**：

- 扫码打开 `/pair?t=<claim_token>` 或手动 `/pair?code=482913`（前端 SPA 路由，根路径）；进入配对页后未登录则先登录/注册（注册模式允许时），再确认设备信息。
- `POST /api/v1/device-claims/resolve` `{ "claim_token": "…" }` 或 `{ "code":"482913" }` → 返回 `{enrollment_id, device_summary, expires_at}`（不泄露 token）。需登录。
- `POST /api/v1/device-claims/{enrollment_id}/accept` `{ "device_name": "客厅相框" }` → 在该用户名下创建 `devices`（v1 无 workspace 概念，`status=pending`），`device_enrollments.status` 从 `pending` 置为 `claimed`；**enrollment 仍开放**，直到首次认证 sync 成功；重复 accept 幂等。
- 6 位码尝试限制：每个登录用户/IP 10 分钟最多 5 次失败；全局/每设备防枚举；错误统一为“配对码无效或已过期”。
- 用户只能认领一次；设备已被认领返回 `409 ENROLL_ALREADY_CLAIMED`。无登录扫码会先被登录/注册流程接住，避免未授权绑定。
- **状态机**：`device_enrollments.status` ∈ `pending | claimed | active | expired | revoked`；`devices.status` ∈ `pending | active | disabled`。认领后设备为 `pending`、enrollment 为 `claimed`（已认领待首次认证 sync）；首次带 `device_token` 的认证 `POST /device/v1/sync` 成功即把设备置 `active`、enrollment 置 `active` 并关闭 enrollment。管理员禁用 → 设备 `disabled`，业务请求返回 `403 DEVICE_DISABLED`；解绑/撤销 → 设备收到 `401 DEVICE_REVOKED`；未激活前被撤销的 enrollment 置 `revoked`（`enroll/status` 返回过期/已撤销语义）。

**D. 重新配网、解绑与凭证撤销**：

- **已绑定设备重新配网**：owner 在网页“设备 → 重新配网”或本地 **KEY 长按 `start_provisioning`（需屏幕安全确认）**触发 AP 门户。配网成功后**只更新 Wi-Fi 凭据与 `server_base_url`，保留 `device_token`**，不创建新 enrollment、不更换 `device_uid`、不重新绑定；设备直接以原 token 进行 sync。若用户取消/超时，保持原网络与 token。**BOOT 长按不得触发配网或进入下载模式。**
- **显式解绑/移除/恢复出厂**：owner 在网页“设备 → 危险操作”中解绑/移除（网页需二次确认），或设备本地明确确认恢复出厂 → 服务端立即撤销 `device_token`、members、待执行队列等（历史/日志按保留期保留）；设备下次 sync 收到 `401 DEVICE_REVOKED` 后清除 NVS token，并在需要时重新进入配网/enrollment。丢失设备可由管理员协助禁用。
- 重新配网需要设备本地确认或 owner 授权，防止仅凭拿到设备就绑定到其他账号（设备物理接触仍是信任边界，§10）。**只有 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂才清除 `device_token`**；普通网络错误、SNTP 失败、服务端 5xx 或非撤销类 401 均不得清 token、不得重新 enrollment。

---

## 3. 主动同步：`POST /device/v1/sync`

所有设备功能的主入口。一次请求大小上限建议 64 KiB；响应建议 ≤ 128 KiB JSON（不含后续直链媒体）。设备通常只在醒来/换图/有指令时调用；睡眠期间服务端无法主动调用它。

### 3.1 请求

Headers：`Authorization: Bearer <device_token>`, `Content-Type: application/json`, `X-Request-Id: <uuid>`（与 body `request_id` 一致）。服务端以 `(device_id, request_id)` 做 10 分钟幂等缓存：完全相同的请求重试返回同一响应（若计划尚未被更新）；状态变化操作本身也必须幂等。

首轮调用语义：设备处于 `pending`（已认领、尚未激活）时，首次带有效 `device_token` 的认证 `POST /device/v1/sync` 成功后即完成绑定/enrollment 关闭；该次请求同样必须走完整 HTTP 鉴权与 TLS 校验。后续业务接口要求设备已 `active`（管理员禁用返回 `403 DEVICE_DISABLED`；被撤销/解绑返回 `401 DEVICE_REVOKED`）。

```json
{
  "protocol": 1,
  "request_id": "01JQ8Z6H7K52ABCDEF12345678",
  "firmware": {
    "version": "2.6.0-cloud.1", "build": "20261222.1",
    "partition": "ota_0", "boot_id": "random-per-boot"
  },
  "power": {
    "source": "battery", "battery_percent": 78,
    "battery_mv": 3980, "charging": false
  },
  "environment": {"temperature_c": 24.5, "humidity_rh": 53.0},
  "network": {"wifi_rssi": -57, "ip": "192.168.1.42"},
  "state": {
    "config_applied_version": 12,
    "current_plan_id": "pln_…", "current_frame_id": "frm_…",
    "current_asset_id": "…", "last_refresh_at": "2026-12-22T00:02:11Z",
    "display": "idle"
  },
  "acks": [
    {"kind":"config","version":12,"status":"applied","error_code":null},
    {"kind":"plan","plan_id":"pln_…","frame_id":"frm_…","status":"applied",
     "started_at":"…","completed_at":"…","refresh_ms":14200,"error_code":null},
    {"kind":"audio","delivery_id":"ad_…","status":"played","error_code":null},
    {"kind":"ota","release_id":"rel_…","state":"trial_ok","version":"2.6.0-cloud.1","progress":100,"error_code":null}
  ],
  "telemetry": [
    {"recorded_at":"2026-12-22T00:00:00Z","battery_percent":78,"battery_mv":3980,
     "charging":false,"temperature_c":24.5,"humidity_rh":53.0,"wifi_rssi":-57}
  ],
  "capabilities": {
    "e6r1": true, "ogg_opus": true, "wss_hint": true, "ota": true,
    "max_frame_bytes": 192032, "ota_slot_bytes": 6225920
  }
}
```

- `acks` 是“上次 sync 之后完成/失败的事项”，服务端做幂等处理；也可用专用 `/ack` 更快回报（§4）。重复 ack 不重复扣/改状态。
- `telemetry` 可只带一条“唤醒时快照”；长醒时最多每 60 秒存一条并用 `/telemetry` 批量上送。没有可信时钟的启动：把 `recorded_at` 留空，服务端用收到时间并标 `clock_estimated=true`。
- `state.current_asset_id` 是锁屏/收藏等语音操作的重要输入，必须尽量准确。
- **电源字段**：电池为默认安装形态；`power.source` ∈ `battery|usb`（设备按 AXP2101/充电状态判定），固件必须同时实现 battery 与 USB/充电策略。AXP2101 读取需有超时/重试保护；读取失败时 `battery_percent`/`battery_mv`/`charging` 可省略或 `null` 并附 `error_code`，不能伪造有效读数，也不能因此阻塞 sync 或刷屏。

### 3.2 响应骨架

```json
{
  "protocol": 1,
  "request_id": "01JQ8Z6H7K52ABCDEF12345678",
  "server_time": "2026-12-22T00:05:00Z",
  "next_sync_at": "2026-12-22T00:35:00Z",
  "next_sync_reason": "poll_check",
  "config": {"version": 13, "schema_version": 1, "settings": {}},
  "display": {
    "plan_id": "pln_…", "action": "show", "reason": "airdrop_next",
    "locked": false,
    "frame": {
      "frame_id": "frm_…", "asset_id": "ast_…", "format": "E6R1",
      "width": 800, "height": 480, "bpp": 4,
      "byte_size": 192032, "sha256": "…64 hex…",
      "url": "https://…短时签名…", "expires_at": "2026-12-22T00:15:00Z",
      "template": "museum_v1", "is_dynamic": false,
      "caption": "海边的那个下午", "caption_style": "story"
    },
    "render_job": null,
    "poll_after_ms": null
  },
  "audio_clips": [],
  "commands": [],
  "prefetch": {"cache_count": 8, "frames": []},
  "ota": null,
  "notices": []
}
```

字段语义：

- `config`：**仅当版本大于设备上报版本时返回完整当前配置**（不建议打补丁；整份配置 ≤ 16 KiB 目标）。设备应用成功后 ack `{kind:"config",version,status:"applied"}`；失败 ack `failed` + `error_code`，并继续使用 last-known-good。设备未知 schema 字段应忽略但不得误改。
- `next_sync_at`：平台计算的下一次必须醒来时间（见 §3.5）；设备另可按本地时间/按键提前唤醒。`next_sync_reason` ∈ `scheduled_refresh | poll_check | takeover | reminder | ota | action_pending | manual_only`。
- `display`：`action` ∈ `show | keep | render`。
  - `show` + `frame`：可下载并送屏。若 `frame.frame_id` 与设备当前的相同且已成功应用，设备可仅 ack 并保持休眠，不必重复刷屏（省电/省寿命）；是否重复由服务端以新 `plan_id` 表达。
  - `render` + `render_job`：服务端正在合成（例如需要 SHTC3/天气组合），设备按 `poll_after_ms` 轮询 §3.3；超时/失败保留当前画面并 ack `failed`。
  - `keep`：不换屏。仍可能有音频/命令/OTA；`reason` 给出原因（`dnd`、`no_content`、`locked_same`、`waiting` 等）。
  - `reason` 是解释码，用于 UI/日志，不决定客户端自行选图；选图/选模板永远以帧为准。
  - `locked`：当前是否处于锁定状态，仅用于状态核对。锁定规则在服务端执行。
- `display` 若与当前内容相同但需要有声音/故事，仍按 `frame` 下发，并可能在 `audio_clips` 里带 `play_when:"after_display"` 的条目。
- `audio_clips`、`commands` 见 §3.4、§5、§6。
- `prefetch.frames` 是离线缓存补充清单；`cache_count` 为当前配置允许的缓存数（**默认 8、范围 1–20、上限 20**；可能大于本次返回，设备已缓存的无需重下）。每个元素同 frame 描述符（不含 `caption_style` 也可）；设备完整校验后写入 `/sdcard/…/cache/`，更新 manifest。
- `ota` 见 §7；无则 `null`。
- `notices`：面向用户的小提示（如“已超过存储配额，无法缓存新图”），设备可忽略或显示为一次性状态，不进入正式 UI 业务逻辑。
- 错误响应格式见 §9。所有成功响应 200；不做 HTTP 3xx 重定向到别的域名，避免设备鉴权头泄漏。

### 3.3 待渲染任务

当 `display.action="render"`：

```json
{"display":{"plan_id":"pln_…","action":"render","reason":"scheduled_refresh",
 "render_job":{"job_id":"rnd_…","poll_after_ms":600,"expires_at":"2026-12-22T00:07:00Z"}}}
```

```http
GET /device/v1/render-jobs/{job_id}
Authorization: Bearer <device_token>
```

- `200 {"status":"ready","frame":{…同上…}}`：帧已缓存，可下载；之后 ack 同 `show`。
- `202 {"status":"pending","poll_after_ms":600}`：继续按间隔轮询，建议最多 3–5 次/总 5–10 秒；超时保留当前画面，ack `failed`、`error_code:"RENDER_TIMEOUT"`，下次 sync 重试。
- `200 {"status":"failed","error_code":"RENDER_FAILED"}`：保留当前画面并 ack failed；同一任务不无限重试，服务端换降级模板/占位或下个计划。
- `410` 已过期：同上；`404` 未知/不属于本设备。
- 由于 90% 情况下渲染很快，服务端**可以**在 sync 请求内完成并直接返回 `action:"show"`；`render` 只是兜底，不让慢任务把 HTTP 连接/看门狗拖死。

### 3.4 立即回执：`POST /device/v1/ack`

用于帧已刷新、音频播完、命令完成、OTA 状态变化后尽快通知（否则并入下次 sync 的 `acks`）：

```json
{"protocol":1,"request_id":"uuid",
 "acks":[
   {"kind":"plan","plan_id":"pln_…","frame_id":"frm_…","status":"applied","refresh_ms":14200,"error_code":null},
   {"kind":"command","command_id":"cmd_…","status":"ok","result":{}}
 ]}
```

响应 `200 {"accepted":true,"server_time":"…"}`；确认是幂等的。计划已被新计划取代时旧 ack 仍记录但不回滚当前计划。设备重试 ack 最多 3 次，失败留待下次 sync。

### 3.5 下一次唤醒与休眠语义

服务端根据设备上报的 **实际供电** 与配置计算：

- `next_sync_at = min( 下一次定时刷新, 下一次轮询检查, 生效中的排期开始/结束, 最早到期的主动唤醒提醒（仅当该开关开启）, OTA 允许窗口, 待办动作最早到期 )`，并应用勿扰（DND）时段与最小间隔； DND 期间如需保持静默，`display.action="keep"` 且不返回 `audio_clips`。时间均以 UTC 发送，设备按 `server_time` 校准后换算本地时区。
- **刷新下限**：`refresh.*.interval_minutes` 最小 **15 分钟**；电池默认 **360 分钟**、USB 默认 **60 分钟**（v1.1 冻结）。`mode=manual` 仍可按 `sleep_poll_minutes` 醒来收推送。
- **轮询检查（重要）**：电池深睡设备无法被服务器点对点唤醒；为了“仅手动/推送触发”也能收到云端空投，配置有 `delivery.sleep_poll_minutes`：**默认 30，取值 0/15/30/60/120/240/360（0=关闭）**。设备在无换图计划时按此间隔醒来一次，仅 `sync` 取配置/指令；无东西则 `keep` 立刻继续睡。关闭后只有本地唤醒/常醒模式能收到推送。**这是可调延迟与电量的权衡，UI 必须说明。**
- **提醒语义**：独立 `scheduled_announcements`。设备 USB 常醒且 WSS 在线时，到点通过门铃/下一次 sync 尽快送达；电池睡眠时只在 `next_sync_at`（下次计划唤醒或轮询）执行。可选“主动唤醒”开关默认关闭：仅当全局 `reminders.proactive_wake_enabled=true` 且该提醒 `wake_device=true` 时，平台才把**最早一条到期提醒**计入 `next_sync_at`（`next_sync_reason="reminder"`），设备在提醒时刻附近醒来取播；仍不保证秒级准点、离线不响。UI 必须如实显示每条的生效方式与预计时间，不得宣称本地准点闹钟。
- USB 供电或 AI 会话在线模式可维持 WSS 门铃并快速响应；是否保持全程在线由设备电源配置决定，不默认假设。睡眠模式下不要尝试长连接。
- 设备本地策略是 fallback：若网络不可用或没收到响应，用上次成功的 config、下次唤醒时间和本地缓存继续；重新联网后做一次 sync。云端返回的 `next_sync_at` 优先于设备本地计算（设备只兜底）。 
- `next_sync_at` 是目标醒来时间，不是“屏幕一定换图”；换图由届时返回的 `display` 决定。UI 用“预计下次检查/刷新”的措辞。

### 3.6 配置示例（节选）

完整字段/枚举见数据模型文档的 `device_config.settings v1`。响应中的 `config.settings` 与以下结构一致：

```json
{
  "schema_version": 1,
  "display": {
    "template": "museum_v1", "template_params": {"caption_align":"left"},
    "orientation_deg": 0, "palette_id": "e6_default", "dither": "floyd_steinberg",
    "brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0,
    "widgets": {
      "date": {"enabled": true}, "lunar": {"enabled": true},
      "weather": {"enabled": true, "city": "深圳", "dress_advice": true},
      "indoor": {"enabled": true}, "anniversary": {"enabled": true},
      "battery": {"mode": "low_only"},
      "caption": {"enabled": true}, "voice_badge": true, "airdrop_badge": true
    }
  },
  "refresh": {
    "timezone": "Asia/Shanghai",
    "battery": {"mode": "interval", "interval_minutes": 360, "daily_times": []},
    "usb": {"mode": "interval", "interval_minutes": 60, "daily_times": []}
  },
  "delivery": {"sleep_poll_minutes": 30, "usb_realtime": true, "airdrop_enabled": true},
  "dnd": {"enabled": true, "start": "22:30", "end": "07:00", "allow_critical": false},
  "playback": {
    "order": "weighted", "sources": [{"album_id":"alb_…","weight":1}],
    "history_today_first": true, "favorites_boost": 2, "no_repeat_last": 5
  },
  "buttons": {
    "KEY": {"short":"next", "double":"play_voice", "long":"start_provisioning"},
    "BOOT": {"short":"sync_now", "double":"show_battery", "long":"nothing"}
  },
  "offline": {"enabled": true, "cache_count": 8, "fallback": "cycle_cached"},
  "audio": {"speaker_enabled": true, "mic_enabled": true, "volume": 55, "auto_play_photo_voice": true},
  "ai": {
    "enabled": false, "wake_mode": "button_only",
    "xiaozhi_ws_url": "wss://…/xiaozhi/v1/", "agent_ref": "…", "voice": "…", "speech_rate": 1.0
  }
}
```

- 配置由平台校验并版本化；设备应用后 ack。`template` 必须存在于注册表；服务端负责用新配置生成对应的最终帧。设备端不应自行套模板或按配置本地重渲（仅离线缓存帧回放）。
- `refresh` 的两种供电模式独立；`mode` ∈ `interval | daily | manual`。固定间隔最小 **15 分钟**；**电池默认 360、USB 默认 60**；`daily_times` 1–12 个本地 HH:MM。`manual` 仅指**不因时间自动换图**，仍可按 `sleep_poll_minutes` 醒来收推送（见 §3.5）。
- `delivery.sleep_poll_minutes` **默认 30**，仅允许 `0 | 15 | 30 | 60 | 120 | 240 | 360`（0=关闭）；`0` 时睡眠设备只能靠本地唤醒/按键/下次换图。
- `display.widgets.battery` 为 `{"mode":"low_only"}`，`mode` ∈ `always | low_only | hidden`，默认 `low_only`；仅 `low_only` 时在低电量阈值触发时显示。
- `dnd.allow_critical` **默认 false**；只有显式开启且命中白名单关键事件才可突破 DND，并写审计。
- `offline.cache_count` 范围 **1–20**、默认 **8**；`audio`/图片/语音上限与自动压缩默认值见 §11 与数据模型 §5（语音 ≤60 s、图片 ≤25 MiB、音频 ≤10 MiB；自动压缩默认 OFF，开启时最长边 4096 px、JPEG Q90）。
- 修改 `refresh`/`dnd` 后，服务端下一次响应重新计算 `next_sync_at`。设备按键可按映射立即动作并在下次 sync/ack 中报告。
- **默认按键与约束**：`KEY` 长按固定为 `start_provisioning`（v1.1 实现拒绝改成其他动作），且必须经过屏幕安全确认（例如屏幕二次确认，超时取消）；**`BOOT` 长按为 `nothing`，不得触发配网或进入下载模式**；`PWR` 不参与映射。配置中出现设备不支持的按键动作时，设备回执 `CONFIG_UNSUPPORTED`，平台保留旧配置并提示。

### 3.7 指令（commands）的边界

**换图、换模板、锁定、收藏、音量、勿扰、AI 开关等状态变化全部落在 `display` 或 `config`**，平台按版本化期望状态下发；不要再发明一套“命令改状态”的并行协议。`commands` 仅用于“状态之外的一次性本地动作”，v1 暂定：

| type（平台白名单，2026-12-22 实测） | payload | 说明 |
|---|---|---|
| `cache.clear` | `{}` | 清空离线帧缓存并重新拉清单；幂等 |
| `display.refresh` | `{}` | 立即重绘当前画面并触发一次同步；幂等 |
| `display.test_pattern` | `{}` | 显示六色 E6 测试条约 5 秒后恢复当前画面 |
| `device.reboot` | `{"reason":"…"}` | 仅 owner/manager 触发；设备先 ack `ok`，再延迟重启。设备端同时接受别名 `reboot` |
| `network.provision` | `{"reason":"owner_request"}` | 仅 owner/manager 触发；设备回 `confirmation_required` 并在本机 `KEY` 确认后进入配网 AP；已绑定设备配网成功保留 `device_token`；`BOOT` 长按不得配网/下载模式。设备端同时接受别名 `provisioning.start` |

> 实现以 `backend/app/routers/devices.py::ALLOWED_COMMANDS` 为准（共 5 个）。早期文档中的 `diagnostics.ping` 未进入平台白名单，v1.1 不提供；设备若收到未知类型回 `UNSUPPORTED_COMMAND`。设备固件接受 `reboot` / `provisioning.start` 别名，但平台只会下发上表左列的规范名。

命令结构：`{"id":"cmd_…","type":"cache.clear","payload":{},"expires_at":"…","idempotency_key":"…"}`。设备在 `expires_at` 前执行一次；重复收到相同 id 不重复执行；以 `{kind:"command",command_id,status:"ok|failed|expired",result:{}}` 回执。过期命令由设备回 `expired`。新命令类型只能由平台白名单增加；设备收到未知类型回 `UNSUPPORTED_COMMAND`。

---

## 4. 在线门铃：可选 WSS `/device/v1/ws`

用途只有一个：**告诉已经在线/醒着的设备“去调用 sync”**，不承载状态/媒体/第二个控制面。

- 设备仅在 USB 常醒/配置允许/AI 语音会话进行中，且已成功 sync 后连接；`Authorization: Bearer <device_token>` 在握手请求头中（或一次性短时 ws ticket；不得把长期 token 放 URL query）。
- 服务端 → 设备 JSON：`{"type":"sync_now","reason":"plan_updated|config_updated|command_queued|ota_offered","hint_id":"…"}`。设备收到后以正常 HTTPS `sync` 取权威状态；可以合并短时间内的多次 hint（debounce 200–500 ms）。
- 设备 → 服务端：应用层 `{"type":"ping","ts":…}` / 服务端 `pong`；连接层 WebSocket ping/pong 兜底。无需设备上报状态（仍走 sync）。
- 断线/重连：指数退避（1→2→4→…→60 秒），重连后先 `sync`。长时间无网络时设备回到本地缓存/休眠。WSS 不可用不能影响主功能。
- 服务端推送控制：单设备最多 1 条有效连接、旧连接替换；用户不可指定任意 payload；限流与鉴权同 HTTP。**不允许用 WSS 向睡眠设备“敲门”**；连接不存在就只入队。
- 此通道为 Phase 2 能力；Phase 1 仅轮询/按计划 sleep，不依赖 WSS。AI 语音的即时控制以 Phase 2 门铃和 Phase 4 固件在线状态为前提。

---

## 5. 遥测与状态上报

- 主上报：sync 请求的 `state`、`power`、`environment`、`network`、可选 `telemetry` 数组。
- 批量接口（长醒或采集多条时）：`POST /device/v1/telemetry`
  ```json
  {"protocol":1,"request_id":"uuid","samples":[
    {"recorded_at":"2026-12-22T00:00:00Z","battery_percent":78,"battery_mv":3980,
     "charging":false,"power_source":"battery","temperature_c":24.5,"humidity_rh":53.0,
     "wifi_rssi":-57,"uptime_s":12345,"free_heap_bytes":123456}
  ]}
  ```
  响应 `200 {"accepted":1,"server_time":"…"}`。每次最多 240 条（每设备保留 24 小时待传队列），采样建议 ≥60 秒且只在醒着时采；设备不要为遥测单独唤醒，除非用户明确选择。
- 服务端落 `device_telemetry`（原始，**保留 30 天**）与按小时聚合的 `device_telemetry_hourly`（**保留 365 天**）；`device_state` 中保留最新快照用于数字孪生。`recorded_at` 超出合理窗口（未来 >5 分钟或过去 >7 天）标记/纠正为接收时间并记录 `clock_estimated`。同步日志 30 天、播放历史 90 天、审计 180 天、回收站 14 天（v1.1 冻结，见数据模型 §3.4）。
- 上报值是测量/估算，不是计费数据；电池百分比若由电压查表估算，标注为 `battery_percent_estimated:true`，避免把不准确的数当精确值。
- 隐私：不上传原始音频、照片、Wi-Fi 密码；IP/UA 只用于安全与运维日志，按保留策略清理。

---

## 6. 音频片段

```json
"audio_clips": [{
  "delivery_id": "ad_…",
  "clip_id": "vc_…",
  "url": "https://…签名…", "expires_at": "2026-12-22T00:15:00Z",
  "format": "ogg_opus", "sample_rate_hz": 16000, "channels": 1,
  "duration_ms": 4200, "byte_size": 32000, "sha256": "…",
  "play_when": "after_display",       // after_display | now | button
  "attach_frame_id": "frm_…",          // 可空；与当前帧绑定的留声照片
  "text": "生日快乐，愿你…"            // 可空，供 UI/无障碍；设备无需显示
}]
```

- 设备下载并校验 `byte_size`/`sha256` 后播放；**先播/后播/按键播**按 `play_when`；同一时刻只播一条，队列按服务端顺序；播完成/失败/跳过均回执 `{kind:"audio",delivery_id,status:"played|failed|skipped",error_code}`。若下载/解码失败，不阻塞屏幕刷新，也不循环重试；下次 sync 再补。
- 复用现有 Ogg/Opus 播放链路（音频输出 24 kHz，现有解码器支持按包采样率重采样）；**服务端统一转码为 Ogg/Opus 16 kHz 单声道**，20 ms 帧或兼容时长；**最大 60 s、≤64 kbps；上传原音频 ≤10 MiB**（v1.1 冻结）。上线前用现有 `PlaySound`/音频队列实测。
- 音量由配置 `audio.volume`（0–100）控制，写入设备 NVS；DND 期间不自动播放，只在下一次允许时处理或过期（由平台决定）；带时长/过期字段。
- 音频与文字/照片绑定：`asset_id`、`clip_id` 有引用关系；删除资产/语音后服务端不再下发未过期片段，并清理对象。文字内容供故事页/无障碍/搜索，不要求墨水屏完整显示。
- TTS 生成状态记录在 `voice_clips.generation_status`（`queued|running|succeeded|failed|cancelled`）与 `audit_logs`，**不写入 `ai_generation_jobs`**（其 `kind` 仅 `image|card`）。设备只看到已成功生成并可下发的片段；失败不阻塞会话。

---

## 7. OTA 契约

**布局前提**：Cloud 模式使用已批准的新分区表——两个 OTA 槽各 `0x5F0000`，`assets` 4 MiB（详见 [架构评审 §10.2](01-review.md)）。首次切换到 Cloud 固件必须**先完整备份 Flash/SD**，再通过 USB 烧写整片分区表与首版 Cloud 固件；不能从旧分区布局直接 OTA 过来。之后所有升级均由本平台 ES256 签名 OTA 管理。`firmware_rollout_devices` 是 rollout 的唯一目标与逐设备状态明细表。

### 7.1 同步响应中的 OTA 对象

```json
"ota": {
  "format": "photopainter-ota-v1",
  "release_id": "rel_…", "rollout_id": "rol_…",
  "version": "2.6.0-cloud.2",
  "hardware_model": "esp32s3-photopainter-e6",
  "partition": "ota_0",
  "url": "https://…短期签名固件地址…", "expires_at": "…",
  "byte_size": 4100000, "sha256": "…",
  "manifest_b64": "…base64url(canonical UTF-8 JSON bytes)…",
  "signature_alg": "ES256", "signature_b64": "…base64url(no padding)…",
  "min_battery_percent": 50, "require_charging": false,
  "force": false, "release_notes": "…"
}
```

**统一 ES256 OTA 协议（authoritative）**

- 顶层字段固定为：`format`（`"photopainter-ota-v1"`）、`release_id`、`rollout_id`、`version`、`hardware_model`（固定 `"esp32s3-photopainter-e6"`）、`partition`（`"ota_0"` 或 `"ota_1"`）、`url`、`expires_at`、`byte_size`、`sha256`、`manifest_b64`、`signature_alg`（`"ES256"`）、`signature_b64`、`min_battery_percent`、`require_charging`、`force`、`release_notes`。
- `manifest_b64` 是 **base64url（无 padding）** 编码的 canonical UTF-8 JSON 字节：**key 按字典序排序、无多余空白、分隔符固定为 `,` 与 `:`**。解码后的 manifest **恰好**包含以下 9 个字段（无额外字段）；示例（已按 key 排序）：

  ```json
  {"force":false,"format":"photopainter-ota-v1","hardware_model":"esp32s3-photopainter-e6","min_battery_percent":50,"partition":"ota_0","require_charging":false,"sha256":"<64 hex>","size":4100000,"version":"2.6.0-cloud.2"}
  ```

- `signature_b64` 是 **base64url（无 padding）** 的 ECDSA P-256 / SHA-256 **ASN.1 DER** 签名，签名对象就是上述 canonical manifest 原始字节（**只覆盖 manifest，不覆盖 URL wrapper**）。发布私钥离线/受限保存，公钥位于 `deploy/keys/ota_public.pem` 并编译进固件；该公钥可公开，不包含私钥。
- **wrapper 元数据**：`release_id`、`rollout_id`、`url`、`expires_at`、`release_notes`（以及未来可能的展示/时效类元数据）不参与签名。下载时效只能由 `expires_at` 约束获取，不能作为固件可信性的依据。安全关键字段以已签名 manifest 为准；wrapper 中与 manifest 同名的字段（`version`、`hardware_model`、`partition`、`byte_size` 对应 manifest `size`、`sha256`、`min_battery_percent`、`require_charging`、`force`）必须与 manifest 一致，否则直接拒绝。`min_partition_bytes`、`not_before`、`not_after` 等旧 manifest 字段**不再属于**本协议；若未来需要发布时间窗，须升级 `format` 并另立协议版本。
- 设备先校验 ES256 签名，再比较 `byte_size == manifest.size`、`sha256 == manifest.sha256`、`partition ∈ {ota_0, ota_1}` 且匹配下载目标槽、硬件型号匹配；`manifest.size` 不得大于设备上报的 `ota_slot_bytes`。下载文件 SHA-256 与字节数必须等于已签 manifest 的 `sha256` / `size`。设备只接受该格式与匹配硬件/分区布局的固件。

### 7.2 设备流程与状态

1. 仅当 `power.source == usb` 或 charging，或电池 ≥ `min_battery_percent` 且平台允许时下载；后台/低电不下载。用户可暂停。
2. 下载到非运行 OTA 槽（禁止直接写当前分区）；带断点续传/重试（签名与哈希在完整写入后校验，未通过直接丢弃该槽）。进度通过 ack：`kind:"ota", release_id, state:"downloading", progress:0–100`（可合并，不必每个字节）。
3. 先解码 `manifest_b64` 为 canonical bytes，用编译进固件的 `deploy/keys/ota_public.pem` 公钥验证 `signature_b64`（ES256，DER）；再核对 wrapper 与已签 manifest 的型号/分区/版本/size/sha/`min_battery_percent`/`require_charging`/`force` 一致，校验 SHA-256 与字节数（禁止降级；`force` 仅平台显式恢复且必须已签名才允许同一/指定版本）→ `state:"verified"` → 设置匹配的启动分区 → `state:"rebooting"` → 重启。`release_id`、`rollout_id`、`url`、`expires_at`、`release_notes` 仅作 wrapper 元数据，不参与信任判断。
4. 新固件启动进入 **trial**：在自检窗口内完成 Wi-Fi、TLS、云端可达、时间正常、至少一次关键显示/驱动测试（或安全的最小显示测试）；通过后才调用 `esp_ota_mark_app_valid_cancel_rollback()`，并以 sync ack 上报 `state:"trial_ok"`；若自检失败/超时/关键任务崩溃，重启后应回滚旧槽，并在旧固件 sync 上报 `state:"rolled_back"`。Wi-Fi 暂时断网时给较长宽限（例如 10 分钟），超时则保留“未验证”状态让 bootloader 回滚，或按设备策略重试；必须实机确认。
5. 平台收到 `trial_ok` 且设备版本/槽位一致、稳定运行窗口（如 10 分钟或下一次 sync）后，在 rollout 中标记成功；否则失败/待处理并告警。版本从旧槽切到新槽、重启后上报 `running_partition`。
6. 回滚后的旧固件必须知道自己版本与未完成 rollout，上报失败并停止再次自动尝试同一版本，避免升级循环。
- **实现前提**：必须关闭当前 `sdkconfig` 的 `CONFIG_BOOTLOADER_SKIP_VALIDATE_ALWAYS`、修复回滚自检，并在 Phase 2 实测“不健康新固件自动/手动回滚”；在未通过验收前不开放自动 OTA。官方第三方 OTA 与小智自动升级在 Cloud 模式下停用；原生 `self.disp.*`、`aiIMG`、`upgrade_firmware` 不注册；Cloud 模式只认本平台签名 OTA。电池为常态安装，OTA 的供电门槛必须同时考虑 battery 与 USB/充电，AXP2101 读取需重试保护，失败时不得误判为可升级。

### 7.3 平台责任

发布者上传 `.bin`（原始 OTA app 镜像，不是合并整包），服务器校验硬件/分区/大小、计算 SHA-256，保存签名 manifest；公开不显示私钥；签名密钥离线或置于仅发布服务可读的安全位置。发布/灰度/暂停/取消只通过管理员控制台并写审计。**创建 rollout 时目标物化到 `firmware_rollout_devices`；该表是唯一目标清单与逐设备状态明细，`firmware_rollouts` 只保存发布策略/元数据，不维护目标数组。**发布新版本前旧版本保留可回退。OTA 对象属于系统对象，不计用户配额。

> **平台端资格校验（2026-12-22 实测）**：① 设备注册时保存的通用型号 `PhotoPainter` 在 OTA 匹配时等价于具体硬件常量 `esp32s3-photopainter-e6`；其他型号不会收到 OTA。② 上传的 `partition` 是**目标非活动槽**：设备运行 `ota_0` 时只会下发 `partition=ota_1` 的 release，运行 `ota_1` 时只会下发 `ota_0`；管理台上传默认 `ota_1`（面向全新设备）。槽位不匹配的 release 不会进入该设备的 sync 响应。③ rollout 的 `canary_percent` 默认 100（范围 1–100，0 不允许）。④ 上传 release 的 `version` 必须等于固件镜像内编译的版本号，否则新固件启动后上报旧版本会再次被判定为可升级，形成重复下发。⑤ 设备端用 PSA 验签前需把后端签发的 ASN.1 DER ECDSA 签名转换为固定 64 字节 `r||s`。

---

## 8. E6R1 二进制帧规范

固定 `800×480` 面板原生、4 bpp、无压缩；总长 **192,032 B**（32 B 头 + 192,000 B 负载）。所有多字节整数为小端（LE）。

| 偏移 | 长度 | 字段 | 值/说明 |
|---:|---:|---|---|
| 0 | 4 | `magic` | ASCII `E6R1`（字节 `45 36 52 31`） |
| 4 | 1 | `version` | `1` |
| 5 | 1 | `header_len` | `32` |
| 6 | 2 | `flags` | bit0=1：负载已是面板原生方向（服务端烘焙旋转），设备不得再旋转；其他位必须 0 |
| 8 | 2 | `width` | `800` |
| 10 | 2 | `height` | `480` |
| 12 | 1 | `bpp` | `4` |
| 13 | 1 | `color_mode` | `1` = 硬件色号调色板（下面六个色号） |
| 14 | 1 | `encoding` | `0` = raw packed 4bpp |
| 15 | 1 | `reserved` | `0` |
| 16 | 4 | `payload_len` | `192000` |
| 20 | 4 | `payload_crc32` | 负载 CRC-32/ISO-HDLC（反射多项式 0xEDB88320，初值/终值异或 0xFFFFFFFF） |
| 24 | 4 | `reserved2` | `0` |
| 28 | 4 | `header_crc32` | 前 28 字节的同样 CRC-32 |
| 32 | 192000 | `payload` | 见下 |

**调色板（`color_mode=1`）**

| 色号（nibble） | 颜色 | 预览/模拟反射色（UI 校准值，非显示器纯原色） |
|---:|---|---|
| 0 | 黑 | `#1d1d1b` |
| 1 | 白 | `#f2eee4` |
| 2 | 黄 | `#e8c53a` |
| 3 | 红 | `#ae392d` |
| 5 | 蓝 | `#2e5a8d` |
| 6 | 绿 | `#377753` |
| 4,7–15 | 保留/禁用 | 设备遇未知色号可回退黑，但服务端必须保证不输出 |

**线上编码不受预览色影响**：E6R1 payload 仍只写上述 nibble 色号（0 黑、1 白、2 黄、3 红、5 蓝、6 绿；4、7–15 禁止），绝不把 RGB 值写入帧。上表的反射校准色用于服务端预览、模拟与抖动目标，以接近真实墨水屏观感，**不是纯 RGB 原色**；实际面板色度与亮度仍以硬件实测/校准为准。前端预览与渲染器共用同一组反射色，色号映射与 wire 格式不变。

**像素布局**：`i = y*800 + x`（x 从左到右 0..799，y 从上到下 0..479）；`byte = payload[i >> 1]`；`x` 为偶数（`i & 1 == 0`）时色号在**高 nibble** `(byte >> 4) & 0x0F`，奇数时在**低 nibble** `byte & 0x0F`。等价于行 bytes=400，行内 `x/2` 字节。与现有 `EPD_SetPixel` 的偶高奇低一致。

**方向**：`orientation_deg`/横竖屏在服务端合成阶段烘焙进 800×480 面板原生画面（如 480×800 竖构图旋转到面板方向）；`flags.bit0=1` 表示“已烘焙”。设备不读配置自行旋转，也不调用 `Set_Rotation`。`orientation_deg` 是 UI 的语义设定，不是把内容随意裁掉的理由。

**设备校验与显示顺序**（必须全部通过才可换屏）：

1. HTTP 状态 2xx；`Content-Length` 或实际读取字节数恰好 192,032（大于 192,032 视为错误；不允许缩短）。建议分块/流式读取到独立暂存缓冲，最大 192,032 + 头部，不整张放进内部 SRAM。
2. 验证 magic/version/header_len/flags/width/height/bpp/color_mode/encoding/reserved/payload_len 合法，计算 `header_crc32`。
3. 读完负载并计算 CRC，与 `payload_crc32`、响应描述符的 `byte_size`、`sha256` 一致（SHA-256 由描述符给出；设备可用 mbedtls SHA-256 边读边算，或读完整缓冲再算）。
4. 通过后获取现有 GUI/e-paper 锁，将暂存负载复制到 `EPD_GetIMGBuffer()` 的 `DispBuffer`，调用 `EPD_Display()`（**不要调用 `EPD_SrcDisplayCopy`**）。**不要**在 `DispBuffer` 中留半帧；旧画面保留到最后提交。
5. 成功/失败分别回执 `plan_applied`/`plan_failed`；刷新期间 BUSY 超时（建议 45–60 s，需按实测调整）应报错并允许恢复，不能永久死锁。下载/校验错误最多重试 2 次，保留旧帧；不得用错误帧送屏。
6. 设备可把已验证/已应用的帧缓存为 `frame_id`+hash；同一帧再次下发可跳过下载/刷新（直接 ack 已应用）。

**为何不用现有 BMP/JPEG 路径**：现固件在设备上解码 JPEG/BMP、Floyd–Steinberg、再写 SD 转换文件，CPU/内存开销大，且无法保证服务端复杂模板与 6 色输出完全一致；E6R1 只有 192 KB（远小于 1.15 MB 24-bit BMP），无需在 MCU 上运行图像解码/抖动，还可校验、可缓存、可回执。

---

## 9. 错误、重试与兼容

```json
{"error":{"code":"ENROLL_EXPIRED","message":"配对码已过期，请刷新设备屏幕","retry_after_ms":null}}
```

| HTTP | code 例 | 说明 / 客户端动作 |
|---|---|---|
| 400 | `BAD_REQUEST`, `CONFIG_UNSUPPORTED` | 请求不合法/配置 schema 不支持；不要盲目重试；上报固件版本 |
| 401 | `AUTH_MISSING`, `AUTH_INVALID`, `DEVICE_REVOKED` | 校验 device token。**实现说明（2026-12-22 实测）**：显式解绑/移除会清空 `device_token_hash`，设备随后请求返回 `AUTH_INVALID`（而非 `DEVICE_REVOKED`）。设备固件对 `AUTH_INVALID` 与 `DEVICE_REVOKED` 均清除 NVS token 并重新 enrollment/本地回退；`AUTH_MISSING` 不清 token，不循环轰炸 |
| 403 | `DEVICE_DISABLED`, `PLAN_FORBIDDEN` | 设备被禁用/计划不属于本设备；不要重试 |
| 404 | `JOB_NOT_FOUND` | 任务过期/不存在；回到 sync |
| 409 | `ENROLL_ALREADY_CLAIMED`, `ENROLLMENT_CLOSED`, `QUOTA_EXCEEDED`（用户接口）, `PLAN_CONFLICT` | 状态冲突；enrollment 已因首次 sync 成功关闭后，`enroll/status` 返回 `ENROLLMENT_CLOSED`，设备改用普通 sync；其余重新拉取权威状态 |
| 410 | `ENROLL_EXPIRED`, `ENROLL_REVOKED`, `URL_EXPIRED` | 重新生成 enrollment / 重新 sync 取新签名 URL；`ENROLL_REVOKED` 表示 enrollment 被撤销，设备重新发起 enrollment |
| 413 | `PAYLOAD_TOO_LARGE` | 上传/请求过大；用户提示；设备不回传大文件 |
| 429 | `RATE_LIMITED`（带 `retry_after_ms`） | 指数退避；不要立即热循环 |
| 5xx | `TEMPORARY_UNAVAILABLE`, `RENDER_FAILED`, `DEPENDENCY_DOWN` | 设备保留旧帧/旧配置；按退避重试（1s/3s/10s，或等下次计划）；离线兜底 |

- 设备与服务器均以 UTC 计算 TTL；重试带同一 `request_id` 以命中幂等。若 `400 CONFIG_UNSUPPORTED`，平台记录并停止下发不兼容配置，保留设备 last-known-good。
- **清 token 的条件（与当前实现对齐）**：显式解绑/恢复出厂（服务端会撤销 token 并清空其 hash，下一次请求返回 `AUTH_INVALID`），或 `401 DEVICE_REVOKED`／`401 AUTH_INVALID`（固件两者都按“token 已不可用”处理，清 NVS token 后重新 enrollment）。普通网络错误、SNTP 失败、服务端 5xx 不得清 token；`AUTH_MISSING` 等非撤销类 401 也不清 token、不重新 enrollment，应退避并用原 token 重试。已绑定设备重新配网保留 token（§2.3 D）。
- API 版本通过 `protocol` 整数演进；不兼容变更升 `protocol`，旧设备继续保留兼容路由/协议解析；不原地改字段含义。错误响应与成功响应均不包含内部堆栈、SQL、文件路径或密钥。
- 重试/同步必须有抖动（jitter），电池设备不得因 5xx 被连续叫醒。`next_sync_at` 响应缺失时按指数退避 + 本地计划。

---

## 10. 小智 AI / MCP 边界（Phase 4 内部契约）

> 这里定义**平台如何被语音调用**，不是 xiaozhi 协议本体。接入前以钉住版本的 `xinnan-tech/xiaozhi-esp32-server` v0.9.9 与 `mcp-endpoint-server` 实际握手为准；外部 MCP 握手细节列为待验证。

- **拓扑**：设备 ↔（WSS 语音）小智服务端 ↔ `mcp-endpoint-server` ↔ 平台工具提供端（WebSocket，带 agent token）；平台 ↔ HTTPS/WSS 门铃 ↔ 设备。**已定**小智 v0.9.9 单模块 + 外部 ASR/LLM/TTS API，**不部署本地 FunASR、全局单人设**；`mcp-endpoint-server` 仅监听本机/内网，经 Nginx 或同一主机反向代理，不裸露 8004。外部 provider 通过管理员加密配置接入，OpenAI-compatible 优先；无 Key 基线不依赖任何第三方付费 key。
- **设备原生工具**：Cloud 固件不向小智注册会直接改相框状态的 `self.disp.*`、`aiIMG`、`upgrade_firmware` 等工具；如无法完全禁用 `tools/call`（user-only 不是权限边界），由自定义固件在本地白名单拒绝这些名字。所有业务操作走平台 MCP 工具。
- **设备连接信息**：平台在 sync 的 `config.ai` 给出 `enabled`、`wake_mode`、音量/麦克风等服务端期望值；语音 WS 地址/agent 标识/一次性 token 由平台在 Phase 4 与小智服务端适配后下发或配置。平台 OTA 接管升级，不依赖小智自带 OTA 检查；不把 `api.tenclass.net` 作为默认。
- **网页文字助手与 provider 边界**：`POST /ai/chat`（SSE）经平台 AI Gateway 调用已配置的外部 LLM，与 MCP **共用同一工具白名单、命令队列、权限、限流与审计**；只允许生成本契约列出的安全动作。VLM/图像/TTS/LLM provider 使用 OpenAI-compatible 适配器 + 管理员加密配置；mock/contract tests 不依赖真实密钥；未配置可用 provider 时，API/UI 必须如实返回“需要配置”的状态与配置指引，不得伪造对话、工具调用、生成图或 TTS 成功。文字与语音创建的意图进入同一队列，返回值同样区分 queued/delivered。
- **工具调用结果语义**：
  ```json
  {
    "ok": true, "accepted": true, "command_id": "cmd_…",
    "delivery": "queued", "effective_hint": "设备下次唤醒或轮询时生效（预计 19:30）",
    "message": "已安排切换到下一张；相框刷新完成后会记录。"
  }
  ```
  `delivery` ∈ `immediate`（设备在线、门铃已发，等待刷新）、`queued`（等待设备下次 sync）、`rejected`。工具返回不等待完整 e-ink 刷新（通常十几秒），不向模型声称“已显示”；模型应说“已安排/正在刷新”。若传了 `wait_ms`（例如 2000），也只等“已入队/已送达”，不等像素完成。设备状态查询工具明确返回 `last_seen_at`、`online_state`，避免误报实时电量/在线。 
- **工具白名单（v1.1 定稿基线，≥12 个安全工具；绑在当前 agent 对应设备范围）**：

| 工具 | 参数 | 行为/结果 |
|---|---|---|
| `pp.get_device_status` | 无 | 电量/充电/温湿度/在线与上次上报时间/当前图/固件；只读 |
| `pp.get_current_photo` | 无 | 当前资产、标题、故事、拍摄地等；只读 |
| `pp.list_albums` | 无 | 本设备可用相册及名称；只读 |
| `pp.show_next` / `pp.show_previous` | 无 | 产生一次 next/prev 计划选择（遵循 DND/优先级/过期）；返回 command_id 与 queued/即时 |
| `pp.show_album` | `album_id` 或名称（歧义报错） | 切换当前播放来源/下一张来自该相册；受权限约束 |
| `pp.favorite_current` | 无 | 收藏当前 `device_state.current_asset_id`；幂等；若未知则报错 |
| `pp.lock_current` / `pp.unlock` | 无 | 锁定当前显示为单张 / 解除锁定；服务器状态版本化 |
| `pp.set_volume` | `volume: 0..100` | 修改 `audio.volume` 期望值；设备应用后回执；不越界 |
| `pp.set_dnd` | `enabled`, `start`, `end`（HH:MM） | 修改勿扰；服务端校验 HH:MM/时区并重算 next_sync_at；次日生效等返回说明 |
| `pp.create_reminder` | `text`（≤200字）, `when_local` ISO 本地时间或相对分钟 | 建立一次性定时语音/提醒；TTS 异步生成；回复“在线时尽快、睡眠时下次唤醒/轮询”；仅主动唤醒开关开启且该条允许时说明“会在提醒时刻附近唤醒”，不承诺秒级准点 |
| `pp.speak` | `text`（≤200字） | 用当前 TTS 配置生成语音并播放，可立即（在线）或排队；限流 |
| `pp.generate_card` | `prompt`（≤500字）、可选 `style` | 异步生图/排卡片；返回 job_id；完成后按策略提醒/上屏；回复“生成中”不声称完成；未配置生图 provider 时明确返回“需要配置”，不创建假任务 |

- **禁止暴露给语音/MCP**：删除资产/相册/语音、解绑/转让/禁用设备、成员与权限、配额/计费、API Token/密钥、OTA/重启/恢复出厂、跨设备或他人设备读取、任意 URL/文件路径/模板代码、全量日志导出。设置类工具只允许白名单字段（音量、勿扰、提醒、下一张/相册/收藏/锁屏等），每次写审计与限流；设备令牌按 agent 绑定，工具参数不能越过绑定设备。
- **权限**：谁在设备旁说话就拥有该设备的“语音安全子集”，不等同网页 owner 全部权限；设备归属/owner 由平台绑定决定，不由语音参数决定。MCP 工具服务端必须校验 agent→device 映射与工具白名单，不能信任模型生成的设备 ID。
- **TTS 与语音生成**：`voice_clips` 由平台/Worker 调用 TTS→FFmpeg 转 Ogg/Opus→存储对象→按 §6 下发；TTS 生成状态记在 `voice_clips.generation_status` + `audit_logs`，不写入 `ai_generation_jobs`；失败返回可读错误，不阻塞语音会话；文本/语音均审计且不进普通应用日志。
- **人设/音色/语速**：由 xiaozhi 服务端 agent 配置（**v1.1 只做单模块、全局一个 agent/人设**）。平台管理“期望 profile”；真正生效需要适配小智管理接口/配置并钉 v0.9.9。UI 必须说明全局共用；不要伪装成每设备独立，也不要在说明中承诺每设备人设。

---

## 11. 安全与上限（协议层）

- 全部云端业务流量只走独立 HTTPS `:11400`；device token 不进 URL、不进日志、不写 SD 明文可读文件（NVS 至少）；TLS 证书与主机名校验始终开启。**云端时间引导仅双 SNTP，不提供 HTTP 时间接口、无未鉴权 HTTP 豁免**；设备本地 AP 强制门户是唯一 HTTP 例外（仅局域网本地）。
- 设备回执不信任客户端：上传/生成计费等以后端状态为准；设备 ack 只影响状态展示/重试，不可作为 quota 依据。
- 签名的媒体 URL 短时（建议 5–15 分钟）、只读、绑定对象；过期返回 403/410 后设备用新 sync 获取；本地存储用 HMAC 签名路径，COS 用预签名；对象 key 不直接暴露可枚举路径。
- 限制（v1.1 冻结）：sync 请求 ≤64 KiB、响应目标 ≤128 KiB；语音 ≤60 s；**单图 ≤25 MiB、音频 ≤10 MiB**；上传自动压缩默认 OFF（开启时最长边 4096 px、JPEG Q90）；离线缓存默认 8、最大 20；遥测批次 ≤240 条；OTA 仅管理员发布、设备侧只接受平台 ES256 签名版本；未鉴权 `enroll`、`pair` 端点按 IP/UID 限流。
- 不记录任何口令、原始 token、完整签名 URL 查询串、EXIF 隐私字段到常规日志；审计日志脱敏与保留期限见数据模型文档（遥测原始 30 天、小时 365 天、同步日志 30 天、播放历史 90 天、审计 180 天、回收站 14 天）。
- 无 Key 基线：本地存储、默认 Keyless Open-Meteo 天气、农历、模板、设备协议、配额、NFC、HMAC Webhook、API Token、ES256 OTA 均不需要第三方付费 key；付费 VLM/生图/TTS/LLM 提供商密钥仅在管理员端加密配置，mock/contract tests 不依赖真实 key；未配置时相关功能显示“未配置”，不伪造结果（ADR-0005/0006）。

---

## 12. 需在 Phase 0/1 验证的协议假设

1. E6R1 色号/nibble/面板方向与 `EPD_GetIMGBuffer()`→`EPD_Display()` 一致；全屏刷新耗时与 BUSY 超时；连续刷新/背靠背队列；PSRAM 突发占用（TLS+暂存 192 KB+现有缓冲）。
2. 没有 RTC 时**双 SNTP**（`ntp.aliyun.com` / `ntp.tencent.com`，3 秒超时、最多 2 次尝试）在常见网络可用，失败退避可用、无 HTTP 时间兜底；TLS 证书束对短时 IP SAN 证书及轮换后证书验证通过；TLS 握手时间与 RAM；SNTP 失败时绝不关闭证书校验。
3. 现有 Ogg/Opus 解码能否直接播服务端转码的 16 kHz 单声道文件；`PlaySound` 与 AI 会话音频队列不会争用/爆音；音量与静音效果。
4. 新分区表 / OTA 回滚自检 / **canonical manifest + ES256 DER 签名校验**与 OTA 槽大小预算在 ESP-IDF 6.1 上的实际可用性；公钥 `deploy/keys/ota_public.pem` 烧录/轮换流程；wrapper 与已签 manifest 一致性拒绝路径。
5. 小智 v0.9.9 单模块与 PhotoPainter 2.5.2 的 OTA→WS→hello→tools/list→tools/call→音频冒烟测试；mcp-endpoint-server 外部工具端完整握手；是否需用 MQTT 网关（本方案不依赖）。
6. 低功耗轮询间隔（如 30 分钟）的实际耗电与网络唤醒稳定性；DND 跨午夜与手动模式边界；设备长时间离线后的时间/策略兜底。
7. 电池常态安装下 AXP2101 电量/充电读取的失败/重试行为；电池接入/未接入时串口探测差异；battery 与 USB/充电策略切换；读取失败不阻塞刷新。
8. 按键默认值：`KEY` 长按 `start_provisioning` 的屏幕安全确认成功/取消/超时；`BOOT` 长按 `nothing` 不触发配网/下载模式；后端拒绝不在白名单的动作（`next, previous, play_voice, sync_now, show_battery, start_provisioning, nothing`）。
9. 首次认证 sync 关闭 enrollment、enroll/status 在关闭前可轮换 token 与关闭后返回 `409 ENROLLMENT_CLOSED`；重新配网保留 `device_token`；`403 DEVICE_DISABLED` 与 `401 DEVICE_REVOKED` 的 UI/重试行为。
10. 提醒三态：在线（USB/WSS）尽快、睡眠下次唤醒/轮询、主动唤醒把最早到期提醒计入 `next_sync_at`；UI 不误称准点闹钟。

凡上述验证结果与本契约冲突，先更新契约与 ADR，再实现；不在固件/后端各自悄悄“适配”。
