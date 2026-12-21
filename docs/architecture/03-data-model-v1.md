# PhotoPainter 数据模型与配额 v1.1（已批准）

- 状态：**已批准，实施契约 v1.1**（2026-12-22）；不是已执行的迁移，不代表已经实现或验证。
- 数据库：PostgreSQL 16（复用现有实例，独立 database + 最小权限 role）。应用用 SQLAlchemy 2 + Alembic；大小用 `bigint`（字节），时间用 `timestamptz`（UTC）。
- 约定：普通业务表用应用生成的 UUIDv7（或 `uuid` 默认）；日志/遥测用 `bigint generated always as identity`；一律软删除优先。`jsonb` 只承载“整体版本化的配置/配方/快照”，其 schema 由应用校验；需要查询/约束/引用的关系必须落列或关联表。
- 关联评审：[架构与实施评审 v1.1](01-review.md)、[设备—云端协议 v1.1](02-device-protocol-v1.md)。

## v1.1 批准记录（2026-12-22）

**v1.1 Approved（2026-12-22）**。本文件与架构评审、设备协议及 ADR 一起构成数据层实施契约。

- 架构决策记录：[ADR-0001 技术栈与内存](../adr/0001-stack-and-memory.md) · [ADR-0002 入口/TLS/时间](../adr/0002-network-entry-and-time.md) · [ADR-0003 固件分区与 OTA 回滚](../adr/0003-firmware-partition-ota-rollback.md) · [ADR-0004 存储/配额/保留期](../adr/0004-storage-quota-retention.md) · [ADR-0005 AI 路线](../adr/0005-ai-route-and-provider-adapters.md) · [ADR-0006 无 Key 回退与如实状态](../adr/0006-no-key-fallback-honest-states.md) · [ADR-0007 设计系统与无头运维](../adr/0007-design-system-and-headless-ops.md)
- v1.0 → v1.1 主要变更：
  1. **设备/订户状态**：`devices.status` 为 `pending|active|disabled`；`device_enrollments.status` 为 `pending|claimed|active|expired|revoked`；首次带 `device_token` 的认证 `POST /device/v1/sync` 成功才 `active` 并关闭 enrollment；重新配网保留 token。
  2. **配额归属确认**：配额记在上传者 `owner_user_id`；匿名 NFC/公开页访客上传归设备 owner，占 owner 配额并受 `guest_upload` 设置/限额约束；v1 不引入相册级成员表；owner 转让只转移设备管理权，不改变既有资产归属。
  3. **冻结默认值**：图片 25 MiB / 音频 10 MiB / 语音 60 s；离线缓存默认 8、最大 20；刷新最小 15 分钟（电池默认 360、USB 默认 60）；`sleep_poll_minutes` 默认 30（0/15/30/60/120/240/360）；压缩默认 OFF（4096 px / JPEG Q90）；配额默认 2 GiB、无限 `-1`；`widgets.battery.mode` 默认 `low_only`；`dnd.allow_critical` 默认 false；按钮白名单与默认值见 §5。
  4. **提醒与保留期**：`scheduled_announcements.wake_device` + `system_settings.reminders.proactive_wake_enabled` 控制是否把最早到期提醒纳入 `next_sync_at`；保留期冻结为遥测原始 30 天 / 小时 365 天 / 同步日志 30 天 / 播放历史 90 天 / 审计 180 天 / 回收站 14 天；禁用/删除用户立即撤销会话与 token、对象异步清理、保留脱敏审计。
  5. **AI/OTA 边界**：TTS 生成状态只在 `voice_clips.generation_status` + `audit_logs`（`ai_generation_jobs.kind` 仅 `image|card`）；`firmware_releases` 使用统一 canonical manifest + ES256 DER；`firmware_rollout_devices` 是唯一 rollout 目标/状态明细表；`integration_configs` 增加 `llm` 并承载无 Key/加密配置策略。
  6. 正式文档不再保留 v1.0 的开放决策项；剩余仅硬件/实机验证与实现参数（§8）。

---

## 1. 关系总览（只画核心事实表）

```mermaid
erDiagram
  users ||--o{ devices : owns
  users ||--o{ media_assets : owns
  users ||--o{ albums : owns
  users ||--|| user_storage_usage : tracks
  storage_backends ||--o{ storage_objects : stores
  storage_objects ||--o{ media_assets : original
  users ||--o{ storage_objects : owns
  media_assets ||--o{ album_items : in
  albums ||--o{ album_items : contains
  albums ||--o{ device_albums : linked
  devices ||--o{ device_albums : links
  media_assets ||--o{ asset_edits : edits
  asset_edits ||--o{ asset_renditions : renders
  devices ||--|| device_configs : desired
  devices ||--|| device_state : reported
  devices ||--o{ device_collaborators : members
  users ||--o{ device_collaborators : joins
  devices ||--o{ device_telemetry : reports
  devices ||--o{ takeover_events : receives
  media_assets ||--o{ voice_clips : has
  devices ||--o{ display_plans : plans
  media_assets ||--o{ frames : composes
  devices ||--o{ firmware_rollout_devices : rollout
  firmware_releases ||--o{ firmware_rollouts : publishes
  firmware_rollouts ||--o{ firmware_rollout_devices : targets
```

---

## 2. 表字典（核心表）

> “必”=建议 NOT NULL；默认省略审计用的 `created_at`。未列全的索引在 §3 说明。

### A. 账户、权限、系统配置

- **`users`** — id PK；email citext UNIQUE（统一小写）、password_hash（Argon2id）、display_name、avatar_object_id FK nullable、role `super_admin|user`、status `active|disabled`、quota_override_bytes bigint nullable（NULL 继承全局默认，`-1` 无限，`>=0` 覆盖）、timezone（默认 Asia/Shanghai）、locale、last_login_at、password_changed_at、deleted_at。约束：管理员角色不因普通 API 修改；最后一名 super_admin 不可禁用。
- **`user_sessions`** — id PK；user_id FK；token_hash bytea UNIQUE；csrf_secret_hash；ip inet、user_agent、created_at、last_seen_at、expires_at、revoked_at；索引 `(user_id, expires_at)`。会话只存哈希，cookie 是随机不透明值。
- **`invite_codes`** — id PK；code_hash UNIQUE（HMAC/pepper）、created_by FK users、note、max_uses、used_count、expires_at、revoked_at；索引 `(expires_at)`。创建与消费都在事务内，超出使用次数/过期拒绝。
- **`api_tokens`** — id PK；user_id FK；name、prefix（可展示，不含密钥主体）、token_hash UNIQUE、scopes text[]/jsonb（如 `media:write`, `device:push`, `device:read`）、last_used_at、expires_at、revoked_at。只显示明文一次；默认无破坏性 scope。
- **`audit_logs`** — id identity；actor_type `user|admin|device|system|api_token|mcp`、actor_id、action、resource_type、resource_id、device_id nullable、request_id、ip、user_agent、details jsonb（字段变更前后、脱敏；**绝不放口令/token/key/完整签名 URL**）、created_at。索引 `(resource_type,resource_id,created_at desc)`、`(actor_id,created_at desc)`、`(device_id,created_at desc)`；建议按月分区或定期归档，**保留 180 天**（v1.1 冻结）；禁用/删除用户后仍保留脱敏审计。TTS 生成成功/失败/状态变更同时写 `audit_logs`。
- **`system_settings`** — key text PK；value jsonb；updated_by、updated_at。集中放：注册模式（open/invite/admin_only）、默认配额（**2 GiB**）、回收站 **14 天**、遥测原始 **30 天** / 小时聚合 **365 天**、同步日志 **30 天**、播放历史 **90 天**、审计 **180 天**、物理存储软上限 **20 GiB** / 安全余量 **2 GiB**、默认时区、`PUBLIC_BASE_URL`（缓存用途）、`reminders.proactive_wake_enabled`（**默认 false**）、功能开关；不存明文密钥。关键默认值变更需审计；偏离 v1.1 冻结值需 ADR。
- **`integration_configs`** — id PK；kind `llm|vlm|image_gen|tts|weather|geocoder|email|xiaozhi`、name、provider、base_url、secret_ciphertext bytea nullable（AEAD，主密钥来自环境变量；**无 Key provider 如 Open-Meteo 可空**）、options jsonb（模型名、提示词版本、参数、限流、用途）、enabled、is_default；唯一部分索引 `(kind) WHERE is_default AND enabled`；updated_by、created_at、updated_at。管理 API 只回显掩码/是否已配置。默认天气为 Keyless Open-Meteo（可换 provider）；VLM/图像/TTS/LLM 可选且用 OpenAI-compatible 适配器，未配置时如实显示“未配置”；mock/contract tests 不依赖真实密钥。
- **`storage_backends`** — id PK；name、driver `local|cos`、config jsonb（非密：本地根路径/可用容量；COS bucket、region、endpoint、CDN 基址）、secret_ciphertext（COS SecretId/Key 等，AEAD）、enabled、is_active_write；唯一部分索引 `(is_active_write) WHERE is_active_write`；created_by、created_at、updated_at。**初始只有 `local` 为 active write**（物理软上限 20 GiB、安全余量 2 GiB）；COS 由管理员在 Phase 2 切换写入并迁移。对象保存实际 `backend_id`，因此切换写入驱动不等于重写旧对象；迁移任务逐对象复制校验后更新引用。

