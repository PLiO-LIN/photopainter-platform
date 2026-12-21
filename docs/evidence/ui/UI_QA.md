# PhotoPainter Web · UI QA 验收报告

> 验收日期：2026-12-22（Asia/Shanghai） · 执行人：frontend-builder
> 范围：PhotoPainter Web 控制台（React 19 + Vite 7 + TypeScript + Tailwind CSS 4），桌面端与移动端
> 证据目录：`docs/evidence/ui/`（与本文件同目录） · 报告：[qa-report.json](./qa-report.json) · [journey-album-report.json](./journey-album-report.json) · 截图 60 张

## 0. 结论

**通过（PASS）。** 针对已部署的最终构建 `assets/index-BgcFsUWo.js`（发布批次 `20261222-034417`）完成真实 Chromium + Playwright 验收：

| 项目 | 结果 |
| --- | --- |
| 全量 UI 巡检（54 步 = 桌面 30 + 移动 24） | **54 / 54 通过**，每步均留存截图（54 张） |
| 控制台错误 / 页面异常 / HTTP 失败 / 请求失败 | **0 / 0 / 0 / 0** |
| 横向溢出（1440、390 宽度下 `scrollWidth > innerWidth`） | **0**（54 步全部 `overflow=0`） |
| 预期内 401（未登录时 `/api/v1/auth/me` 探测） | 2 次（每视口 1 次），单独计入 `expectedAuthProbes`，不计为错误 |
| 临时数据清理 | **6 / 6 通过**；无残留相册、无启用中的分享链接 |
| 相册生命周期回归（真实 UI：新建 → 加 2 张照片 → 删除非空相册） | **11 / 11 通过**；`DELETE` 200 → `GET` 404，6 张过程截图 |
| 构建门禁 | `tsc --noEmit` 0 error；`eslint src` 0 error / 0 warning；`vite build` 成功 |

**最终落盘轮次**（`qa-report.json`）：2026-12-22 03:49:39 → 03:52:08，149.3 秒，`status: "passed"`；54 张巡检截图均来自该轮。
**相册回归**（`journey-album-report.json`）：2026-12-22 03:45:36 → 03:45:48，12.6 秒，`result: "passed"`；6 张过程截图。
**线上构建核对**（验收后读取）：`index-BgcFsUWo.js` 855,821 B，SHA-256 `9c00a3ff319aaae73e70e127a37677d2aad30bbe0114bac110624bc1af180ae8`；CSS `index-wsLPcdzF.css` 184,645 B；与本地 `web/dist` 产物逐字节一致。

> 说明：最终一轮之前，刚发布后的重启窗口曾让桌面 `/studio` 的文档请求瞬时返回 502（03:46 左右的第一次重跑，报告为 `needs-attention`）；确认 live 就绪（`/studio` 200）后已整轮重跑，**当前落盘的报告/截图是 03:49 开始的最终通过轮**。更早的 03:31 移动 `admin-firmware` 也出现过一次同类 502，均为部署重启窗口的网关瞬时错误，非前端缺陷。详见 §4 第 5 条。

## 1. 环境与运行方式

| 项 | 值 |
| --- | --- |
| 操作系统 | Windows（本机） |
| Node.js | v24.14.0（npm） |
| 浏览器 | Playwright ^1.66.1，Chromium **161.0.8219.4**（headless） |
| 前端栈 | React 19.3.1、React Router 7.18.8、Vite 7.3.8、TypeScript ~5.9.3、Tailwind CSS 4.3.5 |
| 视口 | 桌面 1440×1000（DPR 1）；移动 390×844（`isMobile` + `hasTouch`，DPR 1） |
| 浏览器上下文 | `locale: zh-CN`、`timezoneId: Asia/Shanghai`、`reducedMotion: reduce`、`ignoreHTTPSErrors`（live 自签证书） |
| 字体 | 自托管 `@fontsource-variable/inter` + `@fontsource-variable/noto-sans-sc`；无 Google Fonts / 外部 CDN 字体请求 |
| 账号 | 验收环境 `super_admin` 账号；凭据从仓库外私有 JSON 读取（`PP_QA_ACCOUNT_FILE`），未进入报告或截图说明 |
| 被测对象 | 已部署 Web 站点（`PP_QA_BASE` 注入，仓库不记录 origin） |

