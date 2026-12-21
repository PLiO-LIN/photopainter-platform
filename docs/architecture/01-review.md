# PhotoPainter 云端相框平台 — 架构与实施评审 v1.1

- 日期：2026-12-22
- 状态：**已批准，实施契约 v1.1**。本文件描述目标架构、范围与验收口径，不代表功能已经实现；实施进度以仓库根维护的 `PROGRESS.md` / `MORNING_REPORT.md` 为准。
- 关联文件：[设备—云端协议 v1.1](02-device-protocol-v1.md) · [数据模型与配额 v1.1](03-data-model-v1.md) · [设计参考](../design/DESIGN-gemini.md)
- 事实标注：**【实】**= 本机日志、官方源码或服务器只读检查确认；**【验】**= 需上机实测；其余为设计/实施契约。

## v1.1 批准记录（2026-12-22）

**v1.1 Approved（2026-12-22）**。本版本把 v1.0 的开放草案收敛为已批准的实施方案，是后续实现、验收与变更评审的基线。

- 架构决策记录（均为 Accepted）：[ADR-0001 技术栈与内存](../adr/0001-stack-and-memory.md) · [ADR-0002 入口、TLS 与时间引导](../adr/0002-network-entry-and-time.md) · [ADR-0003 固件分区、备份与回滚](../adr/0003-firmware-partition-ota-rollback.md) · [ADR-0004 存储、配额与保留期](../adr/0004-storage-quota-retention.md) · [ADR-0005 AI 路线与提供商适配器](../adr/0005-ai-route-and-provider-adapters.md) · [ADR-0006 无 Key 回退与如实状态](../adr/0006-no-key-fallback-honest-states.md) · [ADR-0007 设计系统与无头部署运维](../adr/0007-design-system-and-headless-ops.md)

**v1.0 → v1.1 主要变更**

1. **入口与时间**：公开入口改为独立 HTTPS `:11400` 的根路径 `https://<SERVER_HOST>:11400/`（使用根路径、无旧版前缀），Nginx 新增独立 `:11400` server block 反代 `127.0.0.1:8140`，绝不改动现有 443/80；`PUBLIC_BASE_URL` 保持可配置。云端时间引导只保留双 SNTP（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试），删除 HTTP 时间接口；AP 强制门户是唯一本地 HTTP 例外。
2. **技术栈与内存**：确定为 FastAPI + React 19/Vite/TypeScript/Tailwind/Radix + PostgreSQL 16（独立 database/role）+ Redis + Celery；仅使用 Pillow + NumPy，不引入额外 CV 库；uvicorn workers=1、Celery concurrency=1、max-tasks-per-child=50、systemd `MemoryMax`；默认本地存储（20 GiB 软上限、2 GiB 安全余量）+ 可切换 COS。
3. **固件与设备生命周期**：Cloud 模式采用双 OTA 槽 `0x5F0000` + 4 MiB assets，首次切换前完整备份并 USB 重刷；停用官方第三方 OTA 与原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`，移除 SD Ark 密钥；修复 `BOOTLOADER_SKIP_VALIDATE_ALWAYS` 与回滚自检；已绑定设备重新配网只更新 Wi-Fi 与服务地址并保留 `device_token`；首次认证成功的 `POST /device/v1/sync` 才关闭 enrollment；明确电池常态安装、AXP2101 重试保护与电源状态机。
4. **已冻结的默认值**：语音 ≤60 s、图片 ≤25 MiB、音频 ≤10 MiB；离线缓存默认 8、最大 20；`sleep_poll_minutes` 默认 30，取值 0/15/30/60/120/240/360；刷新最小间隔 15 分钟（电池默认 360、USB 默认 60）；上传自动压缩默认 OFF（开启时最长边 4096 px、JPEG Q90）；配额默认 2 GiB、无限为 `-1`；`display.widgets.battery.mode` 为 `always|low_only|hidden`（默认 `low_only`）；`dnd.allow_critical` 默认 false。
5. **数据与语义**：确认配额记在上传者 `owner_user_id`，匿名 NFC 上传归设备 owner；v1 不引入相册级成员表，仅设备级角色 + `device_albums`；TTS 生成状态挂在 `voice_clips` + `audit_logs`，`ai_generation_jobs` 仅 `image|card`；`firmware_rollout_devices` 为唯一 OTA rollout 目标/状态明细表；提醒在线即时、睡眠等下次唤醒/轮询，可选主动唤醒纳入最早到期提醒；保留期为遥测原始 30 天、小时聚合 365 天、同步日志 30 天、播放历史 90 天、审计 180 天、回收站 14 天；禁用/删除用户立即撤销会话与 token，对象异步清理，保留脱敏审计。
6. **默认按键**：`KEY`（KEY1）长按 `start_provisioning`（需屏幕安全确认）；`BOOT` 长按不得触发配网或进入下载模式（默认 `nothing`）。
7. **外部能力与 AI**：默认天气为 Keyless Open-Meteo（带提供商抽象）；核心能力无需第三方 Key；付费 provider 用管理员加密配置并以 mock/contract tests 验证，未配置时如实提示；AI 路线为小智 v0.9.9 单模块 + 外部 ASR/LLM/TTS API（无本地 FunASR、全局单人设）+ `mcp-endpoint-server` 受控部署，网页助手 `POST /ai/chat`（SSE）共用工具白名单/队列/审计。
8. **分期口径**：Phase 1–4 的最终交付范围以 §9.0 的 v1.1 补遗为准；原分期叙述与验收闸门继续保留，冲突处以补遗为准。

---

## 0. 一页结论

### 0.1 推荐方案

做一套**轻量、单机部署、模块化单体**的私有云相框平台：

| 层 | 推荐选型 |
|---|---|
| Web 前端 | React 19 + TypeScript + Vite + TanStack Query/Router + Tailwind CSS + Radix 原语；PWA/H5 同一套代码 |
| 后端 | Python 3.12 + FastAPI + Pydantic v2 + SQLAlchemy 2 + Alembic + psycopg 3 |
| 异步/定时 | Redis 7（仅本机）+ Celery worker + Celery beat |
| 数据 | 复用现有 PostgreSQL 16 实例，独立 database + 最小权限 role，不碰现有站点库 |
| 媒体 | Pillow + NumPy 做合成与 E6 抖动（**不引入额外 CV 库**）；FFmpeg 做音频归一化与 TTS 转码；图像处理全部在服务端 |
| 存储 | `StorageBackend` 抽象：本地目录为默认（物理软上限 20 GiB、安全余量 2 GiB），腾讯云 COS 为可切换驱动；对象元数据入库，管理员可切换写入并迁移 |
| 部署 | 独立 Nginx HTTPS `:11400` server block（根路径 `/` 反代 `127.0.0.1:8140`，不改现有 443/80）+ systemd + Python venv + 静态 SPA；不引入 Docker |
| 小智 AI | Phase 4 接入：`xinnan-tech/xiaozhi-esp32-server` v0.9.9 **单模块** + 外部 ASR/LLM/TTS API，**无本地 FunASR、单人设**；`mcp-endpoint-server` 仅本机/内网受控部署；平台自建 MCP 接入点与执行队列 |
| 固件 | 在官方 2.5.2 / ESP-IDF 6.1 基础上新增独立 **Cloud 模式**（旧模式能装下则保留）；双 OTA 槽 `0x5F0000` + 4 MiB assets、E6R1 原始帧送屏、离线缓存、ES256 OTA、AI 连接信息 |

架构原则：**平台拥有期望状态、设备拥有实际状态，靠版本化同步对齐；平台是唯一控制面和唯一 OTA 面；浏览器预览与设备帧用同一条服务端渲染管线；设备只下载预烘焙帧与音频。**

**无 Key 基线**：本地存储、内置天气（默认 Keyless Open-Meteo，带提供商抽象）、农历、内置模板、设备协议、配额、NFC、HMAC Webhook、API Token 与 OTA ES256 都不需要第三方付费 key；付费 VLM/生图/TTS/LLM 等是可选增强，通过管理员加密配置接入，mock/contract tests 不依赖真实密钥。未配置 provider 时相关功能显示“未配置”和配置指引，不伪造成功。

### 0.2 已批准的关键决策

1. **技术栈与内存**：FastAPI + React 19 SPA + PostgreSQL 16（独立 database/role）+ Redis + Celery；媒体 Pillow + NumPy（不引入额外 CV 库）、FFmpeg；uvicorn workers=1、Celery concurrency=1、max-tasks-per-child=50、systemd `MemoryMax`；不引入 Docker（ADR-0001）。
2. **入口、TLS 与时间**：独立 HTTPS `:11400` 根路径 `https://<SERVER_HOST>:11400/`，无旧版前缀；Nginx 独立 server block 反代 `127.0.0.1:8140`，绝不改现有 443/80；`PUBLIC_BASE_URL` 可配置。云端时间只走双 SNTP（3 秒超时、2 次尝试），失败退避重试，绝不关闭证书校验；本地 AP 门户是唯一 HTTP 例外（ADR-0002）。
3. **存储与配额**：默认本地存储 20 GiB 软上限、2 GiB 安全余量，COS 为可切换 adapter；默认用户配额 2 GiB、无限 `-1`；**配额记在上传者 `owner_user_id`**，协作者上传计协作者，匿名 NFC 访客上传归设备 owner 并受 `guest_upload` 设置约束；v1 不使用相册级成员表，仅设备级角色 + `device_albums`（ADR-0004）。
4. **固件与分区**：先完整备份再首次 USB 重刷；双 OTA 槽 `0x5F0000`、assets 4 MiB；修复 `BOOTLOADER_SKIP_VALIDATE_ALWAYS` 与自检回滚；停用官方第三方 OTA 与原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`，移除 SD Ark 密钥（ADR-0003）。
5. **设备生命周期**：已绑定设备重新配网只更新 Wi-Fi/server_base_url 并保留 `device_token`；只有 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂才清除 token 并重新 enrollment；首次带 device_token 的认证 `POST /device/v1/sync` 成功后才激活并关闭 enrollment（详见协议 §2.3）。
6. **AI 与外部能力**：小智 v0.9.9 单模块 + 外部 ASR/LLM/TTS，无本地 FunASR，全局单人设；`mcp-endpoint-server` 受控部署；平台 MCP ≥12 个安全工具、网页 `POST /ai/chat` SSE 共用白名单/队列/审计；默认天气 Keyless Open-Meteo，付费 provider 加密配置 + mock/contract tests（ADR-0005、ADR-0006）。
7. **默认值、提醒与保留期**：采用顶部 v1.1 批准记录中冻结的默认值（刷新最小 15 分钟、缓存 8/20、语音/图片/音频上限、自动压缩 OFF 等）；提醒在线即时、睡眠等下次唤醒/轮询，可选主动唤醒纳入最早到期提醒；保留期按 30/365/30/90/180/14 天执行。
8. **分期**：按 Phase 1 → 4 推进，最终交付范围以 §9.0 补遗为准，原有验收闸门保持有效。

以上决策已生效，无待决项；剩余事项仅为需实机验证的假设（§10.3）与部署时按需配置的外部资源（§10.4）。

---

## 1. 已核实的事实基线

### 1.1 设备与现有固件【实】

| 项目 | 事实 | 对方案的约束 |
|---|---|---|
| 主控 | ESP32-S3 QFN56 v0.2，双核 240 MHz，Wi-Fi/BLE | 只用 2.4 GHz Wi-Fi；不能假设 5 GHz |
| 内存 | 8 MB Octal PSRAM @80 MHz + 内部 SRAM | 可放 192 KB 帧与解码缓冲，但 TLS/大图并存时仍需谨慎 |
| Flash | 16 MB，DIO 80 MHz；应用分区布局见下 | 槽位与 assets 必须重新盘算 |
| 屏幕 | 800×480 六色墨水屏，SPI 自写驱动；**无快速刷新** | 不做动画/视频；刷新耗时与闪屏必须写进交互等待态 |
| 显示缓冲 | `DispBuffer`、`RotationBuffer` 各 192,000 B；每像素 **4 bit**（不是 2bpp）；偶像素高 nibble，奇像素低 nibble | E6R1 直接使用这一格式；不要引入又一层量化 |
| 色号 | 0 黑、1 白、2 黄、3 红、5 蓝、6 绿；4 与 7–15 未用 | 服务端输出硬件色号；不要按常见的 0–5 顺序硬编码 |
| 音频 | ES8311 + ES7210，I2S 24 kHz，PA GPIO7；Opus 编解码，现有 Ogg 提示音，采样率可适配 | 语音作品用现有 Ogg/Opus 16 kHz 单声道链路；实机复核解码与音量 |
| 输入 | KEY=GPIO4、BOOT=GPIO0、PWR=GPIO5；红灯 GPIO45、绿灯 GPIO42；无音量键 | 按键可映射范围有限，PWR 不可当普通键映射 |
| PMIC / 传感器 | AXP2101（I2C 0x34）、SHTC3（0x70）；电池、充电、温湿度都在 I2C0 总线上；**电池为正常安装形态** | 电源状态机必须同时覆盖电池 + USB/充电策略；AXP2101 读取要有超时/重试保护，失败不得阻塞 sync/刷屏；电池接入时串口探测行为可能不同，需分别记录；SHTC3 温度源码有固定 `-4°C`，是否校准【验】 |
| RTC / 时间 | 未发现 PCF85063 等 RTC 驱动；原固件无 SNTP，时间曾依赖小智 OTA 的 `server_time` | Cloud 模式新增双 SNTP 时间引导（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试）；无 RTC 时断电后时间会丢，影响日程，属【验】 |
| 存储 | SD 卡约 16 GB；当前固件把 SD 挂载作为所有模式启动前提 | 离线帧/音频/旧模式资源在 SD；SD 故障应有明确降级和提示，不能让设备静默变砖 |
| 当前模式 | NVS `PhotoPainter`：`PhotPainterMode` 1 Basic / 2 Network / 3 小智 / 4 选择页；`Mode_Flag` 只是选择闸门 | 新增 Cloud 模式不能破坏旧模式选择；`Enter ... mode` 日志才是当前模式 |
| 当前配网 | 旧 Network 模式 AP `esp_network`，固定口令（不在公开文档记录），无强制门户/DNS，需手动访问 `/index.html`；`/dataUP` 无鉴权直写 BMP | Cloud 模式另做自助配网门户；旧模式只保留兼容 |
| 当前云通道 | Basic/Network 无自有云心跳/配置/拉图/推送/OTA；联网只在小智模式：小智 OTA → MQTT/WS、MCP JSON-RPC；另有明文天气与 SD 明文 Ark 生图 key | 不能靠“给旧 HTTP 加几个接口”完成；需新固件模式 |
| 当前 OTA | 小智 `Ota::CheckVersion` → `esp_ota_*`；默认 OTA URL 指向官方 `api.tenclass.net`，NVS `wifi.ota_url` 可覆盖；无独立签名校验 | 新平台必须接管 OTA URL 和签名验证；不要让设备同时受两套 OTA 控制 |
| 小智配置 | OTA 返回 MQTT/WebSocket 地址；本地工具含 `self.disp.*`、`aiIMG` 等；当前音频/唤醒/音量在固件 | AI 工具统一改走平台；小智只负责语音链路，不直接控制相框状态 |

**现有固件尺寸（硬约束）【实】**

- 合并固件 8,949,619 B 不是 OTA 镜像；其中应用镜像约 **3,558,768 B（3.39 MiB）**，结束在约 `0x384D6F`。
- 当前 `ota_0` 从 `0x20000` 开始、长 `0x3F0000`（4,128,768 B，3.94 MiB），余量只有约 **0.54 MiB**。
- `assets` SPIFFS 从 `0x800000` 开始、长 8 MiB，实际只写了约 0.56 MiB。
- 结论：新增独立 Cloud 模式（HTTPS/TLS、缓存、任务状态机、E6 流式校验等）前，应把 assets 缩到 4 MiB，把两个 OTA 槽扩到各 `0x5F0000`（6,225,920 B，约 5.94 MiB）；见 §10.2。首次切换分区必须 USB 整片刷写，旧分区下的 OTA 做不到。

**源码层面已确认的关键入口**

- 原始帧显示：把校验后的 4bpp 帧写入 `EPD_GetIMGBuffer()` 返回的 `DispBuffer`，持现有 GUI/墨水屏互斥锁，然后调用 `EPD_Display()`。**不要用 `EPD_SrcDisplayCopy()`**：它写 `RotationBuffer`，而 `EPD_Display()` 会先用 `DispBuffer` 重新旋转并覆盖。
- 帧缓冲加载/刷新应在独立 192 KB 暂存区完成整帧校验后再提交，避免下载中断把屏幕刷成花屏；与轮播、AI 天气、MCP 触发的刷新用一个队列串行化。
- `EPD_LoopBusy()` 当前无超时；刷新时间、BUSY 超时、失败恢复需实测并补保护。
- 应用对刷屏任务没有统一状态机；新增云端模式需要 ref-count/忙标志/幂等与 `plan_id`，避免旧任务覆盖新图。
- 现有 `aiIMG` 会把 SD 卡上的 SD 明文 Ark key 打到日志；新方案一律由平台代理调用 AI，设备端删除这些密钥。

### 1.2 共享主机与网络基线（脱敏）【实】

- 主机：无 Docker 的共享 Linux 主机，**4 vCPU / 3.6 GB RAM**，约 **33 GB** 磁盘可用；Ubuntu 24.04 LTS。检查为只读，不记录主机地址或登录方式。
- 已有运行环境：PostgreSQL 16（本机可用，`127.0.0.1:5432`）、Nginx、Python 3.12、Node 24、FFmpeg；**没有 Docker，也不引入 Docker**。Redis 为平台新增的本地依赖，按独立单元/内存上限运行。
- 共享约束：同机还有与本项目无关的既有站点和服务。**不得修改、重启或挤占这些站点**，尤其是既有 `:443` 与 `:80` 配置、共享上游和证书配置；本平台只新增独立资源：非 root 服务账户、独立 database + 最小权限 role、独立 `/srv/photopainter` 目录、独立 systemd 单元，以及独立 HTTPS `:11400` Nginx server block。
- 内存与资源：3.6 GB 为全机共享内存。API/Worker/Beat（及 Redis）必须设置 systemd `MemoryMax`/`MemoryHigh`；uvicorn workers=1、Celery concurrency=1、max-tasks-per-child=50；**不部署本地 FunASR/ASR 模型**，小智走单模块 + 外部 API；内存预算见 §3.4。
- 存储：默认本地盘，平台物理软上限 **20 GiB**、磁盘安全余量 **2 GiB**；COS 是可选适配器，默认不启用。需在 Phase 0 实测并留出共享主机余量。
- 公网入口：**本平台独立 HTTPS `:11400` server block**（`https://<SERVER_HOST>:11400/`），根路径 `/` 提供 SPA 并反代 `/api/v1/...`、`/device/v1/...`、`/healthz` 等至 `127.0.0.1:8140`；使用根路径、无旧版前缀，不占用或改写现有 443/80。
- HTTPS 证书：入口使用**短时 IP SAN 证书**（无固定真实域名），由独立的 renewal timer 续期。证书实际路径、序列号、续期命令与 timer 名称只记录在 **server-only runbook**，不进入公开仓库；平台必须监控证书到期时间与续期失败并告警。设备端必须带受信任根证书并校验证书与主机名，不能关闭 TLS 校验。
- 安全基线：本次文档修订未改服务器；部署凭据、主机访问凭据与证书材料只保存在服务端。上线前按 server-only runbook 轮换检查期间使用的访问凭据并改为密钥登录；平台应用使用单独的非 root 服务账户和最小权限数据库角色。