### B. 配额与对象存储

- **`storage_objects`** — 所有物理对象（原图、缩略图、预览、E6 帧、音频、头像、系统素材、OTA 包）。id PK；owner_user_id FK users nullable；backend_id FK；object_key text；sha256 bytea；size_bytes bigint CHECK ≥0；mime；category `original|render|audio|other|system`；state `pending|active|deleting|deleted|failed`；refcount int（同一对象被多处引用时 >1）；created_at、last_accessed_at、deleted_at。约束：`UNIQUE(backend_id,object_key)`；`owner_user_id IS NULL` 仅允许 `category='system'`；配额仅统计 `owner_user_id IS NOT NULL AND state='active'`。索引 `(owner_user_id,category,state)`、`(sha256)`、`(state,created_at)`。
- **`user_storage_usage`** — user_id PK FK；original_bytes、render_bytes、audio_bytes、other_bytes、total_bytes、reserved_bytes、object_count、updated_at。`total_bytes = 四类之和`；有效配额 = `quota_override_bytes`（NULL→默认；-1 无限）。只由记账事务维护，普通 API 不可直接改；核对任务按对象与台账校验。
- **`storage_reservations`** — id PK；user_id、bytes、category、ref_type/ref_id（如 upload_job/asset）、state `held|committed|released|expired`、expires_at（默认 30 分钟）、created_at、closed_at。索引 `(state,expires_at)`、`(user_id)`。配额检查在锁定 `user_storage_usage` 行后于同一事务写 held；worker 定期释放过期 held；这是防止并发上传溢出的关键。
- **`storage_ledger`** — id identity；user_id、delta_bytes（带符号）、category、reason `reserve|commit|release|upload|variant|delete|purge|admin_adjust|reconcile`、ref_object_id nullable、ref_type/ref_id、actor_user_id nullable、created_at。只追加，作为配额审计/对账依据。`user_storage_usage` 是物化余额；二者不一致时告警并只允许对账任务修正。

### C. 媒体、编辑、模板、音频

- **`media_assets`** — 逻辑图片资产。id PK；owner_user_id FK（上传者/归属者，**配额记在此人**）；created_by_user_id FK nullable（协作者、API Token 主体、空投人；匿名 NFC 为空）；original_object_id FK storage_objects；original_filename、mime_original、original_bytes、width、height、sha256_original（便于同一用户去重/校验，不做跨用户共享）；auto_compressed bool、compression_meta jsonb；source `upload|airdrop|webhook|nfc|ai_generated|public_content|seed`；source_device_id FK devices nullable（投送到哪个设备）；source_label（来源角标文案/发起者显示名）；captured_at、camera_make、camera_model、lens、exposure jsonb（ISO/光圈/快门/焦距）、gps_lat numeric(9,6)、gps_lng numeric(9,6)、location_name、title（≤120 字）、story_text（≤2000 字）；ai_score numeric nullable、ai_labels jsonb、ai_caption、ai_narrative（可由最新成功分析回填）；status `active|trashed|purged`；deleted_at、purge_after；created_at、updated_at、purge_started_at。索引 `(owner_user_id,status,created_at desc)`、`(source_device_id,created_at desc)`、`(sha256_original)`（收藏/点赞查询走 `asset_reactions`）；全文/模糊搜索用 GIN trigram 在 title/story/location/tags（可后加）。**删除进回收站仅改状态；purge 任务删除对象后才置 purged 并释放配额。匿名 NFC/公开页访客上传时 `owner_user_id=device.owner_user_id`、`created_by_user_id=NULL`、`source='nfc'`，占用设备 owner 配额。**
- **`asset_edits`** — 非破坏式编辑配方版本。id PK；asset_id FK；version int；recipe jsonb（几何、焦点、色调、抖动、palette、模板参数等；规范化后计算 `recipe_hash`）；recipe_hash bytea；is_current bool；created_by_user_id；created_at。`UNIQUE(asset_id,version)`；每个 asset 至多一个 current（部分唯一索引）。保存新版本不覆盖旧版本；切换 current 只改指针。
- **`asset_renditions`** — 资产级派生图（不包含完整设备模板的 E6 帧）。id PK；asset_id、edit_id nullable（缩略图可不依赖编辑配方）、kind `thumb_s|thumb_m|preview`、recipe_hash、object_id FK storage_objects、width、height、renderer_version、created_at；`UNIQUE(asset_id,kind,recipe_hash,renderer_version)`。缩略图/预览不计入公开故事图；旧版本停止引用后由清理任务处理。
- **`frames`** — 设备可送屏的完整 E6R1 缓存。id PK；device_id nullable FK（一帧通常属于某设备；复用缓存可共享但 v1 允许 per-device 简化）；asset_id nullable、edit_id nullable、template_id、template_version、config_version、orientation_deg、palette_id、dither、renderer_version、input_hash（模板+动态数据快照等的规范化 hash）、cache_key UNIQUE、object_id FK storage_objects、format `E6R1`、width=800、height=480、bpp=4、byte_size=192032、sha256、created_at、last_used_at、expires_at、state `ready|invalid|deleted`。索引 `(device_id,last_used_at desc)`、`(asset_id)`、`(state,expires_at)`。**对象 category='render'，按 owner 计配额**；不对应任何用户的系统占位帧可 owner=null。清理按引用（当前 plan/锁屏/离线缓存/预取）与 last_used_at。
- **`asset_ai_analyses`** — id PK；asset_id FK；integration_config_id nullable；provider、model、prompt_version、status `queued|running|succeeded|failed|skipped`；labels jsonb、quality_score numeric、caption、narrative、recommended_crop jsonb（焦点/归一化框）、usage jsonb（tokens/耗时，脱敏）、error_code、created_at、finished_at。保留多次运行用于审计；UI 默认用最近成功；失败不阻塞上传。
- **`voice_clips`** — 语音片段（照片故事/语音消息/提醒/问候）。id PK；owner_user_id FK；asset_id FK nullable（绑定照片故事时）；original_object_id nullable（浏览器/上传原始音频）、device_object_id FK storage_objects（Ogg/Opus 设备版）；duration_ms（≤60 s）、sample_rate_hz、channels、text nullable、source `upload|tts|voice_message|system`、tts_provider_config_id nullable、tts_voice、tts_rate、**generation_status `queued|running|succeeded|failed|cancelled` nullable（仅 TTS 生成；上传为空）**、generation_error_code nullable、generation_started_at、generation_finished_at、status `active|trashed|purged`、created_at、deleted_at、purge_after。索引 `(owner_user_id,status,created_at desc)`、`(asset_id)`；至少一个音频对象存在，category='audio'。**TTS 状态只记在本表 + `audit_logs`，不写入 `ai_generation_jobs`。**
- **`tags`** — id PK；owner_user_id、name citext、created_at；`UNIQUE(owner_user_id,name)`；`asset_tags(asset_id PK, tag_id PK)`，索引 `(tag_id)`。标签仅对 owner 及被授权共享的成员可见。
- **`asset_reactions`** — asset_id FK、user_id FK、kind `favorite|like`、created_at；PK `(asset_id,user_id,kind)`；索引 `(user_id,kind,created_at desc)`。用于“收藏/点赞”与播放权重；可以按用户独立（协作者也可收藏共享资产）。
- **`albums`** — id PK；owner_user_id FK；name、description、cover_asset_id FK nullable、kind `personal|device`、sort_order?（用户列表排序可后续加）、created_at、updated_at、deleted_at。个人相册默认仅 owner；设备相册通过 `device_albums` 授权给设备成员。名字同 owner 下可重复但 UI 建议不强制唯一，避免重命名冲突；“默认设备相册/收件箱”如需要由业务约定，不硬编码 id。
- **`album_items`** — album_id FK、asset_id FK、added_by_user_id、sort_key（bigint/lexo 或 int position；排序变化用事务重写）、added_at、caption_override nullable；PK `(album_id,asset_id)`；索引 `(album_id,sort_key)`、`(asset_id)`。同一资产可在多个相册（跨设备复用）；删除相册关联不删资产。
- **`device_albums`** — device_id、album_id、added_by_user_id、created_at；PK `(device_id,album_id)`。关联使设备成员按角色可查看/管理该相册（manager 可编辑）；删除关联不删相册与资产。设备播放源引用必须已关联；平台服务层检查。
- **`templates`** — id（slug，如 `museum_v1`）PK；name、description、category、preview_object_id nullable、params_schema jsonb、renderer_version、enabled、builtin bool、sort_order、created_at、updated_at。内置模板代码随应用版本发布并 upsert 注册；参数由 JSON Schema/Pydantic 校验；自定义用户模板暂不支持。
- **`ai_generation_jobs`** — id PK；user_id、device_id nullable、**kind 仅 `image|card`**、prompt、negative_prompt nullable、provider_config_id nullable、provider/model/params jsonb、status `queued|running|succeeded|failed|cancelled`、asset_id FK nullable（成功产物）、error_code、created_at、started_at、finished_at。产物资产计用户配额；生成失败不计。**不承载 TTS**（TTS 见 `voice_clips.generation_status`）；未配置 provider 不创建假任务。

