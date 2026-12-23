# PhotoPainter 云端相框平台 — 交付晨报

> **2026-12-23 更新**：本文是 2026-12-22 的早期阶段基线，其中“无真实硬件测试/无提示音/无 SD 缓存风险”等结论已过时。当前固件 `2.6.1-cloud.1`（build `20261223.2`）、按键提示音、在线/最近同步语义修正、APK `1.1.1` 与仍未验证的项目，请以 [`docs/evidence/2026-12-23-release-handoff.md`](docs/evidence/2026-12-23-release-handoff.md) 和 [`firmware/CLOUD_MODE.md`](firmware/CLOUD_MODE.md) 为准。

**快照时间**：2026-12-22 03:55（Asia/Shanghai）  
**生产 release**：`20261222-034417`（03:55 快照）；最新上线 `20261222-115533`（12:00，见 `PROGRESS.md` 改版上线记录）
**生产地址**：`https://<cred.host>:11400`（真实主机名/凭据不写入仓库）  
**仓库**：`photopainter-platform`（`main` 已推送至 GitHub `PLiO-LIN/photopainter-platform`，初始交付提交，无历史可泄露）  
**结论**：Phase 0→4 的代码、前端、Cloud 固件、文档与独立 `:11400` 部署已落地；后端 87/87 线上验收、设备协议全链路、WebSocket、Celery 清理、浏览器 UI 54/54 + 相册回归 11/11、38 个离线单测、固件 131 个 host 测试 + IDF 构建均通过。**没有真实 ESP32 硬件测试，也没有真实付费 AI 供应商联调**；其余边界见 §7。

> **后续上线（2026-12-22 12:00）**：反重力改版 `bb207ff`、`bf6c4a8` 与审阅修复 `c3b3fe6`、`6d077cd` 已部署到 release `20261222-115533`（前端 bundle `index-CzUidK4V.js`）；最新 `main` 为 `6d077cd`。下文 03:55 的 87/87 验收与报告数字是旧 release `20261222-034417` 的基线记录；本次上线的验证范围、备份与回滚方式见 `PROGRESS.md` 的「2026-12-22 12:00 改版上线记录」。真实 ESP32 硬件与真实付费 AI 联调仍待完成。

---

## 1. 交付内容

| 层 | 交付 | 位置 |
|---|---|---|
| 后端 | FastAPI 1.1.0：认证/个人资料、媒体/语音、相册、Studio 模板、设备生命周期、设备协议（enroll/status/sync/ack/telemetry/assets/ws）、分享链接与访客上传、集成/Webhook、公开页 API、管理后台、AI（chat SSE / 生图任务 / TTS / jobs）、MCP Streamable HTTP、API Token、审计、配额、存储、OTA、Celery 清理 | `backend/app/` |
| 前端 | React 19 + Vite + TS：登录/注册/初始化、首页、图库、相册、创作台、设备列表与四标签详情（概览/配置/分享/数据）、配对、账户（资料/纪念日/开发者/来源）、AI（助手/创作/语音）、管理后台 6 个标签、公开 `/f/:token`、`/d/:token`、404；桌面 1440 + 移动 390 响应式 | `web/src/`、构建产物部署自 `web/dist` |
| Cloud 固件 | ESP32-S3 Cloud 模式：设备注册/配对/同步、E6R1 显示帧、配置子集、音频、命令、OTA（ES256/DER→raw64）、SD 缓存、NVS 持久化；保留本地回退 | `firmware/`、`firmware/CLOUD_MODE.md` |
| 部署 | Nginx 独立 `:11400` server block（不改现有 443/80 站点配置）；systemd api/worker/beat + TLS 到期监控 timer；部署与回滚脚本、OTA 公钥 | `deploy/` |
| 文档 | 架构评审、设备协议、数据模型、7 篇 ADR、固件 runbook、本报告、`PROGRESS.md`、脱敏证据 | `docs/` |
| 验收与测试 | 线上验收探针、设备链路探针、离线单测、浏览器 QA 脚本与截图、脱敏结果 JSON | `docs/evidence/`、`backend/tests/` |

> 运维脚本、管理员账号、数据库/Redis 密码、应用加密密钥、OTA 私钥和服务器登录信息均存放在**仓库外私有运维目录**，未进入仓库与报告；交接时由负责人线下移交。仓库只包含 OTA 公钥（`deploy/keys/ota_public.pem` 与固件内置同一把）。

