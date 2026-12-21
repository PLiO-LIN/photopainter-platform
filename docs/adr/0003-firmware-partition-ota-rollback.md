# ADR-0003：Cloud 固件分区、统一 ES256 OTA 与回滚

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 关联：[架构评审 v1.1 §10](../architecture/01-review.md) · [设备协议 v1.1 §7/§8](../architecture/02-device-protocol-v1.md) · [数据模型 v1.1](../architecture/03-data-model-v1.md) · [ADR-0002](0002-network-entry-and-time.md)

## 背景

官方固件占用单应用分区且带第三方 OTA/小智自动升级、`self.disp.*`/`aiIMG`/`upgrade_firmware` 原生工具与 SD 上的第三方密钥；回滚配置存在 `BOOTLOADER_SKIP_VALIDATE_ALWAYS` 等不安全前提。要支持双槽升级、资产 4 MiB、离线缓存与独立 Cloud 控制，必须重做分区和信任链。文档阶段**未烧录、未实测**。

## 决策

1. **新 Cloud 模式**：在官方 2.5.2 / ESP-IDF 6.1 基础上新增独立模式（旧模式能装下则保留）；首次切换前完整备份 Flash、NVS 与 SD 关键数据，通过 **USB 重新烧写分区表与首版 Cloud 固件**，不能从旧布局 OTA。
2. **新分区表（需实测）**：bootloader + 分区表；`nvs` `0x9000/0x4000`；`otadata` `0xD000`；`phy_init` `0xF000`；`ota_0` `0x20000/0x5F0000`；`ota_1` `0x610000/0x5F0000`；`assets` `0xC00000/0x400000`。双 OTA 槽各约 5.94 MiB、assets 4 MiB；`otadata` 参与启动槽选择。备份/恢复工具与 USB 烧写步骤见 server-only runbook。
3. **统一 ES256 OTA 协议（authoritative）**：sync 返回的 `ota` wrapper 字段固定为 `format`（`photopainter-ota-v1`）、`release_id`、`rollout_id`、`version`、`hardware_model`（固定 `esp32s3-photopainter-e6`）、`partition`（`ota_0|ota_1`）、`url`、`expires_at`、`byte_size`、`sha256`、`manifest_b64`、`signature_alg`（`ES256`）、`signature_b64`、`min_battery_percent`、`require_charging`、`force`、`release_notes`。
   - `manifest_b64` = **base64url 无 padding** 的 canonical UTF-8 JSON：key 按字典序、无多余空白、分隔符固定 `,`/`:`；**恰好**包含 9 字段 `force, format, hardware_model, min_battery_percent, partition, require_charging, sha256, size, version`（无额外字段；`format="photopainter-ota-v1"`，`hardware_model="esp32s3-photopainter-e6"`）。旧 `min_partition_bytes`、`not_before`、`not_after` 不再属于本协议；需时间窗必须升级 `format`。
   - `signature_b64` = **base64url 无 padding** 的 ECDSA P-256 / SHA-256 **ASN.1 DER** 签名，签名字节就是上述 canonical manifest；**只覆盖 manifest，不覆盖 URL wrapper**。公钥位于 `deploy/keys/ota_public.pem` 并编译进固件（公钥可公开，私钥离线/受限保存）。
   - `release_id`、`rollout_id`、`url`、`expires_at`、`release_notes` 为不参与签名的 wrapper 元数据；`version/hardware_model/partition/byte_size/sha256/min_battery_percent/require_charging/force` 在 wrapper 与已签 manifest 必须一致。设备先验签、再核对 `byte_size==size`、`sha256`、型号、槽位与 `manifest.size ≤ ota_slot_bytes`；下载后再校验 SHA-256/字节数。`force` 只能允许已签名指定版本的受控恢复，不得绕过签名/防降级。
4. **发布与目标**：管理员端创建 release/rollout；**`firmware_rollout_devices` 是唯一 rollout 目标清单与逐设备状态明细表**，`firmware_rollouts` 只存策略/元数据，不另存 target 数组。发布前校验签名、哈希、大小、型号/布局；发布/灰度/暂停/取消写审计。
5. **回滚与安全启动**：关闭 `CONFIG_BOOTLOADER_SKIP_VALIDATE_ALWAYS`；新固件 trial 自检（Wi-Fi/TLS/云端可达/可信时间/关键显示或驱动测试）通过才 `esp_ota_mark_app_valid_cancel_rollback()`；失败超时由 bootloader 回滚旧槽并上报 `rolled_back`，阻止对同一版本循环重试。Phase 0/2 必须真机验证升级、回滚、掉电与槽大小。
6. **停用旧通道**：Cloud 模式停用官方第三方 OTA 与小智自动升级；不注册/本地白名单拒绝原生 `self.disp.*`、`aiIMG`、`upgrade_firmware`；移除 SD 上的第三方密钥/令牌；平台只认本平台签名 OTA。
7. **按键安全**：支持动作白名单仅 `next, previous, play_voice, sync_now, show_battery, start_provisioning, nothing`，后端拒绝其他值；默认 KEY short `next` / double `play_voice` / long `start_provisioning`，BOOT short `sync_now` / double `show_battery` / long **`nothing`**，PWR 不映射。`KEY` 长按配网须屏幕安全确认；**BOOT 长按绝不配网、绝不进下载模式**。
8. **供电/传感器稳健性**：电池为默认安装形态；AXP2101 读取有超时/重试保护，失败可省略/`null` 电量字段并记错误，不阻塞 sync 或伪造读数；同时实现 battery 与 USB/充电策略；电池接入差异可能影响串口探测；无 RTC，时间只靠双 SNTP（ADR-0002）。
9. **显示 wire 约定**：E6R1 800×480 4 bpp、192,032 B 与线上 nibble 色号不变（0 黑、1 白、2 黄、3 红、5 蓝、6 绿；4、7–15 禁止）。预览/模拟使用反射校准色 `#1d1d1b/#f2eee4/#e8c53a/#ae392d/#2e5a8d/#377753`，非纯 RGB 原色；`payload` 永不写 RGB。

## 后果

- 分区、回滚自检、签名算法与证书束均需在真实 ESP-IDF 6.1/硬件上验证；文档不代表已完成。
- 固件体积接近双槽预算，必须控制依赖并对固件签名、校验与电源失败路径做异常测试。
- 设备升级失败不得破坏旧槽与旧画面；`trial_ok`/稳定窗口后才在 `firmware_rollout_devices` 记成功。
- 公钥轮换/回收策略需在 Phase 0 定稿；私钥、真实 OTA 包与签名材料不进仓库。