### D. 设备、配置、同步与遥测

- **`devices`** — id PK；device_uid UNIQUE（设备稳定标识）；owner_user_id FK users（认领后必填）；group_id nullable FK device_groups；display_name（用户命名）、model、hardware_rev、**status `pending|active|disabled`**（认领后 `pending`；首次带 token 的认证 sync 成功 → `active`；管理员禁用 → `disabled`）；device_token_hash bytea UNIQUE nullable；token_rotated_at；timezone；claimed_at；**first_sync_at nullable**；last_seen_at；disabled_at；deleted_at。索引 `(owner_user_id,status)`、`(group_id)`。设备只属于一个 owner；协作者不在此列。**重新配网只更新 Wi-Fi/`server_base_url`，不清 token；只有解绑/撤销/恢复出厂才清 token。**
- **`device_enrollments`** — id PK；device_uid、model、hardware_rev、hardware_info jsonb（能力、启动参数等）、enrollment_token_hash UNIQUE、pair_code_hmac bytea、claim_token_hash bytea UNIQUE、expires_at、claim_expires_at、attempts、**status `pending|claimed|active|expired|revoked`**、claimed_by_user_id nullable、claimed_at、**activated_at nullable**、revoked_at nullable、device_id nullable FK、created_at。部分唯一索引：每 `device_uid` 仅一个未关闭 enrollment（`status IN ('pending','claimed')`）；索引 `(expires_at)`、`(pair_code_hmac)`。认领后进入 `claimed`（enrollment 仍开放、设备 `pending`），`enroll/status` 可重发/轮换 `device_token`（旧 token 立即失效）；**首次带 `device_token` 的认证 sync 成功后才置 `active`、写 `first_sync_at`/`activated_at` 并立即使 enrollment_token 失效**；未激活前被解绑/撤销的 enrollment 置 `revoked`。仅显式解绑/恢复出厂或撤销（设备收到 `401 DEVICE_REVOKED`）才会清 `devices.device_token_hash`。
- **`device_groups`** — id PK；owner_user_id FK；name、color?、created_at、updated_at；`UNIQUE(owner_user_id,name)`。仅管理自己的设备（除非作品牌/运营分组另行设计）；管理员 OTA 目标可按组选择。
- **`device_collaborators`** — id PK；device_id FK；user_id FK；role `manager|sender|viewer`；invited_by_user_id；status `invited|active|revoked`；accepted_at、revoked_at、created_at；部分唯一索引 `(device_id,user_id) WHERE revoked_at IS NULL`；索引 `(user_id,status)`。owner 不在本表（`devices.owner_user_id` 唯一）。邀请见下表。
- **`device_invitations`** — id PK；device_id、inviter_user_id、invitee_email nullable、role、token_hash UNIQUE、expires_at、accepted_by_user_id nullable、accepted_at、revoked_at、created_at。接受时创建/激活 collaborator；不可将已有 owner 变 collaborator，需走转让流程。
- **`device_share_links`** — id PK；device_id、created_by_user_id、mode `guest_drop|story`、token_hash UNIQUE、enabled、expires_at、max_uses、used_count、**settings jsonb（`guest_upload`：允许类型、单次大小/文件数、是否需留言、频率等；默认从严）**、created_at、revoked_at。NFC 公开页凭高熵 token；访客上传归 device owner 并记其配额，**受 `guest_upload` 设置、`enabled/expires_at/max_uses` 与 owner 剩余配额共同约束**；story 仅展示允许公开的当前资产/文案/语音，不暴露账号/图库。轮换即撤销旧链接；匿名访客身份用限流/一次性 token 防滥用。
- **`device_configs`** — device_id PK FK；version bigint（每次保存 +1）、schema_version int、settings jsonb（v1 结构见 §5）、updated_by_user_id nullable（system 动作可空）、updated_at。乐观并发：更新时带 `If-Match`/expected_version，冲突 409 重新加载。设备上报应用的版本在 `device_state`。
- **`device_config_revisions`** — id identity / uuid、device_id、version、schema_version、settings jsonb、changed_by_user_id nullable、change_source `web|mcp|system|migration`、change_note、created_at；`UNIQUE(device_id,version)`。用于审计/回滚查看，不等同于自动回滚；清理保留策略可保留最近 N 版 + 重要变更。
- **`device_state`** — device_id PK FK；connection_state `online|sleeping|offline|unknown`（由 WS 连接/last_seen/next_sync_at 推导，非唯一事实）；last_sync_at、last_seen_at、last_sync_ip inet nullable、next_sync_at、next_sync_reason；firmware_version、running_partition、ota_slot_bytes、free_heap_bytes、uptime_s；config_applied_version、config_apply_error；current_plan_id、current_frame_id、current_asset_id、current_album_id、current_source、last_refresh_at、last_refresh_ms；locked_asset_id nullable、lock_mode `until_unlock|until_time` nullable、lock_expires_at nullable、locked_by_user_id nullable；battery_percent、battery_mv、charging、power_source、wifi_rssi、temperature_c、humidity_rh、telemetry_recorded_at、clock_estimated；error_code、updated_at。索引 `(owner user join)` 不在此表；用于数字孪生。**这是最近上报/推导的快照，不替代遥测历史。**
- **`device_telemetry`** — id identity、device_id、recorded_at、received_at、battery_percent、battery_mv、charging、power_source、wifi_rssi、temperature_c、humidity_rh、uptime_s、free_heap_bytes、current_asset_id nullable、clock_estimated；索引 `(device_id,recorded_at desc)`；建议按月分区/归档，**原始保留 30 天**（v1.1 冻结，不再提前只留 7 天）。读取失败的电量/充电字段可为 null，不伪造。
- **`device_telemetry_hourly`** — device_id、bucket_start（timestamptz，小时）、sample_count、battery_min/max/avg、temperature_min/max/avg、humidity_min/max/avg、wifi_rssi_avg、charging_ratio?；PK `(device_id,bucket_start)`；供长期曲线图，**保留 365 天**（v1.1 冻结）。
- **`device_sync_logs`** — id identity；device_id、request_id、occurred_at、http_status、latency_ms、result（ok/error）、plan_id nullable、action、config_version、next_sync_at、error_code、client_ip；索引 `(device_id,occurred_at desc)`、`(occurred_at)`；**保留 30 天**；不保存原始请求体/token/签名 URL。
- **`device_alerts`** — id PK；device_id nullable（平台级可空）、kind `offline|low_battery|storage_high|render_failed|ota_failed|sync_error_rate|cert_expiring|dependency_down`、severity `info|warning|critical`、message、first_seen_at、last_seen_at、resolved_at、acknowledged_by_user_id、acknowledged_at、details jsonb。活动告警部分唯一/去重键（kind+device_id+未解决）；短信/邮件不默认发，仅后台显示与可选通知。
- **`device_commands`** — id PK；device_id、type（白名单见协议）、payload jsonb、priority、source `web|mcp|api|system`、issued_by_user_id nullable、idempotency_key；state `queued|delivered|acked|failed|expired|cancelled`；expires_at、created_at、delivered_at、acked_at、result jsonb、error_code；`UNIQUE(device_id,idempotency_key)`（nullable 部分索引），索引 `(device_id,state,created_at)`。命令幂等与过期以这里为准。
- **`display_plans`** — id PK（`plan_id`）；device_id、origin `schedule|airdrop|takeover|lock|manual|next|prev|voice|fallback`、action `show|keep|render`、reason、asset_id nullable、edit_id nullable、frame_id nullable、config_version、inputs_hash、payload_snapshot jsonb（选中理由、权重、DND、计划时刻等；便于复现与解释）、state `pending|ready|applied|failed|superseded|expired`、idempotency_key nullable、created_at、ready_at、delivered_at、applied_at、failed_at、error_code；索引 `(device_id,state,created_at desc)`、`(frame_id)`。一次播放/显示决策一条；`current_plan_id` 指向最近 applied。旧计划被 supersede 时仍可保留日志。
- **`device_play_history`** — id identity；device_id、plan_id nullable、asset_id nullable、frame_id nullable、source、started_at/shown_at、ended_at nullable、duration_ms nullable；索引 `(device_id,shown_at desc)`、`(device_id,asset_id,shown_at desc)`。用于“最近 N 张不重复”“今日/历史上今天优先”“接下来 N 张解释”；**保留 90 天**。
- **`audio_deliveries`** — id PK（delivery_id）；device_id、voice_clip_id、plan_id nullable、play_when `after_display|now|button`、state `queued|delivered|played|failed|expired|skipped`、expires_at、created_at、delivered_at、finished_at、error_code；索引 `(device_id,state,created_at)`。对应协议中的 `delivery_id` 回执。

