# PhotoPainter 云端相框平台

PhotoPainter 是一个面向 **ESP32-S3 PhotoPainter 800×480 六色墨水屏相框** 的自托管云端平台与配套固件项目：用户在 Web/H5 上传照片与语音，在服务端完成 E6 六色渲染、播放编排、设备同步与 OTA，相框只负责校验并显示预烘焙的原生帧。

> 工作名：PhotoPainter 平台（正式品牌名待定）。
>
> **实现快照（2026-12-22 03:55 +08:00）**：Phase 0→4 的 `backend/`、`web/`、`firmware/` 与 `deploy/` 已落地并部署至独立生产入口 `https://<cred.host>:11400`；线上功能验收 87/87、设备协议全链路、浏览器 QA 54/54、后端单测 38、固件 host 测试 131 + IDF 构建通过。**未做真实 ESP32 硬件验证，未配置真实付费 AI Key，未烧录固件**；部署使用短周期 IP 证书且验收时忽略证书校验。完整证据、运维说明与未验证边界见根目录 [`MORNING_REPORT.md`](MORNING_REPORT.md) 与 [`PROGRESS.md`](PROGRESS.md)。架构文档中的 Phase 0 闸门/真机验收要求仍保留，不因代码完成而视为已满足。
>
> **后续部署（2026-12-22 12:00 +08:00）**：反重力改版（E6 OKLab/5 种抖动/3 套色板、14 套模板、Studio、设备同步、内容源与品牌 Logo）及审阅修复已部署到 release `20261222-115533`（bundle `index-CzUidK4V.js`），`main` 为 `6d077cd`。本次上线验证、部署前备份与回滚方式见 [`PROGRESS.md`](PROGRESS.md) 的「2026-12-22 12:00 改版上线记录」；真实硬件与付费 AI 联调仍未验证。
>
> **Android 控制台（2026-12-22 15:55 +08:00）**：官方 Android WebView 壳 `com.photopainter.console` v1.1.0 已构建、签名并上线：下载页 `https://<cred.host>:11400/download/android/`，更新清单 `/download/android/latest.json`。它直接加载同一线上网页，界面/功能随云端发布下次加载即同步；只有壳自身更新才走站内提示 → 下载校验 → 系统安装确认。**本机没有 Android 真机或模拟器，未做设备端安装运行验证**；架构、发布 runbook 与验证边界见 [`android/README.md`](android/README.md)。

## 架构要点

