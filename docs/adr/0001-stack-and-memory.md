# ADR-0001：技术栈与共享主机内存边界

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 范围：后端/前端/异步任务/媒体处理与进程资源上限；不包含部署执行或性能测试结论。
- 关联：[架构评审 v1.1](../architecture/01-review.md) · [数据模型 v1.1](../architecture/03-data-model-v1.md) · [ADR-0002](0002-network-entry-and-time.md) · [ADR-0004](0004-storage-quota-retention.md) · [ADR-0007](0007-design-system-and-headless-ops.md)

## 背景

目标环境是与现有站点共用的 Ubuntu 24.04 主机：4 vCPU、约 3.6 GB 内存、约 33 GB 可用磁盘，已有 PostgreSQL 16、Nginx、Python 3.12、Node 24、FFmpeg；**没有 Docker**，不得挤占、重启或改写同机已有站点与 443/80 配置。项目要求低运维面、在 2–3 周内以阶段方式交付，并明确排除本地大模型/语音模型堆叠。

## 决策

1. 采用 **FastAPI（Python）+ React 19 / Vite / TypeScript / Tailwind CSS / Radix + PostgreSQL 16 + Redis + Celery**。PG 使用同实例下的独立 database 与最小权限 role，迁移用 SQLAlchemy 2 + Alembic；Redis 本地 AOF 并设 `MemoryMax`。
2. 图像处理只使用 **Pillow + NumPy**，音频归一化/TTS 转码使用 **FFmpeg**；**不引入额外 CV 库、不使用 Docker**。浏览器不做最终 E6 渲染，服务端为唯一渲染权威。
3. 针对共享主机：**uvicorn workers=1、Celery concurrency=1、Celery max-tasks-per-child=50**，API 与 Worker 各自使用 systemd unit 和 `MemoryMax`；不使用多 worker 常驻扩容。分阶段预留：API 约 250–400 MB、Worker 约 350–600 MB、Redis 约 30–80 MB、PG 增量约 100–300 MB，合计约 **0.8–1.4 GB**；小智服务另计 300–600 MB，不部署本地 FunASR。实际值以宿主监控为准。
4. 默认存储为本地磁盘（软上限 20 GiB、安全余量 2 GiB），通过存储 adapter 保留可切换 COS 的能力；细节见 ADR-0004。**无 Key 基线**不依赖付费 AI provider（ADR-0006）。
5. 长任务只入 Celery 队列并限流；幂等键、版本化配置、配额事务、失败重试边界在数据模型与协议中定义。以 `releases/`、`current` 软链与 expand→migrate→contract 演进，禁止原地破坏性迁移。

## 后果

- 单 worker 意味着单进程 CPU 并发受限，重渲染/TTS/缩略图必须异步、可取消、可重试；禁止在请求线程做长图像/模型调用。
- 内存上限由 systemd 强制执行；进程被杀时依赖数据库事务与幂等重试恢复，不依赖内存状态。Redis 不承载不可恢复的唯一事实。
- 不提供 Docker 镜像/Compose；部署由 Nginx、venv、systemd、备份/证书运维脚本组成，属 server-only 运维资料，不进仓库中的密钥或主机细节。
- 本 ADR 不声称已完成安装、压测或性能达标；Phase 0/1 需在目标主机实测内存与延迟。