### E. 排期、互动、内容

- **`takeover_events`** — id PK；device_id、created_by_user_id、kind `airdrop|takeover|egg|holiday|announcement`、title、asset_id nullable、voice_clip_id nullable、message_text nullable、template_override jsonb nullable、start_at nullable（空=“下次可执行时生效”）、end_at nullable（空=一次或直到结束）、display_policy `next_only|takeover|lock`、priority int、state `scheduled|active|completed|expired|cancelled`、idempotency_key nullable、created_at、updated_at；索引 `(device_id,state,start_at)`、`(device_id,priority desc)`。优先级解析：活动霸屏/彩蛋/锁定 > 空投插队 > 分时场景 > 常规播放；“插队下一张”可设较短 TTL，过期后标 expired 并告警给创建人。排期到点但设备在睡：按下次 sync/轮询执行；语音/文字在 DND 期间抑制/延后由服务端决定并记录。节日模板本身可复用；不硬编码法定假日，管理员可预置。
- **`scheduled_announcements`** — id PK；device_id、created_by_user_id、name、kind `morning|alarm|reminder|greeting|custom`、schedule_type `once|daily|weekly`、run_at timestamptz nullable、local_time time nullable、days_of_week smallint[] nullable、timezone、text_template/text nullable、voice_clip_id nullable（可提前生成；或运行时 TTS 生成后绑定）、tts params jsonb nullable、**wake_device bool NOT NULL DEFAULT false**、enabled、last_run_at、next_run_at、state `active|paused|completed|cancelled`、created_at、updated_at。索引 `(enabled,next_run_at)`、`(device_id)`。**送达语义**：USB 常醒且 WSS 在线时到点尽快经门铃/下一次 sync 送达；睡眠时只在下次唤醒/轮询执行。仅当全局 `system_settings.reminders.proactive_wake_enabled=true` 且该条 `wake_device=true` 时，平台把最早到期提醒纳入 `next_sync_at`（`next_sync_reason='reminder'`）以主动唤醒；仍不保证秒级准点/离线可响，UI 必须如实标注。硬件级准点闹钟不在 v1.1 范围，需本地 RTC 另立增强并实测。
- **`special_dates`** — id PK；owner_user_id、title、date（date 或 month/day）、calendar `solar|lunar`、repeat_yearly bool、related_asset_id nullable、show_countdown bool、enabled、created_at、updated_at。供模板的纪念日/倒数日/生日/日历；农历转换由服务端日期库计算并记录库版本。属于个人内容，可被设备模板引用。
- **`content_sources`** — id PK；name、kind `daily_art|daily_quote|hotlist|rss|http_json|static`、config jsonb（URL、解析映射、key 存放引用；仅管理员可配）、enabled、refresh_interval_minutes、last_fetched_at、last_error、created_by、updated_at。仅管理员配置；外链抓取由 Worker 完成（SSRF 防护：仅允许白名单/公网 HTTPS 目标，禁止内网/文件协议）。
- **`content_items`** — id PK；source_id FK、external_key、title、body、image_object_id nullable（系统对象，如抓取/缓存的素材）、published_at、payload jsonb、fetched_at；`UNIQUE(source_id,external_key)`；按发布日期索引。版权/来源署名保留在 `payload` 与 UI；不得去除来源标识。设备实际帧上的素材渲染成 E6 缓存计入用户 render 配额；源对象系统配额不计用户。
- **`device_content_sources`** — device_id、source_id、enabled、position/weight、created_at；PK `(device_id,source_id)`；哪些公共内容进入该设备轮换与频率。权限同设备设置（manager+）。