- **服务端渲染权威**：E6R1 为固定的 800×480、4 bpp、192,032 字节原始帧（32 字节头 + 192,000 字节负载）；裁切、六色量化、Floyd–Steinberg/Atkinson 抖动与模板排版全部在服务端完成，浏览器预览与设备帧走同一条管线，设备只校验并送屏。线上 nibble 色号不变（0 黑/1 白/2 黄/3 红/5 蓝/6 绿；4、7–15 禁止）；预览/模拟使用反射校准色 `#1d1d1b / #f2eee4 / #e8c53a / #ae392d / #2e5a8d / #377753`，不是纯 RGB 原色，也绝不把 RGB 写入帧。
- **独立 Cloud 模式固件**：在官方固件基础上新增 Cloud 模式，保留本地回退；新分区布局为两个 `0x5F0000` OTA 槽 + 4 MiB `assets`，首次切换前完整备份并 USB 重刷；OTA 使用统一 **canonical manifest + ES256 DER**（`manifest_b64` 为 base64url 无 padding 的排序键、无空白 JSON，`signature_b64` 只签 manifest；公钥 `deploy/keys/ota_public.pem` 编译进固件，不随仓库分发私钥）；自检通过才标记有效并验证回滚。Cloud 模式停用官方第三方 OTA 与原生 `self.disp.*` / `aiIMG` / `upgrade_firmware` 工具，并移除 SD 卡上的 Ark 密钥；`firmware_rollout_devices` 是唯一 rollout 目标/状态明细表。
- **诚实的在线/睡眠语义**：USB 常醒或 WSS 在线时，门铃触发立即同步；电池深睡时按计划换图与轻量轮询（默认每 30 分钟，可配置）执行。提醒在线时尽快送达，睡眠时在下一次唤醒/轮询执行；可选“主动唤醒”把最早到期提醒计入 `next_sync_at`，但不承诺秒级准点。
- **独立公网入口**：Nginx 新增独立 HTTPS `:11400` server block，根路径 `/` 提供 SPA，`/api/v1/...`、`/device/v1/...`、`/healthz`、`/f/{token}`、`/d/{token}` 全部为根路径（使用根路径、无旧版前缀），反代到 `127.0.0.1:8140`；**不改动现有 443/80 配置**。`PUBLIC_BASE_URL` 仍可配置，便于将来迁移域名或子路径。
- **时间引导**：11400 仅提供 HTTPS；云端时间引导只使用双 SNTP（`ntp.aliyun.com`、`ntp.tencent.com`，3 秒超时、最多 2 次尝试），失败则退避重试，绝不关闭 TLS 证书校验；设备本地配网 AP 门户是唯一 HTTP 例外，不提供 HTTP 时间接口。
- **设备生命周期**：认领后 `pending`，首次带 `device_token` 的认证 `POST /device/v1/sync` 成功才 `active` 并关闭 enrollment；设备状态 `pending|active|disabled`，enrollment 状态 `pending|claimed|active|expired|revoked`；管理员禁用返回 `403 DEVICE_DISABLED`。实现中显式解绑/移除会清空 token hash，设备随后请求返回 `401 AUTH_INVALID`；固件对 `AUTH_INVALID` 与 `DEVICE_REVOKED` 都清除 NVS token 并重新 enrollment。重新配网保留 token。
- **轻量单机栈**：FastAPI + React 19 / Vite / TypeScript / Tailwind CSS / Radix + PostgreSQL 16（独立 database 与 role）+ Redis + Celery；媒体只依赖 Pillow + NumPy（不引入额外 CV 库）与 FFmpeg；不使用 Docker。针对 3.6 GB 共享主机，uvicorn workers=1、Celery concurrency=1、max-tasks-per-child=50，并用 systemd `MemoryMax` 设置上限，不挤占同机其他站点。
- **默认本地存储 + 可切换 COS**：本地盘软上限 20 GiB、安全余量 2 GiB；COS 为可切换适配器，由管理员控制写入驱动与迁移。用户默认配额 2 GiB（无限为 `-1`），配额记在上传者 `owner_user_id`；匿名 NFC 访客上传归设备 owner 并占用其配额，受访客上传设置约束。
- **无 Key 也能跑通核心**：本地存储、默认 Keyless Open-Meteo 天气（带提供商抽象）、农历、内置模板、设备协议、配额、NFC、HMAC Webhook、API Token 与 ES256 OTA 均不依赖第三方付费密钥。付费 VLM / 生图 / TTS / LLM 等通过管理员加密配置接入 OpenAI-compatible 适配器，并用不依赖真实密钥的 mock/contract tests 验证；未配置时 UI 与 API 如实显示“未配置”，不伪造结果。
- **AI 路线**：Phase 4 采用 `xinnan-tech/xiaozhi-esp32-server` v0.9.9 **单模块** + 外部 ASR/LLM/TTS API，不部署本地 FunASR，全服务端共用一个人设；`mcp-endpoint-server` 受控部署且仅监听本机/内网。平台 MCP 提供不少于 12 个安全工具；网页文字助手 `POST /ai/chat`（SSE）复用同一工具白名单、队列与审计。

## 仓库布局（2026-12-22 实现快照）