### 1.3 官方固件里可直接复用的东西

- 显示、抖动、字体绘制、SD 卡、按键、PMIC、SHTC3、音频 codec/Opus、Wi-Fi provision、小智协议等已有实现或依赖。
- 但“复用”不等于“原封不动”：显示入口要新增 raw frame；网络要新增 Cloud mode；时间要新增 SNTP 引导；任务要新增队列/超时；OTA 要新增签名与健康检查；旧明文 key 要移除。**这是一次固件结构改造，不是小补丁。**

---

## 2. 范围、非目标与产品原则

### 2.1 本期要交付的完整能力（按功能组）

1. **多用户与配额**：超级管理员/普通用户；开放注册/邀请码/管理员建号（可配置）；个人资料、独立图库、独立配额与覆盖值；回收站与自动释放。
2. **设备与配网**：AP 强制门户配网（2.4 GHz、扫描、密码、高级服务器地址、失败重试）；6 位配对码 + 二维码注册/绑定；多设备、重命名、分组；邀请协作与角色权限。
3. **图库、相册与媒体**：多文件/拖拽上传、上传可选压缩、EXIF/拍摄信息、标题/故事、标签/搜索/收藏/点赞、多相册、跨设备复用；VLM 评分/标签/文案；生成式 AI 图片与增强。
4. **E6 创作台**：裁切/旋转/翻转/缩放/焦点、色彩与对比度、六色模拟实时预览、FS/Atkinson 等抖动；模板与信息叠加、标题/故事/语音；服务端渲染 E6 帧，所见即所得。
5. **播放与排期**：按电源状态（电池/USB）设置固定间隔、每日多时段或仅手动；夜间勿扰；分时场景；多相册加权混合、顺序/随机、今日优先与历史不重复；单张锁定；限时空投/彩蛋/节日主题；离线缓存 N 张与断网兜底；定时语音播报/提醒。
6. **空投、留声与互动**：网页/H5 上传与图库选图空投；文字留言、留声照片、独立语音；插队下一张、限时霸屏；来源角标；手机 NFC 一碰链接（免登录上传页/当前故事页）。
7. **AI 小智与语音**：自部署/自定义小智地址；AI 开关、免唤醒/按键触发（按供电状态）、音量/麦克风、人设/音色/语速；语音切图/换相册/收藏/锁屏/调音量/设提醒/问信息；照片故事与播报；语音生图；MCP 工具与平台执行器。
8. **内容与外部能力**：天气与穿衣建议、本地 SHTC3 温湿度、日历/农历/纪念日、电量与充电；公共内容订阅（每日艺术/语录/热榜/自定义源）；API Token、入站 Webhook、NFC 快捷链接。
9. **运维与后台**：用户/配额/存储配置；第三方 API 统一配置中心；设备数字孪生、遥测曲线、日志与报错告警、审计；OTA 版本上传、签名、灰度/分组推送、回滚观测；清理任务与健康状态。
10. **全站设计**：所有用户端、H5 公开页与管理端遵循 `DESIGN-gemini.md` 的风格规则，并做到可用、可访问、移动端适配。

### 2.2 明确的非目标与限制

- **不做视频、动图、快速刷新、全彩**：硬件 e-ink 不支持，预览里的“6 色”只是模拟色，实际受环境光与面板影响。
- **不保证睡眠设备的实时性**：电池深睡时没有可用下行链路。实时仅对“在线/常醒（USB 或 AI 会话中）”成立；其他情况是“排队，等下次唤醒/轮询检查”。为让“仅手动/推送触发”也能收到空投，电池模式默认每 30 分钟做一次**只检查队列、不换屏**的轻量轮询（可调/可关，需实测续航）；产品文案与语音答复不得宣称“已立即显示”。
- **不把音频会话、照片相册或 AI 密钥放在设备端/公共链接里**；不实现与本项目无关的社交网络/电商。
- **第一版不做原生 iOS/Android App**：使用响应式 Web/PWA；手机浏览器上传、拍照/录音即可。
- **不做任意用户上传代码模板/插件**：模板由平台内置并经版本化 schema 配置，避免安全与还原度不可控。
- **不做私有云多租户/SaaS 计费**：是单实例、单管理员域内的多用户平台，不引入组织/计费系统。
- **语音会话不默认录音存档**：只保存工具调用日志、必要的状态变化与用户主动创作的语音。

### 2.3 必须坚持的五条不变量

1. **单一状态源**：设备的期望配置、播放计划、锁定、音量、DND、AI 开关都在平台有版本化记录；设备上报已应用版本/回执。小智/第三方都不能绕过平台改状态。
2. **单一执行面**：Web、API、Webhook、NFC、语音 MCP 全部进入同一个 `Command/Playback/Schedule` 领域服务与设备队列；同一幂等键只生效一次。
3. **单一 OTA 面**：只有平台发布固件；关闭小智服务端的固件自动升级与设备端直连第三方生图/OTA 路径。
4. **先校验后生效**：配置 schema 校验；阈值/配额事务；E6 整帧 CRC；OTA SHA-256 + 签名 + 自检；失败保留 last-known-good，不把屏幕/设备刷死。
5. **所见即所得**：最终预览与设备 E6 帧来自同一服务端渲染管线、同一调色板、同一模板/字体版本；浏览器本地只做轻量交互草稿，不用第二套算法承担最终结果。

---

## 3. 技术栈与整体架构

### 3.1 为什么是 Python/FastAPI + React SPA

- 服务器已有 Python 3.12、PostgreSQL 16、FFmpeg、Nginx；无需 Docker 或新数据库引擎。
- 图像处理、EXIF、VLM/TTS/生成式 AI 适配器、小智服务端都在 Python 生态；减少跨语言运维面。服务端图像处理只依赖 **Pillow + NumPy**（明确不引入额外 CV 库），音频使用 FFmpeg。
- **服务端是渲染权威**：六色量化/抖动/模板排版/字体栅格化都在 Python 侧完成，浏览器只显示服务端返回的精确预览。这样避免 JS 与 Python 两套浮点/色彩算法产生偏差，也避免 `node-canvas` 与浏览器字体栅格差异；图像工作不在设备端或浏览器端重复实现。
- React SPA 对个性化编辑器、拖拽排序、移动 H5、PWA 和高度定制的设计系统更合适；管理端同一 SPA、同一设计系统，不做另一个风格的后台模板。
- 不选 Next.js SSR：这是登录后的工具型产品，SEO 无价值，SSR 反而多一个 Node 进程与缓存/鉴权复杂度；静态 SPA + Nginx 足够。

**已定路线**：不采用全 TypeScript 后端或 Node 全栈。Python 仍是图像、AI 适配与小智接入的必要运行时，避免第二个后端运行时增加共享主机内存与运维面。

### 3.2 逻辑模块（一个代码库、可分别运行 API / Worker / Beat）

| 模块 | 责任 |
|---|---|
| Identity & Access | 登录、会话、邀请码、角色、CSRF、API Token、审计上下文 |
| Quota & Storage | 对象元数据、配额预留/结算/台账、本地与 COS 驱动、回收站、清理 |
| Media | 上传校验、EXIF/地理位置、压缩、缩略图、标签/搜索、AI 分析结果 |
| Studio / Render | 编辑配方、模板注册表、字体、文字、传感器/天气数据 → 预览 PNG、E6R1 帧；确定性缓存键 |
| Albums & Playback | 相册、设备相册关联、排序/权重/去重、当前计划、锁定、播放历史 |
| Devices & Config | 注册、绑定、成员、分组、期望配置与版本、数字孪生、遥测、日志、告警 |
| Delivery & Schedule | 空投、彩蛋、霸屏、语音播报、提醒、下次唤醒计算、命令队列 |
| AI Gateway | VLM 评分/文案、图像生成、TTS 适配器（OpenAI-compatible 可选）、提示词模板、Provider 配置（密钥加密）、用量与错误；mock/contract tests 不依赖真实 key |
| MCP / Voice | 供小智调用的 ≥12 个安全工具集；网页文字助手 `POST /ai/chat`（SSE）复用同一工具白名单/队列/审计；小智单模块连接信息、全局单人设；只产生平台命令，不直接碰硬件 |
| OTA & Fleet | 固件发布、签名、灰度、分组推送、状态跟踪、回滚观测；唯一升级面 |
| Integrations | 内容订阅（SSRF 防护）、默认 Keyless Open-Meteo 天气/地理编码（可换 provider）、公开 NFC 页、HMAC Webhook、API Token |
| Admin / Ops | 用户/配额/存储/集成配置、用量统计、字段化素材/字体登记、证书到期监控、健康、审计、清理和告警 |

**为什么不拆微服务**：一台 4C/3.6 GB 主机、单设备起步、多用户但私有；模块化单体 + 独立 worker 进程足够，事务和部署简单，避免 NATS/Kafka/多套数据库。若将来设备量增大，`Render/Delivery/OTA` 已经按模块隔离，可拆出。

### 3.3 运行拓扑

```
                        Internet / 局域网
                                │  HTTPS :11400（独立 server block；短时 IP SAN 证书）
                    ┌───────────▼────────────┐
                    │  Nginx :11400           │
                    │  / → SPA 静态/路由回退  │
                    │  /api/v1/ → 127.0.0.1:8140
                    │  /device/v1/ → 127.0.0.1:8140
                    │  /f/{token}, /d/{token} → SPA
                    │  /healthz、/mcp/... → 仅内部/受限
                    └───────────┬────────────┘
                                │  现有 :443 / :80 配置保持不动
              ┌─────────────────▼─────────────────┐
              │ FastAPI（uvicorn，workers=1）       │
              │  Web API / Device HTTP / WS(门铃)  │
              │  Auth / Quota / Config / Playback  │
              │  OTA / MCP provider / Webhook      │
              └───────┬─────────┬─────────┬───────┘
                      │         │         │
              ┌───────▼──┐  ┌───▼────┐  ┌─▼──────────────┐
              │ Postgres │  │ Redis  │  │ Celery Worker  │
              │ 16 独立库 │  │ 队列/  │  │ 图像/AI/TTS/OTA │
              └──────────┘  │ 缓存/  │  │ 清理/爬取/告警  │
                            │ 限流   │  └─┬──────────────┘
                            └────────┘    │
                                          ├─ Celery Beat（调度扫描）
                                          ├─ 本地盘 /srv/photopainter/data
                                          └─ 或 Tencent COS（StorageBackend）
```