### F. OTA

- **`firmware_releases`** — id PK；version semver、**hardware_model 固定 `esp32s3-photopainter-e6`**、channel `stable|beta|internal`、partition_layout（标识双 OTA 槽 `0x5F0000` / 4 MiB assets 的布局版本）、object_id FK storage_objects（category system，原始 OTA app 镜像）、byte_size、sha256、**canonical manifest JSON 字段集合固定**（`force, format, hardware_model, min_battery_percent, partition, require_charging, sha256, size, version`，见协议 §7.1）、`manifest_b64`（base64url 无 padding）、`manifest_json`/canonical bytes、`signature_alg='ES256'`、**`signature_b64`（base64url 无 padding 的 DER 签名，覆盖 canonical manifest）**、公钥路径固定 `deploy/keys/ota_public.pem`（公钥可入库/可公开）、release_notes、min_battery_percent、require_charging、force_allowed?、status `draft|published|archived`、created_by_user_id、created_at、published_at。`UNIQUE(hardware_model,version,partition_layout)`；不可物理删除已发布对象（归档）。私钥绝不入库（签名在离线/受限发布流程完成）；`release_id`、`rollout_id`、`url`、`expires_at` 是 wrapper 元数据，不参与签名。
- **`firmware_rollouts`** — id PK；release_id FK、name、strategy `all|devices|groups|canary_percent`、canary_percent smallint、state `draft|running|paused|cancelled|completed`、max_parallel?、created_by、created_at、started_at、paused_at、completed_at；约束 canary 0–100、同一 release 同时一个 running rollout 可限制；创建/暂停/取消写审计。**不保存 `target_devices`/`target_group_ids` 数组**：创建/变更时把目标物化到 `firmware_rollout_devices`（唯一 rollout 目标与状态明细表）。
- **`firmware_rollout_devices`** — rollout_id、device_id、state `pending|skipped|offered|downloading|verified|rebooting|trial|success|rolled_back|failed|cancelled`、previous_version、target_version、offered_at、downloaded_at、verified_at、rebooted_at、trial_ok_at、finished_at、failure_code、last_progress smallint、updated_at；PK `(rollout_id,device_id)`；索引 `(device_id,updated_at desc)`。**唯一 rollout 目标清单与逐设备状态明细**；设备当前运行版本/槽位仍在 `device_state`；`trial_ok` 后再稳定窗口才 `success`。系统对象不计用户配额。

### G. AI / MCP 观测

- **`mcp_tool_calls`** — id identity；request_id、tool_name、agent_ref nullable、device_id nullable、acting_user_id nullable、arguments_redacted jsonb、status `accepted|rejected|failed`、result_summary jsonb、error_code、delivery nullable、duration_ms、created_at；索引 `(device_id,created_at desc)`、`(tool_name,created_at desc)`。只记录参数摘要（可含用户文本；遵守隐私与保留期）；不得把密钥/内部提示词写入。
- **`ai_generation_jobs`** 见 C 组，**kind 仅 `image|card`**。**TTS 生成状态固定记在 `voice_clips.generation_status` + `audit_logs`，不复用 `ai_generation_jobs`、不另建 TTS 任务表。**

---

## 3. 关键约束、索引与一致性

### 3.1 重要唯一约束 / 部分唯一索引

```text
users.email (citext) UNIQUE
devices.device_uid UNIQUE; devices.device_token_hash UNIQUE
device_enrollments: UNIQUE(device_uid) WHERE status IN ('pending','claimed')
device_collaborators: UNIQUE(device_id,user_id) WHERE revoked_at IS NULL
device_config_revisions: UNIQUE(device_id,version)
device_commands: UNIQUE(device_id,idempotency_key) WHERE idempotency_key IS NOT NULL
album_items: PRIMARY KEY(album_id,asset_id)
device_albums: PRIMARY KEY(device_id,album_id)
tags: UNIQUE(owner_user_id,name)
device_groups: UNIQUE(owner_user_id,name)
user_storage_usage: PRIMARY KEY(user_id)
storage_objects: UNIQUE(backend_id,object_key)
frames: UNIQUE(cache_key)
firmware_releases: UNIQUE(hardware_model,version,partition_layout)
firmware_rollout_devices: PRIMARY KEY(rollout_id,device_id)
integration_configs: UNIQUE(kind) WHERE is_default AND enabled
asset_edits: UNIQUE(asset_id,version); UNIQUE(asset_id) WHERE is_current
```

### 3.2 事务与并发不变量

1. **配额预留**：上传/生成对象前在事务内锁 `user_storage_usage` 行（`SELECT … FOR UPDATE`），验证 `total_bytes + reserved_bytes + 新增 <= 有效限额` 与磁盘安全余量，再写 `storage_reservations` + `reserved_bytes += 新增`；对象确认后写 `storage_objects`、`storage_ledger`、`total_bytes += 实际`、释放预留；失败释放。禁止只在应用内存中计数。
2. **配置版本**：`UPDATE device_configs … SET version = version + 1, settings = … WHERE device_id=? AND version=?`；冲突 409；写 revision 与审计同事务；设备上报的 `config_applied_version` 只能前进，不可倒退（旧 ack 仅记录）。
3. **计划/命令幂等**：`display_plans.idempotency_key` 和 `device_commands` 唯一索引防止用户/语音/Webhook 重试导致双刷屏；ack 使用 `plan_id/frame_id/delivery_id/command_id` 做条件更新，不重复写历史。
4. **相册排序/关联**：重排在同一事务按版本/操作重写 sort_key；权限校验与写入同事务。删除设备关联不删资产；删除相册软删。
5. **认领与 enrollment 关闭**：`device_enrollments` 行的 `SELECT … FOR UPDATE` + 部分唯一索引保证同一设备只能被一个用户认领、同一 `pending|claimed` 只存在一个；accept 时 `devices.status=pending`、enrollment=`claimed`，enrollment 仍开放。**首次带有效 `device_token` 的认证 `POST /device/v1/sync` 成功时，同一事务把 `devices.status=pending→active`、enrollment=`claimed→active`、写 `first_sync_at`/`activated_at` 并使 enrollment_token 失效**。在关闭前，`enroll/status` 可重发/轮换 `device_token`（旧 token hash 立即失效）；关闭后返回 `409 ENROLLMENT_CLOSED`。**重新配网保留 token，不建新 enrollment；只有解绑/撤销/恢复出厂才清 token 并允许新 enrollment；未激活前被撤销的 enrollment 置 `revoked`。**
6. **OTA**：同一设备同一时间只接受一个 rollout 的 offer；rollout 状态机只能向前或在暂停/取消合法转移；签名、哈希、大小、硬件/布局匹配全部在服务端发布前校验，设备端再独立校验。**目标在创建 rollout 时物化到 `firmware_rollout_devices`（唯一目标/状态表）**；发布包使用统一 canonical manifest + ES256 DER，签名只覆盖 manifest，不覆盖 URL wrapper；`release_id`/`rollout_id`/`url`/`expires_at` 仅 wrapper 元数据。
7. **不跨用户去重**：v1 物理对象按 owner 命名空间隔离，配额/删除/隐私简单；`sha256` 仅用于同用户冲突/完整性检查与缓存。未来若做去重，必须重新设计配额归属与引用计数。
8. **重新配网/解绑分离**：已绑定设备重新配网只更新 Wi-Fi 与 `server_base_url`，**不清 `device_token_hash`**；`devices.status` 保持 `active`。owner 显式解绑/移除或恢复出厂才撤销 token（`device_token_hash=NULL`、`token_rotated_at` 更新），后续请求 `401 DEVICE_REVOKED`；管理员禁用为 `disabled`，请求 `403 DEVICE_DISABLED`。记录状态历史只追加，不重写过去。

