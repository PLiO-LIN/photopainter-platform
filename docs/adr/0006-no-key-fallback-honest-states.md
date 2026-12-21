# ADR-0006：无 Key 基线、回退与如实状态

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 关联：[架构评审 v1.1 §0.2/§8](../architecture/01-review.md) · [数据模型 v1.1 §5](../architecture/03-data-model-v1.md) · [ADR-0005](0005-ai-route-and-provider-adapters.md) · [ADR-0007](0007-design-system-and-headless-ops.md)

## 背景

早期方案让天气、VLM、生图、TTS、LLM 都依赖未提供的第三方 key，并把小智运行情况表述成“已接入”；这会让无 Key 环境无法验收核心，也容易在 UI 与文档中夸大能力。用户明确要求“没配就说明未配置，不能假成功”。

## 决策

1. **无 Key 即可运行/验收的核心**：本地对象存储（20 GiB 软上限/2 GiB 余量）、Keyless Open-Meteo 天气（带 provider 抽象可换）、农历/节日、内置模板、设备协议与 E6R1、配额/回收站、NFC 分享、HMAC Webhook、API Token、ES256 OTA、基础图库/相册/设备绑定。默认流程不要求任何第三方付费 key。
2. **付费 AI 为可选增强**：VLM/图像/TTS/LLM 通过管理员加密配置 + OpenAI-compatible 适配器提供；`integration_configs.enabled/is_default` 决定可用性；mock/contract tests 不依赖真实 key。Keyless 天气不需要 key，也不因 AI 未配置而不可用。
3. **如实状态**：未配置 provider 时 API/UI 明确显示“未配置/需要配置”与配置指引，不创建假任务、不返回合成成功图/语音/对话，不伪造工具调用。配置存在但凭据失效/额度耗尽/超时时，显示真实失败原因与可重试提示，记录审计与健康状态；不静默降级为假成功，也不阻塞上传/展示/设备同步等核心链路。
4. **状态词诚实**：设备 `online_state` 只基于最后上报时间与在线通道；通知/提醒显示 `queued` / `delivered` / `displayed` 的实际阶段，不把“已排队”写成“已上屏”；生图任务只有 `succeeded` 且有可验证资产才显示完成；TTS 成功以 `voice_clips.generation_status=succeeded` 且对象可读为准。
5. **可观测**：provider 调用失败/未配置/被限流进入结构化日志、审计与健康/告警界面（不含密钥/原始 token）；失败有稳定 `error_code`，便于 UI 与验收测试。
6. **测试边界**：无 Key 基线必须能独立通过测试；付费适配器用 mock/contract 测试覆盖成功、未配置、鉴权失败、超时、限流、取消等路径。真实联调是可选演练，不写成“已通过”。

## 后果

- 关键路径不依赖未提供的外部服务，可在无外网 Key 环境完成演示与验收；代价是部分 AI 能力在未配置时不可用，必须用明确空状态而非占位假数据。
- 产品/运营不可把“适配器已实现”“mock 通过”宣传成“真实 provider 已接入或可用”。
- 管理员配置密钥后即时生效需明确 reload/健康检查；密钥轮换/撤销需审计且不回显明文。