### 运行命令

```powershell
cd web
npm install
npx playwright install chromium

# 质量门禁（最终构建上均通过）
npm run typecheck        # tsc --noEmit → 0
npx eslint src           # 0 error / 0 warning
npm run build            # tsc --noEmit && vite build → exit 0

# 浏览器验收（针对已部署站点；先确认 live 已就绪）
$env:PP_QA_BASE = '<live-origin>'
$env:PP_QA_ACCOUNT_FILE = '<path-to-private-account.json>'
npm run qa:ui            # 全量 54 步，约 2.5 分钟 → qa-report.json + 54 张截图
npm run qa:journey       # 相册生命周期 11 项，约 13 秒 → journey-album-report.json + 6 张截图
```

- `PP_QA_BASE` 默认指向本机 `vite preview`（端口 4173，`/api` 代理到后端；仅本机验收使用）；`PP_QA_ACCOUNT_FILE` 为**必填**私有 JSON：`{ "email", "password", "base_url" }`，放在仓库之外。
- 可选环境变量：`PP_QA_VIEWPORTS=desktop,mobile`（默认两者）、`PP_QA_ONLY=admin,studio`（按步骤名子串过滤）。本次最终轮为全量、未过滤。
- 脚本位于 [web/scripts/ui-qa.mjs](../../../web/scripts/ui-qa.mjs) 与 [web/scripts/ui-journey-album.mjs](../../../web/scripts/ui-journey-album.mjs)，对应 `package.json` 的 `qa:ui` / `qa:journey`。结果写到本目录；仅当所有检查通过且清理无失败时退出码为 0（`status: "passed"`）。
- 报告与截图均脱敏：不含部署 origin/IP、私有账号文件路径、密码、Cookie/会话、原始分享 token；URL 记为 `<origin>/path`，分享路由记为 `/f/[redacted]`、`/d/[redacted]`（见 §6）。

## 2. 覆盖范围

### 2.1 全量巡检（54 步：桌面 30 + 移动 24）

每一步都执行：导航 → 等待应用与骨架屏结束 →（部分步骤）执行准备动作 → 等图片/固定渲染时间 → 截图 → 采集控制台错误、页面异常、HTTP ≥ 400、失败请求、`scrollWidth - innerWidth` 与页面元信息（title/h1/url/dialog 数）。关键准备断言：图库灯箱等待 `[role="dialog"]`；创作台等待 `section[aria-label="E6 实时预览"] img` 且 `naturalWidth > 0`（真实渲染）；这两个准备动作失败会使该步判 FAIL。

