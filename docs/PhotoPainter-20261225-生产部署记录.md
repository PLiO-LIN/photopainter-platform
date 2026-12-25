# PhotoPainter 2026-12-25 生产部署记录

## 提交与生产服务

- 代码提交 `520f8edf12344b3d90abb7f01f7153ed103ecb65`（`Add six-colour editing upgrades and device storage library`），已推送到 `origin/main`（`3804677..520f8ed`）。提交前后端全量 260 passed、前端 build/lint 通过、最终固件构建及实体相框闭环证据见[储存卡照片库实施与实机验收](PhotoPainter-储存卡照片库实施与实机验收.md)。
- 2026-12-25 08:46:54（Asia/Shanghai）把该提交的生产包切换到 `/srv/photopainter/releases/20261225-084654`，上一版保留在 `/srv/photopainter/releases/20261224-223809`。切换后 API/worker/beat/nginx 均 active；本机健康检查为 HTTP 200、`db=ok`、`redis=ok`，启动后 warn 及以上日志无新条目。
- 公网 HTTPS 首页返回 200 并加载新构建 `assets/index-CAn_vTYW.js`；生产脚本核对了上传 tar、线上 index 和本地最终构建的 SHA-256 一致。部署包不包含私密测试凭据；生产凭据未进入提交。
- 两张新表由新后端启动创建，未改旧表、无破坏性迁移。跨设备隔离由自动化测试覆盖；管理员浏览器可见该设备，实际设备的 storage 接口返回 200。

## 生产实机与浏览器验收

- 实体相框 `gift` 的固件版本标识仍是 `2.6.1-cloud.2`，运行的是上文核验过、SHA-256 为 `3630ed…b0197` 的干净构建（产品默认云地址/证书校验，无验收覆盖）；它已通过 USB app-only 刷入。后端切换后，**生产设备于 08:47:39 实际上报** `supported=true, mounted=true, state=ready, card_type=SDHC, total_bytes=15,625,879,552, free_bytes=15,595,995,136, used_bytes=29,884,416, managed_bytes=0, items=0`。这不是数据库里手工填的假报告：设备在部署完成后数秒内主动同步了新增字段，证明生产后端、管理 API 与实际固件链路已接通。
- 用生产管理员账号在真实 Chromium 打开生产设备「储存卡」页：1440×1050 桌面与 390×844 移动各 6 项检查通过，显示真实相框上报与容量、平台照片库 0 / 128、离线时仍标注“上次上报”的时间，无横向溢出；除登录前页面正常探测 `/auth/me` 的 401 外没有 console/page error。截图见[生产页面实际截图](evidence/upgrade/storage-card/prod-storage-desktop.png)，文本记录见[生产浏览器验收日志](evidence/upgrade/storage-card/prod-storage-deploy-qa.log)。
- **生产写入测试没有执行**：为不在真实用户照片库和储存卡里留下测试照片，本次线上只核对实际设备上报与只读 UI；上传→相框写入回报→删除→清零的破坏性验证是在隔离环境和专用验收合成图上完成的，不能把两者混写。相框下次同步若上报新数据，页面会按既有轮询更新。
- 本次没有发布或激活新的 OTA release/rollout；生产管理列表原先只有已撤销的占位测试版本。固件上线是此前核验的 app-only 实机烧录，不含 bootloader/NVS/整片擦除，也没有降低产品 TLS 校验。设备长期稳定性、电池/断电和多卡兼容性仍是原报告列出的边界。

## 回滚

- 服务回滚保留上一发布目录：将 `/srv/photopainter/current` 指回 `/srv/photopainter/releases/20261224-223809` 并重启 API/worker/beat、reload nginx；新的两张表是附加数据，旧版本可忽略，不需要也不应删除已有平台记录。
- 本次未触发回滚。生产切换脚本只有在重启或健康检查失败时自动回到上一目录；实际切换与健康检查均成功。