**进程与目录约定**

- 公开入口：`https://<SERVER_HOST>:11400/`，根路径 `/` 提供 SPA；`/api/v1/...`、`/device/v1/...`、`/healthz`、`/f/{token}`、`/d/{token}` 全部在根下，**使用根路径、无旧版前缀**。`PUBLIC_BASE_URL` 默认该基址且保持可配置，未来迁移域名或子路径时不改协议；同一来源下 cookie 路径、静态资源基路径、配对二维码与 `claim_url` 都按 `PUBLIC_BASE_URL` 生成。
- 服务端口：`127.0.0.1:8140`（API，仅本机监听）；Redis 仅本机；Celery 只连本机 Redis/DB。Nginx 的独立 `:11400` HTTPS server block 负责 TLS 终止并反代到该端口。
- 代码与数据：`/srv/photopainter/{releases,venv,data,backups}`；`/etc/photopainter/env` 仅服务账户可读；数据目录独立于 Web 根。上传文件绝不直出 Nginx root，避免路径穿越与未授权访问。
- systemd：`photopainter-api.service`、`photopainter-worker.service`、`photopainter-beat.service`；每日/每周备份 timer（DB 逻辑备份 + 对象清单校验 + 关键元数据）。`Restart=on-failure`、journald 日志轮转，并为各单元设置 `MemoryMax`（配合 `MemoryHigh`），初值按 §3.4 预算，Phase 0 实测后收紧。
- Nginx：**只新增独立 `:11400` HTTPS server block**，先备份并用 `nginx -t` 校验；**绝不修改现有 `:443` / `:80` server block、location 或共享上游**。上传大小、超时、WebSocket upgrade、`X-Forwarded-*`、HSTS（仅作用于本独立 block）按本服务单独配置。现有站点保持不变。
- **开发/生产迁移**：发布用 `/srv/photopainter/releases/<timestamp>` + `current` 软链切换；Alembic 迁移需向后兼容（expand/contract），不自动删列；数据库与对象存储备份先行。
- 审计与日志：应用 JSON 日志带 `request_id`、`device_id`、`user_id`；secret、token、口令与原始音频不写日志；journald + 轮转。健康检查 `/healthz` 只给内部与管理员摘要。平台监控证书到期与续期失败（证书细节只在 server-only runbook）。

### 3.4 资源与容量预算（估算，非承诺）

| 项目 | 预算 | 备注 |
|---|---|---|
| 共享主机既有服务 | 不挤占其内存/配置 | 同机其他站点；不修改其配置，不重启无关服务 |
| 我们的 API | 约 250–400 MB | uvicorn **workers=1** + Pydantic/SQLAlchemy；设置 systemd `MemoryMax` |
| Celery worker + beat | 约 350–600 MB 峰值 | **concurrency=1、`--max-tasks-per-child=50`**；大图解码串行，单元设置 `MemoryMax` |
| Redis | 约 30–80 MB | 仅本机 queue + 短期缓存；开启 AOF 但不是唯一数据源；设 `MemoryMax` |
| PostgreSQL 增量 | 约 100–300 MB | 新 DB/role；共享现有实例；遥测原始 30 天、小时聚合 365 天 |
| 合计 | **约 0.8–1.4 GB** | 加小智单模块 + 外部 API 预计再 +300–600 MB；3.6 GB 为共享内存，需上线前实测；**不部署本地 FunASR** |

- 磁盘：平台数据目录物理软上限 **20 GiB**（可配），剩余给系统安全余量 **2 GiB**；用户配额 80%/95% 预警、100% 拦截。磁盘低于安全余量时，即使个人未满也拒绝新上传并告警。
- 用户默认 **2 GiB**，无限为 **`-1`**；管理员可逐用户覆盖；回收站中的对象仍计入配额（默认 14 天），彻底清理后才释放。配额记在上传者 `owner_user_id`，匿名 NFC 访客归设备 owner。
- 渲染缓存不得无限增长：按 last_used_at/保留策略清理；资产被编辑/删除或配置变更后，旧 E6 帧进入可回收；完整规则见数据模型文档。

---

## 4. 核心用户旅程与状态语义

### 4.1 首次配网与绑定

1. 设备进入 Cloud 模式且未配网：开 **2.4 GHz 配网热点** `PhotoPainter-XXXX`（WPA2；随机口令显示在屏幕与二维码中，不再使用官方旧模式 `esp_network` 的固定口令）；提供 DNS 劫持/强制门户与 `http://192.168.4.1` 手动入口。这是设备本地行为，也是唯一允许的 HTTP 例外。
2. 手机加入热点 → 自动弹出门户（失败则按屏幕地址手开）→ 扫描附近 2.4 GHz Wi-Fi → 输入 Wi-Fi 凭据并测试。高级项可填/确认 `server_base_url`（默认 `https://<SERVER_HOST>:11400`，根路径、仅 HTTPS），其他高级项默认隐藏。
3. 设备连上 Wi-Fi → **双 SNTP 校时**（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试；失败退避重试，不关闭 TLS 校验、不提供 HTTP 时间接口）→ 校验平台 TLS（`<SERVER_HOST>:11400`）→ `POST /device/v1/enroll`。首次 TLS 依赖 SNTP 得到的可信时钟。
4. 设备屏幕显示 **6 位配对码 + 二维码**（含一次性绑定链接与短时 claim token）；二维码是标准 HTTPS 链接（`https://<SERVER_HOST>:11400/pair?t=…`），系统相机/微信扫一扫都打开同一 H5 配对页（首版用账号+登录凭据/邀请码；不接微信 OAuth，微信内一键登录需公众号/开放平台资质，可后续加）。未登录用户扫码先登录/注册，再确认“绑定这台设备”。6 位码只作短时人工录入，限尝试次数与 TTL。
5. 用户确认（accept）后平台创建 `devices`（`status=pending`）与 `device_state`，把操作者设为 owner；设备轮询 `enroll/status` 取得 `device_token`。**此时 enrollment 仍开放**：若响应丢失，设备可继续轮询，服务端可重发/轮换 token（旧 token 立即失效）。设备将 token 写入 NVS 后发起首次带 token 的 `POST /device/v1/sync`；**只有该首次认证 sync 成功**，才把设备置为 `active`、关闭 enrollment 并令 `enrollment_token` 失效。之后进入正常工作。
6. 后续在网页“设备 → 重新配网”或长按 **KEY**（需屏幕安全确认）可再次进入热点模式。**已绑定设备重新配网只更新 Wi-Fi 与 `server_base_url`，保留 `device_token`，不新建 enrollment、不重新绑定**；只有收到 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂才清除 token 并重新 enrollment。**BOOT 长按不触发配网，也不得进入下载模式。**

细节、字段与安全要求见 [协议文档](02-device-protocol-v1.md)。

### 4.2 一次“上传 → 设备显示”的有效旅程

1. 用户上传图片（个人图库或直接空投目标设备）→ 配额预留 → 校验/入库 → 生成原图对象、缩略图、EXIF、可选自动压缩；如开启自动增强则异步排队 VLM/评分/文案。
2. 用户选图 → 创作台：非破坏式编辑配方（裁切/焦点、旋转、色调、抖动/调色板）→ 服务端预览（与最终同一管线）→ 可选叠加模板与文字/语音/故事 → 保存/投送。
3. 平台在适当时刻计算 `display_plan`：优先活动中的限时霸屏/彩蛋，其次空投插队、用户锁定，再按播放策略与场景、历史去重、电源状态/勿扰时段选下一张。选出 asset + edit version + template + widget data，生成 E6R1 帧并缓存；视频类/动态数据需要即时压入，例如 SHTC3 温度。
4. 设备按自身唤醒策略醒来 → `sync` 上报电量/温度/网络/已应用版本/回执 → 收到配置（如有更新）、frame 描述符/待渲染 job、音频、OTA（如有）。然后从短时签名 URL 下帧/音频，校验后送屏；不回传大文件到 API。
5. 设备回执 `plan_applied` / 音频/命令状态；平台更新数字孪生和播放历史。若设备超时未回执，UI 显示“已发送，等待设备确认”，不能伪造“已完成”。

### 4.3 三种“实时”要分清

| 设备状态 | 是否连着平台 | 空投/换图/调音量/提醒的行为 | UI 文案 |
|---|---|---|---|
| USB 供电在线 / AI 会话在线 / 手动唤醒活跃 | 可选 WSS 门铃 + HTTPS | 平台写期望状态 → WSS 发 `sync_now` → 设备立即 sync → 刷新/应答（墨水屏仍要十几秒级） | “已送达，刷新中”；成功后“已显示在相框” |
| 电池深睡，下次唤醒/轮询检查在可预期时间 | 否 | 写到待同步队列；设备按计划换图时刻或按 `sleep_poll_minutes`（默认 30 分钟；可选 0/15/30/60/120/240/360，0=关闭）轮询醒来执行；仅检查不换屏 | “已排队 · 预计 19:30 检查时生效 / 下次唤醒时生效”（时间来自上次同步） |
| 离线/关机/无 Wi-Fi | 否 | 排队到过期；过期给出告警（例如“插队下一张”可设较短 TTL） | “设备离线，尚未送达” |

- WebSocket 只做**唤醒门铃**（`sync_now`），不承载第二个状态机；设备收到后仍以 `POST /sync` 返回的版本化状态为准。这样线上/线下只有一条状态语义。
- 任何“下一张/锁屏/彩蛋”都带 `priority`、`expires_at`、`idempotency_key`。用户能取消尚未执行的排期；已经显示过的只能记录历史。
- 电量、温湿度和升级进度是“最近上报值”，UI 必须带 `last_seen_at`；不能把深睡设备显示成实时在线。

### 4.4 空投、留言、留声与限时霸屏

- **空投**：选设备 + 图片（或从图库）+ 文字 + 可录语音；默认“下一次唤醒插队展示一次”。可勾选“限时霸屏至某时间”；也可以在彩蛋日历预约某天。空投来源在画面/故事页显示角标（`来自 小林的空投`/`来自 Webhook`/`来自 NFC`），可在模板开关里隐藏。
- **留声照片**：图片 + 标题 + 故事文案 + 语音（录音或 TTS），播放顺序由配置决定（先出图再播放/按键播放）；语音复用在线的 Ogg/Opus 播放链路。
- **语音消息/定时播报**：独立语音片段 + 可选文字；用于早安/提醒/问候。提醒是独立 `scheduled_announcements` 表。送达语义：**USB/常醒且 WSS 在线时到点即尽快送达（通常为下一次 sync/门铃）；睡眠设备不保证准点，只能在下一次定时唤醒或轮询时执行**。可选“主动唤醒”开关（默认关；全局 `reminders.proactive_wake_enabled` 与单条 `wake_device` 同时开启才生效）把**最早一条到期提醒**纳入 `next_sync_at`（`next_sync_reason="reminder"`），让设备在提醒时刻附近醒来取播；仍不承诺秒级准点或离线可响。UI 必须如实显示每条的生效方式与预计时间，不得笼统写“准点提醒”；若未来要求硬件级准点闹钟，需本地 RTC/定时唤醒增强并实测。
- **彩蛋/节日主题**：预约事件（日期/时间窗）、图片/模板/文案/语音的组合；到点优先于常规轮播；结束自动回常规计划。
- 空投的图片若由登录协作者上传：由其配额支付；若来自无登录的 NFC 访客：资产归设备 owner（`owner_user_id=device.owner_user_id`）、占用 owner 配额，并受 `guest_upload` 设置、分享链接 `enabled/expires_at/max_uses` 与 owner 剩余配额共同约束。页面明确告知 owner 的设置与限额；具体资产归属/权限见 §6 与数据模型文档。

### 4.5 语音 AI 与控制（第四期）

- 设备语音链路交给小智：唤醒/按键说话 → xiaozhi 会话 → ASR/LLM/TTS → 回放。平台不重复做音频流。**已批准路线：`xinnan-tech/xiaozhi-esp32-server` v0.9.9 单模块 + 外部 ASR/LLM/TTS API，不部署本地 FunASR；全服务端共用一个人设，v1.1 不承诺每设备独立人设**（需要全模块/额外主机时另立 ADR）。
- 平台通过 `mcp-endpoint-server` 暴露外部 MCP 工具（受控部署，仅监听本机/内网）；小智调用→平台把意图变成 `CommandService` 的期望状态/命令；设备在线时用平台 WSS 门铃立即同步，离线则排队。**外部 MCP 的返回值只代表“已接受”，不代表屏幕已刷新**；工具结果明确返回 `queued/delivered` 与 `command_id`，模型照此措辞。
- **不走 xiaozhi 的设备控制 API，因为它依赖 MQTT 网关且不是我们固件的状态机**；更关键的是：Cloud 固件要移除/禁用官方固件原生的 `self.disp.*` 工具并改用平台（否则语音会绕过平台直接切图，平台数字孪生失真，甚至覆盖空投/锁屏）。原生 `aiIMG`、`upgrade_firmware` 一并停用；`aiIMG` 改用平台 AI，不再读 SD 明文 key。
- **AI 开关、唤醒方式、扬声器音量、麦克风开关由固件最终执行**（云端存期望值，设备应用后回执）。**人设、音色、语速、提示词**是 xiaozhi agent 的服务端属性；单模块只有一个人设。调研时最新 xiaozhi 服务端是 **v0.9.9**，不是固件的“小智核心 2.5.2”；两者是不同项目，需钉版本冒烟测试。平台侧 VLM/生图/TTS/LLM 通过可配置的 OpenAI-compatible 适配器接入管理员加密配置。
- **网页文字助手与语音同权**：`POST /ai/chat`（SSE）经平台 AI Gateway 调用外部 LLM，复用与 MCP 相同的工具白名单、命令队列、权限与审计；未配置可用 provider 时不展示假对话，要返回明确的“需要配置”状态与管理员指引。文字与语音产生的动作进入同一执行队列，返回值同样区分已排队/已送达/已显示。
- 安全：MCP 工具只允许读本设备状态/故事、切换相册/下一张、收藏、锁屏、调音量、设勿扰、设提醒/播放语音、请求生成卡片等**非破坏性操作**；不允许删除图库、解绑设备、改成员、升级固件、重置设备、读取其他设备内容。工具调用全部审计并限流。

---