| 区块 | 路由 | 桌面 | 移动 | 观察与断言 |
| --- | --- | --- | --- | --- |
| 登录 | `/login` | ✓ | ✓ | 未登录首屏；通过真实表单（`#login-email`、`#login-password`、表单提交）登录，重定向到首页；每视口 1 次 `/auth/me` 401 属预期 |
| 首页 | `/` | ✓ | ✓ | 问候语/日期天气、当前相框画面、快捷动作、最近照片；移动端为底部 dock 导航 |
| 图库 | `/gallery` | ✓ | ✓ | 照片网格、筛选/搜索区；点击首张卡片打开灯箱（`gallery-detail` 步骤，等待图片加载） |
| 相册 | `/albums`、`/albums/:id` | ✓ | ✓ | 临时相册「周末的海边」（3 张图）的列表与详情；封面标记、照片卡操作、空态/操作按钮均渲染正常 |
| 创作台 | `/studio` | ✓ | ✓ | E6 800×480 实时预览真实出图（美术馆模板）；模板选择、标题对齐、调色/质感滑杆、保存与推送区完整 |
| 设备 | `/devices`、`/devices/:id` | ✓ | ✓ | 设备列表与详情；详情「连接状态」卡显示「离线」，与「休眠 / 离线」徽标一致；运行状态/电量/内存/配置版本等正常 |
| 设备 tabs | `?tab=config`、`?tab=share`（+ 桌面 `?tab=data`） | ✓×3 | ✓×2 | 设备配置、共享与相册、数据与记录 |
| 配对 | `/pair` | ✓ | ✓ | 新相框配对入口（6 位配对码 / 邀请码）布局正常 |
| 账户 | `/account`、`?tab=developer`（+ 桌面 `?tab=dates`、`?tab=sources`） | ✓×4 | ✓×2 | 个人资料、API 令牌/开发者、纪念日、内容源 |
| AI 助手 | `/ai`、`/ai?tab=create`、`/ai?tab=tts` | ✓ | ✓ | 验收环境未配置任何 AI Provider：4 类能力均显示「未配置」，生成/TTS 页为诚实禁用与说明状态（不伪造结果） |
| 管理后台 | `/admin`、`?tab=users`、`?tab=audit`、`?tab=integrations`、`?tab=firmware`、`?tab=content`、`?tab=settings` | ✓×7 | ✓×4 | 概览 + 用户与邀请 / 告警与审计 / AI 集成 / 固件 OTA / 素材与存储 / 系统设置（桌面）；移动端 概览 + 用户与邀请 / AI 集成 / 固件 OTA |
| 访客上传 | `/f/[redacted]` | ✓ | ✓ | 临时 `f` 分享链接（标签「来自家人的留言」，1 天 / 50 次）；访客只读上传页完整渲染：照片选择、称呼、留言、标题、次数与有效期提示 |
| 公开相框 | `/d/[redacted]` | ✓ | ✓ | 临时 `d` 分享链接（标签「客厅的相框」，1 天 / 50 次）；公开展示页「此刻在相框上」完整渲染 |
| 404 | `/this-page-does-not-exist` | ✓ | ✓ | 友好未找到页 |

**全量报告摘要**（[qa-report.json](./qa-report.json)）：

```json
{
  "status": "passed",
  "stepsTotal": 54,
  "stepsOk": 54,
  "stepsFailed": 0,
  "screenshots": 54,
  "consoleErrors": 0,
  "pageErrors": 0,
  "httpErrors": 0,
  "expectedAuthProbes": 2,
  "requestFailures": 0,
  "cleanupActions": 6,
  "cleanupFailures": 0,
  "overflowViolations": [],
  "stepsWithIssues": []
}
```

**临时数据与清理**：巡检登录后创建 2 条临时分享链接（`d` / `f`，各 1 天、50 次，分别命名为「客厅的相框」「来自家人的留言」）与 1 个临时相册「周末的海边」（3 张图，仅当账号无相册时创建）。`finally` 中撤销两条链接（200）并重新列出验证 `enabled=false`（软停用、行保留）；删除临时相册（200）并 `GET` 验证 404；共 6 项清理全部 `ok: true`。**验收后独立复核**：`GET /api/v1/albums` 返回 `[]`；全部设备的启用中分享链接数为 0。

### 2.2 相册生命周期回归（真实 UI；非空相册删除）

独立脚本在桌面 1440×1000 上走完真实交互（[journey-album-report.json](./journey-album-report.json)）：

1. 通过登录表单登录 → 打开 `/albums`，为空态（截图 01）。
2. 点击「新建相册」→ 弹窗填名称「海边的傍晚」+ 描述（截图 02）→ 提交：`POST /api/v1/albums` **201**，跳转 `/albums/<id>`，详情路由不再请求 `/api/v1/albums/`。
3. 点击「添加照片」→ 图库选择弹层列出 6 张候选（截图 03）→ 选中 2 张（按钮「加入相册（2）」）→ 点击：`POST /api/v1/albums/{id}/items` **200**、`item_count=2` → 详情显示 2 张并带封面标记（截图 04）。
4. 点击「删除相册」→ 确认弹窗（截图 05）→ 点击「删除相册」：`DELETE /api/v1/albums/{id}` **200**（该相册含 2 张照片，**修复前返回 500**）→ 自动回到 `/albums` → 出现「相册已删除」toast（含「里面的照片还在图库里」说明），列表回到空态（截图 06）。
5. API 复核：`GET /albums/{id}` → **404**；`GET /albums` 不再包含该相册；清理 3/3 通过，`albums count = 0`。