```text
README.md / PROGRESS.md / MORNING_REPORT.md
docs/
  architecture/  01-review.md、02-device-protocol-v1.md、03-data-model-v1.md
  adr/           0001-stack-and-memory.md ... 0007-design-system-and-headless-ops.md
  design/        DESIGN-gemini.md（用户提供的设计参考，原样保留）
  evidence/      live-acceptance-2026-12-22.json、ui/（60 PNG、qa-report.json、journey-album-report.json、UI_QA.md）、
                 android/（下载页 desktop/mobile 截图、QA 报告与上线校验摘要）
backend/
  app/           FastAPI 1.1.0：config/db/models/security/deps/...、routers/{auth,media,albums,studio,devices,
                 device_protocol,files,integrations,public,admin,ai,mcp}.py、services/{e6,render,templates,media,
                 schedule,device_sync,mcp_tools,intelligence,netguard,ota,quota,storage,weather,...}.py、tasks.py
  tests/         test_core.py（38 个离线单测，无网络/DB 依赖）
  requirements.txt / requirements-dev.txt
web/
  src/           React 19 + Vite + TS 全量 SPA（页面、组件、API 类型、Auth/Toast/Confirm、自托管字体）
  scripts/       ui-qa.mjs、ui-journey-album.mjs（Playwright live QA，origin/账号从环境变量注入）
  dist/          构建产物（.gitignore 排除；部署时由 npm run build 生成，本快照已构建并部署）
deploy/
  keys/ota_public.pem       OTA 验签公钥（仅公钥；签名私钥不在仓库）
  nginx/photopainter.conf.template   独立 :11400 server block（反代 127.0.0.1:8140）
  systemd/                  api / worker / beat / tls-check.service / tls-check.timer
  scripts/check_tls.py      root 只读取公钥到期摘要 → $DATA_DIR/tls_cert_expiry.json
android/
  README.md                  架构、原生能力、更新协议、构建/签名/发布 runbook、已验证与未验证边界
  version.json / build.py    版本与发布说明；纯标准库构建 → aapt2 → javac → d8 → zipalign → apksigner
  app/src/main/              原生 WebView 壳（MainActivity）、更新管理（UpdateManager）、只读 APK Provider（UpdateApkProvider）
  site/index.html            同源下载页模板（产物写入 android/dist/，在线路径 /download/android/）
firmware/
  components/cloud_mode/    Cloud 模式：app、display、config、audio、crypto、http、ota、wifi、qrcodegen
  components/cloud_core/    E6R1、工具函数
  main/ boards/ partitions/ scripts/ tools/ tests/ migration/ sdkconfig* CMakeLists.txt LICENSE 等
  CLOUD_MODE.md             构建/烧录/恢复/OTA runbook 与未验证清单
  build/xiaozhi.bin         构建产物（.gitignore 排除；4,123,968 B，IDF 6.1 build 成功）
```

部署路径 `/srv/photopainter/{releases,venv,data,current,apk}` 与 `127.0.0.1:8140` 为实际生产路径（回环/服务端路径）；仓库不包含服务器凭据、真实主机 IP、私钥、Android 发布密钥或运行数据。`scripts/`、旧 `app/` 等空目录/历史草稿不属于最终交付。

## 文档入口（建议按此顺序阅读）

1. [架构与实施评审 v1.1](docs/architecture/01-review.md) — 先读这篇：范围、技术栈、运行拓扑、权限与配额、安全、Phase 1–4 交付范围与验收闸门。
2. [设备—云端协议 v1.1](docs/architecture/02-device-protocol-v1.md) — 配网、双 SNTP、enrollment 生命周期、sync/ack、E6R1 帧、遥测、音频、ES256 OTA、小智/MCP 边界。
3. [数据模型与配额 v1.1](docs/architecture/03-data-model-v1.md) — 表结构、状态机、冻结默认值、配额记账、保留期与配置 schema。
4. 架构决策记录（ADR）：
   - [ADR-0001 技术栈与内存约束](docs/adr/0001-stack-and-memory.md)
   - [ADR-0002 公网入口、TLS 与时间引导](docs/adr/0002-network-entry-and-time.md)
   - [ADR-0003 固件分区、备份与回滚](docs/adr/0003-firmware-partition-ota-rollback.md)
   - [ADR-0004 存储、配额与保留期](docs/adr/0004-storage-quota-retention.md)
   - [ADR-0005 AI 路线与提供商适配器](docs/adr/0005-ai-route-and-provider-adapters.md)
   - [ADR-0006 无 Key 回退与如实状态](docs/adr/0006-no-key-fallback-honest-states.md)
   - [ADR-0007 设计系统与无头部署运维](docs/adr/0007-design-system-and-headless-ops.md)
5. [设计参考：Gemini Analysis（DESIGN-gemini.md）](docs/design/DESIGN-gemini.md) — 用户提供的全站设计原则，**原样保留**，含其 `analyzedBy` 与 `license` 行；全站 UI 以它为准，第三方素材与品牌名不复制。
6. [Android 控制台说明](android/README.md) — WebView 同源壳、照片/音频/固件选择与下载、网页指纹刷新、应用壳更新协议、构建签名发布 runbook，以及**未在真机/模拟器验证**的明确边界。

`docs/architecture/` 下三个文件名中的 `v1` 为历史兼容名称，内容版本以各文件顶部的 v1.1 批准记录为准。

## 快速开始（实现快照）

实现已部署到独立 `:11400` 入口并通过软件/模拟设备/浏览器验收，但未做真实硬件与真实付费 AI 联调；使用前请先阅读 [`MORNING_REPORT.md`](MORNING_REPORT.md) §7 的限制。参与者可按以下路径开始：