## 2. 生产运行状态（实测）

- `photopainter-api`、`photopainter-worker`、`photopainter-beat`、`photopainter-tls-check.timer`、`nginx`：**全部 active**。
- `GET /healthz`：`db=ok`、`redis=ok`、`version=1.1.0`。
- 单 worker uvicorn（127.0.0.1:8140）+ Celery concurrency 1；systemd `MemoryMax` 分别限制 API 700M / worker 360M / beat 160M。目标主机约 3.6 GB 内存，实测可用约 1.8 GB。
- 只新增 `:11400` 独立 HTTPS 入口；原站点 443/80 配置未改。
- 管理端 `/api/v1/admin/system/health` 返回 `tls.readable=true`、`days_remaining≈5.82`、`checked_at`；`active_rollouts=0`、`open_alerts=0`。
- 发布目录：`/srv/photopainter/current` → `releases/20261222-034417`（最终含移动端 SectionHeader 布局修复的前端 bundle `index-BgcFsUWo.js`）。

## 3. 实测证据

| 验收 | 结果 | 证据 |
|---|---|---|
| 功能/管理/内容/OTA live 验收 | **87/87 PASS** | `docs/evidence/live-acceptance-2026-12-22.json`（逐项检查名） |
| 设备协议全链路探针 | exit 0，全链路通过 | 同证据 JSON；覆盖注册→认领→轮换 token→sync→E6R1 下载 SHA 匹配→ack→telemetry→MCP 绑定→配置 v2→二同步→撤销 |
| WebSocket `/device/v1/ws` | 通过 | 无 token → `AUTH_INVALID` + 4401；`ping`→`pong`；排队 command 时收到 `sync_now(command_queued)` |
| Celery `cleanup_expired` | 通过 | 通过 worker `delay().get(timeout=45)` 实跑：`ok=true`，本次清理 `commands_expired=1`（其余计数为 0） |
| 离线单测 | **38 passed / 0 failed** | `python -m pytest backend/tests -q`（4.53s），见 `backend/tests/test_core.py` |
| 浏览器桌面 1440/mobile 390 QA | **54/54 步通过**，console/page/http 错误均 0，实测截图 **60 张** | `docs/evidence/ui/qa-report.json`、`docs/evidence/ui/UI_QA.md`、截图 |
| 相册回归（真实 UI） | **11/11 checks**：创建→选 2 图→删除非空相册→404，控制台/网络 0 错误 | `docs/evidence/ui/journey-album-report.json` |
| 固件 host 测试 | **131 passed** | `firmware/tests/`（含 E6R1、DER 归一化、配置 cJSON、OTA 公钥指纹） |
| 固件 IDF 6.1 全量构建 | 成功 | `firmware/build/xiaozhi.bin` 4,123,968 B，占 `0x5F0000` 槽位 66%，余 2,101,952 B；SHA-256 `59cd03b865e328df91f06a6b35594d859f4b038b4d83bcbb391e2973b65b89f8` |
| OTA 占位发布 | 通过 | 上传/签名 manifest/ES256 验签（仓库公钥）/下载 SHA+大小/ack downloading→success/rollout success；错误槽位和低版本不被 offer；测试后全部 revoke，设备固件版本恢复 1.1.0 |
| 密钥与隐私扫描 | 拟提交树 0 命中（真实主机、真实 IP、Windows 用户路径、私钥、`sk-`、设备/分享 token、COM 口等） | 见 §9 扫描说明 |

### 3.1 本轮修复并实测的关键缺陷