**11 项检查全部通过**：登录建立会话；创建返回 201；详情路由正常渲染；选择器列出候选；2 张被选中且确认可用；加图 200 且 `item_count=2`；详情持久显示 2 张；**删除非空相册返回 200**；删除后回到 `/albums`；`GET` 404；列表不再包含。

```json
{
  "result": "passed",
  "checks": 11, "checksPassed": 11, "checksFailed": 0,
  "consoleErrors": 0, "pageErrors": 0, "httpErrors": 0, "requestFailures": 0,
  "cleanupOk": true,
  "keyResult": { "nonEmptyAlbumDeleteStatus": 200, "albumAfterDeleteStatus": 404 }
}
```

> 预期响应（已单列、不计错误）：未登录时 AuthProvider 的一次 `GET /api/v1/auth/me` → 401（`expectedHttpErrors` 中带说明）；删除后的 404 复核通过 API 完成并记录在 notes。

## 3. 本轮发现与修复（含复验）

| # | 发现 | 根因与处理 | 最终复验 |
| --- | --- | --- | --- |
| 1 | 相册详情页请求 `GET /api/v1/albums/` → 404，页面错误 | [AlbumDetailPage.tsx](../../../web/src/pages/AlbumDetailPage.tsx) 用 `useParams().albumId`，但路由参数是 `:id`；改为从 `useParams()` 读取 `id`（默认 `''`） | 最终全量 `albums-detail`（桌面/移动）通过；journey「album detail route renders (no `/api/v1/albums/` 404)」PASS；截图 [桌面](./albums-detail-desktop.png) / [移动](./albums-detail-mobile.png) |
| 2 | 设备详情「连接状态」显示原始英文 `online`，与徽标「休眠 / 离线」不一致 | [DeviceDetailPage.tsx](../../../web/src/pages/DeviceDetailPage.tsx) 状态卡直接使用 `connection_state` 原值；改为 `online ? '在线' : '离线'` | 最终 [device-detail-desktop.png](./device-detail-desktop.png) 显示「离线」，与徽标一致；[移动截图](./device-detail-mobile.png) 同样正常 |
| 3 | 390px 宽度下，带右侧操作按钮的 `SectionHeader` 副标题被挤成窄列（管理后台「AI 集成」「固件发布」「用户管理」、账户「API 令牌」等，副标题折成 8–18 行） | [ui.tsx](../../../web/src/components/ui.tsx) 的 `SectionHeader` 调整为 `<640px` 时标题/副标题与操作按钮**纵向堆叠**（按钮行可换行），`≥640px` 保持原横排。仅布局类改动，不改逻辑/交互 | 移动端 [admin-integrations](./admin-integrations-mobile.png)、[admin-firmware](./admin-firmware-mobile.png)、[admin-users](./admin-users-mobile.png)、[account-developer](./account-developer-mobile.png)、[home](./home-mobile.png) 截图复验；最终 54 步 0 溢出；桌面端 `sm:` 以上保持原横排，样式与交互未变 |
| 4 | 删除**非空**相册返回 500（Postgres 外键 `album_items_album_id_fkey`；SQLAlchemy 先 flush 了父行删除） | 早期轮次由 UI QA 发现并复现（相册含 3 张图），由 lead 在 `albums` 删除接口中改为先 flush 子行删除再删相册；前端无需 workaround | journey 11/11：含 2 张照片的相册 `DELETE` **200** → `GET` **404** → 列表不含；`network` 记录见 journey 报告；[journey-album-report.json](./journey-album-report.json) |
| 5 | 部署重启窗口的瞬时 502：03:31 移动 `admin-firmware`、03:46 桌面 `/studio` 文档请求 | 网关在发布/重启窗口短暂 502，非前端缺陷；live 稳定后复测 `/studio` 200。同时**加固 QA 脚本**：文档级 5xx 自动重试（最多 3 次），仍失败判步骤 FAIL；`prepare`（灯箱/E6 预览）失败也判 FAIL，避免把 502 页/未渲染页当作 OK 截图 | 最终轮（03:49:39–03:52:08）0 HTTP 错误、0 console 错误；[studio-desktop.png](./studio-desktop.png) 为真实创作台（370 KB，E6 预览正常） |