### 3.3 常见查询索引（建议）

- 图库：`(owner_user_id,status,created_at desc)`；标签筛选 join `asset_tags(tag_id,asset_id)`；相册 `album_items(album_id,sort_key)`。
- 设备：`devices(owner_user_id,status)`；协作者 `(user_id,status)`；`device_state` 按设备主键 + 管理端告警 join。
- 日志：`device_sync_logs(device_id,occurred_at desc)`、`audit_logs(resource_type,resource_id,created_at desc)`；大表按时间分区/归档。
- 遥测：`(device_id,recorded_at desc)`；长期图表只查 hourly/downsample。
- 排期扫描：`takeover_events(state,start_at)`、`scheduled_announcements(enabled,next_run_at)`；Worker 使用 `FOR UPDATE SKIP LOCKED` 领取到期任务。
- 清理：过期 `storage_reservations(state,expires_at)`、回收站 `media_assets(status,purge_after)`、缓存 `frames(state,expires_at,last_used_at)`、过期 enrollment、过期签名 URL 文档/对象。

### 3.4 软删除、保留与生命周期

| 对象 | 删除/回收站 | 真正清理 |
|---|---|---|
| 图片资产 | `status=trashed`, `deleted_at`, `purge_after = now + 14 天`（v1.1 冻结）；仍计配额；设备计划/相册引用视同不可用；可恢复（清状态） | Worker 先让引用失效（计划/相册项/当前状态）、软删衍生/帧、再删对象并更新对象/ledger/usage；置 purged |
| 语音、相册 | 软删；引用被移除；计配额到彻底清理 | 按依赖顺序删对象与派生 |
| 音频 delivery/命令 | 过期/取消状态保留日志 | 日志按保留期 |
| 遥测原始 / 遥测小时聚合 | 只追加 | **30 天 / 365 天**（v1.1 冻结）；历史不可由普通用户改 |
| 同步日志 / 播放历史 | 只追加 | **30 天 / 90 天**（v1.1 冻结） |
| 审计日志 | 只追加 | **180 天**；禁用/删除用户后仍保留脱敏审计，不因用户删除而抹除 |
| OTA/系统对象 | 归档，不物理删已发布版本（可标记不可用，保留回滚） | 管理员确认长期下架后再处理，且有审计 |
| 设备 | 解绑/禁用软状态；**解绑时 token 立即失效**（`401 DEVICE_REVOKED`）；管理员禁用为 `disabled`（`403 DEVICE_DISABLED`）；**重新配网保留 token** | 资产/历史按用户删除策略与保留期处理；设备 ID 不重用；enrollment 历史保留（未激活撤销置 `revoked`） |
| 用户 | 禁用/删除：**全部 `user_sessions` 与 `api_tokens` 立即撤销**；其设备/资产进入待清理；清理任务异步执行 | 对象/存储异步清理、按隐私协议匿名化；保留 **180 天脱敏审计**（最小必要信息），不阻塞请求 |

回收站到期与“立即清空”由同一套 purge worker 执行；设备端已缓存/已显示过的旧帧无法从物理设备上远程抹掉（只能覆盖/清除列表），这一点需在隐私说明中写明。

---

## 4. 配额模型（完整规则）

### 4.1 限额与计算

- 全局默认配额 `system_settings.default_quota_bytes`（**v1.1 冻结 2 GiB = 2,147,483,648**）。每用户 `users.quota_override_bytes`：NULL=继承；**-1=无限**；≥0=点名限额。管理员可设置，立即生效；已用超出新限额时不删数据，但阻止新增/派生上传，并显示“需释放 X 才能继续”。
- **配额归属（已确认）**：配额记在上传者 `owner_user_id`；协作者上传计协作者。**匿名 NFC/公开页访客上传归设备 owner（`owner_user_id=device.owner_user_id`）并占用 owner 配额**，受 `guest_upload` 开关、分享链接 `enabled/expires_at/max_uses`、单次大小/类型/频率与 owner 剩余配额共同约束（取最严者）；页面明确告知。v1 不引入相册级成员表，共享仅通过设备级角色（`device_collaborators`）+ `device_albums`；设备 owner 转让不改变既有资产的 `owner_user_id` 与配额归属。
- 用量类别：`original`（原图 master）、`render`（缩略图/预览/E6 帧/衍生图）、`audio`（上传原音频、归一化与 TTS 音频）、`other`（头像等用户归属的杂项）。系统素材、公共订阅源、OTA 固件 `owner_user_id IS NULL`，不占用户配额。
- 有效可用 = `limit - total_bytes - reserved_bytes`。若 `limit=-1` 则只受磁盘物理保护与单文件上限约束。所有用户都显示当前分项与回收站占用；回收站**仍计入** `total_bytes`，直到 purge。 
- 80% / 95% / 100% 按 `(total_bytes + reserved_bytes) / limit` 计算（无限配额不触发）；API 响应带 `quota` 对象供 UI 展示。100% 时所有新增、复制、生成、派生、TTS 入队前检查，不允许写入（已排队任务在提交前再检查一次，失败标记 quota-exceeded）。已有内容的删除、回收站清空、降级不会失败。

### 4.2 对象生命周期与释放

```text
上传开始: reserve（锁 usage 行） → 写临时对象 state=pending → 校验/转码/生成派生 → 写入 active 对象 + ledger（commit: reserved 转为实际，超出预留需再次校验）
失败/超时: 删除临时对象，释放 reservation（ledger release）
资产删除: 只软删 asset，对象仍 active 并计入配额 → purge 到期/立即清空 → 让计划/相册/缓存失效 → 删除 objects（先 state=deleting，再删存储，再 state=deleted + ledger 负数 + usage 减少）
更新编辑: 新版本生成新帧/预览；旧帧若不再被 current/离线缓存/历史引用，进入候选清理；不立刻影响原始资产
```

- 预留是“上限保护”，实际对象可能小于预留（压缩后）；commit 时按实际大小结算，超出部分若导致超配额则拒绝该次提交并要求重试/删内容。生成物（帧/缩略图）同样预留；单次同步可能需要多张离线缓存帧，Worker 按预览/帧大小批量预留。
- 清理顺序必须可恢复：数据库先标记 deleting/建立任务，执行对象删除（幂等），确认后原子回写 ledger/usage 与对象 deleted。中途崩溃由对账任务继续，不重复减账；`storage_ledger` 是审计依据。
- 对账任务（每日）：按 `storage_objects(active,pending,deleting)` 汇总与 `user_storage_usage` 比较；按 ledger 期间和核对；差值标警并生成报告，不自动静默修改，除非管理员确认修复。
- 物理保护：`system_settings.physical_soft_limit_bytes` 默认 20 GiB；剩余磁盘 < 安全余量（如 2 GiB 或 5%）或平台对象总量超过软上限时，全局拒绝新增、置告警；管理员可调整或扩容。
- E6 缓存策略：帧只在被当前/未来计划、锁屏、离线缓存清单、预取清单、近期历史引用时保留；不活跃旧帧按 `last_used_at`/过期时间清理；同一用户在短时间反复调参数产生大量预览，不落正式 frames；预览仅临时目录/内存缓存，不记配额，按 TTL 删除。避免用户光点“预览”就被扣光配额。

