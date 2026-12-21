# ADR-0002：独立网络入口、TLS 与时间引导

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 关联：[架构评审 v1.1](../architecture/01-review.md) · [设备协议 v1.1](../architecture/02-device-protocol-v1.md) · [ADR-0003](0003-firmware-partition-ota-rollback.md) · [ADR-0007](0007-design-system-and-headless-ops.md)

## 背景

新平台与已有站点共享主机和公网 IP。旧草案使用子路径前缀并考虑 HTTP 时间接口、自签证书或关闭 TLS 校验；评审确认这些路径既破坏根路径部署，也削弱设备证书校验与时间可信性。设备无 RTC，首次 TLS 握手需要可信时钟。

## 决策

1. **根路径入口**：平台独立 HTTPS `https://<SERVER_HOST>:11400/`，根 `/` 为 SPA；`/api/v1/...`、`/device/v1/...`、`/healthz`、`/f/{token}`、`/d/{token}`、`/api/v1/public/f/{token}`、`/api/v1/public/d/{token}` 全部在根下，**不使用旧版路径前缀**。`PUBLIC_BASE_URL` 可配置，迁移域名/子路径时协议路径不变。
2. **独立 Nginx server block**：只新增 `:11400`，反代 `127.0.0.1:8140`；绝不修改、重载或占用同机现有站点的 443/80 配置与证书。HTTPS 仅 TLS 1.2+，HSTS 仅限本平台自己的 `:11400` 响应。
3. **设备端点精确为**：`POST /device/v1/enroll`、`POST /device/v1/enroll/status`、`POST /device/v1/sync`、`POST /device/v1/ack`、`POST /device/v1/telemetry`、`GET /device/v1/render-jobs/{job_id}`、WSS `/device/v1/ws`；业务 API 为 `/api/v1/...`，健康检查为 `/healthz`。设备 token 不进 URL；`/pair` 为 SPA 路由。**不存在 HTTP 时间端点或任何未鉴权 HTTP 云端豁免**。
4. **TLS 证书**：默认使用短时 IP SAN 证书（可选域名），由独立 renewal timer 续期；证书私钥、具体路径、timer 与主机名只保存在 server-only runbook，不写进仓库/公开文档。平台监控到期与续期失败并告警；设备固件内置受信根/证书束并可随 OTA 轮换。**任何环境都不得关闭证书链或主机名校验、不得降级 HTTP。**
5. **时间引导只走双 SNTP**：`ntp.aliyun.com` 与 `ntp.tencent.com`，UDP 123，单次 3 秒超时，最多 2 次尝试；失败按退避（如 5/15/60 秒 + 抖动）重试并上报 `SNTP_FAILED`，不继续 HTTPS 直到时间可信。首次 TLS 必须在校验通过后才建立；校准使用服务端 `server_time` 漂移。设备本地 AP 强制门户是唯一 HTTP 例外（仅局域网本地）。
6. **状态与撤销**：认领后设备 `pending`；首次带 `device_token` 的认证 `POST /device/v1/sync` 成功 → `active`；管理员禁用 → `403 DEVICE_DISABLED`；解绑/撤销 → `401 DEVICE_REVOKED`。重新配网只更新 Wi-Fi/`server_base_url`，保留 token；只有 `DEVICE_REVOKED`/显式解绑/恢复出厂才清 token。只有 `DEVICE_REVOKED` 触发清除，普通 401/SNTP 失败/5xx 不清 token。

## 后果

- 公开页面与二维码/`claim_url`、cookie 路径、静态资源基路径都由 `PUBLIC_BASE_URL` 生成；部署层需为该独立端口配置监听与防火墙（仅开放必要端口，server-only runbook 记录）。
- 证书续期与时间链路成为前置依赖；证书失败时设备应保留旧画面/旧配置并退避，不能跳过校验上线。
- IP SAN 轮换可能比域名证书更频繁；续期需在过期前完成并监控，固件证书束更新走 OTA 或受控配置。
- Phase 0 必须在真机验证双 SNTP、TLS 校验、失败退避与重新配网保 token 路径；未验证前不宣称可用。