- **Webhook token 500**：`new_token("ppwh_",10)` 由 29 字符改 19 字符匹配 `prefix String(20)`。
- **Webhook 删除/校验 500**：`sha256_hex` 传 str 改 `.encode()`。
- **Webhook 签名同步 `no_content`**：签名投递先以消息-only takeover 入队，原 sync 只发 notice 却让状态卡在 queued；现消息-only 直接置 displayed，语音-only 等 audio ack 后收口；并支持带 `asset_id` 的签名 takeover 正常 show（验收用例覆盖）。
- **动态路由吞掉 playback favorite/lock/unlock**：`/playback/{action}` 改为显式 next/previous 路由后恢复 200。
- **OTA 资格**：注册的通用型号 `PhotoPainter` 等价于 `esp32s3-photopainter-e6`；release 目标槽位必须是非运行槽（默认上传 `ota_1`）；canary 默认 100；版本必须等于固件镜像内编译版本。
- **OTA 预发布版本排序**：`2.6.0-cloud.10 > 2.6.0-cloud.2 > 2.6.0-cloud.1 > 2.6.0`；修复前仅比数字 X.Y.Z，云预发布版本会被判等。
- **删除非空相册 500**：PostgreSQL `album_items` 外键在 SQLAlchemy flush 父删除时尚未删子行；子删除前 `db.flush()`，live + UI 回归验证 200→404。
- **TLS 到期不可见**：新增 root 只读公钥的 oneshot `check_tls.py`，写 `$DATA_DIR/tls_cert_expiry.json`（0644，仅到期信息），admin health 回退读取；timer 已启用并实跑（原 `readable=false` → 现 `readable=true`、days_remaining）。
- 其它修复：缺少 `select` 导入、`DeviceCommand` 导入、旧可选路由未 include、API Token `profile:write`、`PATCH /auth/me`、cost 源 quote refresh 等，均随 87/87 验收覆盖。

## 4. 关键设计落地说明（与 ADR 对齐）

- **E6R1 服务端渲染权威**：800×480、4 bpp、192,032 B（32 B 头 + 192,000 B 负载）；6 色硬件码 0/1/2/3/5/6；模板 12 个，全部单测渲染为 800×480 RGB；帧以原生 E6R1 下发，设备不重渲染。预览 PNG 由同一 E6 管线生成。
- **AI 诚实未配置**：OpenAI-compatible LLM/生图/TTS 适配器 + 管理员加密配置 + 任务队列完整存在；**未配置任何真实付费 Key**。live 实测 `/ai/chat`=503 `LLM_NOT_CONFIGURED`、`/ai/generate`=503 `IMAGE_NOT_CONFIGURED`、`/ai/tts`=503 `TTS_NOT_CONFIGURED`；MCP `pp.generate_card`/`pp.speak` 返回对应 `*_NOT_CONFIGURED`，不产生伪造结果。网页 chat 在已配置时走 SSE（事件 `meta/tool_call/tool_result/delta/done/error`；`delta` 为文本切片而非真 token 流，文档已注明），未配置走普通 JSON 503。
- **MCP**：14 个安全工具；设备由 API Token/会话绑定决定，参数里出现 `device_id` 直接 422；viewer 不可写；调用写审计；无 token 401、未绑定 `DEVICE_BINDING_REQUIRED`。已用绑定 token 实测 `tools/list` 14、`pp.get_device_status`、`pp.set_volume` 与诚实未配置工具路径。
- **设备同步**：`sync` 返回版本化 config、plan（带 E6R1 frame_id/URL/expiry）、commands、audio、ota；ack 幂等；每设备状态机；DND；takeover 优先级（消息、webhook、airdrop、NFC、定时公告、提醒等）；到期 scheduled_announcements 计入 next_sync；`delivery.wake_for_reminders` 为全局配置，无“单条 wake_device”。WebSocket 仅作为唤醒 hint，不承载状态；当前固件如实声明 `wss_hint:false`，不连接 WS。
- **OTA**：canonical manifest（9 字段排序 JSON）→ base64url；ES256 DER 签名；公钥仓库/固件一致并 host 测试；设备验签后转 raw64 供 PSA；wrapper 与 manifest 同名关键字段一致性校验。默认上传目标 `ota_1`；admin UI 表单不发送 `hardware_model`（由后端固定）。
- **安全与配额**：CSP 头；`/mcp` 不被 SPA fallback 吞掉；访问/登录/设备/上传限流；私密内容通过签名 URL 短期访问；分享 token 仅存哈希、日志/响应不回显密钥；集成密钥加密、列表掩码；管理员软删除集成保留 disabled 行，前端显示“已停用/重新启用”。
- **运维文档偏差已对齐**：设备命令实际白名单为 `cache.clear / display.refresh / display.test_pattern / device.reboot / network.provision`（固件同时接受 `reboot`、`provisioning.start` 别名；旧 `diagnostics.ping` 不在平台白名单）；显式解绑会清空 device token hash，随后请求返回 `AUTH_INVALID`（固件对 `AUTH_INVALID`/`DEVICE_REVOKED` 都清 token 重新 enrollment）。协议文档已更新说明。

## 5. 部署与运维手册