## 5. 设备接入、媒体与渲染契约（摘要）

完整字段/错误码/二进制布局见 [设备—云端协议 v1](02-device-protocol-v1.md)。

### 5.1 通道划分

| 通道 | 用途 | 形式 |
|---|---|---|
| 配网门户 | Wi-Fi、服务器地址、测试连接 | 设备临时 AP + 本地 HTTP 强制门户（唯一 HTTP 例外） |
| 注册/绑定 | 设备换取配对码、用户认领、设备 token | HTTPS `/device/v1/enroll*` + Web 路由 `/pair` |
| 主同步 | 心跳/状态、配置、显示计划、命令与回执、OTA 提示 | HTTPS `POST /device/v1/sync`（主入口） |
| 拉媒体 | 下载 E6R1 帧、音频 | 短时签名 URL（本地 HMAC 或 COS 预签名） |
| 遥测 | 电量/温湿度/网络/运行数据 | 可并入 sync；长醒时批量 `POST /device/v1/telemetry` |
| 异步回执 | 命令/帧/音频/OTA 的完成、失败、重试 | `POST /device/v1/ack`，下次 sync 也带未回执项 |
| 在线门铃 | 通知在线设备“状态变了，立刻 sync” | 可选 WSS `/device/v1/ws`，只发 `sync_now` 类通知 |
| OTA | 固件下载与上报 | 签名/哈希的 HTTPS 直链 + sync/ack 状态；唯一升级面 |
| 小智语音 | 音频会话与外部 MCP | xiaozhi WS；MCP 经 mcp-endpoint-server 回平台 |
| 公开 H5 | NFC 访客上传/看当前故事、配对认领 | 前端 `/f/{token}`、`/d/{token}`；后端 `/api/v1/public/f/{token}`、`/api/v1/public/d/{token}`；高熵 token 链接，限流与权限范围受限 |

所有云端路径均在根下（`/api/v1/...`、`/device/v1/...`、`/healthz`、`/f/{token}`、`/d/{token}`），**使用根路径、无旧版前缀**；设备本地 AP 门户是唯一 HTTP 例外。

### 5.2 鉴权与版本

- 配对后设备持有 256-bit 随机 `device_token`，仅存 NVS、仅在 HTTPS `Authorization: Bearer` 中发送；服务端只存哈希。**重新配网保留 token；仅 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂才清除 token 并重新 enrollment**；首次带 token 的认证 `POST /device/v1/sync` 成功后才激活并关闭 enrollment（详见协议 §2.3）。禁用/移除立即失效。
- 用户 Web 用 `HttpOnly; Secure; SameSite=Lax` 会话 cookie + CSRF 头；外部 API 用可撤销、带 scope 的 API Token（只显示一次，存哈希）。
- 每个请求带 `protocol` 与 `firmware_version`；配置带 `schema_version`；平台拒绝超出支持范围的老固件并给升级指引，不默默下发未知字段。
- 所有改变状态的请求带 `Idempotency-Key`/`request_id`；`plan_id`、`command_id`、`frame_id` 稳定可重放；设备重试不会重复刷屏/重复扣额。

### 5.3 E6R1 帧：服务端生成、设备零理解

- 帧固定为面板原生 **800×480，4 bpp，有效载荷 192,000 B**，总长 **192,032 B**；32 B 头（`E6R1` magic、版本、flags、宽高、bpp、编码、payload 长度/CRC32、frame_seq、header CRC32）。像素 nibble 顺序与现有 `EPD_SetPixel` 一致，色号为硬件色码（0/1/2/3/5/6）。
- 方向（0/90/180/270）由服务端在合成时旋转烘焙，设备永远只送 800×480 原生缓冲，不再调用 `Set_Rotation`/重抖。
- 设备下载到独立 192 KB 暂存缓冲 → magic/头 CRC/负载 CRC/长度/尺寸全部通过 → 持 GUI 锁复制到 `DispBuffer` → `EPD_Display()`。下载/校验失败保留当前画面并回执。
- 服务端缓存键由 `renderer_version + palette_profile + template_version + asset 原图 hash + edit_version/recipe_hash + widget 数据快照 hash + 设备配置版本 + 方向` 规范化哈希决定；同一输入必得同一帧。E6 帧按用户配额计入渲染缓存，并有 LRU/过期回收。
- 服务端六色模拟预览与设备最终帧同管线；**预览/模拟使用反射校准色 `#1d1d1b / #f2eee4 / #e8c53a / #ae392d / #2e5a8d / #377753`，不是纯 RGB 原色**（对应色号 0 黑、1 白、2 黄、3 红、5 蓝、6 绿）；E6R1 线上仍只写 nibble 色号，绝不写 RGB，实际面板色度以硬件实测为准。
- 抖动 Phase 1 做 Floyd–Steinberg（确定性、可复现）；Phase 3 加入 Atkinson 与参数预设（完整 E6 创作台见 §9.0）。后续增加算法必须更新 `renderer_version`，旧帧自动失效重渲染。

### 5.4 媒体管线

- 上传校验：大小/类型（仅常见栅格图像、音频）、魔数、像素炸弹防护、解码超时；不收 SVG/可执行内容；图片重编码后入库可清除异常载荷。
- 上传可选“适度压缩原图”：**默认 OFF**；开启时在保留视觉质量前提下最长边 4096 px、JPEG Q90，仍是 master；关闭则保存原文件并保留 sanitized EXIF。压缩前后大小/宽高入库并展示。图片单文件上限 **25 MiB**，音频 **10 MiB**（v1.1 冻结点，见 §8.2/数据模型）。
- 每个资产有一个非破坏式编辑基准与版本；原图永不覆盖。缩略图/预览/E6 帧都是独立对象，随资产删除进入回收站/清理。
- 音频上传（≤10 MiB）→ FFmpeg 归一化到 **Ogg/Opus 单声道 16 kHz，约 20 ms 帧，24–64 kbps，最长 60 s**（待用现有 Ogg 播放路径实机验证）→ 入库；录音原文件与设备派生文件的配额都记在“音频”。
- AI 分析与生成异步排队：VLM 标签/评分/文案/推荐裁切焦点；TTS 生成语音；文生图/图生图产出新资产（带 `origin=ai_generated`）。平台通过 OpenAI-compatible 适配器代理调用（管理员加密配置，可选 provider），设备/浏览器不持有第三方 key；默认无 Key 基线与 mock/contract tests 见 ADR-0005/0006。TTS 生成状态记在 `voice_clips` + `audit_logs`，不写入 `ai_generation_jobs`。

### 5.5 OTA 与回滚（摘要）

