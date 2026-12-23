# PhotoPainter 平台 — 实施进度（PROGRESS）

> **2026-12-23 更新**：本文为 2026-12-22 的历史进度；最新交付状态见 [`docs/evidence/2026-12-23-release-handoff.md`](docs/evidence/2026-12-23-release-handoff.md)。当前为固件 `2.6.1-cloud.1`（`20261223.2`）与 APK `1.1.1`，早期“未做真实硬件验证/无提示音”等条目不再代表现状。

**最后更新**：2026-12-22 15:55（Asia/Shanghai）
**当前状态**：Phase 0→4 已实现并部署至独立生产入口 `https://<cred.host>:11400`；初始 git 快照与 12:00 改版均已推送到 GitHub `PLiO-LIN/photopainter-platform` 的 `main`。最新线上 release 为 `20261222-115533`（前端 bundle `index-CzUidK4V.js`）。Android 控制台 APK v1.1.0 已上线 `/download/android/`。
**最终证据**：`MORNING_REPORT.md`、`docs/evidence/live-acceptance-2026-12-22.json`、`docs/evidence/ui/`。

## 2026-12-22 12:00 改版上线记录

- **上线内容**：反重力改版 `bb207ff`（E6 OKLab 引擎/5 种抖动/3 套色板、14 套模板、Studio 大改、设备同步与内容源）与 `bf6c4a8`（Westie 品牌 Logo），以及审阅修复 `c3b3fe6`、`6d077cd`（蓝噪保真、内容源归属、留言空投覆盖、跨午夜场景、空相册回退、AI 帮写限制与槽位映射、载入编辑配方恢复、快捷指令指南、保存按钮/删除确认/重置预设、caption 仅保存时回写）。
- **发布**：通过私有 `deploy.py` 发布到 `/srv/photopainter/releases/20261222-115533`，`current` 已指向该目录；部署脚本返回 `DEPLOY RC 0`。前端入口为 `index-CzUidK4V.js`。
- **部署前备份**：`/srv/photopainter/backups/pre-20261222-115438`，含 `photopainter.dump`（`pg_dump -Fc`）、`data.tar.gz`、`env.backup`、`nginx-photopainter.conf` 与 `MANIFEST`。DB dump 已用临时库做恢复验证（50 张表、2 个用户，随后删除临时库）；uploads 备份 125 个条目；`env.backup` 权限 600。
- **回滚**：本次无数据库 schema 变更，代码回滚只需把 `current` 指回上一版 release 并重启服务：`sudo -n ln -sfn /srv/photopainter/releases/20261222-034417 /srv/photopainter/current`，再 `sudo -n systemctl restart photopainter-api photopainter-worker photopainter-beat`。若数据也需恢复，用上述 `photopainter.dump` 做 `pg_restore`，并先停写。
- **上线验证**：后端离线单测 **48 passed**（新增蓝噪保真与周五跨午夜场景回归）；`compileall` 通过；前端 `tsc --noEmit`、`eslint src`、`npm run build` 均通过；api/worker/beat/nginx **全部 active**；`/healthz` 返回 db/redis ok；公网入口 `/` 与新 JS 资源 200，JS SHA-256 与本地构建一致；`/api/v1/templates` 返回 14 套、`/api/v1/palettes` 返回 3 套；`note_card_v1` + `blue_noise` 的只读预览（`save:false`）返回 200、`frame_id=null`、`resolved_texts` 正确，并返回新的 `edit.strength` / `edit.extra_asset_ids` 字段；重启后 API/worker/beat 无 error 级日志，nginx 在 11:58:00 重启瞬间出现短暂 `connection refused`，随后为新 bundle 的请求均正常。
- **本次未重跑**：旧 release 的 87 项 live 验收与 54 步浏览器 QA 未针对本 release 重跑；真实 ESP32 硬件与真实付费 AI 联调仍不在已验证范围。
- **已知遗留 UI 小问题**：二维码开关仍对所有模板显示（部分模板不渲染 QR）；`note_card_v1` 的「显示模板文字」开关无效。

## 2026-12-22 15:55 Android 控制台 v1.1.0 上线记录