1. 阅读 [架构评审](docs/architecture/01-review.md) 的 §0 决策摘要与 §9.0 分期补遗，以及 [ADR-0001](docs/adr/0001-stack-and-memory.md)、[ADR-0002](docs/adr/0002-network-entry-and-time.md)。
2. 准备目标环境时使用占位符，不要把真实主机、凭据或证书细节写进仓库：
   - 公开基址：`https://<SERVER_HOST>:11400/`（`PUBLIC_BASE_URL` 可配置；未来域名示例为 `https://<EXAMPLE_DOMAIN>/`，仅为占位）；
   - 设备串口示例：`<SERIAL_PORT>`；
   - 主机地址、SSH/部署凭据、TLS 证书路径与续期 timer 细节只保存在 server-only runbook。
3. 具体模块现状以各目录实际代码与说明为准；进入**真实硬件上线**前仍须完成：主机与设备完整备份、可恢复性验证、最小 E6R1 → 设备送屏、固件 USB 烧录、TLS/SNTP/音频/OTA 回滚的实机冒烟测试。Phase 0 闸门与验收标准见架构评审 §9–§10、`firmware/CLOUD_MODE.md` 与本报告 §7。
4. 实施状态与每日进展由根目录 `PROGRESS.md` 与 `MORNING_REPORT.md` 跟踪；复跑命令与证据见 `MORNING_REPORT.md` §3/§9 与 `docs/evidence/`，本文档不替代实测状态。

## 安全披露

- 公开文档只包含脱敏设计与占位符（`<SERVER_HOST>`、`<PUBLIC_BASE_URL>`、`<SERIAL_PORT>`、`<EXAMPLE_DOMAIN>`）；代码/配置与文档均不应包含真实公网 IP、个人路径、SSH 凭据、串口设备名、证书路径/序列号、签名私钥或第三方 API 密钥。若在实现中发现此类内容，请按安全漏洞处理。
- 如发现安全漏洞或疑似密钥泄露，请**不要**在公开 issue 中披露细节，使用 GitHub 仓库的私密漏洞报告渠道（Security → Report a vulnerability）或直接联系维护者；请同时避免粘贴可用的凭据、Cookie、设备 token 或完整签名 URL。
- 部署配置、环境变量文件、证书材料与续期运维手册只保存在服务器侧，不随仓库分发，也不应进入日志或截图。
- Android 发布 keystore、密码与 `android/local.properties` 只保存在私有运维目录/离线备份；`android/{build,dist}/` 已 gitignore，仓库不含真实 host 或密钥。发布签名证书 SHA-256 是公开校验信息，会出现在 `latest.json` 与下载页。

## 许可证说明

- 本仓库**根目录当前未附带项目 LICENSE 文件**（`firmware/` 内保留其上游/第三方 LICENSE，受其各自条款约束）。在维护者补充明确的项目许可证前，默认保留全部权利；开源许可证选型与第三方依赖许可详见实施阶段的独立说明。
- [docs/design/DESIGN-gemini.md](docs/design/DESIGN-gemini.md) 是第三方设计分析参考，按其头部的 `analyzedBy: getdesign.md` 与 `license` 行原样保留；它不是本项目原创内容，不在本项目许可证覆盖范围内，复用前请阅读其许可条款。
- 文中提及的 Waveshare 官方固件仓库、`xinnan-tech/xiaozhi-esp32-server`、`mcp-endpoint-server` 等外部项目分别遵循其各自许可证与商标政策；本文档仅作技术引用，不代表已获授权分发或官方背书。

## 参考来源

- 设备：Waveshare 官方固件仓库 [`waveshareteam/ESP32-S3-PhotoPainter`](https://github.com/waveshareteam/ESP32-S3-PhotoPainter)（设计基线提交 `08e9883be03674ac78965ac3ee614bc80014cb23`）及公开文档；硬件结论以源码与后续上机验证为准。
- 小智服务端：[`xinnan-tech/xiaozhi-esp32-server`](https://github.com/xinnan-tech/xiaozhi-esp32-server)（调研版本 v0.9.9）与 [`mcp-endpoint-server`](https://github.com/xinnan-tech/mcp-endpoint-server)。
- 设计参考：[DESIGN-gemini.md](docs/design/DESIGN-gemini.md)（第三方分析，保留 analyzedBy 与 license 行）。

所有“目标 / 验收 / 待验证”表述均为设计或验证闸门，不是已实现或已通过的声明。