1. **重新部署**（从受信任运维机）：运行私有 `deploy.py`（打包 `backend`、`deploy`、`web/dist`、`docs/adr`，上传发布目录，写 `/etc/photopainter/env`、nginx 配置、systemd units，重启 api/worker/beat + nginx reload，安装/启动 TLS timer）。输出 `DEPLOY RC 0` 即完整成功；随后看 `/healthz` 与 `systemctl is-active photopainter-{api,worker,beat}`。
2. **配置**：`/etc/photopainter/env`（root:photopainter 0640）保存 DB/Redis/加密 key/TLS 路径/数据目录等；OTA 私钥 `/etc/photopainter/ota_private.pem` 仅服务/发布端可读；不在仓库。
3. **日志**：`journalctl -u photopainter-api -n 600 --no-pager -o cat`、worker/beat 同理；部署脚本用系统 python + paramiko/SSH 密钥，不在仓库。
4. **数据库/Redis**：独立库与角色，仅本机监听；`alembic` 不在本次范围（`AUTO_CREATE_TABLES=true` 首次建表，生产后续迁移须先备份）。**未做自动 DB 备份**，见 §7。
5. **TLS 到期监控**：`deploy/scripts/check_tls.py` 由 `photopainter-tls-check.timer`（每日 04:17 UTC + 开机 2 分钟后，随机延迟 ≤5 分钟）以 root 运行，输出 `/srv/photopainter/data/tls_cert_expiry.json`；health 读取。短周期 IP 证书阈值设为 `<2 天` 才 `expiring_soon`。
6. **验收探针**：私有 `probe_features.py`（87 项，覆盖 admin/内容/分享/webhook/OTA）/`probe_device.py`（设备全链路）/`probe_device.py` 会创建临时设备；生产数据中保留了验收设备、disabled 集成、revoked 占位 release/rollout 与占位审计，均不暴露密钥；发布测试固件是带 `0xE9` 头的占位镜像，不是可启动固件。
7. **Web 测试**：`web/scripts/ui-qa.mjs`、`ui-journey-album.mjs` 需 `PP_QA_ACCOUNT_FILE` 指向仓库外私有账号 JSON，`PP_QA_BASE` 指向实际 origin；报告自动脱敏 origin/token/账号路径。超时/重启窗口会造成假 502，需在稳定窗口重跑。
8. **清理任务**：beat 每 600s 调 `app.tasks.cleanup_expired`；已通过 worker 真跑一次（expired command 1）。`run_generation_job` 无 Key 时不触发真实生成。

## 6. 前后端契约与界面验收

- 54 个浏览器步骤覆盖：登录、首页、图库/详情、相册列表/详情、创作台、设备列表/概览/配置/分享/数据、配对、账户四标签、AI 三标签（未配置诚实态）、管理后台六标签、公开上传页/公开展示页、404；桌面 1440×1000 与移动 390×844 全通过、无横向溢出。
- 真实 UI 相册回归：新建相册→从图库选 2 张→删除（确认）→跳回相册列表→API GET 404；`nonEmptyAlbumDeleteStatus=200`、`albumAfterDeleteStatus=404`；11/11 checks。
- 清理：6/6 cleanup 动作成功（临时 d/f 分享撤销后确认 `enabled=false`，临时相册删除后确认 404）；无残留临时资源。
- 修复了前端真实缺陷：`/albums/:id` 参数名错误导致详情 404；设备“连接状态”显示原始枚举。
- **边界**：Playwright 是 headless Chromium 移动视口模拟，不是实体手机/真实浏览器手测；页面验证以加载/关键交互/相册删除回归为主，未对每个后台写表单（如 OTA 上传 UI、邀请注册、Token/Webhook 创建 UI、AI 配置 UI）逐项点击；这些后端 API 由 87 项 live 验收覆盖，前端代码已实现但未全部走完真实浏览器提交。

## 7. 未验证 / 已知限制（必须保留）