- 平台上传固件 → 校验版本/大小/SHA-256 → 生成 **canonical manifest**（base64url 无 padding 的 `manifest_b64`；key 按字典序、无多余空白、分隔符 `,`/`:`；字段恰为 `force, format, hardware_model, min_battery_percent, partition, require_charging, sha256, size, version`，`format="photopainter-ota-v1"`、`hardware_model="esp32s3-photopainter-e6"`、`partition` 为实际目标槽 `ota_0|ota_1`）→ 离线发布私钥对 canonical manifest 原始字节做 **ECDSA P-256/SHA-256 ASN.1 DER** 签名并 base64url 无 padding 写入 `signature_b64`（`signature_alg="ES256"`）；公钥位于 `deploy/keys/ota_public.pem` 并编译进固件 → 发布 → 将目标物化到 `firmware_rollout_devices`（唯一 rollout 目标/逐设备状态表），`firmware_rollouts` 仅存策略 → 设备 sync 时看到 OTA wrapper → 下载到匹配槽 → 先验签 manifest 再核对 wrapper/manifest 的 size、sha256、型号、分区、版本与 `min_battery_percent`/`require_charging`/`force` 一致 → 切换 → 重启 → 自检（网络、服务端可达、显示测试、时间/配置应用）→ 回执确认 → 平台标记成功。`release_id`、`rollout_id`、`url`、`expires_at`、`release_notes` 是 **不参与签名的 wrapper 元数据**；旧 `not_before`/`not_after`/`min_partition_bytes` 字段已废弃，若需时间窗须升级 `format`。
- 当前 `sdkconfig` 有 `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y`，但同时 `CONFIG_BOOTLOADER_SKIP_VALIDATE_ALWAYS=y`，且现有代码只在 OTA 检查成功后 `MarkCurrentVersionValid`；**不能假定自动回滚已可靠**。Cloud 固件必须关闭 `BOOTLOADER_SKIP_VALIDATE_ALWAYS`、修复启动校验与有效的回滚自检，实现自检通过才 mark valid，并实测“新固件不健康/断网重启 → 回滚上一版本”。在验证前不开启自动下发。
- 平台只接受比设备新（或显式强制修复）的已发布版本；设备侧核对版本与硬件型号。禁止通过外部 MCP 或任意 URL 升级。首次 Cloud 固件在**完整备份**后由 USB 刷写新分区表（双 OTA 槽 `0x5F0000`、assets 4 MiB；见 §10.2）；之后由平台 OTA 管理。Cloud 模式停用官方第三方 OTA 及原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`，SD Ark 密钥移除。

### 5.6 播放、休眠与离线

- 配置按电源状态分别定义：
  - `mode=interval`：固定间隔分钟数，**最小 15 分钟**；**电池默认 360 分钟、USB 默认 60 分钟**（v1.1 冻结）。`mode=daily`：每日多时段（支持跨午夜，`daily_times` 1–12 个）；`mode=manual`：不因时间自动换图，仅手动/手机/语音/云端推送触发；仍可通过 `delivery.sleep_poll_minutes` 做“只检查队列、不换屏”的轮询，否则睡眠中的设备收不到推送。
  - 轮询检查（Phase 1 基础）：电池深睡设备不能由服务端即时敲门；`delivery.sleep_poll_minutes` **默认 30，取值 0/15/30/60/120/240/360（0=关闭）**。设备按此间隔醒来做一次很轻的 sync，若只有配置/指令/空投就执行，若队列为空则 `keep` 立即再睡。它增加少量耗电；用户可调长/关闭，或接受“仅本地按键/下次换图时才能收到”。USB 常醒或 AI 会话在线则用 WSS 门铃获得秒级通知。UI 必须解释该权衡并显示预计下次检查时间。
  - DND 时段在唤醒计划中排除；跨午夜勿扰正确计算。时间一律存 UTC，配置带 IANA 时区（默认 `Asia/Shanghai`）。`dnd.allow_critical` **默认 false**；只有显式开启且命中白名单关键事件时才可突破 DND，并写审计。
  - 由平台计算并下发 `next_sync_at`，同时提供给用户人话预览（例如“按当前设置，下次约 19:30”；实际误差来自时钟与请求耗时）。设备离线时用已保存的策略/本地时间兜底（无 RTC 的断电场景除外）。可选“主动唤醒”可将最早到期提醒计入 `next_sync_at`（`next_sync_reason="reminder"`，默认关），语义见 §4.4 与协议 §3.5。
- 分时场景：按星期/时段覆盖模板、来源相册或叠加层；显式时间窗优先于常规轮播；互斥优先级固定为“限时霸屏/彩蛋 > 锁定单张 > 空投插队 > 分时场景 > 常规播放”。应用户要求，电源策略与分时场景都可视化解释。
- 播放策略：单图 / 单相册 / 多相册加权混合；顺序、随机、加权；“今日优先”（历史上的今天）、收藏加权、“最近 N 张不重复”；实际选择用历史表与随机种子可解释；用户可在设备页预览“接下来 N 张”。历史只保存索引/时间/来源，不无限增长。
- 离线缓存：设备在线时按配置预取接下来 `N` 张（**默认 8，范围 1–20，上限 20**；实际容量按 SD 剩余与像素预算限定）**已经含模板的静态帧**；涉及实时 SHTC3/天气/电量等动态 widget 的离线帧标注为“上次已知值/仅时间”或优先缓存纯图/静态文案帧。断网后按本地策略轮播缓存 N 张，醒着时用最后配置与本地时钟兜底；缓存不足时循环最后 N 张，不能白屏。缓存清单带版本与 hash，配置变化使旧缓存失效；删除资产从缓存清单移除。离线期间无法接收新空投，直到重新联网。
- 显示组件：`display.widgets.battery` 为 `{"mode":"low_only"}`，`mode` ∈ `always|low_only|hidden`，默认 `low_only`（低电量阈值由系统设置；仅 `low_only` 时在低电量时显示）。其余组件与模板参数同样由服务端校验并渲染。
- 按键默认值（已冻结）：`KEY`（KEY1）= 短按 `next`、双击 `play_voice`、**长按 `start_provisioning`**；`BOOT` = 短按 `sync_now`、双击 `show_battery`、**长按 `nothing`**。`KEY` 长按进入配网前必须经过屏幕安全确认（例如屏幕二次确认，超时取消）；已绑定设备配网成功保留 `device_token`。**`BOOT` 长按不得触发配网，也不得进入下载模式**；`PWR` 不参与映射；具体可配动作按固件白名单枚举。恢复出厂、解绑、OTA 等安全动作需网页或设备明确确认，不作为普通语音/一键映射。

### 5.7 云端业务 API v1（Web、外部 Token、MCP 共用的领域契约）

不在这里展开参数级接口清单；按领域分组、由 OpenAPI 在实现时生成，**变更走契约评审**。所有组都在根路径 `/api/v1` 下，设备通道是独立的根路径 `/device/v1`（凭据不混用），健康检查 `/healthz`；均使用根路径、无旧版前缀。公开页面路由 `/f/{token}`、`/d/{token}` 由 SPA 提供，对应后端公开 API 为 `/api/v1/public/f/{token}`、`/api/v1/public/d/{token}`。

| 领域组 | 主要资源/动作 | 说明 |
|---|---|---|
| `/auth` | register（按注册模式）、login、logout、sessions（列/撤销）、password、invite-code 校验/接受 | 会话 cookie + CSRF；登录限流；首个管理员用 setup token，不走公开注册 |
| `/me` | profile、preferences、quota（用量/分项/可用）、notifications、trash | 只返回当前用户可见范围与脱敏数据 |
| `/device-claims`、`/pairing` | resolve、accept；查看配对状态；撤销设备授权 | 与协议 §2.3 对接；不能未登录认领；owner 转移走专门动作 |
| `/devices` | list、get、patch、unbind/delete；`/groups` 分组；`/members` `/invitations` 协作；`/share-links` NFC 链接；`/state`、`/telemetry`、`/logs`、`/alerts` | 权限按角色；状态带 `last_seen_at`/`next_sync_at`，不伪造在线；删除/解绑需二次确认与审计 |
| `/devices/{id}/config` | GET、PUT/PATCH（`If-Match: <version>`）；`/config/revisions`；`/config/preview` | 一次保存整份版本化 settings；冲突返回 409；保存只代表期望状态，设备 `applied` 才完成 |
| `/devices/{id}/commands` | POST 立即刷新/同步提示/清缓存/诊断/重启（危险动作需 owner/二次确认）；GET 状态 | 仅一次性动作；换图/配置/音量/DND 走 plan/config，不另造命令；返回 202 + command_id |
| `/media` | 创建上传会话、上传/完成、列表、搜索、get、patch、trash/restore/purge；favorite/like；`/versions`（编辑配方）；`/analyses`；`/voice` | 上传会话可直传 API（本地存储流式）或存储后端预签名（COS）；v1 小文件直接上传，预签名/分片作为可插拔；大文件/失败重试有幂等键 |
| `/renders` | 预览（服务端同管线，返回 PNG+短时 URL）、创建/查询渲染任务、取帧描述符 | 预览是服务端合成结果；不把 E6 算法交给浏览器；渲染任务返回 `job_id`/`ready|pending|failed` |
| `/albums`、`/devices/{id}/albums` | CRUD、items、批量添加/移除、排序、关联设备、设为封面 | 同类相册名可重复但提示；关联权限与设备角色联动 |
| `/takeovers` | 空投、限时霸屏、彩蛋/节日预约：list/create/cancel；`/airdrop` 可用同一资源上的 kind 表达 | `kind=airdrop`、`takeover`、`egg`、`holiday`；支持幂等键、来源字段、状态与过期解释；返回 queued/delivered 而非假完成 |
| `/schedules/announcements`、`/special-dates` | 定时语音/提醒 CRUD、暂停；纪念日/生日/倒数日 CRUD | 提醒在线（USB/WSS）到点尽快送达，睡眠时下次唤醒/轮询执行；可选主动唤醒（`reminders.proactive_wake_enabled` + `wake_device`）纳入 `next_sync_at`；UI 如实标注，不包装成准点闹钟 |
| `/voice-clips`、`/tts` | 上传/录音、试听、TTS 生成（异步）、删除；绑定资产/空投/提醒 | TTS 生成状态在 `voice_clips.generation_status` + `audit_logs`（不在 `ai_generation_jobs`）；失败有状态；时长 ≤60 s、格式按设备契约；处理中占位、不重复扣配额 |
| `/content-sources`、`/content` | 订阅源列表/预览/设备绑定（管理员配源，用户选源） | 管理员 API 在 `/admin/content-sources`；SSRF 防护/版权署名/失败回退；公开内容订阅在 Phase 3 |
| `/shares`、`/public/f/{token}`、`/public/d/{token}` | 公开 NFC 访客上传/当前故事页对应的管理 API 与后端公开端点（前缀 `/api/v1`） | 高熵一次性/可撤销 token；公开端点无需 session，但限流、只暴露最小信息；匿名访客上传归设备 owner 配额，受 guest 设置与限额约束、链接可撤销 |
| `/tokens`、`/webhooks` | API Token 创建/撤销/scope；入站 Webhook URL/密钥/最近投递；模拟投递 | Token 只显示一次；入站 Webhook 用 HMAC+时间戳+重放保护，默认只允许 media/takeover/cancel 等白名单动作，不能调用设备危险动作或管理 API；Phase 3 交付 |
| `/ai` | 文字助手 `POST /ai/chat`（SSE）、照片分析结果读取、生成请求与任务状态查询 | 与 MCP 共用工具白名单/队列/权限/审计与限流；只允许安全动作；未配置 provider 时如实返回需要配置，不做假对话；SSE 带鉴权与取消 |
| `/admin` | users/quotas、storage-backends、integration-configs、templates、content-sources、firmware/releases/rollouts、audit、alerts、jobs/cleanup、system-settings、usage stats、asset/font registry | 仅 `super_admin`；敏感读取/写入均审计；密钥写入后不可回显；OTA 发布与回滚独立权限；用量统计与素材/字体登记在 Phase 2 交付 |

**统一机制**：JSON 错误体用 `{error:{code,message,details?,retry_after_ms?}}`；列表用 cursor 分页（`limit` 默认/上限、`next_cursor`），不暴露 OFFSET 深翻；写请求接受 `Idempotency-Key`；配置更新用 `If-Match`/版本；异步任务（上传后处理、渲染、AI、TTS、OTA）统一返回 `202 + job/command/plan id` 并可通过 GET 查询；时间 UTC，UI 按用户时区；软删资源默认不出现在列表，回收站/管理员可见性单独控制；每个资源查询先做 owner/协作角色/公开 token scope 检查，不靠前端隐藏。OpenAPI 文档只在管理员/开发环境开放，不公开内部字段。

---

## 6. 数据模型与配额（摘要）

完整表字段、索引、约束与 JSON 配置见 [数据模型与配额 v1](03-data-model-v1.md)。

### 6.1 分组与核心关系

- **账户/权限**：`users`、`user_sessions`、`invite_codes`、`api_tokens`、`audit_logs`、`system_settings`、`integration_configs`、`storage_backends`。
- **配额/对象**：`storage_objects`、`user_storage_usage`、`storage_reservations`、`storage_ledger`。所有原图、预览/缩略图/E6 缓存、音频都是对象；系统/OTA 对象不属于任何用户，不计配额。
- **媒体/创作**：`media_assets`（原图对象、EXIF、标题、故事、来源、AI 摘要、状态）、`asset_edits`（非破坏式配方版本）、`asset_renditions`（缩略图/预览）、`frames`（E6R1 缓存）、`asset_ai_analyses`、`tags`/`asset_tags`、`asset_reactions`、`voice_clips`。
- **相册与分享**：`albums`、`album_items`、`device_albums`、`device_share_links`（NFC/访客）。
- **设备**：`devices`、`device_enrollments`、`device_collaborators`、`device_invitations`、`device_groups`、`device_configs`/`device_config_revisions`、`device_state`、`device_telemetry`/`device_telemetry_hourly`、`device_sync_logs`、`device_alerts`、`device_commands`、`device_play_history`。
- **排期**：`takeover_events`（空投插队/限时霸屏/彩蛋/节日）、`scheduled_announcements`（定时语音/提醒）；**刷新/勿扰/分时场景/播放策略属于设备版本化配置**，放 `device_configs.settings` JSONB，避免为每个 UI 开关建表。
- **AI/OTA/内容**：`ai_generation_jobs`（仅 `image|card`）、`mcp_tool_calls`、`firmware_releases`、`firmware_rollouts`、`firmware_rollout_devices`（rollout 唯一目标/逐设备状态明细）、`content_sources`、`content_items`、`templates`。TTS 状态记在 `voice_clips` + `audit_logs`。全部表与关键枚举详见数据模型文档。

### 6.2 关键所有权策略（已确认）

- **配额记在上传者 `owner_user_id`**。协作者将图空投到别人设备，资产仍属上传者、计上传者配额；设备主人/管理者通过设备相册/投送记录获得使用与查看权（不复制资产）。协作者退出后，对既有资产与设备后续访问按权限矩阵收紧，不再有新的查看/使用授权。
- 设备相册通过 `device_albums` 关联，设备成员按角色查看/管理被关联的相册与投送记录；个人未关联设备的相册默认只有 owner 可见。**例外：无登录的 NFC/公开页访客上传归设备 owner（`owner_user_id=device.owner_user_id`）并占用 owner 配额**；受 `guest_upload` 开关、分享链接 `enabled/expires_at/max_uses`、访客上传限额与 owner 剩余配额共同约束，页面明确告知。v1 **不建立相册级成员表**，设备内容共享只使用设备级角色（`device_collaborators`）+ `device_albums`，不提供任意相册级 ACL。
- 被邀请的协作者角色：**owner / manager / sender / viewer**（详见 §8.1）。owner 唯一，可由 owner 发起移交并由对方接受、二次确认、写审计；**设备 owner 转让只转移设备管理权与角色，不改变既有图片/语音资产的 `owner_user_id` 与配额归属**，原 owner 可按选择转为 manager 或退出。manager 不能改 owner、解绑、转让设备或调整配额；AI/MCP 和语音操作按设备角色降权到安全子集。

### 6.3 配额事务与预警

1. 上传开始时，在一个事务中 `SELECT … FOR UPDATE` 锁定该用户的 `user_storage_usage`，核对 `total + reserved + 新增预估` 是否小于有效配额（用户覆盖值优先，否则全局默认；支持无限）；不够则 **HTTP 413/409 带明确 UI 原因**，不落任何对象。
2. 写入 `storage_reservations`（默认 30 分钟过期）；对象上传成功后结算为实际对象与配额，失败/过期释放；对象记录与用量/台账同一事务更新。
3. 生成缩略图/音频/预览/E6 缓存同样走预留与记账（可批量预留），避免派生数据偷偷把用户推过限。临时“未保存的预览”不持久化配额，只放短时缓存。
4. 阈值：80% 提示、95% 黄色警告、100% 拦截所有新增与派生；删除进回收站**不释放**，彻底清空/到期清理才释放；管理员调整配额或回收站清空也写台账。
5. 更新/删资产时取消旧派生对象的引用并标记待清理；定时清理孤儿对象并对账（台账 vs 对象大小）。系统磁盘安全余量触发全局保护。

### 6.4 配置版本化

- `device_configs` 保存当前期望配置（`version` 单调递增、`schema_version`、完整 `settings` JSONB）；每次保存写 `device_config_revisions` 审计。设备上报 `applied_config_version`，平台在 UI 显示“已应用/待同步”，不是“保存即生效”。
- 配置服务端先做 JSON Schema/Zod 等价校验与业务校验（例如夜间时段长度、相册必须可见、缓存上限、按键动作在白名单）。老固件不支持的字段不盲目下发。
- 典型 `settings` 结构：`display`（模板/参数/方向/调色板/抖动/亮度对比度/开关 widget）、`refresh`（battery/usb 两套 mode/间隔/每日时段、DND、时区）、`playback`（来源相册+权重、顺序、今日优先、收藏加权、不重复窗口、分时场景）、`buttons`（KEY/BOOT 行为）、`offline`（开关、N 张、兜底）、`audio`（音量/麦克风/语音照片自动播报/提示音）、`ai`（启用、唤醒模式、人设/音色/语速/地址/agent 标识）。模板本身是注册表 + 参数 schema，避免任意代码。
- v1.1 冻结字段：`display.widgets.battery={"mode":"low_only"}`（`always|low_only|hidden`）；`dnd.allow_critical=false`；刷新最小 15 分钟（电池默认 360、USB 默认 60）；`delivery.sleep_poll_minutes` 默认 30，取值 0/15/30/60/120/240/360；`offline.cache_count` 默认 8、最大 20；其余见 [数据模型 §5](03-data-model-v1.md)。
- 默认按键片段（与协议 §3.6、数据模型 §5 一致）：

  ```json
  "buttons": {
    "KEY":  {"short": "next", "double": "play_voice", "long": "start_provisioning"},
    "BOOT": {"short": "sync_now", "double": "show_battery", "long": "nothing"}
  }
  ```

  `KEY` 长按 `start_provisioning` 需屏幕安全确认；**`BOOT` 长按不得触发配网或进入下载模式**。恢复出厂、解绑、OTA 等安全动作仍需明确确认，不作为普通一键/语音动作。

---

## 7. Web 与管理端信息架构

### 7.1 版式骨架

严格按 `DESIGN-gemini.md` 的“产品外壳”而非通用后台模板：

- **桌面（≥1280）**：左侧 288 px 白色导航 rail；主区暖白 `#faf9f9`；控件全圆角胶囊；按钮主色只用浅天蓝 `#9dd2ff` 配黑字；链接蓝只用于文本；选中项以 `#f2f0f0` 胶囊 + 540 字重标记；无分割线/描边，用白 surface 与底色差和柔和阴影分层；仅在“输入/新建”的主动作处放从 `#c2e2fd` 晕开的天空蓝 glow，不铺到 rail 下、不做硬渐变色带。
- **平板（768–1279）**：rail 可折叠为图标轨或抽屉；主内容保持单列舒适宽度；编辑区改为预览在上、控件下抽屉。
- **手机（≤767，主要 390/430 宽）**：顶部轻 wordmark + 账户；底部浮动胶囊 dock（首页/图库/设备/AI 或更多），中间突出一枚天蓝主操作“＋”；单列卡片；底部抽屉承担菜单/表单；触控目标 ≥44 px。所有核心流程（登录、上传/空投、录音、NFC 上传页、配对、看设备状态、看故事、配额/回收站、基础调图）可用；复杂创作台在手机上提示可用桌面获得更精细操作，但仍能裁切/选模板/预览/投送。
- 字体：优先按参考使用 Google Sans Flex 变量字重（320/350/540 等）。若授权/字体来源不可得，按参考建议用 Inter + Noto Sans SC 变量字体自托管近似，保留浅字重层级；**不热链 Google Fonts CDN**，中文正文可读性优先。绝不从外部 CDN 拉取核心字体/脚本。
- 圆角：缩略图小卡 20、普通卡 28–32、画布/设备展示 40、按钮/导航项/输入胶囊 9999；无小于 20 的方角按钮。8 px 间距体系。阴影只用参考的两级柔和阴影，不用硬边框。
- 无障碍：语义标签、键盘可达、明显但不突兀的 focus ring、颜色不是唯一状态线索；正文对比度满足 WCAG AA；支持 `prefers-reduced-motion`；上传/刷新/失败要有文字状态，不只靠颜色或动画。
- 不复制 Gemini 名称/Logo/专属素材；参考文件原样保留 analyzedBy 与 license 行；品牌名和图标另定。

### 7.2 用户端信息架构