- **实现**：新增 `android/` 原生 WebView 壳（`com.photopainter.console`，`1.1.0`/`versionCode 1`，minSdk 26 / targetSdk 34）：直接加载同一线上响应式控制台，补齐文件选择、帧图/固件下载、新窗口路由、错误页、返回键导航；网页更新按 HTML 指纹提示刷新；应用壳更新走同源 `latest.json` → 站内下载（SHA-256）→ `PackageManager` 归档包名/版本/签名证书固定校验 → 系统安装确认。详见 [`android/README.md`](android/README.md)。
- **发布**：产物上传至生产 `/srv/photopainter/apk/download/android/`（独立于 `releases/`，不随网页回滚），Nginx 模板与线上配置新增 `/download/android/` 静态 location；下载页 `https://<cred.host>:11400/download/android/`，清单 `latest.json`。APK 107,895 B，SHA-256 `53ce0744567f52b84be1cbdfeae1fb94d7ead08070f32cd30dbb5fbeb3f0374a`，签名证书 SHA-256 `ddee117b1208d73be960f6aab9f05ced1866efb7382cccefa3b6e1c75a1d7872`（RSA 3072，PKCS12；keystore/密码在私有运维目录，不进 git）。配置备份：`/srv/photopainter/backups/photopainter.conf.pre-android-20261222-074019`。
- **验证**：`python android/build.py` → BUILD OK（aapt2/javac 8/d8/min-api 26/zipalign/apksigner v2+v3）；权限恰为 INTERNET、ACCESS_NETWORK_STATE、REQUEST_INSTALL_PACKAGES；Playwright 本地与线上 HTTPS 下载页（1440/390）均无 console error、无横向溢出、无占位符，线上 APK 字节哈希与清单一致；`/healthz`、`/` 正常且 root HTML 哈希部署前后不变，api/worker/beat/nginx 均 active，当次无新增 nginx error。证据见 [`docs/evidence/android/`](docs/evidence/android/README.md)。
- **未验证（如实）**：本机无 Android 真机或模拟器（`adb devices` 为空），以上仅为构建/静态/无头浏览器/HTTP 发布验证；WebView 内的实际安装、文件选择、下载、返回、错误页与站内更新安装流程均未在设备端运行，需维护者按 `android/README.md` 的真机清单验证。真实 ESP32 硬件、付费 AI、固件改动（本次未触碰）边界不变。

## 阶段时间线（2026-12-21 晚 → 2026-12-22 凌晨）

| 时间（+08） | 阶段 | 完成内容 |
|---|---|---|
| 12-21 深夜 | Phase 0 — 规格与架构 | 架构评审、设备协议 v1、数据模型 v1、7 篇 ADR（栈/内存、网络入口与时间、分区 OTA 回滚、存储配额、AI 路由、无 Key 诚实态、设计系统）；密钥与仓库边界规划。 |
| 12-22 00:15–01:30 | Phase 1 — 后端/数据/部署骨架 | FastAPI 1.1.0 全部路由与服务、SQLAlchemy 模型（用户/设备/媒体/相册/配置/计划/命令/同步/告警/公告/提醒/takeover/分享/集成/webhook/AI/MCP/审计/OTA）；独立 DB/Redis；Nginx `:11400`；systemd api/worker/beat + MemoryMax；私有 deploy.py 打通。 |
| 01:30–02:15 | Phase 2 — Cloud 固件 | 新增 Cloud 模式组件与入口：enrollment/认领/sync/ack、E6R1、配置子集、音频、命令、SD 缓存、NVS、ES256 OTA（DER→raw64、双槽）、Wi-Fi/时间/配网；host 测试与 IDF 6.1 构建；`CLOUD_MODE.md`、`cloud_flash.py`。 |
| 01:30–03:00 | Phase 3 — 前端 | React 19 + Vite + TS 全路由：认证/初始化、首页、图库、相册、创作台、设备四标签、配对、账户四标签、AI 三标签、管理后台六标签、公开上传/展示页、404；自托管字体、响应式 1440/390、API 类型与错误态；修复相册路由参数、连接状态显示。 |
| 02:00–03:10 | Phase 4 — AI/MCP/集成/OTA/管理 | AI LLM/图像/TTS 适配器 + 加密配置 + 诚实 NOT_CONFIGURED + 任务队列 + SSE 路由；MCP 14 工具白名单/绑定设备/写权限/审计；API Token、Webhook HMAC、公开访客上传、集成、Admin 全路由、OTA 发布/灰度/撤销 admin UI 与 API。 |
| 03:10–03:45 | 验收、修复、交付 | 87/87 live 功能验收；设备全链路 + WS + Celery 清理；运行 38 个后端单测；浏览器 54 步 QA（1440/390）+ 相册删除回归；TLS 到期监控；全树脱敏扫描；git 初始提交；晨报。 |

## 验收快照（2026-12-22 03:55，旧 release `20261222-034417`；保留作基线）