**本轮前端代码改动文件**（均在本报告落盘前纳入最终构建；最终 live 与 `web/dist` 一致）：

| 文件 | 改动 |
| --- | --- |
| [web/src/pages/AlbumDetailPage.tsx](../../../web/src/pages/AlbumDetailPage.tsx) | 相册详情路由参数从 `albumId` 改为 `id` |
| [web/src/pages/DeviceDetailPage.tsx](../../../web/src/pages/DeviceDetailPage.tsx) | 连接状态卡本地化（在线/离线） |
| [web/src/components/ui.tsx](../../../web/src/components/ui.tsx) | `SectionHeader` 小屏纵向堆叠，修复移动端副标题挤压 |
| [web/src/pages/AiPage.tsx](../../../web/src/pages/AiPage.tsx) | 修复 hooks 依赖提示（eslint 0 warning；行为不变） |
| [web/scripts/ui-qa.mjs](../../../web/scripts/ui-qa.mjs) | 新增全量 UI 巡检：54 步、诊断采集、截图、临时数据创建/清理与验证、报告脱敏、文档级 5xx 重试与失败判定 |
| [web/scripts/ui-journey-album.mjs](../../../web/scripts/ui-journey-album.mjs) | 新增相册生命周期回归（真实 UI；非空相册删除） |
| [web/package.json](../../../web/package.json) | 新增 `qa:ui`、`qa:journey` 脚本 |

> 后端修复（非空相册 DELETE、OTA 预发布版本比较等）由 lead 完成并部署，不在本报告改动清单内；本报告只记录 UI 侧观察与复验结果。

## 4. 截图索引

共 60 张：全量巡检 54 张（桌面 30 + 移动 24，均为 1440×1000 或 390×844）+ 相册回归 6 张（1440×1000）。

### 4.1 全量巡检