1. **无真实 ESP32-S3 PhotoPainter 硬件测试**：显示 E6 波形/BUSY/方向、音频 codec、PMIC 电量/充电、按键与深睡唤醒、SD 缓存、Wi-Fi 配网门户、TLS/SNTP、NVS 掉电、真实 OTA 下载/双槽切换/回滚均未实机验证；`firmware/build/xiaozhi.bin` 构建成功但**未烧录**，`cloud_flash.py` 仅验证了拒绝/干跑路径，未打开串口。固件声明不支持 WebSocket hint（`wss_hint=false`），实际设备目前只靠 HTTPS 轮询/计划同步。
2. **真实付费 AI 未联调**：没有配置真实 LLM/图像/TTS Key，因此没有真实聊天、生图、语音合成验收；仅适配器、加密配置、队列、未配置 503、MCP 工具保护与 UI 诚实态已实测。“SSE token 流”实际是 80 字符切片，不是供应商 token 事件流。
3. **OTA 验收使用占位固件**：只验证签名 manifest、SHA/大小、槽位/型号资格与 ack/rollout 状态；占位镜像不是可启动 ESP-IDF 镜像，真实 `2.6.0-cloud.1` 构建未上传到生产走完整 OTA。`sha256` 证据对应固件构建产物；上传 release 的 version 必须匹配固件编译版本。
4. **TLS**：`:11400` 使用短周期 IP 证书（约 6 天有效期）；当前浏览器验收/探针均使用**忽略证书校验**的 HTTPS（`ssl_verify=0`，Playwright `ignoreHTTPSErrors`），未验证公网信任链。宿主机原本的 distro `certbot 2.9.0` 定时器因续期配置由较新 certbot 生成而报错（与本次部署无关，先前已存在）；另有既有自定义续期 timer 使用另一项目的较新 certbot，但本次未改动它、也未验证下一次自动续期。到期监控只读到期日，不自动修复。**负责人需关注 6 天有效期并在续期后确认服务**。
5. **运维边界**：未做自动数据库/对象存储备份与恢复演练；未做压力/长时间稳定性/内存上限打满测试；未做外部渗透测试（已做定向 SSRF/权限/密钥/日志/依赖扫描与负向接口测试）。
6. **Celery 生成任务**：`cleanup_expired` 已实跑；`run_generation_job` 因无付费 Key 未执行真实生成；worker/beat 服务健康。
7. **固件已知限制**：OTA trial 成功采用通用 cloud display-commit 标记（可能被 overlay 命中）；非 OTA ack/命令去重仅 RAM；无设备端恢复出厂；无提示音/麦克风；配置仅支持文档子集；每日刷新时间不在本地调度；OTA 预发布版本排序已在本次后端修复，实际 `2.6.0-cloud.1` 构建未参与生产联动。
8. **文档部分旧表述**：`docs/architecture/01-review.md` 等历史评审文本保留当时设计语境；与实现有差异处以协议文档 §3.7/§7/§8 的“2026-12-22 实测”注记与本报告为准。

## 8. 凭据与仓库

- 管理员邮箱/密码、服务器 SSH、数据库/Redis 密码、`APP_ENCRYPTION_KEY`、Setup Token、Webhook/API/Device token、OTA 私钥只存在于仓库外私有运维目录或服务端；本仓库与报告只保留占位符 `<cred.host>`、`<USERPROFILE>`、`<WORKSPACE>` 与 OTA 公钥。
- `.gitignore` 排除 `.env*`、私钥、`web/dist`、`firmware/build`、`node_modules`、运行数据、日志与构建产物；交付的 `web/dist` 已构建并部署，但不入 git（可 `npm ci && npm run build` 复现）。
- 首次交付提交已成功推送到 `https://github.com/PLiO-LIN/photopainter-platform` 的 `main`（新分支，无 force push）；提交说明见 `git log`，后续如追加文档提交以远端 HEAD 为准。历史从零开始，推送前已扫描确认无真实主机/IP、私钥、凭据、设备/分享 token、Windows 用户路径与 COM 口。

## 9. 交付自检命令（可复跑）

```powershell
# 后端单测（本地 venv，不触网）
cd backend; python -m pytest tests -q                         # 38 passed

# 前端门禁
cd web; npx tsc --noEmit; npx eslint src; npm run build       # exit 0

# 固件 host 测试（需 ESP-IDF 6.1 环境/编译器）
python -m pytest firmware/tests -q                            # 131 passed

# UI 验收（稳定窗口，需私有账号文件）
$env:PP_QA_BASE='https://<cred.host>:11400'; $env:PP_QA_ACCOUNT_FILE='<PRIVATE_OPS_DIR>/admin_account.json'
npm run qa:ui; npm run qa:journey
```

**最终判断**：核心平台在无付费 Key、无真实硬件的边界下已经达到“代码完整、诚实降级、线上可验收、可部署、可回滚”的交付状态；不能宣称真实硬件显示/音频/OTA 或真实 AI 生成已经通过。上述限制在 UI、API 与文档中均保持诚实，不伪造结果。