| 页面 | 内容 / 关键动作 |
|---|---|
| 登录/注册/邀请码/找回 | 独立暖白居中卡片；注册模式由后台配置；首启 super_admin 用一次性 setup token，不设默认密码 |
| 首页工作台 | 一句轻问候 + 主 prompt pill（“选图空投 / 说点什么…”），当前设备卡片（画面、电量/温湿、在线/睡眠/下次唤醒、最近同步）、最近图库/相册、快捷“空投下一张”、配额条 |
| 图库 | 拖拽/多选上传、搜索、标签/收藏/来源筛选、上传压缩开关提示、批量加相册/删除；单图详情抽屉：EXIF、地点、AI 标签/评分/文案、故事、语音、空投、编辑；移到回收站 |
| 相册 | 新建相册、封面、拖拽排序、批量加入/移除、选择关联设备并设为播放源；显示哪些设备正在用；默认排序 |
| E6 创作台 | 左/中：大画布 + 实时服务端预览；右：原图裁切/焦点、色调、六色模拟、抖动算法、模板与文字、故事/语音、角标开关；“保存为版本 / 立即投送 / 定时” |
| 设备列表 | 卡片/列表：缩略当前画面、名称、分组、在线/睡眠、电量、固件版本、待同步项；快速空投与“立即同步/唤醒提示（不可唤醒时说明）” |
| 设备详情 | Tabs：概览（数字孪生/遥测/历史）、内容（相册与当前播放）、显示与模板、刷新与勿扰、按键、离线缓存、音频/AI、成员、OTA/高级；按角色隐藏/禁用 |
| 空投/排期 | 日历 + 时间线：一次性空投、限时霸屏、彩蛋/节日预约、定时语音/提醒；可取消；显示每条的状态与结果；提醒明确标注“在线尽快/下次唤醒”，主动唤醒开关默认关且逐条如实显示 |
| 留声/语音库 | 上传录音或文字转语音、试听、时长、标记来源；绑定到资产/空投/提醒 |
| AI 助手 / 语音（Phase 4） | 小智连接状态与最近调用/任务；文字助手用同样式 prompt pill 发问（`POST /ai/chat` SSE），与 MCP 共用工具白名单/队列/审计；AI 创建的切图、生图、提醒等显示为可追踪任务与结果；展示单模块全局人设/音色限制与生效条件；AI 关闭或未配置 provider 时给清晰配置引导，不做假对话、不伪造成功 |
| 共享链接与 NFC | 每台设备生成/停用/轮换“一碰即传”链接与“查看当前故事”链接；下载二维码/标签说明；访客上传权限与限额 |
| API Token / Webhook | 创建带 scope 的 Token（只显示一次）、接口示例、Webhook 入站地址与最近调用/失败日志、撤销 |
| 内容订阅 | 每日艺术/语录/热榜/自定义 JSON/RSS 源的开关与设备绑定、刷新时间、预览下一条；失败回退 |
| 设置 | 个人资料、密码、时区、界面偏好、通知、注册/邀请（如允许）、回收站/配额明细；管理员入口仅管理员可见 |
| 回收站 | 到期时间、恢复、彻底清除；配额占用说明 |
| 公开 H5 | `/f/{token}` 访客上传（可要求留言/图片）、`/d/{token}` 查看当前照片故事与留言；均遵循设计；由后端 `/api/v1/public/f/{token}`、`/api/v1/public/d/{token}` 提供最小必要数据；不在 URL 暴露内部 ID/凭据 |
| 认证/配对 | 扫码或输入 6 位码 → 登录/注册 → 设备信息与绑定确认；失败/过期可读说明 |

### 7.3 管理后台（同一 SPA、同一外壳，`/admin`）

- 总览：服务/DB/Redis/磁盘/队列健康，设备在线/错误/存储告警，证书剩余天数/续期失败告警，最近异常；不做花哨大屏。
- 用量统计（Phase 2）：用户/图片/语音/生图与 TTS 次数、AI token 用量与失败率、命令与刷新成功率、活跃设备、存储增长；只做决策需要的图表，配色不另起一套主强调色。
- 用户与配额：搜索、禁用/启用、重置密码/强制登出、配额覆盖、用量分项、清理/回收站统计、邀请码；禁用/删除用户时会话与 API Token 立即全部撤销，对象异步清理，保留脱敏审计。
- 存储：默认本地盘（20 GiB 软上限/2 GiB 安全余量）与 COS adapter 配置（密钥仅写入不回显）、健康检查、管理员切换活跃写入驱动、迁移向导/进度、磁盘余量；物理阈值与 COS 切换/迁移在 Phase 2。
- API 集成中心：默认 Keyless Open-Meteo 天气/地理编码（可换 provider）；付费 VLM/生图/TTS/LLM、SMTP、小智服务端/MCP、内容源；启停、默认 provider、测试连接、模型/参数/提示词模板；所有付费 provider 的 secret 用 AEAD 加密、只回显末几位/是否已配置，变更审计；mock/contract tests 不依赖真实 key。
- 设备：全局列表、远程诊断、重启/重新配网（需 owner 与审计）、消息与告警、同步日志、分组/标签、OTA 状态。
- OTA：版本上传→合法性/签名/SHA→草稿→发布→灰度（全量/指定设备组/比例/暂停）→每设备进度；回滚指导与失败原因；明确“发布不等于所有设备立刻升级”。
- 内容/模板与素材：内置模板版本与启用范围、**素材/字体登记 registry**（版本、来源、许可、启用范围；首版不开放用户任意上传字体）、订阅源、节日/彩蛋素材可配置项；完整用量统计与素材/字体登记在 Phase 2 交付。
- 审计：按人/设备/动作筛选，字段级差异（脱敏），导出；不可由普通用户修改。
- 系统设置：注册模式、默认配额（2 GiB/无限 -1）、冻结的保留期（回收站 14 天、遥测原始 30 天/小时 365 天、同步日志 30 天、播放历史 90 天、审计 180 天）、`PUBLIC_BASE_URL`、提醒主动唤醒全局开关（默认关）、功能开关；第一管理员 setup 状态。修改关键默认值需审计，偏离 v1.1 冻结值须走 ADR。

### 7.4 设计系统落地规则（可验收项）

- 建一套 `tokens.css`（或 Tailwind v4 `@theme`）保存参考中的颜色/圆角/间距/字阶/阴影变量；页面不得用魔法数另造一套；`primary` 只用于主要动作，禁止白字放浅蓝上。
- 基础组件先做：`PillButton`（primary/secondary/ghost/danger-link）、`InputPill`、`IconButton`、`Card`（md/xl）、`RailItem`、`Header`、`Sheet/Dialog`、`Toast/InlineAlert`、`EmptyState`、`UploadDropzone`、`DeviceStatusBadge`、`QuotaMeter`、`SteppedSheet`（配网/绑定）、`TelemetryChart`。用 Radix 管焦点/弹层/可访问性，不直接套用会破坏风格的整套 UI 库默认外观。
- 状态与反馈：骨架/加载占位用 `#f2f0f0`；错误用可读文案 + 重试；无数据页有清晰下一步；不把 4xx/5xx 直接显示给用户。
- 视觉验收：桌面/平板/手机三档截图回归；键盘 Tab 顺序；对比度自动检查；所有交互控件≥44px 手机；不出现参考中明确禁止的 hairline 分隔、方角按钮、重字重标题、第二主强调色。
- E6 作品有自己的“艺术品排版”，属于画布内容而非网站 UI；因此画布内可自由使用宋体/黑体与图像构图，遵循画布模板规范，不把网站的浅字重外壳硬套到照片上。

---

## 8. 安全、隐私与权限

### 8.1 角色矩阵

| 能力 | owner | manager | sender | viewer |
|---|---|---|---|---|
| 查看设备实时状态/当前画面/被关联相册与故事 | ✓ | ✓ | 仅设备共享内容 | 仅设备共享内容 |
| 向设备空投/上传、留言、留声 | ✓ | ✓ | ✓（自己的上传计自己配额；可被关闭） | — |
| 编辑设备相册内容/排序、创建空投 | ✓ | ✓ | 仅自己的投送/草稿 | — |
| 修改设备显示/刷新/按键/音频/AI/离线设置 | ✓ | ✓ | — | — |
| 邀请/移除 sender、viewer | ✓ | ✓ | — | — |
| 邀请/移除 manager、移交/解绑/删除设备、改 owner | ✓ | — | — | — |
| API Token、NFC/访客上传开关与配额相关 | ✓ | 可管 NFC/空投链接（不含密钥） | — | — |
| 查看审计/设备日志 | ✓ | ✓（设备范围） | — | — |
| 语音/MCP 安全操作 | 按设备策略，仅非破坏性；不等同于 owner 全权 | 同左 | 同左 | 只读查询（若已唤起） |

- 角色由设备主人授予；权限判定在服务层统一装饰器/策略函数执行，数据库查询按用户可见范围过滤；不能只靠前端隐藏按钮。
- **v1 不引入相册级成员表**：共享仅通过设备级角色（`device_collaborators`）与 `device_albums` 关联实现，不存在任意相册级成员/ACL；个人相册在被关联到设备前只有 owner 可见。
- 设备 owner 转让仅由 owner 发起，经对方接受并二次确认、保留审计；转让只改变设备管理权与角色，不改变既有资产的 `owner_user_id` 与配额归属；原 owner 可转为 manager 或退出。仅 super_admin 可强制处理争议与禁用账户。
- 权限变更/移除成员立即影响 API 访问；已有缓存帧、设备端已接收内容与未来访问的边界在用户协议中说明。
- 安全操作（解绑、恢复出厂、OTA、删除资产、移出成员）**不暴露给语音 MCP/API Token（除非 Token 具有对应 scope 且用户明确授予；默认没有）**。

### 8.2 账号、令牌与密钥

- 密码 Argon2id；登录/配对/公开上传限流；会话可撤销、超时轮转；支持“登出所有设备”；super_admin 也走普通会话并启用更严格审计。
- 邀请码、配对码、访客 NFC token、API Token 都按用途高熵且可撤销；只存哈希或带服务端 pepper 的 HMAC 索引；接口不日志化原始 token。
- 集成密钥使用 `APP_ENCRYPTION_KEY`（环境变量/受限文件，权限 600，不经浏览器回显）做 AEAD 加密后入库；密钥轮换有操作手册；禁止写入 Git、SD 卡或日志。默认天气使用 Keyless Open-Meteo（无需 key，提供商可替换）；所有付费 VLM/生图/TTS/LLM 等 provider 必须有管理员加密配置，测试用 mock/contract tests、不依赖真实 key；管理 API 只回显掩码/是否已配置。开启 SMTP 可选，不配置时邀请走复制链接，密码重置由管理员处理。
- CSRF：跨站 cookie 请求校验 CSRF 头 + SameSite；CORS 默认不允许其他源；HTTPS/HSTS 只作用于本平台独立 `:11400` server block，不触碰现有 443/80 及其他站点；下载 URL 短时有效、绑定对象/用途；公开链接与设备 token 不互用。
- 上传：类型/魔数/解码限制；FFmpeg 限时/限资源；图片剥除或保留 EXIF 按隐私选项；EXIF 位置仅按权限展示；不向前端暴露内部文件路径。
- 供应链与依赖：锁定版本、审计第三方包；图像/音频解码为不可信输入，工作进程隔离并设超时/内存上限。
- 备份：数据库每日 dump + 保留；对象存储本体备份/校验（COS 版本或本地 hardlink/snapshot 依用户要求）；恢复演练；备份文件加密/限权限。
- 隐私与保留：平台不默认保存小智音频对话内容；工具调用、错误日志脱敏。遥测原始 30 天、小时聚合 365 天、同步日志 30 天、播放历史 90 天、审计 180 天、回收站 14 天。**禁用/删除用户立即撤销其全部 `user_sessions` 与 `api_tokens`**，对象清理异步执行（不阻塞请求），并保留脱敏后的审计记录（180 天）；回收站对象在彻底清理前仍计配额。

### 8.3 固件安全