| 页面 / 状态 | 桌面 1440×1000 | 移动 390×844 |
| --- | --- | --- |
| 登录（未登录首屏） | [login-desktop.png](./login-desktop.png) | [login-mobile.png](./login-mobile.png) |
| 首页 | [home-desktop.png](./home-desktop.png) | [home-mobile.png](./home-mobile.png) |
| 图库 | [gallery-desktop.png](./gallery-desktop.png) | [gallery-mobile.png](./gallery-mobile.png) |
| 图库 · 灯箱 | [gallery-detail-desktop.png](./gallery-detail-desktop.png) | [gallery-detail-mobile.png](./gallery-detail-mobile.png) |
| 相册列表（临时相册） | [albums-desktop.png](./albums-desktop.png) | [albums-mobile.png](./albums-mobile.png) |
| 相册详情（3 张图） | [albums-detail-desktop.png](./albums-detail-desktop.png) | [albums-detail-mobile.png](./albums-detail-mobile.png) |
| 创作台（E6 实时预览） | [studio-desktop.png](./studio-desktop.png) | [studio-mobile.png](./studio-mobile.png) |
| 设备列表 | [devices-desktop.png](./devices-desktop.png) | [devices-mobile.png](./devices-mobile.png) |
| 设备详情 | [device-detail-desktop.png](./device-detail-desktop.png) | [device-detail-mobile.png](./device-detail-mobile.png) |
| 设备 · 配置 | [device-config-desktop.png](./device-config-desktop.png) | [device-config-mobile.png](./device-config-mobile.png) |
| 设备 · 共享与相册 | [device-share-desktop.png](./device-share-desktop.png) | [device-share-mobile.png](./device-share-mobile.png) |
| 设备 · 数据与记录 | [device-data-desktop.png](./device-data-desktop.png) | —（未纳入移动巡检） |
| 配对 | [pair-desktop.png](./pair-desktop.png) | [pair-mobile.png](./pair-mobile.png) |
| 账户 · 个人资料 | [account-desktop.png](./account-desktop.png) | [account-mobile.png](./account-mobile.png) |
| 账户 · 纪念日 | [account-dates-desktop.png](./account-dates-desktop.png) | —（未纳入移动巡检） |
| 账户 · 开发者 | [account-developer-desktop.png](./account-developer-desktop.png) | [account-developer-mobile.png](./account-developer-mobile.png) |
| 账户 · 内容源 | [account-sources-desktop.png](./account-sources-desktop.png) | —（未纳入移动巡检） |
| AI 助手 · 总览（未配置） | [ai-desktop.png](./ai-desktop.png) | [ai-mobile.png](./ai-mobile.png) |
| AI 助手 · 生成（未配置） | [ai-create-desktop.png](./ai-create-desktop.png) | [ai-create-mobile.png](./ai-create-mobile.png) |
| AI 助手 · 语音（未配置） | [ai-tts-desktop.png](./ai-tts-desktop.png) | [ai-tts-mobile.png](./ai-tts-mobile.png) |
| 管理后台 · 总览 | [admin-desktop.png](./admin-desktop.png) | [admin-mobile.png](./admin-mobile.png) |
| 管理后台 · 用户与邀请 | [admin-users-desktop.png](./admin-users-desktop.png) | [admin-users-mobile.png](./admin-users-mobile.png) |
| 管理后台 · 告警与审计 | [admin-audit-desktop.png](./admin-audit-desktop.png) | —（未纳入移动巡检） |
| 管理后台 · AI 集成 | [admin-integrations-desktop.png](./admin-integrations-desktop.png) | [admin-integrations-mobile.png](./admin-integrations-mobile.png) |
| 管理后台 · 固件 OTA / 灰度 | [admin-firmware-desktop.png](./admin-firmware-desktop.png) | [admin-firmware-mobile.png](./admin-firmware-mobile.png) |
| 管理后台 · 素材与存储 | [admin-content-desktop.png](./admin-content-desktop.png) | —（未纳入移动巡检） |
| 管理后台 · 系统设置 | [admin-settings-desktop.png](./admin-settings-desktop.png) | —（未纳入移动巡检） |
| 访客上传 `/f/[redacted]` | [guest-upload-desktop.png](./guest-upload-desktop.png) | [guest-upload-mobile.png](./guest-upload-mobile.png) |
| 公开相框 `/d/[redacted]` | [public-device-desktop.png](./public-device-desktop.png) | [public-device-mobile.png](./public-device-mobile.png) |
| 404 未找到 | [not-found-desktop.png](./not-found-desktop.png) | [not-found-mobile.png](./not-found-mobile.png) |

### 4.2 相册生命周期（桌面 1440×1000）

| 步骤 | 截图 |
| --- | --- |
| 01 相册列表（创建前，空态） | [journey-album-01-list-before.png](./journey-album-01-list-before.png) |
| 02 新建相册弹窗（名称「海边的傍晚」、描述） | [journey-album-02-create-modal.png](./journey-album-02-create-modal.png) |
| 03 从图库添加照片（已选 2 / 6，按钮「加入相册（2）」） | [journey-album-03-picker.png](./journey-album-03-picker.png) |
| 04 相册详情（2 张照片、封面标记、两个 toast） | [journey-album-04-two-photos.png](./journey-album-04-two-photos.png) |
| 05 删除相册确认弹窗 | [journey-album-05-confirm.png](./journey-album-05-confirm.png) |
| 06 删除完成：回到 `/albums` 空态 +「相册已删除」toast | [journey-album-06-deleted.png](./journey-album-06-deleted.png) |

## 5. 未覆盖范围与局限（如实说明）

