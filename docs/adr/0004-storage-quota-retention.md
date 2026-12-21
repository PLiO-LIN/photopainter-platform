# ADR-0004：存储、配额归属、回收站与保留期

- 状态：**已接受（Accepted）**
- 日期：2026-12-22
- 关联：[架构评审 v1.1 §4/§6/§8](../architecture/01-review.md) · [数据模型 v1.1](../architecture/03-data-model-v1.md) · [ADR-0001](0001-stack-and-memory.md) · [ADR-0002](0002-network-entry-and-time.md)

## 背景

共享主机磁盘有限（约 33 GB 可用），平台初期不接第三方对象存储也要能完整运行；同时存在匿名 NFC/公开页访客上传、协作者上传、设备 owner 转让与用户注销等归属问题，需先冻结规则，避免实现中反复改动 schema/计费。

## 决策

1. **本地优先、COS 可切换**：默认本地存储，物理软上限 **20 GiB**、安全余量 **2 GiB**；`storage_backends` 初始只有 `local` 为 active write，Phase 2 可由管理员切换写入到 COS 并逐对象复制校验/迁移旧对象。达到软上限后拒绝新增/生成，不挤占同机系统磁盘；已有内容与清理不受影响。
2. **配额**：默认每用户 **2 GiB = 2,147,483,648 B**；`quota_override_bytes=-1` 为无限，`NULL` 继承默认，`≥0` 点名限额。用量含原图、派生/帧、音频与其他用户归属对象；系统模板/OTA/公共素材 `owner_user_id IS NULL` 不计用户配额。上传/生成/派生/TTS 入队前检查 `total+reserved+新增 ≤ limit` 与磁盘余量，事务锁 `user_storage_usage`。
3. **配额记在上传者 `owner_user_id`**：协作者上传计协作者。**匿名 NFC/公开页访客上传归设备 owner**（`owner_user_id=device.owner_user_id`、`created_by_user_id=NULL`），占用 owner 配额，并受 `device_share_links.settings.guest_upload`、`enabled/expires_at/max_uses`、访客限额与 owner 剩余配额共同约束，UI/页面明确告知。
4. **共享边界**：v1 **不引入相册级成员表**，仅设备级角色（`device_collaborators`：owner/manager/sender/viewer）与 `device_albums`；个人相册未关联设备前只有 owner 可见。设备 owner 转让仅转移管理/角色，不改变既有资产的 `owner_user_id`、配额归属与历史；源设备可见性按既有角色规则处理。
5. **回收站与保留期（v1.1 冻结）**：回收站 **14 天**，期间仍计配额，到期或立即清空由同一 purge worker 清理对象/派生后置 `purged` 才释放；遥测原始 **30 天**、小时聚合 **365 天**、同步日志 **30 天**、播放历史 **90 天**、审计 **180 天**。历史只追加，普通用户不可改。
6. **用户禁用/删除**：立即撤销全部 `user_sessions` 与 `api_tokens`；设备/资产进入待清理，对象与存储**异步清理**；保留最小必要、脱敏的审计 **180 天**。清理任务限批限流、幂等，失败重试与对账；删除用户的请求不等待大对象物理删除完成。
7. **默认值与上限**：单图 ≤25 MiB、音频 ≤10 MiB、语音 ≤60 s；自动压缩默认 **OFF**，开启时最长边 4096 px、JPEG Q90；离线缓存默认 8、最大 20。系统对象（OTA、内置模板）不计用户配额、不随用户删除。

## 后果

- 回收站占用与 purge 对账是配额正确性的关键；UI 必须展示分项与回收站占用，并在达到限额时给出“需释放 X”的可操作提示。
- 访客上传把成本与配额放到设备 owner 上，必须防滥用（限流、一次性 token、单次上限、可关闭/轮换分享链接）；owner 转让不重写资产归属，避免事后计费漂移。
- 不提供跨用户去重；同用户 sha256 仅用于冲突/完整性检查。未来做去重须重设配额归属与引用计数。
- 保留期/清理实现为 Phase 2 交付与验收内容；本文档不声称已执行迁移。