- 设备 token 存 NVS；重新配网保留 token；仅 `401 DEVICE_REVOKED` 或显式解绑/恢复出厂清除 token 并重新 enrollment。TLS 使用证书束校验（需确认官方原有缺失的 esp-ml307 的校验策略并实测）；**不关闭证书与主机名校验**。首次时间引导只通过双 SNTP（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试）取得时间；失败退避重试，无 HTTP 时间接口，也不降级到 HTTP 业务请求。
- OTA 统一 **canonical manifest + ES256 DER** 协议：离线/受限发布私钥签名，`deploy/keys/ota_public.pem` 公钥编译进固件（可轮换密钥池）；签名只覆盖 canonical manifest，wrapper 的 `release_id`/`rollout_id`/`url`/`expires_at`/`release_notes` 是未签名元数据，安全字段以 manifest 为准；设备先验签再核对 size/`sha256`/版本/型号/分区/电量条件，并防降级；MCP/任意 URL 升级路径删除；关闭 `BOOTLOADER_SKIP_VALIDATE_ALWAYS`，健康自检通过才 `mark_valid`，并实测回滚。Cloud 模式停用官方第三方 OTA 与原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`；`firmware_rollout_devices` 是唯一 rollout 目标/状态明细表。
- 配网 AP 每次随机 WPA2 口令、短时开启、成功即关；门户 CSRF/会话/限流；旧 Pattern 的未鉴权 `/dataUP` 不在 Cloud 模式暴露。**按键安全**：`KEY` 长按进入配网需屏幕安全确认；`BOOT` 长按不得触发配网或进入下载模式；恢复出厂/解绑需要网页或设备的明确确认。
- 电源可靠性：电池为默认安装形态，固件电源状态机必须同时处理 battery 与 USB/充电策略；AXP2101 读取需超时/重试保护，失败不得卡住 sync 或屏幕刷新，也不得把读失败伪造成有效读数。
- SD 里不再放任何第三方 API key；启动日志移除 key；若 Flash 加密/安全启动暂不启用，应在风险说明中标注“物理接触设备可提取设备 token/固件”，并按用户需求再评估 eFuse 方案（有变砖风险，非一期默认）。

---

## 9. 分阶段交付与验收

> 目标：每一期都能独立部署和演示，不做“全部写完才第一次上机”。Phase 0 是已批准后的工程准备，不另算业务阶段。

### 9.0 v1.1 分期交付范围补遗（2026-12-22 已批准）

> 本补遗是最终交付口径；与下文早期叙述不一致处，以本补遗为准；各 Phase 的验收闸门继续有效。

| 阶段 | 最终交付范围（v1.1） |
|---|---|
| **Phase 1** | 认证与账号基线、配额与存储记账、E6 渲染、图库、相册、设备生命周期（AP 配网/绑定/首次认证 sync 激活/重新配网保留 token）、空投、本地存储与部署基线、基础按键/刷新/离线；Cloud 固件基础（双 SNTP、首次送屏）。 |
| **Phase 2** | 完整注册模式与邀请码；协作 RBAC（manager/sender/viewer）与 owner 转让；设备分组；公开 NFC 页（`/f/{token}`、`/d/{token}` 与公开 API）；完整管理后台（含用量统计、素材/字体登记）；COS 切换与迁移；加密集成配置；健康/告警/日志/审计/清理；ES256 OTA 灰度/回滚；WSS 门铃；完整播放/分时场景/锁屏；音频上传 + FFmpeg Ogg Opus 16 kHz；留声照片与“唤醒时”播报。 |
| **Phase 3** | 完整 E6 创作台（全部模板、Floyd–Steinberg + Atkinson、参数预设）；空投/限时霸屏/彩蛋/节日日历；提醒（含可选主动唤醒开关）；纪念日、农历与特殊日期；公共内容订阅（SSRF 防护）；OpenAI-compatible VLM / 图像 / TTS 适配器；API Token 与 HMAC Webhook；素材/字体登记（registry）完善。 |
| **Phase 4** | 平台 MCP provider（≥12 个安全工具）；网页文字助手 `POST /ai/chat`（SSE，复用同一工具白名单/队列/审计，未配置时如实提示配置）；小智 v0.9.9 单模块 + `mcp-endpoint-server` 受控部署；完整 Cloud 模式固件构建与联调（含 WSS、OTA、AI 连接信息）。 |

**补遗验收补充（原 Phase 验收闸门继续保留）**：

- Phase 1：认证/配额/存储/E6/图库/相册/设备生命周期/空投端到端真机链路；首次认证 sync 才关闭 enrollment；重新配网不丢 token。
- Phase 2：RBAC/owner 转让越权测试；匿名 NFC 上传限流、归属与配额正确；COS 切换/迁移对账；用量统计与素材/字体 registry 可用；加密集成配置不回显密钥；ES256 OTA 真机升级/回退至少各一次；WSS 门铃在线送达；FFmpeg Ogg/Opus 16 kHz 实机播放。
- Phase 3：全部模板与 FS/Atkinson golden 测试；提醒在线/睡眠/主动唤醒三态 UI 与真机行为一致；SSRF 防护测试；OpenAI-compatible provider mock/contract 测试；HMAC Webhook 重放/幂等；API Token scope/撤销。
- Phase 4：MCP 至少 12 个安全工具且危险动作不可见；`/ai/chat` SSE 与 MCP 共用白名单/队列/审计；未配置 provider 时诚实提示配置；小智 v0.9.9 单模块受控部署；完整 Cloud 固件真机联调。

### Phase 0 — 方案冻结与安全基线（已批准，立即执行）

- 产出：已批准的技术决策记录（ADR）、分期范围；备份现有服务器关键配置与数据、设备整片 Flash（含 bootloader/分区表/NVS/OTA 数据）与 SD 原始镜像、当前固件源/构建环境；建立 Git 仓库与本地可复现构建；项目目录/服务账户/数据库/Redis/系统限制；测量 PSRAM/Flash、面板刷新时间、TLS/SNTP、旧模式复现的测试记录。主机访问凭据、证书材料与续期运维细节只保存在 server-only runbook。
- 验收：备份可读且校验一致；任何改动前有回滚路径；设备能通过 USB 恢复原固件；初步 spike 确认 E6 原始帧可由服务端 192,032 B 文件直接送屏；双 SNTP 与证书校验链路通过。

### Phase 1 — 可用的单用户/单设备云相框 MVP

**服务端**
- 基础工程、迁移、会话登录、super_admin 引导、注册模式基础；默认配额/记账/回收站基本流程。
- 存储抽象 + 本地上传/下载签名；上传/校验/EXIF/缩略图/可选的自动压缩；基础图库与相册。
- E6 渲染管线（裁切/焦点、色调基础、Floyd–Steinberg、六色模拟预览、3–4 个内置模板：全幅、白框/博物馆、拍立得、信息面板）；E6R1 输出与缓存。
- 设备注册/配对/绑定/设备 token/同步/遥测/基础配置：显示方向与模板、刷新间隔/每日时段/仅手动、DND、按键基础、离线缓存数量、音频开关/音量基础；数字孪生最小页面。
- 简单空投：选图 + 文本 + 插队下一张 + 摇到即用；配额基本 UI；全站设计 system 骨架/首页/图库/相册/创作台/设备/登录/配对/手机 H5 核心流程。
- 默认本地活跃写入（COS 适配器可切换）；部署为 systemd 单元 + 独立 Nginx `:11400` HTTPS server block（根路径 `/` 反代 `127.0.0.1:8140`，不改现有 443/80）；每日备份。
- 初始 OTA：只预埋分区/验签/回滚固件结构，不开放自动升级。

**固件**
- 基于官方 2.5.2 的 Cloud 新模式（保留旧模式能装下则保留；先做新分区表、完整备份后 USB 刷写）。
- AP 强制门户配网（2.4G 扫描、测试、服务器地址、timeout/错误重试）；**仅双 SNTP 时间引导**（无 HTTP 时间接口；失败退避，不关闭 TLS 校验）；TLS；注册/配对码/QR 轮询/claim；安全存储 token；**首次认证 sync 关闭 enrollment、重新配网保留 token**；唤醒循环定时；sync（状态、配置版本、回执、遥测）；E6R1 下载 + 校验 + 写 `DispBuffer` + 串行刷新；离线缓存预取/循环；按键基础（KEY 长按 `start_provisioning` 且需安全确认；BOOT 长按不配网/不进下载模式）；电池 + USB 电源状态机、AXP2101 读取超时/重试保护；基础日志与错误码。
- 移除 Cloud 模式下 SD 明文 AI key、不向官方第三方 OTA 发起升级；不注册原生 `self.disp.*`/`aiIMG`/`upgrade_firmware` 工具。

**Phase 1 验收（必须真机）**
1. 新机或测试机完成 AP 配网→扫码/输码绑定→首次同步→显示一张由云端上传、服务端抖动的 E6 帧。
2. 创建并切换模板、修改刷新计划与 DND、电量/温湿度显示正确；断网下按缓存 N 张循环并恢复联网正常。
3. 空投插队下一张；网页状态从“已发送”到“已显示”有真实回执；睡眠设备显示“已排队，下次唤醒”。
4. 上传到 80%/95%/100% 的提示/拦截正确；回收站不提前释放；彻底清理后释放。重启/断电后恢复安全。
5. 备份可恢复；页面通过桌面/手机截图与键盘/对比度初检；无 key 泄漏到日志/SD。
6. 明确记录尚未验证的指标：面板刷新时间、续航、E6 色号一致性、弱网重试。

### Phase 2 — 多用户协作、可靠运维与 OTA

- 完整注册模式（开放/邀请/管理员建号）、邀请码、个人资料、配额覆盖/无限、用量明细与管理员调账；会话/设备管理。
- 协作：manager/sender/viewer 邀请/接受/撤销、设备分组、设备转让、相册关联与权限矩阵；公开 NFC/访客链接与配额归属；跨设备复用。管理后台：用户/配额/存储（本地与 COS 切换/迁移）、集成配置中心、健康/告警、审计、清理任务、同步日志。
- OTA 全套：ES256 签名发布、设备组/灰度、暂停、进度、失败原因、自检、回滚实测与告警；`firmware_rollout_devices` 作为唯一目标/状态明细；小智服务端自动升级和第三方 OTA 彻底关闭。
- 配置补齐：完整按键映射、离线缓存细项、多相册播放（顺序/随机/加权/今日优先/去重）、分时场景、按电源状态的完整策略、手动锁定/解锁、当前播放流水。
- 固件：在线模式 WSS 门铃（USB/在线时）、OTA 客户端 + 回滚自检、任务队列/幂等/看门狗加固、SHTC3 校准选项、更稳的断网重连、低电处理、同步日志。
- 音频基础：录音上传/试听/留声照片绑定；FFmpeg 归一化，现有 Ogg/Opus 播放；留声/空投可带语音；定时语音提醒的“唤醒时播放”版本。
- 验收：多用户与权限矩阵越权测试；两台设备分组/OTA 灰度；模拟断电/断网/坏帧/升级后自检失败自动回滚（或明确记录仍待修）；1 小时以上长稳；配额与存储迁移对账；真实设备 OTA 升级与回退至少各一次。

### Phase 3 — 内容创作、智能编排、空投互动、开放接口

- E6 工作室完整：旋转/翻转/缩放/焦点、亮度/对比度/饱和度/锐度/色调、Atkinson 与其他预设、六色模拟对照；更多模板：四宫格/拼贴、明信片、月历、纪念日、天气/穿衣、留声/角标；模板版本与每设备模板参数；每台设备默认模板。
- VLM 自动流程（评分、标签、文案、故事、裁切焦点）；AI 图像生成/增强（文生图、参考图润色）；生成任务队列/结果入库；管理员可配 provider/提示词/模型，失败回退不阻塞上传。
- 排期：限时霸屏、彩蛋/节日预约、定时多时段场景；文字/语音组合；早安/提醒（如支持定时唤醒则实测，否则“唤醒时播报”）；收藏加权、今日优先等完整策略。
- 公共内容订阅（每日艺术/语录/热榜/RSS/自定义 JSON）；天气/穿衣与地理编码 provider；缓存与失败回退。
- 语音库/TTS 音色选择（按可用 provider）；留声照片自动播放/按键播放；模板/语音组合的预览与试听。
- 开放：API Token（scope/只显示一次/撤销/审计）、入站 Webhook（幂等、限流、来源标签、返回 command_id）、NFC 一碰传/看故事 H5 完善；管理端集成与内容配置。
- 验收：自动 VLM→推荐→生成卡片→投送；订阅源失败不影响已有画面；Webhook 重试幂等、无重复扣额；NFC 匿名上传限流与配额归属正确；Atkinson/模板版 visual golden 测试；复杂长周期 DND/跨午夜场景测试。

### Phase 4 — 小智 AI、语音控制与自然语言创作

- 小智服务端（已定 `xinnan-tech/xiaozhi-esp32-server` v0.9.9 单模块，钉版本 + 外部 ASR/LLM/TTS API，无本地 FunASR）受控部署/连接；Nginx 仅经内网代理需要的路径；`mcp-endpoint-server` 仅监听本机/内网；MQTT 网关不启用（除非需要且评估资源/安全）。
- 平台 MCP provider（≥12 个安全工具）与工具 schema/授权/限流/审计；设备在线平台 WSS 门铃；离线队列语义；小智设备原生 `self.disp.*`、`aiIMG`、`upgrade_firmware` 禁用或改平台代理。
- AI 配置：总开关、按电源状态的唤醒模式、音量/麦克风、音色/语速/提示词；**接受单模块全局单人设**，不承诺每设备独立人设；AI 关闭时纯静默相框不耗语音资源。
- 网页文字助手（`POST /ai/chat` SSE，经外部 LLM API 与平台 AI Gateway，复用同一工具集/权限/限流/审计）；未配置 provider 时不展示假对话，显示配置引导。文字与语音创建的意图进入同一队列。
- 语音工具：切图/下一张/上一张、换相册、收藏当前、锁屏/解锁、音量、勿扰、提醒、查询电量/温湿度/天气/当前照片故事、播放语音；请求生成图片/卡片→异步任务→完成后提示并在下次刷新显示；高风险动作不出现在工具集。
- 语音提醒/早安/低电量播报（按在线/唤醒语义）；MCP 工具调用可观测、错误重试、模型误说“已完成”防护（状态与文案）。
- 验收：真机喊话或按键→工具调用→平台命令→设备门铃/同步→回执全链路；离线语音指令只排队；调音量/开关 AI 回执；模拟工具失败/超时不会卡死会话；越权/破坏性工具不可见；记录 LLM/ASR/TTS 延迟与失败率；`/ai/chat` 与 MCP 工具白名单/队列/审计一致；完整 Cloud 固件构建可复现。

### 9.1 需求 → 阶段映射

| 功能组 | 主要阶段 | 说明 |
|---|---|---|
| 账户、配额、存储、回收站、设计系统、基础图库/相册、E6 基础 | 1 | 多用户协作细节与后台扩展在 2 |
| 设备配网/绑定、Cloud 模式、同步、E6 送屏、离线帧、基础策略/按键/传感器 | 1 | WSS 门铃、完整配置、OTA 在 2 |
| 协作权限、多设备/分组、管理后台、COS 切换、OTA 灰度/回滚、日志告警/审计 | 2 | 基础安全/配额在 1 |
| 留声照片/语音录音、提醒播报（唤醒时） | 2 | TTS 与 AI 语音在 3–4 |
| 完整 E6 工具与模板、AI 视觉/生图、公共订阅、空投/彩蛋/霸屏、API Token/Webhook/NFC、VLM/TTS | 3 | 基础空投与选择模板在 1；播放策略在 2 |
| 小智接入、MCP 工具、语音控制、语音生图、AI 配置 | 4 | 需前置 2 的 WSS 门铃与 3 的生成/排期能力 |

---

## 10. 风险、硬约束与待验证项

### 10.1 高风险与已接受的约束

| 风险/约束 | 事实或原因 | 影响 | 应对 |
|---|---|---|---|
| **OTA 槽位余量极小** | 应用 3.39 MiB，每槽 3.94 MiB，余 0.54 MiB | 云端模式/签名/队列可能装不下 | 已批准：完整备份后首次 USB 重刷，双 OTA 槽 `0x5F0000`，assets 4 MiB；Phase 1 做二进制体积预算。详见 §10.2 |
| **睡眠设备无法被服务端即时唤醒** | 电池深睡，无 Wi-Fi 下行 | “实时推送”体验与用户预期不符 | 只承诺在线（USB/WSS）即时；睡眠时按计划换图或按默认 30 分钟轮询（取值 0/15/30/60/120/240/360），可选主动唤醒把最早到期提醒纳入 `next_sync_at`；UI/语音如实呈现，不承诺准点；准点提醒需本地 RTC 另立增强并测电 |
| **小智服务端版本/资源不匹配** | 设备是 Waveshare 小智核心 2.5.2；xinnan 已选 v0.9.9 单模块；单模块共享全局人设，全模块需 Java/MySQL/Redis 与更多内存 | AI 交互失败、内存不足、跨版本 MCP 不兼容 | 已定单模块 + 外部 ASR/LLM/TTS API，无本地 FunASR；钉版本做 OTA→WS→hello→tools/list→tools/call→音频冒烟；全模块/本地 ASR 不在 v1.1 范围 |
| **双 OTA/双工具绕过平台** | 设备当前直连官方 OTA 与原生 `self.disp.*`、`aiIMG`；xinnan 自动更新 | 状态失真、升级冲突、密钥泄漏 | 平台唯一 OTA/MCP 执行面；Cloud 固件停用官方第三方 OTA、禁止原生 `self.disp.*`/`aiIMG`/`upgrade_firmware`、禁用小智自动升级；移除 SD Ark 密钥 |
| **无 RTC 与首次时间** | 当前没有 RTC 驱动；原固件无 SNTP，时间仅靠小智 OTA | 首次 TLS/日程/播报错误 | Cloud 固件只用双 SNTP（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试）校时；失败退避重试，不提供 HTTP 时间接口、不关 TLS 校验；断电后需重新校时并标注；必要时另评估硬件 RTC |
| **自动回滚未实现/不可假定** | `APP_ROLLBACK_ENABLE` 与 `SKIP_VALIDATE_ALWAYS` 并存；当前 valid 时机不可靠 | 坏固件变砖 | 关闭 `BOOTLOADER_SKIP_VALIDATE_ALWAYS`、修复启动校验，自检通过才 mark valid；实机做“断网/崩溃/不良固件回滚”验收；未验收不自动推送 |
| **服务器内存** | 3.6 GB 共享主机；同机还有既有站点 | 本地 ASR/全模块或并发任务溢出/OOM，影响同机服务 | 不引入 Docker；uvicorn workers=1、Celery concurrency=1、max-tasks-per-child=50、systemd `MemoryMax`；无本地 FunASR；监控内存；全模块不在 v1.1 范围 |
| **HTTPS 证书短期续期** | 短时 IP SAN 证书由独立 renewal timer 续期；证书路径、序列号与 timer 细节只在 server-only runbook | 漏续期导致设备与页面不可用 | 上线前加证书到期/续期失败监控；设备带可信根、不关 TLS 校验；入口固定独立 `:11400` server block，不碰现有 443/80；续期细节只留 server-side |
| **旧站点被误伤** | 同机既有站点共用 443/80 配置 | 其他站点不可用 | 只新增独立 `:11400` server block；备份；`nginx -t`；不重启无关服务，不覆盖现有 443/80 或证书配置；分阶段验证 |
| **设备主存储/基线不可恢复** | 刷机/分区会改 Flash；SD 是启动依赖；固件已有问题 | 变砖、原厂功能丢失 | Phase 0 完整备份 Flash 分区（至少 bootloader/分区表/app/NVS/otadata/assets）与 SD 镜像；保留旧分区/固件回刷包；确认 USB 下载模式可恢复 |
| **电池常态安装与 AXP2101 读取** | 电池为正常安装形态；电源/充电在 I2C0；电池接入时串口探测可能不同 | 误判供电、读数失败阻塞刷新、测试结果偏差 | 电源状态机覆盖 battery + USB/充电；AXP2101 读取超时/重试，失败不阻塞 sync/刷新；上机测试分别记录电池接入/未接入的串口探测与功耗 |
| **外部 provider 未配置/失败** | 付费 VLM/生图/TTS/LLM 可选，需要管理员密钥；默认 Keyless Open-Meteo | 功能不可用或产生假成功 | 未配置时只启用无 Key 基线，UI/API 如实提示配置；配置加密；失败任务有状态、不阻塞上传；mock/contract tests 不依赖真实 key（ADR-0005/0006） |

### 10.2 已批准的新分区表（需实测）

当前 `partitions/v2/16m.csv` 的 OTA 布局改为以下已批准布局；首次切换前必须完成整片 Flash 与 SD 备份，并通过 USB 整片烧写（旧分区下的 OTA 做不到）：

| 分区 | 偏移 | 大小 | 说明 |
|---|---:|---:|---|
| bootloader / 分区表 | `0x0` / `0x8000` | 原样（4 KiB 分区表） | 新分区表由 USB 烧写；分区表本身不能被旧 OTA 更新 |
| nvs | `0x9000` | `0x4000`（16 KiB） | 保留原偏移，便于尽量保 NVS；容量偏小，Cloud 新数据尽量放 SD/配置文件，NVS 只存必需密钥/Wi-Fi |
| otadata | `0xD000` | `0x2000` | 保留 |
| phy_init | `0xF000` | `0x1000` | 保留 |
| ota_0 | `0x20000` | `0x5F0000`（6,225,920 B，约 5.94 MiB） | 应用槽 A |
| ota_1 | `0x610000` | `0x5F0000` | 应用槽 B（新位置；旧固件下是旧 ota_1 的后半/空洞） |
| assets | `0xC00000` | `0x400000`（4 MiB） | 原为 `0x800000/8 MiB`，当前只占用约 0.56 MiB；保留标签名 `assets`；旧的 `0x800000` 内容需重新打包/烧写 |

- 校验：0x20000 + 0x5F0000 = 0x610000；+ 0x5F0000 = 0xC00000；+ 0x400000 = 0x1000000（16 MiB）。0x10000–0x20000 有 64 KiB 未分配，可留给 coredump/后续，勿临时挪作他用而不更新分区表。
- 旧 NVS 中的 Wi-Fi/Device token 不能假设在新固件可原样继续用；需要重新配网/绑定或写迁移逻辑。`assets` 内容要从仓库/原 SD 重建并验证 SPIFFS 分区挂载。
- 必须在 Phase 1 写代码前做一次“最小布局构建 + 体积报告 + 实机启动/刷写/回退”验证；如果新布局实测有问题，回退到原官方分区与固件（有备份）。这是 Phase 0/1 的实施闸门；未通过前不进入依赖新分区的功能开发。

### 10.3 需上机验证清单

- E6 原始帧经 `EPD_GetIMGBuffer`→`EPD_Display` 的色号/nibble/方向是否与模拟预览一致；实际全屏刷新耗时、BUSY 超时、连续刷新/背靠背排队的温度与闪屏；PSRAM 余量/碎片（TLS + 帧 + 音频并发）。
- SHTC3 的原始值、固定温漂与校准（源码 `-4°C`）、AXP2101 电量/电压/充电读数及读取失败/重试保护；**电池常态安装下**的 USB 插入/拔出、充电/低电策略与睡眠/唤醒电流；记录电池接入/未接入时串口探测差异。
- 新配网门户在 iOS/Android 的 captive portal 行为、2.4G 扫描、隐藏 SSID/弱信号/错误凭据；AP 随机 WPA2 口令与二维码体验。
- 双 SNTP（`ntp.aliyun.com` / `ntp.tencent.com`，3 秒超时、最多 2 次尝试）在常见网络/校园网/热点下的可用性与失败退避；没有 HTTP 时间兜底；TLS 证书束对短时 IP SAN 证书及轮换后证书的验证；TLS 握手内存与耗时。
- 现有 Ogg 播放链路对服务端转码音频的兼容（16 kHz Ogg/Opus、音量、提示音、PA）；Mic/AEC 与按键/唤醒在 Cloud + 小智两种状态间切换；音量 NVS 持久化。
- 小智 v0.9.9 与 2.5.2 的握手/MCP/外部工具；唤醒词“你好小智”是否保留；配网组件源码缺失需实测；小智服务端/端点版本固定后做回归。
- SD 缺失/损坏/写满、NVS 满、坏帧、下载中断、服务端 5xx、Wi-Fi 断连/重连、设备断电；OTA 断电/校验失败/自检失败回滚。
- 新分区表的 USB 刷写与恢复、assets 挂载、NVS 迁移；OTA 升级跨槽、回滚与版本报告。
- 按键安全：`KEY` 长按 `start_provisioning` 的屏幕确认流程、`BOOT` 长按不触发配网/不进入下载模式；首次认证 sync 关闭 enrollment、重新配网保留 `device_token`。
- 提醒三态：USB/WSS 在线即时、睡眠下次唤醒/轮询、开启主动唤醒后最早到期提醒进入 `next_sync_at`；UI 文案与真机行为一致，不宣称秒级准点。

### 10.4 外部资源与可选集成（不阻塞无 Key 基线）

- 无 Key 即可交付/运行：本地存储、默认 Keyless Open-Meteo 天气、农历、内置模板、设备协议、配额、NFC、HMAC Webhook、API Token、OTA ES256（平台自行生成/管理密钥）。默认流程不要求任何第三方付费 key。
- AI 与语音供应商（可选，Phase 3/4）：VLM、生图、TTS、LLM 的 API 或 OpenAI-compatible 地址与 key；在管理后台加密配置。没有 key 时相关功能如实显示“未配置”，核心相框不受影响；测试用 mock/contract tests。
- 小智：按 ADR-0005 部署 v0.9.9 单模块 + `mcp-endpoint-server`；无需在单模块/全模块间重新决策（v1.1 接受全局单人设）。如已有自部署地址，在管理配置中指定。
- 域名/TLS（可选）：v1.1 默认使用短时 IP SAN 证书 + 独立 `:11400` 根路径；无需选择旧版路径前缀。若未来提供域名，可在 `PUBLIC_BASE_URL` 迁移，证书细节只保存在 server-only runbook。
- COS（可选）：bucket、region、密钥与 CORS/生命周期策略；不提供时默认本地存储先跑，管理员可在 Phase 2 切换/迁移。
- 旧模式保留范围：在 Phase 0 按新分区体积预算评估；首选保留为“本地回退”，Cloud 模式为默认，不阻塞文档与架构。

---

## 11. 本文件修订边界与 Phase 0 下一步

**本文件（v1.1 文档修订）边界**：文档修订本身未编写或修改业务代码、未安装软件、未修改 Nginx/PostgreSQL/Redis、未改动设备 Flash/NVS/SD、未烧录、未生成固件、未调用第三方 AI。文档批准后，其他参与方已开始将实现落盘到 `backend/`、`firmware/`、`deploy/keys/` 等目录（进行中，不代表完整或通过验收）；这不改变“已批准 = 设计决策，不等于实现/测试已通过”的口径。服务器与设备未由本文件修订操作；真实部署/测试状态以 root 维护的 `PROGRESS.md` / `MORNING_REPORT.md` 与实测证据为准。

**Phase 0 开工清单（已批准，可立即执行）**：

1. 以 §0.2 与 `docs/adr/0001`–`0007` 为实现基线，维护仓库根 `PROGRESS.md` / `MORNING_REPORT.md`；将 v1.1 契约与 ADR 纳入变更评审。
2. 只做备份与可恢复性验证：服务器关键配置/DB 备份、设备完整 Flash 与 SD 备份、原固件可重刷验证；建立项目目录/服务账户/独立 DB 与 role/构建环境；隔离现有站点。
3. 做一个最小技术 spike（不先做完整 UI）：服务端生成一张 192,032 B E6R1 帧 → 设备 Cloud 原型校验并直接送屏；同时测新分区构建体积、刷新耗时、双 SNTP/TLS 证书校验链路与 AXP2101 读取。全部通过后再进入 Phase 1 全面开发。

---

## 附录 A：全量功能覆盖索引

| 你提出的功能 | 落点 | 阶段 |
|---|---|---|
| 超级管理员/普通用户、注册登录、开放/邀请码注册（可配）、个人资料、独立图库、配额覆盖 | §3、§6、§8、Phase 1/2 | 1–2 |
| 上传（多选/拖拽）、自动压缩原图可选、EXIF/备注、`SHTC3`/天气/日历/农历 | §5.4、§2、Phase 1/3 | 1–3 |
| 标签、搜索、收藏/点赞、多相册、跨设备复用 | §6、Phase 1/3 | 1–3 |
| E6 创作台、六色调色板、FS/Atkinson、实时预览、裁切/缩放/滤镜、文字排版 | §5.3–5.4、§7.2、Phase 1/3 | 1–3 |
| 模板库、单图/相册每设备模板、日期/农历/天气/穿衣/温湿度/纪念日/角标/电量 | §5、§7、Phase 1/3 | 1–3 |
| VLM 评分/标签/文案、故事生成、AI 生图/增强 | §5.4、Phase 3 | 3 |
| 固定间隔/每日多时段/仅手动、按电池/USB 策略、DND、分时场景、电量感知 | §5.6、Phase 1/2 | 1–2 |
| 多相册混合/顺序/随机/加权、今日优先、历史不重复、单张锁定 | §5.6、Phase 2 | 2 |
| 空投选图/上传、文字留言、留声照片、语音消息、插队下一张、限时霸屏 | §4.4、Phase 1/2/3 | 1–3 |
| 彩蛋/节日主题预约、早安/提醒/低电量播报 | §4.4、§5.6、§9.0、Phase 2/3/4 | 2–4 |
| 离线缓存 N 张、断网循环、恢复后补同步 | §5.6、Phase 1 | 1 |
| 手机 H5 上传/空投与查看；NFC 一碰链接（Phase 2）；API Token/Webhook（Phase 3） | §4.4、§7.2、§9.0 | 2–3 |
| 天气穿衣/公共订阅（每日艺术、语录、热榜、自定义） | §2、Phase 3 | 3 |
| 小智服务端地址/自定义、AI 开关、唤醒/按键/音量/麦克风、人设音色语速 | §4.5、Phase 4 | 4 |
| 语音切图/换相册/收藏/锁屏/调音量/设提醒/问信息；MCP | §4.5、Phase 4 | 4 |
| 网页文字助手 `POST /ai/chat`（SSE）、MCP ≥12 安全工具、统一工具白名单/队列/审计 | §4.5、§5.7、§9.0、Phase 4 | 4 |
| 配网 AP 强制门户、2.4G 扫描、失败重试、高级服务器地址 | §4.1、协议 §2、Phase 1 | 1 |
| 6 位配对码+二维码、设备绑定、多设备/分组、邀请协作权限 | §4.1、§8、Phase 1/2 | 1–2 |
| 设备命名/状态/电量/离线/存储/错误/日志/OTA 状态 | §4.3、§7、Phase 1/2/4 | 1–2 |
| 照片/音频配额、80/95 预警、100 拦截、回收站到期清理 | §6.3、Phase 1/2 | 1–2 |
| 本地与 COS 抽象、全局 AI/天气/VLM/TTS/小智配置中心 | §3、§7.3、Phase 1/2 | 1–2 |
| 固件 OTA 版本管理、历史版本、分组/灰度推送、回滚观测 | §5.5、§10、Phase 2 | 2 |
| 审计日志、同步日志、报错告警、健康状态、清理任务 | §7.3、§8、Phase 2 | 2 |
| 全站按 DESIGN-gemini.md：暖白/白 rail/天空蓝 pill/黑字/轻字重/无边框/柔和 glow；桌面/平板/手机 | §7、§7.4、贯穿 | 1–4 |

## 附录 B：主要依据与延伸阅读

- Waveshare 官方仓库：<https://github.com/waveshareteam/ESP32-S3-PhotoPainter>（本地克隆提交 `08e9883be03674ac78965ac3ee614bc80014cb23`）；关键文件：`01_Example/xiaozhi-esp32-IDF6.1/main/ota.cc`、`main/boards/waveshare-s3-PhotoPainter/config.h` 与板级 `.cc`、`components/port_bsp/display_bsp.cpp/.h`、`components/app_bsp/imgdecode_app.cpp`、`components/user_app_bsp/*`、`sdkconfig`、`partitions/v2/16m.csv`、`03_Firmware/*.bin`。
- 开源小智服务端：<https://github.com/xinnan-tech/xiaozhi-esp32-server>（调研时最新 v0.9.9，2026-12-15；与固件“小智核心 2.5.2”为不同项目）；MCP 接入点：<https://github.com/xinnan-tech/mcp-endpoint-server>。
- 固件侧小智 MCP 协议：<https://github.com/78/xiaozhi-esp32/blob/v2.5.2/docs/mcp-protocol.md>（注意 main 分支协议已演进，不能当 2.5.2 行为）。
- Waveshare 文档：<https://docs.waveshare.net/ESP32-S3-PhotoPainter/>（使用说明、固件烧录、FAQ、ESP-IDF）。
- 设计原则：[DESIGN-gemini.md](../design/DESIGN-gemini.md)（用户提供的第三方分析参考，原样保留 `analyzedBy` 与 `license` 行；不修改其内容）。