- **AI 能力**：验收环境未配置任何 Provider（4 类均「未配置」）。浏览器端只验证了诚实未配置/禁用状态与说明文案；真实对话、图像生成、TTS 任务创建与执行未验证（由后端接口验收另行覆盖）。
- **管理后台写流程**：仅覆盖各标签页的读取态与按钮呈现；OTA 固件上传/发布/撤销、灰度启停、用户/邀请码创建与停用、集成配置与测试、公共素材上传/删除、系统设置保存、审计筛选分页等**未在浏览器中逐项提交验证**。
- **账户与开发者写流程**：个人资料保存、密码修改、退出登录、API 令牌创建/停用/轮换、Webhook 创建与测试、内容源创建/刷新、纪念日增删改等**未在浏览器端走通**（只有读视图）。
- **图库 / 创作台 / 设备写流程**：照片上传/删除/批量操作、相册编辑/设封面（相册的创建、加照片、删除已由 journey 覆盖）、创作台保存画面/推送到相框、设备同步/推送/公告/接管/配对码生成、在 UI 中新建/撤销分享链接等**未逐项走通**。分享链接由 API 准备供 `/f/`、`/d/` 访问；打开 `/d/` 可能消耗临时链接的一次使用次数，临时链接已在验收后撤销。
- **访客上传提交**：`/f/[redacted]` 只验证了有效 token 的页面渲染与表单完整；**没有实际选文件提交**（避免额外消耗使用次数），上传 API 由后端验收覆盖。`/d/` 只验证读取渲染。
- **权限与注册路径**：仅用 `super_admin` 验收账号；注册/初始化/邀请码接受/非管理员访问管理后台的 403 守卫/密码找回等未在浏览器中验证。
- **环境与设备**：验收数据为验收环境快照（少量占位照片、单用户等）；未连接真实 ESP32 相框、未做真实 OTA 升级、未做并发/弱网/离线/长时间稳定性测试。
- **视口与浏览器**：仅 Chromium 161（未测 Firefox / Safari / WebKit）；移动端为 Chromium 移动仿真（390×844、`isMobile` + `hasTouch`），非真实手机；未覆盖 768 / 1024 等平板断点；未运行 axe / Lighthouse 自动化无障碍或性能评分（以人工截图检查 + 基础 DOM 诊断代替）。

## 6. 脱敏与数据卫生

- `qa-report.json` / `journey-album-report.json` **不含**：部署 origin/IP、私有账号文件路径、邮箱/密码、Cookie/会话/CSRF 值、原始 `ppshare_` token、本地用户目录路径。URL 统一为 `<origin>/…`，分享路由为 `/f/[redacted]`、`/d/[redacted]`，token 形如 `ppshare_[redacted]`。
- 报告保留：步骤结果、状态码、脱敏后的路径、验收账号角色与用户 UUID（登录证据）、相册回归中的临时相册 UUID（网络记录）；这些不是凭据。
- 截图为验收环境真实截图，包含验收账号显示名与管理员登录邮箱（环境内置验收账号）以及占位照片/测试数据；不包含密码、令牌明文或会话 Cookie。
- 凭据只存在于仓库外私有文件并通过 `PP_QA_ACCOUNT_FILE` 注入；脚本不写日志。验收后服务端状态已复核：相册为空、启用中的分享链接为 0。

## 7. 证据文件速查

| 文件 | 说明 |
| --- | --- |
| [qa-report.json](./qa-report.json) | 全量巡检最终报告（54 步逐条；`status: passed`） |
| [journey-album-report.json](./journey-album-report.json) | 相册生命周期回归最终报告（11 项；`result: passed`） |
| `login-*.png` … `not-found-*.png`（54 张） | 全量巡检截图，见 §4.1 |
| `journey-album-01…06-*.png`（6 张） | 相册生命周期截图，见 §4.2 |
| [UI_QA.md](./UI_QA.md) | 本报告 |

复现：按 §1 的命令，将 `PP_QA_BASE` 指向同一最终构建（`index-BgcFsUWo.js`，SHA-256 `9c00a3ff…80ae8`）的部署地址即可。验收结束后线上运行状态：`GET /api/v1/albums` → `[]`；全部设备启用中分享链接 `0`。
