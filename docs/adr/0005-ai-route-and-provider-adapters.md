# ADR-0005：AI 路线、MCP 工具边界与 Provider 适配

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 关联：[架构评审 v1.1 §8/§9](../architecture/01-review.md) · [设备协议 v1.1 §10](../architecture/02-device-protocol-v1.md) · [数据模型 v1.1](../architecture/03-data-model-v1.md) · [ADR-0006](0006-no-key-fallback-honest-states.md)

## 背景

用户希望通过语音/文字让相框换图、播报、提醒与生成卡片，但设备 MCU 不适合本地大模型/ASR/TTS，且硬件只有按键与语音唤醒；同时任意模型输出不能拥有删除、解绑、OTA 等危险权限。需冻结接入路线、工具范围与 provider 边界。

## 决策

1. **小智路线固定**：采用 **xiaozhi-esp32-server v0.9.9 单模块**（钉版本），ASR/LLM/TTS 走外部 API；**不部署本地 FunASR**；**全局单人设**，不承诺每设备独立人设，UI 明示共用。`mcp-endpoint-server` 仅监听本机/内网并经受控反向代理，不裸露 8004；握手细节 Phase 4 验证。
2. **Provider 适配**：VLM、图像生成、TTS、LLM 通过 OpenAI-compatible adapter 接入；密钥仅管理员配置、AEAD 加密存 `integration_configs`，API 只回显掩码/是否已配置；mock/contract tests 不依赖真实密钥。未配置时如实显示“未配置”，**不伪造对话、图像、语音或假工具结果**（ADR-0006）。天气默认无 Key Open-Meteo。
3. **MCP 工具白名单 ≥12 个安全工具**：`pp.get_device_status`、`pp.get_current_photo`、`pp.list_albums`、`pp.show_next`、`pp.show_previous`、`pp.show_album`、`pp.favorite_current`、`pp.lock_current`、`pp.unlock`、`pp.set_volume`、`pp.set_dnd`、`pp.create_reminder`、`pp.speak`、`pp.generate_card`（可按 Phase 4 实现合并/拆分，但不得减少安全边界）。每次写操作审计、限流、校验 agent→device 绑定，不能信任模型生成的设备 ID。
4. **网页文字助手**：`POST /ai/chat`（SSE）与 MCP 共用同一工具白名单、权限、命令队列、限流、审计；不新增旁路。文字/语音产生的动作统一入队，返回值区分 `queued/delivered/rejected`，不将“已入队”说成“已显示”。
5. **禁止暴露**：删除资产/相册/语音、解绑/转让/禁用设备、成员与权限、配额/计费、API Token/密钥、OTA/重启/恢复出厂、跨设备或他人设备读取、任意 URL/文件路径/模板代码、全量日志导出。设置类工具仅白名单字段（音量、勿扰、提醒、下一张/相册/收藏/锁屏等）。
6. **设备原生工具停用**：Cloud 固件不注册 `self.disp.*`、`aiIMG`、`upgrade_firmware`；如无法禁用 `tools/call`，固件本地白名单拒绝。所有业务操作走平台 MCP。
7. **TTS 与状态**：`voice_clips` 经 TTS→FFmpeg 转 Ogg/Opus 16 kHz 单声道、≤60 s→存储→按协议下发；生成状态记 `voice_clips.generation_status`（`queued|running|succeeded|failed|cancelled`）+ `audit_logs`，**不入 `ai_generation_jobs`**（其 `kind` 仅 `image|card`）。失败不阻塞语音会话。
8. **提醒语义**：在线（USB/WSS）尽快送达；睡眠等下次唤醒/轮询；仅当全局 `reminders.proactive_wake_enabled=true` 且该条 `wake_device=true` 时，把最早到期提醒计入 `next_sync_at`（`next_sync_reason='reminder'`）。不承诺秒级准点，不声称本地闹钟；无 RTC 时不做准点保证。

## 后果

- 语音与文字共享同一权限/审计模型，减少旁路；新增工具需过安全评审并更新白名单、测试和 UI 说明。
- 单模块全局人设意味着个性化能力有限，产品文案不得宣称每设备独立音色/人设；真正生效字段待 v0.9.9 钉版本适配。
- 外部 provider 延迟/失败不可避免：失败要可读、可重试并告警，不阻塞上传/展示/设备协议等核心。
- 本 ADR 不表示已完成任何真实 LLM/ASR/TTS 联调；仅 mock/contract 与 Phase 4 冒烟为验收要求。