### 4.3 原始压缩与 EXIF

- 默认不做有损转换破坏原图；提供用户级“上传时自动适度压缩”开关，**默认 OFF**；开启时以保留视觉质量为准，固定 **最长边 4096 px、JPEG Q90**、保留方向、按策略移除/保留 EXIF；原文件不另留全部字节但记录原始大小/尺寸/压缩参数，配额按实际存储计。AI/VLM/裁切使用压缩后的 master；如用户关闭压缩则保留原图；两者都要做像素炸弹/解码校验。单图 ≤25 MiB；音频 ≤10 MiB、语音 ≤60 s。
- 图片方向统一在服务端读取 EXIF orientation 后归正并写入 pixels，避免预览与设备朝向不一致；GPS 坐标/地点只在 owner 与授权成员/设备页面可见，公开 story 页需 owner 显式允许。

---

## 5. `device_config.settings v1` 结构

### 5.1 已冻结的默认值与上限（v1.1，2026-12-22）

| 项 | 冻结值 |
|---|---|
| 用户默认配额 / 无限 | 2 GiB / `-1` |
| 图片上传上限 / 音频上传上限 / 语音最长 | 25 MiB / 10 MiB / 60 s |
| 上传自动压缩 | 默认 **OFF**；开启时最长边 4096 px、JPEG Q90 |
| 离线缓存 `offline.cache_count` | 默认 **8**，范围 1–20，上限 20 |
| 刷新最小间隔 / 默认值 | 最小 **15 分钟**；电池默认 **360 分钟**、USB 默认 **60 分钟** |
| `delivery.sleep_poll_minutes` | 默认 **30**；枚举 `0,15,30,60,120,240,360`（0=关闭） |
| `display.widgets.battery.mode` | 默认 **`low_only`**；枚举 `always,low_only,hidden` |
| `dnd.allow_critical` | 默认 **false** |
| `buttons` 支持动作 | `next, previous, play_voice, sync_now, show_battery, start_provisioning, nothing`；PWR 不可映射；其他值由后端拒绝 |
| 默认按键 | KEY：short `next` / double `play_voice` / long `start_provisioning`；BOOT：short `sync_now` / double `show_battery` / long `nothing` |
| 提醒主动唤醒 | 默认 **OFF**；`reminders.proactive_wake_enabled` 与单条 `wake_device` 同时开启才生效 |
| 回收站 / 遥测原始 / 遥测小时 / 同步日志 / 播放历史 / 审计 | **14 / 30 / 365 / 30 / 90 / 180 天** |
| 本地存储 | 物理软上限 **20 GiB**；安全余量 **2 GiB** |

完整 JSON 示例（允许字段省略用默认；`config.version` 在响应外层）：

```json
{
  "schema_version": 1,
  "display": {
    "template": "museum_v1",
    "template_params": {"caption_align": "left", "inset_px": 24},
    "orientation_deg": 0,
    "palette_id": "e6_default",
    "dither": "floyd_steinberg",
    "dither_params": {"strength": 1.0},
    "brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0,
    "widgets": {
      "date": {"enabled": true, "show_weekday": true},
      "lunar": {"enabled": true},
      "weather": {"enabled": true, "city": "深圳", "dress_advice": true},
      "indoor": {"enabled": true},
      "anniversary": {"enabled": true},
      "battery": {"mode": "low_only"},
      "caption": {"enabled": true},
      "voice_badge": true, "airdrop_badge": true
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
    "order": "weighted",
    "sources": [{"album_id": "…", "weight": 1}, {"album_id": "…", "weight": 2}],
    "history_today_first": true,
    "favorites_boost": 2,
    "no_repeat_last": 5,
    "scenes": [
      {"id": "morning", "name": "早晨", "days": [1,2,3,4,5], "start": "06:30", "end": "09:00",
       "template": "minimal_v1", "source_album_ids": ["…"], "widgets": {"indoor": {"enabled": false}},
       "priority": 10, "enabled": true}
    ]
  },
  "content": {"source_ids": ["…"]},
  "buttons": {
    "KEY": {"short": "next", "double": "play_voice", "long": "start_provisioning"},
    "BOOT": {"short": "sync_now", "double": "show_battery", "long": "nothing"}
  },
  "offline": {"enabled": true, "cache_count": 8, "fallback": "cycle_cached"},
  "audio": {
    "speaker_enabled": true, "mic_enabled": true, "volume": 55,
    "prompt_tone": true, "auto_play_photo_voice": true
  },
  "ai": {
    "enabled": false,
    "wake_mode": "button_only",
    "xiaozhi_ws_url": "wss://…/xiaozhi/v1/",
    "agent_ref": "…",
    "voice": "…",
    "speech_rate": 1.0
  }
}
```

说明和校验：

- `display.orientation_deg` ∈ {0,90,180,270}；服务端将合成结果旋转到面板原生 800×480；设备不旋转。`palette_id`/`dither` 属于已发布枚举；未知值拒绝。`template_params` 由模板的 `params_schema` 校验；未启用的 widget 参数不生效。
- `refresh.*.mode` ∈ `interval|daily|manual`；**`interval_minutes` 最小 15 分钟；电池默认 360、USB 默认 60**（v1.1 冻结，固定间隔不会伪称可到 1 分钟）；`daily_times` 为本地时间 HH:MM，1–12 个；跨午夜由 DND/时区算法处理，重复时刻去重。`dnd.start == end` 视为无效/禁用。`delivery.sleep_poll_minutes` **是枚举 `{0, 15, 30, 60, 120, 240, 360}`，默认 30，0=关闭**；仅在电池睡眠时使用，USB 常醒/WS 不适用。`poll_check` 不引起换屏。`offline.cache_count` 默认 8、范围 1–20。
- `playback.sources` 中 album 必须关联设备且当前操作者可见；权重 1–10；至少一个不可用则配置校验失败。`scenes` 至多 12 个，时间不得为空/跨天除非明确支持；优先级高者胜出，重叠时确定顺序（priority 高者，其次定义顺序）。`no_repeat_last` 0–20。播放策略计算在服务端；`device_play_history` 支持回放解释。
- `playback.history_today_first` 指“历史上的今天”优先（需资产 `captured_at` 与今日月日匹配）；“最近 N 张不重复”用 `device_play_history`。收藏加权依赖 `asset_reactions`；若某来源为空，回退到其他可用来源/设备默认占位，不报错。
- `dnd` 为全局安静时段（重启/同步不换屏、不自动播音频；手动/紧急是否例外可显式配置，默认不例外）；时间窗跨午夜 `22:30→07:00` 支持。`allow_critical` **默认 false**；只有显式开启且命中白名单关键事件时才可突破 DND，并写审计。
- **`buttons` 白名单仅支持**：`next, previous, play_voice, sync_now, show_battery, start_provisioning, nothing`。**后端必须拒绝其他动作**（含 v1.0 草案中的 `lock_toggle`、`refresh_now`、`toggle_ai` 等）；PWR 不在可映射项中。默认：KEY short `next` / double `play_voice` / long `start_provisioning`；BOOT short `sync_now` / double `show_battery` / long `nothing`；**KEY 长按在 v1.1 固定为 `start_provisioning`（实现拒绝改成其他动作）**。`start_provisioning` 必须经过屏幕安全确认（例如屏幕二次确认，超时取消）；**BOOT 长按绝不可触发配网，也不得进入下载模式**。快捷动作若涉及 DND/锁定等当前状态，由设备按本地规则执行后报回，服务端重算状态。
- **显示组件与提醒**：`display.widgets.battery.mode` ∈ `always|low_only|hidden`，默认 `low_only`（低电量阈值由系统设置，仅 `low_only` 时低电量显示）。`scheduled_announcements.wake_device` 默认 false；只有全局 `reminders.proactive_wake_enabled=true` 且该条 `wake_device=true` 时，平台才把最早到期提醒计入 `next_sync_at`（`next_sync_reason='reminder'`）；在线（USB/WSS）尽快送达，睡眠等下次唤醒/轮询，UI 如实标注，不承诺准点。
- `audio.volume` 0–100（设备映射到 ES8311 音量）；`mic_enabled=false` 同时停用唤醒/录音，AI 也应由固件拒绝开启；`ai.enabled=false` 必须停麦/停唤醒/断会话（固件最终权威），平台状态以设备回执为准。`ai.wake_mode` ∈ `always|usb_only|button_only|off`；`always` 在电池下会显著缩短续航，UI 需警告并需实测；部分硬件可能不支持常听。
- `ai.xiaozhi_ws_url/agent_ref/voice/speech_rate` 仅是对接参考：**v1.1 已定小智单模块 + 外部 API，全局单人设**；真正可写的字段以 Phase 4 钉版本适配为准，平台不向后端写入任意 URL/提示词（管理员配置中心管理），设备只接收平台校验过的连接信息。TTS/LLM/VLM/图像 provider 未配置时功能如实显示“未配置”，不创建假任务。
- 井/权限相关字段不进 `settings`；配额、成员、OTA 发布在各自表/接口，避免让设备配置成为逃逸通道。