| 项 | 最终结果 |
|---|---|
| 功能/管理/内容/Webhook/OTA live 验收 | **87/87 PASS** |
| 设备协议全链路（enroll→sync→E6 帧→ack→MCP→config→revoke） | **exit 0，全通过** |
| WebSocket `/device/v1/ws`（auth/ping/sync_now hint） | **通过** |
| Celery `cleanup_expired`（worker 真跑） | **ok=true**，清理 1 条过期命令 |
| 后端离线单测 | **38 passed / 0 failed** |
| 浏览器 UI QA（desktop 1440 + mobile 390） | **54/54 步**，0 console/page/http error，60 张截图 |
| 相册非空删除 UI 回归 | **11/11 checks**，DELETE 200→GET 404，清理完成 |
| 固件 host 测试 | **131 passed** |
| 固件 IDF 6.1 构建 | **成功**，xiaozhi.bin 4,123,968 B，2,101,952 B（34%）槽位余量 |
| 生产服务 | api/worker/beat/tls timer/nginx 全部 **active**；healthz db/redis ok，1.1.0 |
| TLS 到期监控 | timer active，health 显示 `readable=true`、约 5.82 天 |

## 关键修复记录

- **路由/导入**：`main.py` 显式 include 全部 router；补 `media.py select`、`device_sync.py DeviceCommand`；`/mcp` 不落 SPA；CSP。
- **Webhook**：`ppwh_` token 19 字符匹配列宽；`sha256_hex(...encode())`；quote 源 refresh 重导入；带 asset 的签名 takeover 正常 show；消息-only takeover 不再卡 queued（sync 置 displayed，语音-only 等 audio ack 收口）。
- **播放/设备**：修复 `/playback/{action}` 动态路由吞掉 favorite/lock/unlock；设备列表/状态/遥测/配置/资产/分享等接口全链路验证。
- **OTA**：注册型号 `PhotoPainter` 兼容 `esp32s3-photopainter-e6`；目标为非运行槽（upload 默认 `ota_1`）；canary 默认 100；槽位/model/版本资格门；预发布 SemVer 排序（`-cloud.10 > -cloud.2 > -cloud.1 > 正式版`）；ES256 占位发布验签 SHA/大小/ack/rollout 全通过。
- **相册**：DELETE 非空相册 FK 500 → 先 flush 子表删除；live 与 UI 双回归。
- **账户/AI**：`PATCH /api/v1/auth/me`、`profile:write` scope；未配置 503 诚实态；SSE nginx 不缓冲。
- **运维**：TLS expiry oneshot + admin health 回退；`check_tls.py`、systemd service/timer、`deploy.py` 自动安装；阈值按短周期 IP 证书设为 2 天。
- **隐私**：全树清掉真实主机/IP、本地用户路径、默认运维目录路径、COM 端口示例；迁移清单本地路径替换为占位符；OTA 公钥保留，私钥绝不入库。

## 当前已知限制（不伪造）

- 真实 ESP32 硬件尚未验证（显示/音频/PMIC/Wi-Fi/配网/TLS/NVS/真实 OTA 回滚）；未烧录；固件不连接 WebSocket（`wss_hint=false`）。
- 真实 AI 供应商未配置（LLM/图像/TTS）；仅适配器、加密配置、队列、诚实 503/NOT_CONFIGURED 与 MCP 保护已实测；SSE delta 是文本切片。
- OTA 发布验收用 `0xE9` 占位镜像，非可启动固件；真实 `2.6.0-cloud.1` 未走生产 OTA。
- TLS 为约 6 天短周期 IP 证书；验收使用忽略校验的 HTTPS，未验证公网信任链；宿主机既有 distro certbot 2.9.0 续期失败（历史问题，不属本次配置），既有自定义较新 certbot 续期未由本次改动/验证；需负责人确认续期。
- 无自动 DB 备份/恢复演练、无压测/渗透测试；浏览器 QA 未逐项提交所有管理/AI 表单；Playwright 移动端为视口模拟。
- 完整说明见 `MORNING_REPORT.md` §7。

## 后续建议（按优先级）

1. 在真实硬件上按 `firmware/CLOUD_MODE.md` 先完整备份 Flash/SD，再 USB 烧录分区表与 Cloud 固件；验证显示/音频/Wi-Fi/NVS/OTA 回滚并补硬件证据。
2. 确认宿主机短周期 TLS 证书续期（下个续期窗口），并决定是否让 `:11400` 使用独立可自动续期证书；检查到期监控是否触发。
3. 配置真实 LLM/图像/TTS 供应商做端到端联调；若供应商支持 token 级 SSE 再替换当前文本切片；补 `run_generation_job` 真实任务验收。
4. 用真实构建的 `2.6.0-cloud.1` 做一次生产签名 OTA 灰度→成功→回滚演练。
5. 增加数据库/对象存储自动备份与恢复演练、内存上限压测、定期安全扫描；扩展浏览器写操作 UI 回归。