---

## 6. 协议对象 ↔ 数据表的映射

| 协议字段 | 来源/去向 |
|---|---|
| enrollment_token/pairing_code/claim_url | `device_enrollments` + HMAC 查询；不存明文 token |
| device_token | 认领后经 `enroll/status` 下发；首次认证 sync 前可重发/轮换（旧 hash 失效，原子更新），存 `devices.device_token_hash`；重新配网保留；仅 `401 DEVICE_REVOKED`/解绑/恢复出厂清除 |
| sync 的 state/power/environment/network | 更新 `device_state` + 写 `device_telemetry`/sync log；acks 更新 `display_plans`/`audio_deliveries`/`device_commands`/rollout 表 |
| display.plan_id/frame | `display_plans` / `frames` / `storage_objects`；签名 URL 由对象存储驱动生成 |
| config.version/settings | `device_configs`（desired）/`device_config_revisions`；设备 applied 在 `device_state` |
| audio_clips.delivery_id | `audio_deliveries` + `voice_clips` + `storage_objects` |
| commands.id | `device_commands` |
| prefetch.frames | `frames`（由当前配置与 PlaybackService 预选后持久化/标记）；离线 manifest 另存设备 SD，非云端新表 |
| ota.release_id/state/manifest | `firmware_releases`（canonical manifest + ES256 DER）/`firmware_rollouts`（策略元数据）/`firmware_rollout_devices`（唯一目标与逐设备状态）；`release_id`/`rollout_id`/`url`/`expires_at` 为不签名的 wrapper 元数据；进度更新到 rollout device |
| MCP tool call | `mcp_tool_calls` + 按语义写 config/plan/voice/takeover/reminder 等 + `audit_logs` |
| 用户空投/Webhook/NFC | `media_assets` + `takeover_events`/`display_plans` + 来源字段；匿名 NFC owner=设备 owner |

---

## 7. 迁移与初始数据

- 初始 `super_admin`：不在公开注册中产生。首次部署用一次性 setup token / 本地 CLI 创建，首登强制改密；`system_settings` 写入默认配额 2 GiB、注册模式（建议初始 invite/admin_only）、回收站 14 天、遥测原始 30 天/小时 365 天、同步日志 30 天、播放历史 90 天、审计 180 天、提醒主动唤醒默认 false 等冻结值。
- 内置模板注册记录（如 `full_bleed_v1`, `museum_v1`, `polaroid_v1`, `grid_4_v1`, `postcard_v1`, `calendar_v1`, `info_panel_v1`）；随代码版本 upsert，`templates` 只保存元数据/启用状态，不存可执行代码。
- 平台数据初始为空；旧官方固件/旧站点数据不导入。Phase 0 备份不是迁移。设备绑定需重新完成。
- 任何破坏性 schema 变更走 expand→migrate→contract；大表加索引用并发创建；清理/归档任务限批限流，避免和 Nginx/PG 现有业务抢资源。

---

## 8. 实施期验证项与实现参数（已关闭决策不再开放）

v1.0 关于归属、默认值、保留期、AI 路线与共享模型的问题已在 v1.1 冻结，不在此重开；以下仅为真实需实测或实现时校准的项：

1. **续航与唤醒实测**：`sleep_poll_minutes`（默认 30，枚举 0/15/30/60/120/240/360）对电池续航的实际影响；电池+USB 电源状态切换与 AXP2101 读取失败/重试保护；是否需要本地 RTC 定时唤醒的“准点闹钟”另立硬件增强，不在 v1.1 范围。所有提醒先按在线尽快/唤醒或轮询执行，主动唤醒仅按 `next_sync_at` 计。
2. **首次激活时序**：`claimed` 开放期间 token 轮换、首次认证 sync 原子切换 `devices.pending→active` 与 `enrollment.claimed→active`、以及关闭后 `409 ENROLLMENT_CLOSED` 的并发/重试测试；重新配网保留 token 与 `403 DEVICE_DISABLED`/`401 DEVICE_REVOKED` 路径需集成测试与真机验证。
3. **访客上传参数**：`device_share_links.settings.guest_upload` 的默认类型、单次大小/文件数、频率与留言要求属可配参数，Phase 2 按产品文案与限流压测校准；**归属与计费规则（归设备 owner、占 owner 配额、受 guest 设置与限额约束）不再开放**。
4. **TTS 状态字段**：`voice_clips.generation_status` 的取值集合固定为 `queued|running|succeeded|failed|cancelled`，`generation_error_code` 的具体枚举在各 TTS provider 适配器实现时补充；不改变“TTS 状态只在 voice_clips + audit_logs”的边界。
5. **小智单模块适配**：v0.9.9 钉版本后 `agent_ref`、全局人设与 MCP 审计字段的精确映射，以及 `mcp-endpoint-server` 受控部署的握手细节需 Phase 4 冒烟；核心数据模式不变，不承诺每设备人设。
6. **OTA 签名与回滚**：canonical manifest 字节排序/转义、ES256 DER 验签、公钥 `deploy/keys/ota_public.pem` 打包与轮换流程、wrapper/manifest 不一致拒绝路径、以及真机回滚自检需 Phase 0/2 验证。
7. **E6R1 预览色**：线上 nibble 色号不变；预览/模拟使用反射校准色 `#1d1d1b/#f2eee4/#e8c53a/#ae392d/#2e5a8d/#377753`，实际面板观感以硬件实测为准。
