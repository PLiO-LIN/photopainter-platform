# PhotoPainter 技术全景与源码地图

> **色彩抖动 · 调色 · 增强 · 模板 · 全平台 · 源码索引**
>
> **代码基线**：`main` 分支提交 `3804677`（`Simplify phone device and gallery screens`，2026-12-24 22:37:37 +08:00）。
> **编写日期**：2026-12-24。
> **适用范围**：`photopainter-platform` 仓库的服务端、Web 控制台、Android 壳、ESP32-S3 Cloud 固件、部署与设计文档。
> **本文性质**：依据当前源码逐项核对的工程总档案，不是营销文案，也不是新的设计提案。本文只新增文档，没有改动业务代码、生产配置或设备固件。
>
> **升级后注记（2026-12-25）**：本文保留为升级前基线 `3804677` 的源码地图，其中“默认 Stucki、5 种抖动、只用 RGB PNG 预览”等描述描述的是旧代码。工作区已有尚未提交的 v3 色彩与编辑器升级，实际改动、验证和测量以 [升级实施与实测](PhotoPainter-升级实施与实测.md) 为准。

**阅读约定**

- 本文的“**当前**”指上述 Git 快照，不是某台机器当前进程的内存状态；仓库里早期日报、交接记录和实现版本不一致时，以本文引用的代码和配置为准，并明确标出冲突。
- 文中相对链接均从仓库根目录起算；链接行号对应 `3804677`。源码一旦继续演进，行号可能移动，函数名、常量名和 Git 提交号仍可用于定位。
- “校准色”“色域映射”“蓝噪”等词在源码中有工程含义。本文把**算法实际做了什么**和**界面/注释如何命名**分开写，避免把近似实现说成硬件测量结论。
- 文中区分：**有源码**、**有配置**、**有自动化测试代码**、**有发布/硬件证据**。四者不是同一件事。

---

## 0. 先给结论

### 0.1 一张表回答“到底有几类”

| 维度 | 当前数量与名称 | 本质 | 主源码 |
|---|---|---|---|
| **抖动算法** | **5 种**：Stucki（默认）、Floyd–Steinberg、Atkinson、Burkes、`blue_noise` | 前 4 种是**误差扩散**；第 5 种是逐像素从两个墨色的混色线段上选择端点的**有序蓝噪近似** | [`e6.py`](../backend/app/services/e6.py#L91-L131) |
| **调色色板 / 显示目标** | **3 套**：`e6_default` 反射标准、`e6_vivid` 鲜明画廊、`e6_paper` 暖调纸感 | 改变抖动目标色和预览模拟色；**不改变硬件墨色，不改 E6R1 线格式** | [`e6.py:PALETTE_PROFILES`](../backend/app/services/e6.py#L47-L89) |
| **手动影调** | **4 个滑杆**：亮度、对比度、饱和度、锐度（Color） | Pillow 的四个 `ImageEnhance` 变换，范围 `-100..100`，顺序固定 | [`render.py:_apply_edits / apply_edits`](../backend/app/services/render.py#L112-L148) |
| **自动增强** | **1 个开关**：`auto_enhance`，界面名“E6 色域增强” | OKLab 内做轻微明度对比曲线和随色相变化的有色度提升，再回到线性 RGB；纯确定性数学，不是 AI 模型 | [`e6.py:_gamut_map_linear`](../backend/app/services/e6.py#L270-L296) |
| **风格预设** | **6 个**：画廊标准、原片直出、清透胶片、鲜明展厅、暖光纸感、蓝噪版画 | 对 4 个影调值、算法、强度、色板、自动增强的**参数配方**，不是第 6 种算法 | [`routers/studio.py`](../backend/app/routers/studio.py#L91-L100) |
| **抖动强度** | `strength`，连续范围 `0..2`，默认 `1` | 对误差扩散是误差权重倍率；对蓝噪是混色概率向最近端点压缩/强化的参数 | [`e6.py:_dither_codes`](../backend/app/services/e6.py#L299-L390) |
| **模板级色彩** | 5 个点缀色键 + 部分模板的 light/dark 刊面主题 | 只控制清晰文字、边线、图形等矢量层，不改变照片的调色公式 | [`templates.py:_params_schema`](../backend/app/services/templates.py#L1932-L1957) |

**数字之后的三个关键限定：**

1. **5 种都在服务端 E6 图像引擎里**；当前 Cloud 固件接收已经烘焙好的六色码，不在设备上重跑这套引擎。固件里另有一套继承自上游/本地显示路径的旧 Floyd–Steinberg 实现，使用纯 RGB 近似六色和 8 位整数误差，**不是第 6 个服务端可选算法**。见 §4.6 与 §7.5。
2. **3 套色板不是三组不同墨水**。物理上始终只能发 code `0/1/2/3/5/6` 六种硬件色；色板是“这次量化和预览把六种墨水模拟成什么颜色”。上传预览看的是模拟，不是分光光度计读数。
3. **核心链路没有生成式 AI 调色、神经网络 LUT、HDR 合成或人像分割**。“E6 色域增强”的 `skin_mask` 只是对色相角的连续权重；系统里的 AI 文案/对话/图片生成属于可选内容能力，不是这个增强开关的实现。

### 0.2 一句话的增强链条

> **先选片与版式 → Pillow 四滑杆 → E6 自动增强（可选）→ 墨白区间映射 → 感知最近色 LUT + 线性光误差扩散/蓝噪概率选择 → 六色码 → 模板清晰层隔离与硬件旋转 → E6R1。**

除色彩外，“增强”还包括：自适应色板目标、OKLab 加权最近色、线性光误差、残差限幅、误差衰减（Atkinson）、预抖动阈值、蓝噪混色概率、分层保清晰、居中裁切/智能适配/留边/柔焦背景、模板信息设计、区域缓存和请求级渲染缓存。它们各自在 §4–§7 展开。

---

## 1. 基线、范围与证据口径

### 1.1 这次整理覆盖什么

| 范围 | 路径 | 本次核对结果 |
|---|---|---|
| 服务端应用 | `backend/app/` | 47 个 Python 文件，约 15,675 行；14 个路由模块，20 个服务模块，52 张 SQLAlchemy 表 |
| 服务端测试 | `backend/tests/` | 11 个测试 Python 文件，约 3,665 行；覆盖 E6、版式、预设、预览缓存、播放队列等 |
| Web | `web/src/` | React + TypeScript SPA；63 个 `.ts/.tsx/.css`，约 27,918 行；两个 UI QA 脚本 |
| Android | `android/` | 1.1.2 版本、versionCode 3 的官方 WebView 壳、构建脚本、发布页及说明；自有源码/构建/说明约 4,048 行 |
| Cloud 固件 | `firmware/components/cloud_core`、`cloud_mode` 等 | 在上游 ESP-IDF 固件之上加入的云模式、协议、音频、UI、OTA、语音等；`cloud_mode` 约 12,678 行（含自动生成的字体子集/字形数据） |
| 固件测试与工具 | `firmware/tests/`、`firmware/scripts/` | 主机构建/协议/声音/UI 等测试源码与资产生成脚本；本文件未重编固件 |
| 部署 | `deploy/` | Nginx 模板、4 个 systemd unit、TLS 检查脚本、OTA 公钥；生产凭据/私钥不在仓库 |
| 文档 | `docs/`、根说明 | 架构、ADR、设计参考、证据快照、历史日报；很多是日期化过程材料，并不都是“当前事实” |

仓库在快照中共有 **2,446 个 Git 跟踪文件**，其中 `firmware/` 2,190 个（大量是小智/ESP-IDF 上游板级、组件与资源文件，并非全是本项目原创）；`docs/evidence/` 有 74 个证据/截图等文件。上面的行数按文件文本行统计，用于说明规模，不是 LOC 评优指标；`cloud_ui_font.cpp` 这样的生成数据不能当手写业务复杂度。

**范围说明**：这不是对整台电脑全部目录的内容审计。结论来自当前活跃仓库及已知的早期纯设计草稿；历史对话导出或无关目录不作为代码事实。本文也没有重新访问生产主机读取运行态，也没有重新刷机、做真实面板光学测量或重新运行全部测试。

### 1.2 为什么不能把旧文档直接拼起来

仓库处于快速迭代阶段，文档常常比代码慢一拍。核对到的主要漂移如下；它们解释了为什么一个“全面”的档案必须写明基线。

| 旧说法 / 旧材料 | 代码中的当前事实 | 应如何引用 |
|---|---|---|
| README 正文早期写“只有 Floyd–Steinberg / Atkinson” | 服务端支持 5 种，默认 Stucki；旧两种仍在，但只是其中两种 | 算法数量、默认值以 `e6.py` 的常量和 `settings.py` 为准 |
| 若干说明与协议文本中默认绿色写 `#377753` | `e6.py` 的 `CALIBRATED_RGB[6] = (56,119,83)`，十六进制是 **`#387753`**；该文件 `_HEX` 由代码直接生成 | 本文以代码算出的 `#387753` 为准；只是模拟值一位 R 差，而且线上只传 code，不传 RGB。应按文档缺陷另行修正，本文不暗改源码/旧文档 |
| `android/version.json` 是 1.1.2 / versionCode 3，`android/README.md` 也更新了壳说明 | 根 README 的版本表仍把 Android 写为 1.1.0；一些旧交接写 1.1.1 | 版本清单以 `android/version.json` 与实际 Android 发布产物为准 |
| `firmware/CLOUD_MODE.md`、`docs/evidence/2026-12-23-release-handoff.md` 记录 `2.6.1-cloud.1` / `20261223.2` 的 USB 交接 | 当前 `cloud_mode/Kconfig` 与 `firmware/sdkconfig` 出现 **`2.6.1-cloud.2` / `20261224.1`** 候选；`cloud_config.h` 回退宏和 `sdkconfig.defaults` 仍是 `.1`/旧构建号 | `.1` 有历史实机 USB 证据；`.2` 是源码/构建配置候选，**不能宣称已上线**。版本号不是从代码里“自然保证”的，必须在构建和验收时核对 |
| `firmware/CLOUD_MODE.md` 的部分说明仍把 Cloud 模式等同于早期 `.1` 的能力边界 | 较新提交已加入可选的本机小智语音（Kconfig/sdkconfig `CONFIG_CLOUD_XIAOZHI_VOICE=y`）、SHTC3 温湿度读取等源码 | 本文把这些列为“当前源码能力”，不等同于“已做端到端硬件验收” |
| 架构 v1.1 文档中的一些技术栈/产品愿景是按目标写的 | 实际依赖以 `backend/requirements.txt`、`web/package.json` 和实际路由/文件为准；例如当前 Web 没有 service worker/PWA 清单，只是响应式 SPA + Android WebView 壳 | 架构文档适合看决策和边界，具体实现看本档案 §7 与源码 |
| `web/src` 中仍有很长的 `StudioPage.tsx`、`PlaybackQueuesPage.tsx`、`DeviceConfigPanel.tsx` | 从 `main.tsx` 沿静态 import 追踪，**这三个文件不可达**；真正的编辑器是 `components/gallery/PhotoEditorModal.tsx`，队列能力在 `DevicePlaybackModal` 等里，设备配置在 `DeviceConfigModals` | 不能按文件名旧大页面描述当前界面；本文 §7.3 单列了未接入文件 |

其它旧文件：`PROGRESS.md`、`MORNING_REPORT.md`、`docs/evidence/*` 是某日的进度/证据，不是持续同步的 API 手册。`docs/design/DESIGN-gemini.md` 是带来源标注的第三方设计分析参考，不是本项目算法源码。早期仅含设计文档的草稿也不应冒充已实现系统。

### 1.3 证据分层

- **代码事实**：常量、校验、分支、打包/解包、路由、数据模型、模板定义、Android 壳与固件实现。本文最多引用这一层。
- **设计目标**：架构评审、ADR、注释中的“消除色边/自然肤色/更通透”等描述。它们帮助我们理解动机，但不等同于经过控制变量的画质评测。
- **已有测试代码**：能说明开发时明确防过哪些回归，例如蓝噪要保持平均色调、白边不产生误差雪球、预设归属权限、缓存命中与逐字节等价。测试存在不代表本次又跑过，更不代表所有真实面板都达到某个画质指标。
- **硬件/发布证据**：`docs/evidence` 中记录的刷机、协议冒烟、Android 构建等。时间、构建号、设备范围要和当前源码区分；不能把 12 月 23 日的 `.1` 记录移花接木成 `.2` 的实测。
- **本文件验证**：撰写后只做文档完整性/引用/事实一致性检查，不新增代码改动、上线、刷机或付费 AI 调用。

---

## 2. 系统全景与一次渲染的完整旅程

### 2.1 总体方案：服务端统一烘焙，版式头尾分层，设备只显示

PhotoPainter 的核心设计选择不是“浏览器和固件各写一套抖动”，而是：

1. **服务端是唯一成像权威**：裁切、旋转、影调、增强、排版、量化、打包都在 `backend/app/services` 完成。浏览器拿到的预览与服务端将要保存/下发的帧来自**同一份码矩阵**，不是另一套 CSS 滤镜或 Canvas 近似。
2. **设备显示已烘焙的工业帧**：Cloud 模式传输 E6R1，其中每个像素已经是合法的六色硬件码；固件校验、调度和送屏，不需要决定“这个颜色应该用哪两种墨水混”。
3. **清晰矢量层与抖动照片分离**：模板文字、边框、QR、图标先上清晰的硬件颜色掩码；只有 `PhotoPlacement` 的像素进入量化器，最后把清晰掩码盖回去。误差不会从照片漫进文字/留白，反之亦然。
4. **同一个后端服务多个界面**：现代 Web 桌面/手机、Android WebView、公共相册页、设备协议都走同一套 FastAPI 权限与业务层；没有第二套移动端后端。
5. **可选增强按“有则用、无则诚实降级”**：AI 提供商是可选外部适配器；无 Key 时显式返回未配置，不用假内容。核心成像、模板、日历、天文、天气回退并不依赖付费模型。

```mermaid
flowchart LR
  W["Web SPA（桌面 / 手机）"] -->|"HTTPS :11400"| N["Nginx TLS 入口"]
  AD["Android 1.1.2<br/>官方 WebView 壳"] -->|"同一站点"| N
  N --> API["FastAPI /api/v1<br/>认证、图库、模板、渲染、设备"]
  API --> DB[("PostgreSQL 16")]
  API --> FS[("本地对象存储 / 可选 COS")]
  API --> R[("Redis")]
  R --> CW["Celery worker：可选 AI 任务"]
  R --> CB["Celery beat：清理/过期"]
  API --> EH["E6 引擎：编辑 → 模板 → 抖动 → E6R1"]
  EH --> API
  D["ESP32-S3<br/>Spectra 6 800×480"] -->|"/device/v1 同步/确认/遥测"| N
  API --> D
  API -.可选 HTTPS适配器.-> AIP["外部 LLM / VLM / 图片 / TTS"]
  FW["本机可选小智语音<br/>独立 WSS，不进相框同步协议"] -.-> AIP
```

这是逻辑关系，不代表每个方框都独占物理机。按跟踪的 systemd 单元，实际是单 Uvicorn API worker + Celery worker + Celery beat + TLS 检查 timer + Nginx/PostgreSQL/Redis；详见 §8.1。

### 2.2 HTTP 到设备的全链路

1. **选图/编辑**：用户在图库打开 `PhotoEditorModal`。可裁剪、旋转/镜像、选模板/文字/字体/点缀色、照片适配方式、4 个影调滑杆、抖动算法/强度/色板与 E6 增强。前端预览调用 `/api/v1/studio/render`，可以 `save:false` 只取预览。
2. **解析请求与基线**：`render_composition` 读取图源/其它素材和模板，解析每张照片的照片级保存预设、显式请求字段与设备/全局默认；构造照片有效编辑配方。照片预设不能携带模板、文字、天气或任意参数。
3. **照片编辑**：`_edited_source_image` 调 `apply_edits`：归一化裁剪 → 顺时针旋转 → 水平/垂直翻转 → 亮度 → 对比度 → 饱和度 → 锐度。此步输出连续 RGB，尚非六色。
4. **版式合成**：`compose_template` 在逻辑画布（横版 800×480；旋转 90/270 时竖版 480×800）上构建 `CrispCanvas`。照片按 `cover/contain/smart/blur` 放置为 `PhotoPlacement`；其它图形/文字/QR 成为清晰码掩码。
5. **六色烘焙**：`compose_to_codes` 对每个 `PhotoPlacement.image` 单独调用 `e6.quantize_region(..., dither, strength, palette, auto_enhance)`；再把模板清晰层盖回去。额外照片也按各自位置逐个烘焙；照片之间、文字与照片之间不互传误差。
6. **方向、打包与预览**：若保存了横置/倒置方向，先对用户视角的码矩阵生成预览，再用 `rotate_codes_for_hardware` 将码矩阵转成物理 800×480 的 E6R1 载荷，封帧并算 CRC。可选 `original_png` 是“量化前的同版式预览”，用所选色板的模拟 RGB 画清晰层；它不是未编辑原片，也不能当面板实拍。
7. **响应、保存、投放**：返回模拟预览（data URL）、可选对照预览、颜色直方图、解析后的文字/上下文；`save:true` 时经存储/配额层持久化 `Frame`。之后设备经 `/device/v1/sync` 取任务/帧、`ack` 确认、`telemetry` 上报；或将帧加入播放/投放。具体队列和命令由 `device_sync.py` 等处理。
8. **上屏**：Cloud 固件获取 E6R1，校验头/长度/CRC/散列等，把已有码的载荷送往显示缓冲。真实面板仍然只呈现六种物理反射色，屏幕观感受照明与面板影响，浏览器模拟色只是一份参考软拷贝。

对应核心入口：`backend/app/services/render.py:render_composition`、`templates.py:compose_to_codes`、`e6.py:quantize_region/encode_codes/decode_e6`、`routers/studio.py:studio_render`。预览保存、缓存与持久化边界见 §4.5、§7.3、§8.3。

### 2.3 参数优先级与默认值（极易答错的细节）

- **照片有效配方**：当 `use_photo_preset` 为真且有合法照片级保存预设时，它先作为基线；请求中显式给出的字段覆盖它；设备/全局 `display` 默认只补仍缺失的字段。`use_photo_preset=false` 时忽略该行，坏预设有日志警告并回退到后续来源。
- **模板**：显式 `template` 优先，否则设备 `display.template`，否则 `pure_canvas_v1`。模板参数合并顺序是：器件/全局默认 → 照片预设的 `fit_mode/matte_color` → 本次显式 `template_params`。
- **抖动算法**：显式请求 → 照片预设 → 设备配置 → `DEFAULT_DITHER`，当前是 **`stucki`**。非法算法报 `422 INVALID_DITHER`；色板非法报 `422 INVALID_PALETTE`。
- **增强开关**：显式 `auto_enhance`（true/false，不能把 false 当缺失）→ 预设里的布尔值 → `display` 默认；设备新配置/编辑器手动初始值是 **false**。
- **强度**：显式 → 预设 → `display.dither_params.strength` → `1.0`；请求模型限制 `0..2`。处理函数还会夹取，但 API 层不是只在最后才校验。
- **影调**：预设 `edit` 与显式 `edit` 按字段覆盖，其余由 `display` 补足；`edit:{crop:null}` 可显式清空已存裁切。显式的 0 是有意义的值，不能被 `or` 当缺失。
- **全局默认**（`settings.py`）：模板 `pure_canvas_v1`，方向 0，`e6_default`，Stucki，强度 1，自动增强 false，4 滑杆 0。设备可保存经校验的覆盖值。
- **底层 Codec 小陷阱**：`e6.quantize()`、`e6.encode_e6()` 的函数参数默认仍是 `floyd_steinberg`，为兼容底层调用；用户可见的生产默认是 `DEFAULT_DITHER="stucki"`，`quantize_region()` 则要求调用者显式给算法。读代码或写脚本时不要误把两个默认混为一谈。

照片级保存预设的配方是强校验对象：顶层仅 `orientation_deg/template_params/edit/dither/strength/palette_id/auto_enhance`；`template_params` 仅 `fit_mode/matte_color`；`edit` 允许 `crop/rotate/flip_h/flip_v/brightness/contrast/saturation/sharpness`，数值有界且取整；裁切坐标归一化并至少留 16 像素边。它**不拥有**模板、标题正文、天气、任意上下文。`PUT /api/v1/media/{asset_id}/photo-preset` 支持版本乐观控制；当前前端有读取/恢复，未发现完整的保存/另存入口（写端点是给授权 API 客户端/未来界面用的），详见 §5.5。

---

## 3. Spectra 6、色板与 E6R1：色彩链路终点

### 3.1 硬件六色及三套目标值

硬件码不是颜色枚举的任意顺序：`ALLOWED_CODES=(0,1,2,3,5,6)`；**码 4 和 7–15 保留，正常编码永不发出**。线缆上只有码，不会传 RGB/十六进制颜色值。

| 硬件码 | 语义 | `e6_default` 反射标准 | `e6_vivid` 鲜明画廊 | `e6_paper` 暖调纸感 |
|---:|---|---|---|---|
| 0 | 墨黑 | (29,29,27) `#1d1d1b` | (24,24,23) `#181817` | (34,33,30) `#22211e` |
| 1 | 纸白 | (242,238,228) `#f2eee4` | (246,243,235) `#f6f3eb` | (238,232,218) `#eee8da` |
| 2 | 明黄 | (232,197,58) `#e8c53a` | (240,206,48) `#f0ce30` | (224,189,66) `#e0bd42` |
| 3 | 朱红 | (174,57,45) `#ae392d` | (186,50,40) `#ba3228` | (166,62,50) `#a63e32` |
| 5 | 雾蓝 | (46,90,141) `#2e5a8d` | (38,86,148) `#265694` | (54,94,136) `#365e88` |
| 6 | 松绿 | (56,119,83) `#387753` | (46,126,82) `#2e7e52` | (64,116,86) `#407456` |

数值是源码中的 **sRGB 模拟/反射目标**（注释称 pigment-calibrated simulation values），不是当前设备逐台分光测色的实时结果，也不是“打印纯色 #FF0000 的屏幕原色”。三套 profile 各自独立调了黑/白端点、黄红蓝绿的明度和彩度倾向：

- `e6_default`：默认“反射标准”，注释定位为室内自然光与纸面观感折中。
- `e6_vivid`：更深的墨、更亮的纸、更有彩度的黄红蓝绿，面向明亮展厅/日光下更“通透饱满”的目标。
- `e6_paper`：墨白较温和、黄较柔、暖色更暖，面向暖光家居/纸感的柔和目标。

实现效果有三层：① 改变最近色 LUT 的调色板坐标；② 改变黑/白端点的线性区间映射；③ 改变 `preview_png_from_codes` 和直方图/对照图的模拟显示。它不会改硬件发出六种真实墨水的配方——那是固件/BSP/面板决定；也不会改变码编号。选色板不是“在服务器把像素重新染成另一个色域”。

### 3.2 E6R1 二进制格式

`Frame = 32 字节小端头 + 192000 字节负载 = 192032 字节`，固定 800×480、4 bpp。

| 偏移 / 长度 | 字段 | 规则 |
|---|---|---|
| 0 / 4 | magic | ASCII `E6R1` |
| 4 / 1 | version | 当前 1 |
| 5 / 1 | header_len | 32 |
| 6–7 / 2 | flags | bit0=`FLAGS_BAKED=1`，表示已是烘焙码帧 |
| 8–9 / 2 | width | 800 |
| 10–11 / 2 | height | 480 |
| 12 / 1 | bpp | 4 |
| 13 / 1 | color_mode | 1 |
| 14 / 1 | encoding | 0（packed nibble） |
| 15 / 1 | reserved | 0 |
| 16–19 / 4 | payload_len | 192000 |
| 20–23 / 4 | payload_crc32 | 对 192000 字节负载的 CRC32 |
| 24–27 / 4 | reserved | 0 |
| 28–31 / 4 | header_crc32 | 对前 28 字节的 CRC32 |

- 打包：行优先 `y,x`；**偶数 x 放高半字节，奇数 x 放低半字节**，每行 400 字节，共 480 行。
- 解码器验证 magic/version/length/CRCs 及码值合法性；坏码、坏长度或 CRC 不符拒绝。高层的 `Frame` 记录另存 SHA-256 等，但 SHA-256 **不是**这 32 字节头的字段。
- `rotate_rgb_for_orientation` 在进入版式前把源图按用户方向旋正；模板先按逻辑视图排。`rotate_codes_for_hardware` 对最终码矩阵执行 NumPy 90° 步进的物理旋转，然后 E6R1 永远是物理 800×480。预览则从用户视角的码矩阵生成。方向不是“上电缆后让固件随便转”。
- 相关函数：`encode_codes/decode_e6`（[`e6.py`](../backend/app/services/e6.py#L483-L553)），固件对应 [`cloud_core/e6r1.c`](../firmware/components/cloud_core/e6r1.c)。

### 3.3 从 RGB 到“六色索引”：最近色的精确算法

公共量化入口 `_dither_codes` 先经过下节所述增强/范围映射，再得到每像素线性 RGB `lin`。两分支的选择依据不同：

**A. 误差扩散分支：64³ OKLab LUT**

1. sRGB 输入按标准分段函数转线性（`<=0.04045` 用 `/12.92`，否则 `((x+0.055)/1.055)^2.4`），裁剪到 0..1。
2. sRGB→OKLab：标准矩阵/立方根转换；OKLab 逆变换用于生成目标。这里的 OKLab 是**选最近色的感知坐标**，不是在 OKLab 中累加误差。
3. 每套色板生成 6 个硬件色的线性 RGB、OKLab 坐标（各 3 分量）。构建 **64×64×64 = 262,144 个格点**：每轴 `q=(0.5..63.5)/64`，在线性空间取 `q²`，所以在暗部有更多采样分辨率；输入索引是 `floor(sqrt(c)*63.999)` 的 6-bit 量，即键 `(ir<<12)|(ig<<6)|ib`。
4. 对每个格点、每个色板候选算加权平方距离：
   `1.12*(ΔL)² + (Δa)² + (Δb)²`，取最小者，存 1 字节的**色板索引**（0..5 对应 `ALLOWED_CODES` 数组，不是直接存 nibble）。
5. 运行时查表得索引，再映射到硬件码。它是**确定性的查表最近感知色**，不是给图片内容运行的神经网络或学习模型；LUT 按色调板缓存。

注意：最近色只是“选哪个墨色代表这一像素”；扩散算法随后还会把这个选择产生的量化误差向前传播。因此输出不是单纯的 RGB→最近六色静态海报化。

**B. 蓝噪分支：15 对线性混色线段投影**

对每个像素，枚举 6 个墨水色的全部 `C(6,2)=15` 个有序对 `i<j`，设两种线性 RGB 目标为 `a,b`、`d=b-a`：

```text
t   = clip( ((lin-a)·d) / (d·d), 0, 1 )
err = || lin - (a + t*d) ||²
```

选残差最小的线对；`t` 是该线对给此像素的最佳连续混合比例。之后用 64×64 蓝噪阈值 `U` 选择 `a` 或 `b`，使得局部输出比例逼近 `t`。这条分支**不查 OKLab LUT，也不将量化误差扩散给邻居**；公共入口虽然也会建 LUT，但蓝噪分支不用它。它是在**线性 RGB** 里做两色混色投影，不是给 R/G/B 独立加随机数，也不是把颜色映射到任意三色以上组合。

> “蓝噪”是工程名的准确边界：它是 64×64 的确定性蓝噪**近似**掩码（构造见下节），不是按 void-and-cluster 优化或经频谱标定的严格蓝噪声。它的优点是规则、可重现、无方向性误差蛇形；代价是只有一对色的局部混合，和误差扩散的空间相关性不同。

## 4. 抖动算法：四种误差扩散 + 一种有序蓝噪

实现集中在 [`backend/app/services/e6.py`](../backend/app/services/e6.py)，可按“公共预处理 → 分支选择 → 打包”阅读：`_gamut_map_linear` → `_dither_codes` → `_quantize_region_cached/quantize_region` → `_encode_codes`。入口支持任意区域的矩形照片，不要求整帧 800×480；`quantize()`/`encode_e6()` 是固定 800×480 的低层便捷包装。

### 4.1 线性光、增强与范围映射（所有分支的共同起点）

```text
输入 uint8 sRGB → [0,1] → 线性 RGB（标准 sRGB EOTF）
→ 若 auto_enhance：OKLab 明度/彩度增强，再逆变换并 clip 到 0..1
→ 用所选色板的 0=墨黑、1=纸白 做逐通道仿射区间映射
→ 进入误差扩散或蓝噪分支
```

### 4.2 “E6 色域增强”到底增强了什么

`auto_enhance=true` 时，对经过第一轮线性化的每个 RGB 像素执行（[`e6.py:278-296`](../backend/app/services/e6.py#L270-L296)）：

```text
(L, a, b) = linear_to_oklab(rgb_linear)

L′ = clip( 0.52 + (L - 0.52) × 1.08
             + 0.03 × sin(π × (L - 0.5)), 0, 1 )

hue   = atan2(b, a)                              # 弧度，约 -π..π
skin  = exp( -0.5 × ((hue - 0.75) / 0.35)² )    # 暖肤/暖色相附近权重高
boost = 1.04 + 0.14 × (1 - skin)                # 1.04 .. 1.18

rgb_enh = clip( oklab_to_linear(L′, a × boost, b × boost), 0, 1 )
```

拆开理解：

- **明度小 S 曲线**：以 0.52 附近为中心做轻微斜率增加（1.08），叠一条最多 +0.03 的正弦补偿，变量是感知明度 `L`。它是确定性的静态曲线，没有按照片内容自适应，也没有局部色调映射/多曝光 HDR。
- **彩度随色相加权**：只缩放 OKLab 的 `a,b`，理论色相角不变；暖色相（约 `0.75 rad ≈ 43°`）附近权重最高、增益接近 **×1.04**，远离该区趋向 **×1.18**。名字里有 `skin_mask`、注释称“skin-safe”，实际是按**色相角**的光滑高斯权重，既不识别人脸/皮肤区域，也不看饱和度/明度，更没有把一般暖色全部排除。逆变换后可能越出线性 RGB 可表示范围，故 clamp。
- 这是一份固定色调/彩度增强，不是“扩大物理六色色域”，也不能保证量化后所有颜色都更准确；它改变的是输入到六色量化器的目标分布。

随后无论开关与否都做**墨白区间映射**：

```text
black_lin = 色板.code0 的线性 RGB
white_lin = 色板.code1 的线性 RGB
span      = maximum(white_lin - black_lin, 1e-4)
out       = clip(black_lin + lin × span, 0, 1)
```

这是逐通道仿射把输入黑/白拉到该色板的墨黑/纸白端点，能避免要求墨屏去表示纯白/纯黑之外不可达的端点，再裁剪到线性 0..1。**准确性说明**：源码函数名和注释称 gamut mapping / ink hull，但公式不是求解六个线性色构成的凸包、也不是把任意颜色投影到凸多边形表面；它是锚定墨白端点后进行范围限制。它不对一般饱和色保证落入凸包，也不使用 ICC 特性文件。调色板改变时，`black_lin/white_lin` 都跟着变，因此同一张图换色板会同时改变映射、最近色目标与预览。

### 4.3 误差扩散四兄弟的共同机制

四个算法共用同一引擎，仅在核形状上不同：

1. **线性光中传误差**。RGB 先经 sRGB 逆 Gamma；不对 sRGB 字节直接算误差。最近的六个候选色来自上述 OKLab 64³ LUT（这是源色到目标的选择），而“原像素加邻居残留误差”的缓冲与残差都在线性 RGB 三通道中。
2. **边界填充**。区域缓冲上下左右各扩 2 像素，使用零缓冲加偏移避免负索引；最终返回实际码矩阵 `ALLOWED_CODES_ARR[idx]`。区域尺寸和内容变化会改变下/右边缘能接收的误差与填充边界，所以同一照片放在不同版式里图案可不同。
3. **按反对角线 wavefront 向量化**。`stride` 是 FS/Atkinson 的 2 或 Stucki/Burkes 的 3；按 `k = x + stride*y` 分组，使同一组像素不互相依赖，NumPy 一次处理一组，等价于从上到下、每行从左到右串行扫描通常的优先级。它是 **CPU 上 NumPy 向量化**，不是 GPU 着色器，也不改变顺序相关的误差流。
4. **最近色查找**：采样 `(ir,ig,ib)` 六位键取 LUT 得色板索引。把缓冲值读入时 `np.clip(pix,0,1)` 用于最近色索引；计算误差时用未先裁剪的 `pix - palette_lin[idx]`，再对残差限幅（见下）。
5. **可选阈值预扰动**：`strength > 0.05` 时，在扩散开始前给非极端像素加极小的零均值噪声，目的是打散规则纹理/色带。令 `edge_safe=min(lin,1-lin)`，每通道最大幅值：
   `A = clip(edge_safe × 4, 0, 1) × 0.012 × min(strength, 1.2)`，加 `[-0.5,+0.5] × A` 的扰动后裁剪到 0..1。三通道共享同一个噪声向量；纯通道 0/1 附近的 `edge_safe≈0` 不受扰动，所以纯黑/白端点不会因这个抖动乱跳。强度 1 时单通道最大约 ±0.006 线性值（接近极值处更小），强度 ≥1.2 时幅度封顶。
6. **误差传播受强度与残差上限控制**：
   `err = clip(pix - pal_lin[chosen], -0.34, +0.34)`（逐线性通道），再向核覆盖的**未来像素**加 `err × tap_weight × strength`。当前像素不加误差。强度在入口被夹到 `0..2`。

**强度的准确语义**

- `strength=0`：无预扰动、无误差传播，相当于纯 LUT 最近色海报化（但依然可选色板、自动增强）。
- `0 < strength < 1`：误差按比例缩小，更多误差被丢弃，颗粒通常更克制；`<=0.05` 时不会触发预扰动。
- `strength=1`：核原始权重，预扰动打开，是预设普遍采用的基准。
- `1 < strength <= 2`：把未来误差放大（最高 2 倍），效果更强/更躁，但不代表“更接近原图”；残差限幅仍然存在。
- `±0.34` 是**加每份权重之前**的每通道残差限幅，用来防止误差雪球无限放大；比色域的 0..1 更窄。它有意丢弃部分极端残差，扩散权重总和也不必为 1（Atkinson 就少传 25%）。

#### 四个核的原始权重

表中的 `X` 是当前像素，位置相对当前像素；行向下、列向右。实际传播权重还要乘 `strength`。空白/点是不在该核的抽头，不代表加一个随机数。

```text
Floyd–Steinberg，stride=2，权重和 16/16
                X    7/16
       3/16   5/16   1/16
```

```text
Atkinson，stride=2，权重和 6/8 = 0.75
                X    1/8    1/8
       1/8    1/8   1/8
              1/8
```

```text
Burkes，stride=3，权重和 32/32
                   X    8/32   4/32
       2/32  4/32  8/32  4/32  2/32
```

```text
Stucki，stride=3，权重和 42/42
                   X    8/42   4/42
       2/42  4/42  8/42  4/42  2/42
       1/42  2/42  4/42  2/42  1/42
```

| API id | 界面名与提示（UI 用语，非基准测试结论） | 核特征 | 传播到未来像素总量 | 从设计上可预期的取舍 |
|---|---|---|---|---:|
| `stucki`（默认） | Stucki · 柔和画廊（推荐）：OKLab 感知 + 宽核误差扩散，自然肤色天空 | 12 个抽头，跨 3 行；前两行形状与 Burkes 相同，但改用 42 分母并加第三行 | 42/42 = 100% | 大核空间混合更强、过渡更柔和，细节边缘可能比窄核更“融”；推荐是项目默认和风格取舍，不是所有照片的客观冠军 |
| `floyd_steinberg` | Floyd–Steinberg · 均衡细腻：经典 FS，细节丰富 | 4 抽头，跨 2 行，经典 | 16/16 = 100% | 经典均衡；规则图上更依赖预扰动打散方向性纹理 |
| `atkinson` | Atkinson · 清透高对比：高光通透、复古印刷 | 6 抽头，跨 3 行，故意只传 75% | 6/8 = 75% | 丢弃 1/4 误差 → 高光/暗部更易干净，局部可能亮一点、对比更高；适合“清透”风格，不保证色调保真 |
| `burkes` | Burkes · 锐利层次：介于 Stucki 与 Floyd 之间，适合建筑风景 | 7 抽头，跨 2 行；Stucki 去掉第三行并把分母降为 32 | 32/32 = 100% | 宽而比 Stucki 更集中，折中细节与柔和；仍是全量误差 |
| `blue_noise` | 蓝噪有序 · 极速均匀 | 不是误差扩散；无未来缓冲、无蛇形误差依赖 | 不适用 | 有规则阈值纹理、像素间独立可并行；局部仅双色混色，边界/大面积渐变观感与四款不同 |

这些“取舍”来自核数学与界面命名；真正的肤色/建筑/文字优劣取决于内容、缩放、面板，需要成组对比图，不能把界面推荐语写成已证实定律。

### 4.4 `blue_noise`：有序阈值，不是随机噪点

#### 掩码如何生成（`_blue_noise_64`）

- 基础是 8×8 Bayer 有序矩阵，值 0..63，归一化并平铺成 64×64；同时用 Jimenez 交错梯度噪波 IGN：
  `ign = fract(52.9829189 × fract(0.06711056×x + 0.00583715×y))`。
- 混合 `mixed = 0.62×ign + 0.38×bayer8`；对这一张 4096 像素的值用 `argsort` 排位，把秩映射为 `(rank+0.5)/4096`，得到近均匀分布的阈值，再减 0.5 存为零均值 `U-0.5` 掩码。它按确定性公式生成一次，结果可重现。
- 整图使用 `_tiled_noise(h,w)` 平铺 64×64 周期图样；每个照片区域从自己的左上角取同一张图。这是“蓝噪样（blue-noise-like）”的工程构造，并非经专业空域频谱验证的 blue-noise 母版；代码注释自己也用 blue-noise-like，本文不把它升级为严格科学蓝噪。

#### 每个像素的选色与强度

蓝噪分支先枚举全部 15 对颜色，按 §3.3 的线段投影选出最佳 `(a,b,t)`。阈值 `U∈(0,1)` 来自上述平铺图的 `+0.5`。按 `t` 所在端用不同概率选 `b`：

```text
if t >= 0.5:   p = 1 - (1 - t) × strength      # 0 < strength < 1
else:          p = t × strength

if strength == 0:  选择 t>=0.5 时的端点 b，否则 a（等价最近端点）
if 0 < strength <1: 若 U < clip(p,0,1) 选 b，否则选 a
if strength >= 1:  p = clip(0.5 + (t-0.5)×min(strength,2), 0, 1)
                    若 U < p 选 b，否则选 a
```

- `strength=1`：`p=t`，每个像素的期望线性混色为 `a×(1-t)+b×t`，正好是投影点。阈值只决定该像素落到线段的哪一端，空间上由蓝噪掩码排布。
- `0<strength<1`：`p` 被推向 0 或 1（偏向更近的端点），预期双色混合比例偏离原来的 `t`，以减少颗粒/强化纯色区域；同时会带来局部色偏于投影目标。它不是“更弱的蓝噪对比”而已，会改变局部均值。
- `strength>1`：概率对比被放大（最高 min(strength,2)）；期望混色比例被拉向端点，同样不再等于 `t`。`t=0.5` 是不动点，靠近端点的 `t` 会更快固定在端点上。
- 全程不使用上节的 ±0.34 残差、也不向后传播；不通过 LUT 选最近六色，而是通过 15 条两色线段的直接线性混色来逼近。顺序固定，不含运行时随机种子。

### 4.5 可重现性、区域隔离与结果缓存

- 同输入图像像素、区域尺寸、算法、强度、色板、自动增强开关 → 确定性输出；没有每次调用变化的随机种子。改变裁剪、模板画框、适配方式或方向会让输入区域/尺寸/起点不同，因而抖动图案变化是正常的。
- 照片逐个调用 `quantize_region`；模板文字、线、QR、matte 直接写硬件码，不被量化，不接收照片误差。`smart` 的衬边和 `contain` 的留边是清晰背景；`blur` 的背景和清晰前景都是 `PhotoPlacement`，各自也被抖动（它们属于照片层，不是模板图形）。
- **局部量化缓存**：`_quantize_region_cached` 是 `lru_cache(maxsize=24)`，键包含连续 RGB bytes、宽高、算法、强度、色板、自动增强；返回值 `.copy()` 隔离可变数组。色板的 64³ LUT、6 线性目标、U 噪点掩码以及 wavefront 顺序另外缓存（wavefront 缓存最多 16 个尺寸/步长键）。
- **请求级缓存**另行放在 `render_cache.py`，按完整渲染上下文复用成帧/预览/对照图，是否带 `original` 不污染基础键，详见 §8.3。它们是同算法的结果复用，不是用“省步骤的近似算法”替代最终帧。

### 4.6 固件里另有一套旧本地抖动，不要混入“五种”

在继承的上游/本机显示路径里，`firmware/components/app_bsp/imgdecode_app.cpp` 的 `ImgDecodeDither::ImgDecode_DitherRgb888` 有一套传统实现：

- 固定六色目标表为纯 RGB 近似：黑 `(0,0,0)`、白 `(255,255,255)`、红 `(255,0,0)`、绿 `(0,255,0)`、蓝 `(0,0,255)`、黄 `(255,255,0)`；排列顺序与服务端真实硬件码不同，后面由本地显示路径使用。
- 直接在 8 位 RGB888 上算**无权欧氏距离平方**选最近色；只实现经典 Floyd–Steinberg 的 `7/16、3/16、5/16、1/16` 权重。误差是整数，对每个目标字节更新后逐次 clamp 到 0..255，累加中也存在整数除法截断；它没有线性光转换、OKLab LUT、预扰动、残差限幅、强度或 Stucki/Burkes/Atkinson/蓝噪。
- 该函数在 `ai_app.cpp` 和 `display_bsp.cpp` 等本地路径仍有调用，所以不能笼统说“固件完全没有抖动代码”；但 **Cloud 模式的 E6R1 显示路径用的是服务端烘焙码**，`cloud_display` 不重新量化。它不在 `/api/v1/palettes` 或编辑器的五种选项里，也没有那三套色板/六种预设。
- 因此对用户问题最准确的回答是：**“当前六色云平台有 5 种可选抖动；另外固件旧本地图像路径继承着 1 套传统 FS，属于兼容/传统路径，不是第 6 种云端方案。”** 旧的服务端版本也先后只有 FS/Atkinson 等，演进见 §9。

---

## 5. 调色与增强：三个层次，六种配方，四个滑杆，一个自动开关

### 5.1 先把“调色”的四个不同对象分开

| 层次 | 用户看到的东西 | 改变什么 | 不改变什么 |
|---|---|---|---|
| 手动影调 | 亮度、对比度、饱和度、锐度 4 个滑杆 | 照片每个 `PhotoPlacement` 在进入 E6 前的 sRGB 影调/彩度/锐度 | 不换色板，不改模板图形，不决定抖动核 |
| 自动增强 | “E6 色域增强”开关 | 线性 RGB/OKLab 中的明度曲线和彩度提升 | 不是“自动选滤镜”，没有内容识别、面部检测或 AI 推理；不改照片分辨率 |
| 观感色板 | 反射标准 / 鲜明画廊 / 暖调纸感 | 墨白端点映射、LUT 目标、蓝噪投影端点、预览/直方图模拟色 | 不改变实际六种墨、码值、帧格式 |
| 风格预设 | 六个命名风格按钮 | 一次写入多个影调与 E6 参数（见 5.3） | 不是新的数学核；不负责模板、文字或版式 |

此外，模板的 `accent_color`（点缀色）与 `theme_mode`（纸白/暗夜刊面）属于**版面色彩**：它们让清晰的标题、线框、印章等直接取不同硬件码，不参与照片的亮度/饱和度调整。

### 5.2 手动影调：固定顺序的 Pillow 变换

`apply_edits` 的实现如下（[`render.py:112-148`](../backend/app/services/render.py#L112-L148)）：

1. 转 RGB，若归一化裁切存在则按源图像素边界裁切，至少保留 16×16。复制无损。
2. `rotate` 按度数顺时针展示（Pillow `rotate(-deg, expand=True)`），随后 `flip_h` 用 `ImageOps.mirror`、`flip_v` 用 `ImageOps.flip`；之后（当渲染流程要求 orientation 时）再按模板方向旋转源图。
3. 按 **Brightness → Contrast → Color（饱和度）→ Sharpness** 固定顺序应用四步；每步只有在参数非零时才调用对应 Pillow `ImageEnhance`。
4. 对滑杆值 `v∈[-100,100]`（先 clamp），`factor = max(0.05, 1 + v/100)`。因此：
   - `v=0` → 不施加；
   - `v=+100` → 系数 2.0（标准增强器的加倍参数）；
   - `v=-100` → 系数被下限夹到 **0.05**，不是 0；所以“最小档”也不是数学上的绝对无彩/零亮度。
5. 这四步在**8 位 sRGB 图像**上由 Pillow 依次作用，不是 OKLab 里的独立轴向调色；后一步会处理前一步的结果。亮度不是纯 Gamma、对比不是 E6 的 OKLab 曲线，锐度用的是 Pillow Sharpness enhancer（不是可配置半径/阈值的自定义 unsharp mask）。因此四个滑杆的标称值不能当成互相独立的线性物理量。
6. 此步骤只处理照片源/其它照片素材，不处理模板字体、矢量图形和 QR；主照片和额外照片的配方解析不同：额外照片由 `_extra_images` 读取，不走主图的保存预设/手动滑杆配方。

**固定顺序**意味着 `+对比 −饱和` 与 `−饱和 +对比` 不是同一个数值路径；风格预设的值也都是以这次序为前提。滑杆作用在原始/裁切后的连续 RGB，多次预览不会在已量化图上累积；只有把配方保存/再次请求时才再次从源图施加。

### 5.3 六个内置风格配方（不是六个色板）

来源：`GET /api/v1/studio/presets`，六项配方直接内联在 [`routers/studio.py:91-101`](../backend/app/routers/studio.py#L91-L101) 的 `studio_presets()` 返回处。空白“0/默认”表示配方没有显式覆盖时取 0；强度/色板/增强/算法如下：

| id / 中文名 | 亮度 | 对比度 | 饱和度 | 锐度 | 抖动 | 强度 | 色板 | `auto_enhance` | 整体取向（名称与实现组合） |
|---|---:|---:|---:|---:|---|---:|---|---|---|
| `gallery` 画廊标准 | 0 | +4 | 0 | +6 | Stucki | 1.00 | `e6_default` | true | 温和影调 + 默认反射目标，官方初始风格；不是“零处理” |
| `original` 原片直出 | 0 | 0 | 0 | 0 | Stucki | 1.00 | `e6_default` | false | 关闭全部手动/E6 增强，但**仍然是六色抖动输出**，不代表连续 RGB 原图 |
| `film` 清透胶片 | 0 | +10 | −4 | +8 | Atkinson | 1.00 | `e6_paper` | false | 较高对比、略降饱和、高反差/少残差的 Atkinson，配暖纸目标 |
| `vivid` 鲜明展厅 | 0 | +8 | +14 | +10 | Stucki | 1.05 | `e6_vivid` | true | 手动增色 + 较鲜明画廊目标 + 自动彩度，强表现取向 |
| `warm` 暖光纸感 | +5 | +4 | +10 | +6 | Burkes | 1.00 | `e6_paper` | false | 提亮、增暖纸观感与饱和；不靠自动增强 |
| `fast_art` 蓝噪版画 | 0 | +6 | +8 | 0 | `blue_noise` | 0.95 | `e6_default` | true | 蓝噪两色混色 + 略压强度，版画/快速取向 |

预设是**起始配方**：选中后仍可改任一滑杆、算法、强度、色板和开关；前端可据实际选择失配而取消预设高亮。它们不改模板、不改文案，也不在服务器另存“预设 ID 算法路径”。真正计算始终只走同一 `e6` 分支。

默认值分来源看：

- `DeviceConfig`/全局 `display` 默认四滑杆 0、Stucki、强度 1、`e6_default`、`auto_enhance=false`。
- **当前真正可达的照片编辑器** `PhotoEditorModal` 初始/重置是四滑杆 0、Stucki、强度 1、`e6_default`、`auto_enhance=false`。它加载已保存的照片预设时会按配方恢复。
- `StudioPage.tsx` 是未被路由引用的旧页面，其中写有 `gallery` 的初始值（contrast 4/sharpness 6/auto true），不能当作当前手机/桌面入口的实际初始状态。旧 UI 试验风格的标签不可直接当后端枚举契约；新 `PhotoEditorModal` 以 `/studio/presets`、`/palettes` 返回为准。

### 5.4 E6 自动增强与手动增强叠加时谁先谁后

顺序是：**手动 Pillow（源图 sRGB）→ E6 自动（若开）→ 墨白范围映射 → 最近色/抖动**。两者同时开会叠加：例如 `gallery` 先 +4 对比/+6 锐度，再在 OKLab 中做 1.08 斜率明度曲线和 ×1.04..1.18 彩度权重；`vivid` 还叠加 +14 饱和度、+10 锐度、1.05 强度。相反 `original` 把自动和手动都关掉，但并不会跳过黑/白映射、感知量化或抖动。自动增强对每个照片层都生效，包括 `blur` 背景层；它**不**作用于模板图形层。

### 5.5 照片级保存预设：一套独立的持久化基线

- 数据表 `photo_presets`（与 `Frame`、历史、设备默认分开）；每张媒体资产保存 `name/note/recipe/version/updated_at` 等，作用于之后对该照片的渲染。
- `GET /api/v1/media/{asset_id}/photo-preset`：有签名用户可读取其有权查看的资产预设（公共相册共享图可读，不授予写权限）；`PUT` 仅图片所有者或 super_admin，支持 `expected_version` 检查，版本不符 409，写操作审计，单值长度受限。
- `normalize_recipe` 只认受控配方、约束裁切/旋转/布尔/数值/强度/枚举，丢弃不了未知键，而是严格拒绝未知字段（422）。预设不存模板/文案/天气/任意模板参数，防止“配方文本”绕过校验影响排版。
- **当前前端范围**：`PhotoEditorModal` 有读取/恢复“本张预设”的路径；没有查到完整的保存/另存预设 UI 入口。API 的 PUT 已实现并有后端测试，因此准确说法是“**数据/API 已实现，当前 Web 读取恢复；完整编辑保存主要留给 API 客户端/后续界面**”，而不是“界面上已经能管理任意命名预设”。这与 5.3 内置的全局风格预设不是同一功能。

### 5.6 模板级色彩：不是照片调色

`_params_schema` 的 `accent_color` 枚举为 `red/blue/yellow/green/ink`，`font_style` 为 `serif/kai/sans/mono`；支持对齐的模板有 `caption_align`，支持适配的模板有 `fit_mode/matte_color`，部分刊物/杂志支持 `theme_mode=light|dark`；另有 `show_caption`、`show_qr` 等。具体可用键由各模板 schema 决定。点缀色在 `CrispCanvas` 里直接写硬件码，不经过照片色板 profile 的 RGB 调制；不是“选中了红墨以外的另一瓶红墨”。主题只改变该模板指定的纸底/版面配色，并不全站切深色滤镜。预览中的字体、图标、固定 QR 都靠清晰硬件码保持边缘，**从源头避免彩色抖动噪点污染文字**，而不是后处理锐化/去色边。

## 6. 模板、版式与构图增强

### 6.1 十四套模板：统一数据驱动 + 专属绘制函数

模板目录在 [`templates.py:TEMPLATE_DEFS`](../backend/app/services/templates.py#L1959-L2171)，每项是 `TemplateDef + 绘制函数`。模板不是任意用户 HTML/CSS 或上传的图片模板：它是服务端代码定义、受控可编辑文字槽位与参数 schema。默认模板 `pure_canvas_v1`；`note_card_v1` 是唯一标了 `supports_no_photo=True` 的模板，可无图纯文字上屏；`grid_4_v1` 显式标了 `supports_gallery=True`，渲染请求最多带 3 张额外图（主图+额外最多 4 张），按张数自动组织双联/三图/四格。其余自定义内容仍受 schema 与长度限制。

| id | 中文名 | 英文副名 / 类别 | 代码中的设计目标（摘要） |
|---|---|---|---|
| `pure_canvas_v1` | 无模板 | No Template / gallery | 原图满屏，可选角落签名 |
| `museum_v1` | 展厅版画 | Gallery Print / gallery | 宽暖白卡纸、1px 细框、美术馆展签和编号 |
| `magazine_v1` | 独立刊物 | Kinfolk Editorial / editorial | 62/38 杂志跨页留白，浅纸白/暗夜双主题 |
| `minimal_v1` | 中式诗笺 | Ink Scroll / gallery | 宣纸感留白、竖排汉字题字、朱红方印 |
| `full_bleed_v1` | 电影宽银幕 | Cinemascope / cinema | 2.39:1 黑遮幅、居中双语字幕 |
| `polaroid_v1` | 暗房印样 | Film Contact / editorial | 胶片齿孔、明黄边码、EXIF 曝光参数 |
| `postcard_v1` | 书店明信片 | Atelier Postcard / handmade | 信纸纹理、横向手写线、圆形矢量邮戳 |
| `grid_4_v1` | 画册拼贴 | Editorial Collage / collage | 根据照片数自动拼双联/三图/四格，底栏注脚 |
| `calendar_v1` | 瑞士月历 | Swiss Calendar / utility | 瑞士网格、月历、大号衬线月份、今日朱红圆点 |
| `info_panel_v1` | 晨间日报 | Swiss Broadsheet / utility | 报纸头版：日期农历、天气、板载温湿度、纪念日和语录/RSS |
| `anniversary_v1` | 包豪斯纪念日 | Bauhaus Milestone / story | 几何丝网印刷风、倒计时大数字、合影 |
| `weather_dress_v1` | 气象画报 | Weather Atelier / utility | 纸白底雾蓝气象图标、室内外温差、穿衣建议 |
| `voice_badge_v1` | 留声画框 | Vinyl & Voice / story | 黑胶封套、声波条、语音文字、可选扫码听声 QR |
| `note_card_v1` | 今日便签 | Typographic Note / text | 无需照片；家人留言、书摘、资讯、提醒 |

**通用可编辑要素**：基础 schema 包含 `show_caption`、`accent_color`、`font_style`、`show_qr`；带对齐的模板再加 `caption_align`（默认 museum 类）；可适配照片的模板有 `fit_mode`、`matte_color`；部分模板有 `theme_mode`。具体哪些展示取决于模板的 `params` 和 `supports_fit`，不是每张板都接受全部字段。字体风格枚举是宋体/楷体/黑体/等宽 `serif/kai/sans/mono`；字体是服务端把文字栅格化为码矩阵，不是下载字体到设备。每个模板有长度有界的 `slots`（标题、正文、落款、编号、气象等），很多槽位给出 `default_source` 从资产标题/故事/位置、日期/农历/序号等上下文自动填充，用户可覆盖。模板内置的固定 “JOURNAL/ISSUE” 只是示例占位语，无版权素材根据。

**动态内容不是调色**：`build_context`、`weather.py`、`environment.py`、`schedule.py` 等提供天气、气温、季节、纪念日、农历、语音/音波与 RSS/语录等信息。天气默认无 Key 的联网 Open-Meteo 数据（室内读数与室外天气分开标注）；设备实测 SHTC3 温湿度优先/按可得性使用。模板把这些上下文画成清晰的六色图形。

### 6.2 四种照片适配与三种衬边

入口 `place_photo`（[`templates.py:303-388`](../backend/app/services/templates.py#L303-L388)）；照片已经是地板色/带用户影调但未量化的连续 RGB。

| `fit_mode` | 几何处理 | 颜色/清晰层关系 | 何时更有用（设计取向） |
|---|---|---|---|
| `cover` 铺满 | 居中 `ImageOps.fit` 到照片框，LANCZOS，可裁掉宽/高一侧 | 照片区域（含圆角掩码）全交给抖动层；背景码不进照片像素 | 构图可裁、要满版视觉 |
| `contain` 完整保留 | 先以选定衬边色画满整个照片框（清晰 `CrispCanvas` 矩形），再把等比 `thumbnail` 后居中的清晰前景“挖出”为照片层 | 衬边是清晰硬件码，不抖动；前景才抖 | 不想丢任何内容、需要画框/留白 |
| `smart` 智能适配 | 算居中 cover 的裁切面积损失比例；比例接近就 cover，否则 contain 并自动衬边 | 复用地经过 cover/contain 的路径，不是另一个神经网络 | 在“保留画面”和“减少空边”间自动取舍 |
| `blur` 柔焦延展 | 全覆盖裁切作背景 → 高斯模糊 → 降低饱和度/亮度；中间再放不裁切的清晰缩略前景 | 背景和前景是两个独立抖动照片层 | 完整保留主体同时保留电影感画幅；比纯色衬边多一层图像信息 |

**`smart` 判据**：令 `sx=框宽/源宽`、`sy=框高/源高`，居中 cover 的“丢边比例” `= 1 - min(sx,sy)/max(sx,sy)`；`SMART_FIT_MAX_CROP=0.12`。不超过 12% 即 cover，超过则 contain + `auto` 衬边。

**`matte_color`**：`paper` 纸白、`ink` 墨黑、`auto`。自动衬边不是语义分割：`_auto_matte_code` 将图缩到最长边 96 的 BOX 采样，取上/下/左/右各 10% 宽的边带平均亮度 `0.2126R+0.7152G+0.0722B` 和 HSV 式饱和度 `(max-min)/max`；若平均亮度 **≥0.58 且** 平均饱和度 **≤0.45** 选**墨黑**，其余选纸白；失败回退纸白。即“浅而淡”的边用黑衬底，其余通常用白衬。老输入 `fill/crop→cover`、`contain_paper/ink/auto`、`white/cream/black` 等别名和非法值在 schema/兼容层被规范化或回退，默认不变。`blur` 的固定强度也不由用户自由输入。

**`blur` 数值**：背景 `ImageOps.fit` 后 `GaussianBlur(radius=max(1, min(bw,bh)×0.035))`，`Color.enhance(0.86)`、`Brightness.enhance(0.80)`；前景内缩边距 `max(3, round(min(bw,bh)×0.045))`，并受框最小尺寸约束，然后在内部等比 `thumbnail` 居中。因此它不仅“模糊”，还轻微压暗、降饱和背景，让清晰前景成为主体；这两个背景调整是构图增强，和用户四个滑杆叠加前的独立流程。

### 6.3 为什么文字不会有“彩色毛边”：图层不变量

- `CrispCanvas` 先画六色码底图、照片框/底衬、文字、线、图形、QR 孔位等，维护一个“清晰层掩码”。`PhotoPlacement` 是待抖动的连续 RGB 区域；`compose_to_codes` 先量化它们，再把清晰掩码覆盖回最终码矩阵。模板图形不是带透明通道的 RGB 叠加到已抖动照片上，所以不会产生“半透明字边缘被误差扩散当色块”的头疼问题。
- `contain` 的衬边/`smart` 的自动衬边是清晰码；照片的前景是 masked 的独立区域。只有照片区域（含 blur 的前景/背景）经过抖动和增强。金线、细框、红点、条码式装饰、QR 的模块都直接落为确定的墨水码，预览由码重建，视觉上更干净。
- `compose_to_rgb` 用在 `original_png` 对照：保留照片未抖动 RGB、清晰层用所选色板模拟色，再合出整版。因此“原片直出/对照图”是 **未抖动的同版式连续色合成预览**，不是必然等于未经任何影调的原上传文件；如果用户开过滑杆/裁切，它也会反映。最终 `preview_png` 则一定从已量化 upright 码矩阵和色板生成。
- 对一张多照片模板（最多主图+3 额外图），每个 `PhotoPlacement` 独立调用量化，各自从顶左起误差/噪点掩码；一张图的误差不会漂到另一张。背景/ring 的清晰码也隔离误差。这既是清晰度设计，也是照片并排时边界干净的原因。

---

## 7. 全平台与源码地图

### 7.1 服务端：模块化单体 FastAPI

**技术栈（实际依赖）**：Python 服务、FastAPI + Pydantic v2/Uvicorn、SQLAlchemy 2 + psycopg + PostgreSQL、Redis + Celery、Pillow 11/NumPy 2 色彩与媒体、cryptography、argon2-cffi、httpx。音频链路用 `ffmpeg` 转 Ogg/Opus；COS SDK 为可选对象存储适配器；`lunardate` 提供农历。`backend/requirements.txt` 的版本是带上下界的范围，不在本文冒充某台机器的 `pip freeze`。

**主要目录**

| 文件 / 目录 | 内容 | 关键职责 |
|---|---|---|
| [`backend/app/main.py`](../backend/app/main.py) | 应用工厂/组装 | 路由挂载、中间件、安全响应头/限制、健康检查、静态产物/工业接口入口 |
| [`models.py`](../backend/app/models.py) | 52 张表 | ORM 数据模型、ID/时间/JSON 配置等；下表按领域汇总 |
| [`config.py`](../backend/app/config.py) | 设置默认值 | 数据目录、缓存预算（图像 128 MiB、结果 24 MiB/最多 32 项）、连接、安全参数等；敏感运行值来自环境/私有配置，不入库 |
| [`tasks.py`](../backend/app/tasks.py)、`celery_app.py` | 异步任务 | Celery worker：`run_generation_job`（可选 AI 生成）和 `cleanup_expired`；beat 每 600 秒清理过期/垃圾；不以 Celery 承担同步渲染 |
| `services/` | 20 个领域服务 | 颜色/模板/渲染、缓存、设备同步、存储配额、媒体、设置、AI、环境/天气、MCP 等；详见下表 |
| `routers/` | 14 个模块、约 172 个路由声明 | `/api/v1` 管理/用户 API、`/device/v1` 设备协议、HTTP `/mcp`；不是把所有业务堆在控制器，设备和模板逻辑主要在服务层 |
| `ws_hub.py` | 实时连接表 | `/device/v1/ws` 的设备实时在线/消息分发；与 HTTP 轮询“最近同步”分开看 |
| [`errors.py`](../backend/app/errors.py) 等 | 统一错误 | APIError/错误码/响应结构约定；例如非法模板、算法、裁切和预设都返回稳定 422 码 |
| `security.py`、`deps.py`、`audit.py`、`ratelimit.py` | 安全/访问基础 | 密码与会话安全原语、FastAPI 依赖与角色/设备权限检查、审计写入、限流；生产存储驱动在 `services/storage.py`，进程/反代在 `deploy/` |

**路由模块清单**（数量来自 `@router.<method>` 声明统计，用于了解面积，不等于线上功能验收数）

| 模块 | 路由数 | 覆盖的领域（按代码） |
|---|---:|---|
| `auth.py` | 9 | 初始化设置状态/首位管理员 setup、登录、注册/邀请、登出、当前用户 `me`、CSRF、改密等 |
| `media.py` | 17 | 图片/音频上传、列表/详情、编辑元数据、删除/恢复/彻底清除、缩略图、语音等媒体操作 |
| `albums.py` | 7 | 相册 CRUD、增删相册条目；个人相册与站级只读/公共相册由另一服务区分 |
| `photo_presets.py` | 2 | 单张图片保存配方的 GET/PUT、归属与版本检查 |
| `studio.py` | 15 | 模板/色板/内置风格列表、渲染、AI 文案写回、帧列表/详情/预览 PNG/删除/下载 `frame.bin` 等 |
| `devices.py` | 47 | 设备认领/接受、列表详情改别名/解绑；配置 GET/PUT/PATCH、修订、预览；状态/遥测、分享、空投/消息/推送/分组/接管/队列等用户侧设备操作 |
| `device_protocol.py` | 6 | `/device/v1/{enroll,enroll/status,sync,ack,telemetry,render-jobs/{id}}`；配网后注册/同步确认/遥测/动态渲染任务取回 |
| `playback_queues.py` | 6 | 可复用的播放队列模板 CRUD 与应用到设备配置 |
| `files.py` | 1 | 带权令牌文件下载（不公开猜测对象键） |
| `public.py` | 3 | 公共相册访客上传页信息/上传、公共设备页信息等匿名能力 |
| `integrations.py` | 15 | API Token、Webhook 端点/投递记录、外部内容源及集成配置等 |
| `ai.py` | 7 | AI 状态、对话、生成、任务列表/详情/取消、TTS |
| `admin.py` | 35 | 使用量/系统健康、用户/邀请/审计、存储/提供商、固件 release/rollout/控制与设备列表、管理员配置等 |
| `mcp.py` | 2 | `/mcp` GET/POST 受控工具入口（HTTP MCP） |

前缀：`/api/v1/auth`、`/api/v1/admin`、`/api/v1/ai`、`/api/v1/albums`、`/api/v1/media`、`/api/v1/studio`、`/api/v1/albums`、`/api/v1/playback-templates`、`/api/v1/public` 等；`photo_presets/files/integrations/devices` 等共享 `/api/v1` 父前缀；设备协议是 `/device/v1`；MCP 根路径 `/mcp`。WebSocket 路径 `/device/v1/ws` 由实时层/部署代理配置处理。MCP 工具白名单与网络助手共享 `services/mcp_tools.py`，不是任意数据库/Shell 桥。

**核心服务（`backend/app/services/`）**

| 服务 | 角色 / 关键点 |
|---|---|
| [`e6.py`](../backend/app/services/e6.py) | E6R1 编解码、3 个色板、5 抖动、预扰动、autoEnhance、码矩阵旋转、模拟预览/直方图、区域量化 LRU |
| [`render.py`](../backend/app/services/render.py) | `apply_edits`；模板合成到 RGB/码；请求优先级、资产和上下文、渲染输出、增强后的独立预览/对照、缓存接入 |
| [`templates.py`](../backend/app/services/templates.py) | 14 模板、schema、字体排版、CrispCanvas/PhotoPlacement、fit/matte、QR、动态图形；`crisp_codes/mask` 隔离 |
| [`render_cache.py`](../backend/app/services/render_cache.py) | 线程安全有界 LRU（按字节与条数）、单飞加载、解码/编辑/整次渲染三层；结果与缓存隔离见 §8.3 |
| [`photo_presets.py`](../backend/app/services/photo_presets.py) | 照片保存配方的严格 schema、规范化、读取、公开序列化 |
| [`settings.py`](../backend/app/services/settings.py) | 默认系统设置、设备配置 schema 合并与校验、版本修订；显示默认集中在这里 |
| [`device_sync.py`](../backend/app/services/device_sync.py) | 设备同步权威：telemetry/ack、播放选择、显示计划、音频、OTA 供给等；是设备行为状态机的主服务 |
| [`playback_queues.py`](../backend/app/services/playback_queues.py) | 保存的相册/照片选择模板，应用时快照到 `DeviceConfig.settings.playback` |
| [`schedule.py`](../backend/app/services/schedule.py) | 纯函数风格的下一次唤醒：刷新计划、轮询、提醒、DND、最小间隔、设备本地时间/时区 |
| [`media.py`](../backend/app/services/media.py) | 上传入库：EXIF 旋转、可选压缩、缩略图、FFmpeg Ogg/Opus 转码、类型校验等 |
| [`gallery_images.py`](../backend/app/services/gallery_images.py) | 相册照片墙的等比紧凑缩略图/代理，避免原预览太大 |
| [`storage.py`](../backend/app/services/storage.py) | 本地与腾讯 COS 驱动、对象/路径、签名访问、存储计费与 quota 记账衔接 |
| [`quota.py`](../backend/app/services/quota.py) | 每上传者配额、行锁预留/精确台账/回收站与彻底清除差异；默认配额策略由配置/ADR约束 |
| [`ota.py`](../backend/app/services/ota.py) | 自建 PhotoPainter ES256 OTA：规范清单、签名、验证、语义版本等 |
| [`public_albums.py`](../backend/app/services/public_albums.py) | 管理员策展的公共系统相册只读可见性；共享图可被渲染但所有权/写回仍受限 |
| [`intelligence.py`](../backend/app/services/intelligence.py) | OpenAI 兼容的 LLM/VLM/图像/TTS 适配器，密钥加密存 `integration_configs` 不回显；未配置时抛明确 `_NOT_CONFIGURED` |
| [`mcp_tools.py`](../backend/app/services/mcp_tools.py) | Web 助手与 MCP 共用的只读/非破坏白名单工具、绑定设备、限流和权限检查 |
| [`environment.py`](../backend/app/services/environment.py) | 真实设备读数优先，联网天气仅作缺测回退；必须区分板载与联网来源，不能编造读数 |
| [`weather.py`](../backend/app/services/weather.py) | 无 Key Open-Meteo 室外天气，有界进程缓存与诚实失败；不是面板温度 |
| [`netguard.py`](../backend/app/services/netguard.py) | SSRF 防护：用户来源 URL 限制公网单播、解析每一跳、拒绝 localhost/私网/链路本地/保留地址和凭据 URL，仅允许 HTTP(S) |

**数据模型（52 张表的领域视图，避免遗漏）**

- **身份/访问（4）**：`users`、`user_sessions`、`invite_codes`、`api_tokens`。
- **存储/计费（5）**：`storage_backends`、`storage_objects`、`user_storage_usage`、`storage_reservations`、`storage_ledger`。
- **媒体与版式（6）**：`media_assets`、`photo_presets`、`frames`、`albums`、`album_items`、`public_materials`。
- **设备与自动化投递（18）**：`device_groups`、`devices`、`device_enrollments`、`device_collaborators`、`device_invitations`、`device_configs`、`device_config_revisions`、`device_states`、`device_telemetry`、`device_telemetry_hourly`、`device_commands`、`device_sync_logs`、`device_sync_cache`、`takeover_events`、`device_alerts`、`idempotency_records`、`device_albums`、`device_share_links`。
- **播放/音频/日程（7）**：`playback_queue_templates`、`display_plans`、`voice_clips`、`audio_deliveries`、`device_play_history`、`scheduled_announcements`、`special_dates`。
- **内容集成/配置（6）**：`content_sources`、`content_items`、`webhook_endpoints`、`webhook_deliveries`、`integration_configs`、`system_settings`。
- **AI/MCP（2）**：`ai_generation_jobs`、`mcp_tool_calls`。
- **固件/审计（4）**：`firmware_releases`、`firmware_rollouts`、`firmware_rollout_devices`、`audit_logs`。

这些状态既支撑模板动态上下文，也支撑多用户设备共享/权限、证明式幂等、版本历史、配额保留和发布审计；不是所有表都属于色彩管线。渲染层的实时数据在 PostgreSQL，帧二进制在对象存储；列表缓存只是读取加速。

### 7.2 设备协议与同步：云端权威，设备确认

设备协议文档见 [`docs/architecture/02-device-protocol-v1.md`](architecture/02-device-protocol-v1.md)，路由实现在 [`backend/app/routers/device_protocol.py`](../backend/app/routers/device_protocol.py)，同步状态机在 `services/device_sync.py`。

| 端点（前缀 `/device/v1`） | 用途 |
|---|---|
| `POST /enroll`、`/enroll/status` | 设备建立/查询注册关系；与配网、设备令牌和归属认领配合 |
| `POST /sync` | 拉取/上报同步周期结果：配置版本、播放/显示计划、命令、音频/OTA 供给等（由同步引擎决定） |
| `POST /ack` | 确认已收到/执行的命令或计划，推进幂等投递状态 |
| `POST /telemetry`、及用户侧遥测接口 | 上报设备状态/电池/温湿度/播放信息等，图表有原始/小时聚合/近期窗口查询 |
| `GET /render-jobs/{job_id}` | 取回服务端生成的动态渲染任务/帧（与静态 Frame 复用 E6 权威） |
| WS `/device/v1/ws` | 可选的实时连接/推送层，用于在线在线状态与消息；Android/Web 管理端不直接等同设备链路 |

**在线语义**：数据库 `device_states.last_seen`/同步日志回答“最近是否同步”，实时 WS Hub 回答“现在有没有活连接”，两者不是一回事。当前 Cloud 应用源码声明 `wss_hint=false`，且 `cloud_app.cpp` 未接入仓内 `cloud_ws.cpp`；它走 HTTP 同步/轮询。设备端原生小智语音使用的是另一条上游 WSS 通道，既不是 PhotoPainter 相框 `/device/v1/ws`，也不代表平台门铃/实时推送已经可用。实时 UI 状态必须避免把“最近同步”误画成“Wi‑Fi 在线实时”。

**配置版本**：`devices.py` 有 `GET/PUT/PATCH /api/v1/devices/{id}/config`、修订历史查询、配置预览等；`device_config_revisions` 留存历史，配置校验在 `settings.validate_settings`，最终版本与设备同步计划一致。设备配置字段与照片每次渲染参数不是同一个存储对象：设备默认是为了新建/未显式指定时的基线，渲染保存的 `Frame` 才是那一次的固定配方/像素。

**删除/同步安全**：幂等记录、命令/投递状态、UI 进度反馈、可验证的 Acknowledge 是防止重复刷新/重复播放的基础。渲染缓存命中不会跳过“已经确认/已经播放”的状态记录；算法与协议状态是两层。

### 7.3 Web：一个响应式 SPA + 一个集成图库工作台

- **实际栈**：React 19、TypeScript 5、Vite 7、Tailwind CSS 4、React Router DOM 7、Lucide 图标与 Fontsource 字体；自研 `components/ui.tsx` 与 `lib/api.ts` 包装表单/请求。没有 TanStack Router/Query、Radix 等设计稿可能提过但 `package.json` 没有的依赖；没有 PWA manifest/service worker，所以应叫响应式 Web，不宣称可安装离线 PWA。
- **入口**：`web/src/main.tsx` → `App.tsx` → `context`（认证、提示等）→ 页面。生产构建 `npm run build`/Vite 产物由后端静态托管（部署见 §8.1）。请求、状态刷新、游戏化反馈在前端；最终像素不在前端算。
- **平台边界**：仓库没有独立 iOS/iPadOS、macOS、Windows 原生客户端，也没有含离线安装能力的 PWA；桌面/手机浏览器与本文件 §7.4 的 Android WebView 壳共用这一个响应式 SPA，设备端是 §7.5 的 ESP32-S3 固件。

**当前路由（`web/src/App.tsx`）**

| URL | 页面/行为 |
|---|---|
| `/login`、`/setup`、`/register` | 登录、首次设置、邀请/注册；独立外壳 |
| `/f/:token` | `GuestUploadPage` 公共相册访客上传页（匿名/令牌能力受控） |
| `/d/:token` | `PublicDevicePage` 公共设备/投放页；后端公共 API 在 `/api/v1/public/...` |
| `/` | `HomePage` 已登录首页/聚合入口 |
| `/gallery` | `GalleryPage` 当前核心工作台：图库、回收站、我的相册、公共相册，以及照片编辑/创建 query 状态；不是旧“只看图片”页面 |
| `/albums` | 兼容跳转到 `/gallery?view=albums` 或 `?view=public`；`/albums/:id` 仍保留 `AlbumDetailPage`，照片编辑器也在相册详情复用 |
| `/queues` | 兼容跳转到 `/devices`（不存在独立完整队列页路由） |
| `/studio` | 兼容跳转：`?asset=<id>` → `/gallery?edit=<id>`；否则 `/gallery?create=note` 创建便签。**不再是独立 Studio 页面** |
| `/devices`、`/devices/:id` | 设备列表、单设备详情（配置/投放/播放/遥测/分享/消息等） |
| `/pair` | 配对/认领流程页面 |
| `/account`、`/ai`、`/admin` | 账户/API 与个人设置、AI 助手/生成/语音、管理员后台 |
| `*` | NotFound |

**与色彩/版式直接相关的实际组件**

| 文件 | 职责 |
|---|---|
| [`components/gallery/PhotoEditorModal.tsx`](../web/src/components/gallery/PhotoEditorModal.tsx) | 真正活跃的编辑器：模板、文字、调色三页；加载模板/预设/照片配方；调用渲染预览、保存成帧/投放/导出；包含裁剪对话框入口。初始卡 `stucki/1/e6_default/auto=false`；有“调色”标签页和“E6 色域增强”开关 |
| `components/E6ComparePreview.tsx` | 并排/滑动展示服务端返回的 E6 模拟预览与 `original_png` 连续色对照、颜色直方图；不是自己实现量化 |
| `components/gallery/CropDialog.tsx`、`lib/crop.ts` | 归一化裁切交互、自由/常用比例，由后端最终按源尺寸施加 |
| `components/studio/TemplateMiniPreview.tsx` | 模板缩略/近似预览；图库编辑器与设备配置弹窗共用 |
| `components/device/DeviceConfigModals.tsx` | 设备默认模板/方向/算法/强度/色板/自动增强/滑杆等配置弹窗；注释要求与照片编辑器标签/提示保持一致 |
| `components/device/DevicePlaybackModal.tsx`、`AlbumPlaybackModal.tsx`、`DeliveryProgress.tsx` | 播放队列/应用、投放进度等设备与相册侧能力 |
| `pages/GalleryPage.tsx`、`AlbumDetailPage.tsx`、`DeviceDetailPage.tsx` | 三个最重的集成界面；设备详情引用 `DeviceDataPanel/DeviceSharePanel/DeviceAirdropModal/DeviceGuideModal` 等子组件 |
| `components/admin/*` | 概览、用户、内容、审计、固件 OTA、集成、设置等后台分区 |

**未接入静态导入链的 3 个文件（不是当前入口）**：`pages/StudioPage.tsx`、`pages/PlaybackQueuesPage.tsx`、`components/device/DeviceConfigPanel.tsx`。它们仍在仓库中（旧的大 `StudioPage` 有 2,122 行），但 `App.tsx` 只做 `/studio` 重定向，`DeviceDetailPage` 使用 `DeviceConfigModals`，没有从 `main.tsx` 的静态 import 图到达。`AlbumsPage.tsx` 虽无独立路由，其 `AlbumCard/CreateAlbumModal` 被 `GalleryPage` 导入，因此仍活跃。源码审计时不要把旧大页面当维护主战场，也不要因为看到 `gallery` 初值就误判当前 UI 默认。

**当前产品域（按实际页面/路由/接口）**：统一图库/相册与回收站、图片编辑与模板渲染、设备投放/播放与状态、账户/安全与存储、AI 助手/生成与字幕语音、管理后台（用户/内容/固件/集成）以及公共相册/设备分享。移动端与桌面共用组件和 API，仅布局不同；有单元/集成测试代码与 `web/scripts/ui-journey-album.mjs`、`ui-qa.mjs` 两套浏览器验收脚本，但本文没有启动浏览器重跑。

### 7.4 Android：官方 WebView 外壳，不是第二套原生渲染器

- 当前版本以 [`android/version.json`](../android/version.json) 为权威：**1.1.2 / versionCode 3**；包名 `com.photopainter.console`，应用名 PhotoPainter。最低 Android 8（API 26），目标 SDK 34；不引入 Gradle/AndroidX 等重型依赖，按仓库 `android/build.py` 使用 aapt2、javac、d8、zipalign、apksigner 构建/签名。自有 Java 主要三个类：`MainActivity`、`UpdateManager`、`UpdateApkProvider`，Web 内容来自同一远端 HTTPS 控制台，不在 APK 内另编 React 页面。
- `MainActivity` 提供 WebView、后退、文件选择（配合站点上传/照片、音频、固件等）、下载、错误页、初始导航处理：同源导航留 WebView，外链交给系统浏览器/不任意开新窗；声明只需要的 INTERNET/ACCESS_NETWORK_STATE/REQUEST_INSTALL_PACKAGES，不声明相机/录音权限并拒绝网页的相机/麦克风请求（照片/语音是选文件/站点功能范围）。TLS 错误是取消/显示错误，不绕过证书校验；未宣称证书 pinning。
- 下载：网页文件用 Android 下载能力（Android 10+ MediaStore.Downloads；8–9 下 app 专属外部 Downloads 等路径；不要求旧存储权限），壳 APK 更新由 `UpdateManager` 根据网页指纹/版本清单提示刷新。网页指纹变化先提示整页刷新，避免静默丢表单；原生壳更新用同源 `latest.json` 清单（version/SHA/signature）与不可导出 `UpdateApkProvider`，安装仍由系统用户确认。发布 keystore、`local.properties` 不入库；构建产物目录 gitignore；服务器 `/download/android/` 独立分发，跟 Web 发布产物不混用。
- **边界**：这是同一 Web 能力在 Android 的入口壳，不是离线 App、不是 Android 原生相册/相机客户端；因此色彩算法仍然全部在服务器。升级/签名/下载行为由代码和 README 说明，本档案未在真机/模拟器重新安装验证。

### 7.5 ESP32-S3 Cloud 固件：E6R1 消费者、显示/音频/语音/OTA 集成

**定位**：在 Waveshare PhotoPainter 的 ESP-IDF/小智（XiaoZhi）固件基础上，新增 NVS 模式 5 的 Cloud 模式并接入本项目后端。仓库保留大量上游板级/组件代码，本项目定制主要在：

| 路径 | 源码事实 |
|---|---|
| `firmware/components/cloud_core/`（约 845 行，4 个文件） | `e6r1.c/.h`：辅助解析/校验 E6R1 帧与码数据；`cloud_util.c` 等：hex/base64url、URL/配置/内存/字符串等安全工具与小 cJSON 封装 |
| `firmware/components/cloud_mode/cloud_app.cpp` | Cloud 总协调器（约 1,872 行）：同步、任务、显示/音频/OTA/命令/UI 状态机；初始化后走平台 HTTP 流程，不启动原生 AI 对话主循环 |
| `cloud_config.*`、`cloud_wifi.*`、`cloud_http.*` | 设备型号/硬件版本/协议版本、配置持久化与校验；扫描/SNTP、TLS HTTP 等 |
| `cloud_display.*` | 下载/接收已烘焙帧与显示缓冲、E6R1 校验/送屏调度，**不重新量化服务器帧** |
| `cloud_audio.*`、`cloud_sound.*`、`sound_synth.cpp`、`cloud_ui*`/`ui_draw.*`/`ui_font*` | 音频片段获取/播放/队列、系统音效短 DSP 合成、配网/同步/错误等状态 UI 绘制与生成字形子集；音效是提示音，不是照片算法 |
| `cloud_crypto.*`、`cloud_ota.cpp` | 签名校验、清单、A/B OTA 选择与回滚支持；身份/哈希等安全相关实现 |
| `cloud_environment.cpp` | SHTC3 I2C 温湿度读取：有限值/范围检查（如温度 −30..85°C、湿度 0..100%），异常不当有效值上报；供模板室内温湿度用 |
| [`cloud_voice.h`](../firmware/components/cloud_mode/include/cloud_voice.h)、`main/cloud_voice.cpp` | 可选的固件本机小智语音：开关/状态（OFF/STARTING/UNAVAILABLE/IDLE/CONNECTING/LISTENING/SPEAKING）、`cloud_voice_start/tick/should_stay_awake/audio_acquire/release/toggle/set_volume/get_status`；复用上游 `AudioService/AfeAudioEngine/WebsocketProtocol`、ESP-SR WakeNet 唤醒词、Opus 与上游凭据；**不是**本平台 `/device/v1/ws` 相框推送，也不运行本地大模型 |
| `cloud_ws.cpp` 等 | 存在 WebSocket 功能实现，但当前 `cloud_app` 未接主流程，能力声明 `wss_hint=false`；不要把存在文件视为已集成实时门铃/推送 |

**型号/版本**：固件标识 `esp32s3-photopainter-e6`、设备型号 `PhotoPainter`、硬件 rev2、协议 1。`cloud_config.h` 在无 Kconfig 覆盖时回退 `CLOUD_FW_VERSION="2.6.1-cloud.1"`、build `20261223.2`；而当前跟踪的 `cloud_mode/Kconfig` 和 `firmware/sdkconfig` 是 `2.6.1-cloud.2` / `20261224.1` 候选，`sdkconfig.defaults` 尚未同步。构建真实版本必须看生成后的 sdkconfig/编译宏和签名发布记录，不能靠头文件/defaults 判断线上版本。

**Cloud 与上游模式共同存在**：NVS 模式 5 启动 Cloud；其它原生离线轮播/相册/小智等上游模式仍保留，并照常挂载 SD。`cloud_voice` 是当前跟踪 Kconfig/sdkconfig 中启用的可选能力；`sdkconfig` 还包含 ESP-SR 资产、Opus 等构建选项。存在配置和源码不等于已经以 `.2` 编出、USB 刷入并实测。

**历史 `.1` 实机交接（不是当前 `.2` 验证）**

- `docs/evidence/2026-12-23-release-handoff.md` 记录最终收口为 `2.6.1-cloud.1` / build `20261223.2`，最终 USB 仅写 app 分区 `0x20000`（保留 bootloader/NVS），应用镜像约 4,207,168 字节并记录 SHA-256；连续启动观察超过 10 分钟。早期诊断阶段有过额外物理刷新，不能把全部历史刷新都误计成最终构建次数。
- 当时确认的稳定性取舍：**Cloud 模式不挂 SD 卡**，因为此前启动到 Wi‑Fi 初始化后出现 IllegalInstruction，禁 SD 初始化后稳定；根因当时未证明。因此 Cloud 下的离线缓存/预取/轮播等能力在该构建不可用，原生模式仍能挂 SD。`.2` 候选是否有新的 SD 修复/验收，需单独证据，本文不假定已恢复。
- 该交接没有把扬声器/麦克风端到端、OTA 整轮自动回滚、深度休眠、三色板真实光学效果都验证为通过；后续新增的 `cloud_voice`、SHTC3 也没有在本文件编写时做硬件复验。发布相关已有软件测试/构建证据可看 `docs/evidence/` 和固件测试目录，但它们的时间与构建号要逐个对应。

**分区/构建（跟踪的 16 MiB 布局）**

| 区域 | 偏移 / 长度 | 说明 |
|---|---|---|
| bootloader | `0x000000` | 启用签名/回滚策略，校验不跳过 |
| partition table | `0x008000` | `partitions/v2/16m_cloud.csv` 构建输入 |
| nvs | `0x009000..0x00CFFF` | 设备配置/模式/凭据等，可保留升级 |
| ota_data_initial | `0x00D000..0x00EFFF` | OTA 元数据初值 |
| `ota_0` / xiaozhi.bin | `0x020000`，长 `0x5F0000` | 当前应用槽之一；USB 发布写这个 app 地址 |
| `ota_1` | `0x610000`，长 `0x5F0000` | 第二槽，A/B 升级与回退空间 |
| generated_assets | `0xC00000`，最多 `0x400000`（4 MiB） | ESP-SR WakeNet 等生成资产，单独分区 |
| 合计 | 16 MiB = `0x1000000` | 构建产物还含 bootloader/分区表/ota_data_initial，不能只下发 xiaozhi.bin 就宣称通用升级 |

按 `firmware/CLOUD_MODE.md`：ESP-IDF 6.1、ESP32-S3；Cloud 模式签名 OTA 使用本项目自己的 ES256 公钥链与 A/B 回滚，仓库 `deploy/keys/ota_public.pem` 只含公钥/仅 DER，私钥与签名环境只在服务器/私有运维侧，绝不能入库。固件端还会校验清单、哈希、设备/版本兼容和回滚状态；上游自带的第三方 OTA 渠道不作为本平台发布通道。构建与烧录细节应以 [CLOUD_MODE.md](../firmware/CLOUD_MODE.md)、partition CSV 和实际产物 manifest 为准，本档案不提供可误刷的机器专属命令。**旧本地抖动 §4.6 仅在上游原生显示路径，不是此 Cloud 消费者。**

---

## 8. 部署、数据与性能方案

### 8.1 实际跟踪的部署拓扑

[`deploy/nginx/photopainter.conf.template`](../deploy/nginx/photopainter.conf.template) 和 `deploy/systemd/` 给出不依赖具体主机凭据的模板：

| 单元/角色 | 启动方式与关键约束 |
|---|---|
| Nginx | `listen 11400 ssl` 公网 TLS 入口，`/` 反代到 `127.0.0.1:8140`；`/device/v1/ws` 有专门代理配置，`/api/v1/ai/chat` 单独代理以适配流式响应；`/download/android/` 从服务器 APK 目录静态下载。仓库模板没有额外开 :80/:443 的入口 |
| `photopainter-api.service` | `uvicorn app.main:app --host 127.0.0.1 --port 8140 --workers 1 --proxy-headers --forwarded-allow-ips=127.0.0.1 --no-access-log --timeout-keep-alive 15`；`MemoryMax=700M`，开机重启 |
| `photopainter-worker.service` | Celery worker，`--concurrency=1 --max-tasks-per-child=50 --prefetch-multiplier=1 --without-gossip --without-mingle --without-heartbeat`；`MemoryMax=360M`。适合小内存单机，任务主要是可选 AI 生成，不靠它跑同步预览 |
| `photopainter-beat.service` | Celery beat，持久化 schedule 在数据目录；`MemoryMax=160M`；beat 配置每 600 秒跑清理，另有任务代码中的过期处理 |
| `photopainter-tls-check.service/.timer` | 只读公共证书的有效期/到期摘要脚本 `deploy/scripts/check_tls.py`，不依赖私有密钥入库 |
| PostgreSQL / Redis / 对象存储 | 生产数据库/队列是外置服务（SQL 连接、Redis broker/result backend）；对象存储默认本地适配器亦支持 COS；服务器路径约定 `/srv/photopainter/{releases,venv,data,current,apk}`，均在系统侧 |

- **为什么单 API worker**：服务有进程内字节 LRU、单飞缓存和结果缓存；多 worker 会各持一份，而单机内存预算很紧。当前模板以 1 个 API worker 运行，预热/命中在同进程；不要据此假定可随意开多 worker 还保持相同内存和瞬时命中率。
- **部署状态不写死**：生产发布包标识、TLS 主机/证书、SSH、数据库口令等只在私有部署环境。Git 的 `.service` 文件说明“设计/部署脚本如何跑”，不等价于本文刚检查了生产进程。源码文件和 README/ADR 中不含应公开的私有密钥；`deploy/keys/ota_public.pem` 是公开验证材料，Android keystore 与 OTA 私钥不入库。
- **更新链路**：Web 公共静态资源、后端服务单元与 Android APK 下载目录是不同产物，有各自发布/签名指纹；设备 Cloud 固件另有双槽 OTA/USB 路径，不能把一次 Web 部署说成所有平台已升级。

### 8.2 媒体、配额与保留期方案

- 原始上传、帧 `.bin`、预览/缩略图/音频均为受控对象；通过媒体归属、下载令牌或签名路径读取，不直接暴露服务器路径。对象存储驱动在 `services/storage.py`，元数据/引用/用量在 PostgreSQL，删除走回收站→恢复/彻底清除而非立即失去。
- 配额不是前端计数：`quota.py` 用行锁预留、精确台账和回收/清理流程核算每上传者用量；上传失败/删除/彻底清除分别结算。默认额度、软上限与保留周期的数值会随配置/产品阶段变化，ADR-0004/架构评审给出的目标值（例如用户 2 GiB、存储软 20 GiB/安全余量 2 GiB、回收站 14 天、遥测原始约 30 天/小时聚合约 365 天、审计约 180 天）是实现约束来源；运行时应以 settings/后台配置和部署版本为准，不应把旧日报的一次数值当 SLA。
- 图片墙有专门的紧凑等比代理（`gallery_images.py`），避免大量高分辨率预览拖慢慢网设备；这属于浏览性能优化，不是颜色算法。音频 Ogg/Opus 转码、可选图片压缩是媒体入库选项，不改变 E6 最终渲染的 800×480 帧定义。
- 数据范围：用户照片/模板文字/设备遥测等属隐私业务内容，公开文档只引用代码结构和测试范围，不把真实用户照片、凭据或生产截图放入技术档案。

### 8.3 三层渲染缓存：省的是重复计算，不是降质

[`render_cache.py`](../backend/app/services/render_cache.py) 与 `render.py`/`e6.py` 提供多级缓存，全部是进程内、线程安全、按字节预算的 LRU，默认预算来自 `config.py`：

| 层次 | 缓存什么 | 键/预算/失效 |
|---|---|---|
| 解码/源图像缓存 | 原始 immutable 来源的已打开/转 RGB 图像 | 按存储对象身份、字节大小/SHA 等不可变指纹；与请求用户/时间无关，避免反复解码同一原图 |
| 编辑后的全尺寸照片缓存 | `apply_edits` 等后的连续 RGB 图 | 来源不可变身份 + 规范化的裁切/旋转/翻转/四滑杆等 recipe 摘要；同一参数不重算，不把裁切后的 RGB 当原图 |
| 整次渲染结果缓存 | 最终码/E6R1 帧、预览 PNG、可选原图、直方图/解析元信息 | 完整规范上下文：模板与参数、影调/方向、算法/强度/色板/自动增强、画布、资产内容指纹、额外图、动态天气/日期等上下文等；**默认图像缓存预算 128 MiB、结果缓存 24 MiB/最多 32 条**，按字节 LRU 淘汰 |

- 单飞加载：并发命中同一个未完成解码/编辑键只允许一个实际加载，其余等待共享结果，防止冷缓存突发双算；返回给调用方的可变缓冲是隔离拷贝，不让一个请求污染另一个。
- 错误/失败不被当作成功长期缓存；过大的对象超出内存预算时可不缓存而直接计算。`original_png` 不属于基础结果键：有和没有 `include_original` 的普通预览可复用同一基础渲染，原图对照在需要时惰性补挂/附带，不导致“第一遍带 original、第二遍不带”泄漏字段或重复算。缓存还区分静态上下文与随时间变化的数据（日期/天气、文件指纹等变化会 miss）。
- 另有 `e6.quantize_region` 的 24 项区域级 LRU（键包含像素+参数）和 LUT/蓝噪掩码/wavefront 缓存。命中快路径不会改变字节输出；`test_preview_cache.py` 专门覆盖“缓存结果与不缓存逐字节相同”“任一渲染参数变化确实改变像素而非只变键”“LRU 预算/隔离/并发单飞”。本文未重新实测吞吐/耗时，因此不写毫秒、FPS 或加速倍数。

### 8.4 安全/隐私、外部依赖与 AI 路线

- **访问控制**：会话/登录由认证层管理（密码 Argon2 哈希、CSRF、Cookie/同源策略、管理员/设备协作者/所有者的角色检查）；对象下载令牌、API Token、公共相册只读/访客上传 token、设备认领/邀请均有权限服务。公共相册是“站级只读策展”，共享图可被任何登录用户渲染/投放但不会被授权修改原资产或写文案给非所有者。
- **SSRF/外部内容**：用户所填 Webhook/RSS/远程图 URL 通过 `netguard` 解析每一跳，拒绝私网/环回/链路本地/保留地址和非 HTTP(S)/含凭据 URL，避免服务端向内网抓取；外部内容源、Webhook 投递、下载大小/类型/计费受控。
- **可选 AI**：`intelligence.py` 是可选 OpenAI 兼容适配器，覆盖 LLM 对话、VLM 文案、图像生成、TTS；密钥加密保存、不回显/日志。未配置时的行为由调用点显式返回 `*_NOT_CONFIGURED`/不可用状态（“诚实降级”），不伪造 AI 回复。核心 E6 渲染、模板、日历与天气回退无需 Key。
- **小智/设备语音的边界**：Cloud 固件中可选本机小智语音是上游服务协议（需要外部 ASR/LLM/TTS 服务配置），本平台 AI 助手/图像生成是另一套 `/api/v1/ai`；两者不要当同一功能，更不能说“本地跑大模型”。平台 `/api/v1/ai` 与 `/mcp` 只提供 `mcp_tools.py` 的非破坏白名单工具，绑定到当前用户可控制的设备并限流/校验，不是通用代理执行。
- **固件安全**：自建 OTA 清单 canonical 化、ES256 签名/哈希/版本兼容/回滚状态；设备 enroll 令牌/密钥不写公开文档。Cloud 禁止第三方 OTA 注入的边界见 §7.5 与项目 README；相关真实硬件回滚测试仍未由本文验证。仓库根目录**当前无项目级 LICENSE**，固件第三方代码保留各自许可证/Noto 等归因；不能把整个仓库当统一开源许可。

### 8.5 架构决策记录（ADR）索引

| ADR / 文档 | 决策主题 | 与当前实现的对应/注意 |
|---|---|---|
| [0001 技术栈与内存约束](adr/0001-stack-and-memory.md) | 单机 FastAPI/SQLAlchemy、有限 API worker、Celery 小并发、时区 UTC/SQL | `deploy/systemd` 的内存/并发、`celery_app.py` 单元明确；缓存受此预算影响 |
| [0002 公网入口、TLS 与时间](adr/0002-network-entry-and-time.md) | 只通过独立 HTTPS 端口反代，不占 80/443；SNTP 校时、局域网配网 bootstrap | Nginx 模板、cloud wifi/SNTP/HTTP 等实现方向；时间错误会使 TLS token/日历异常 |
| [0003 固件分区、备份与回滚](adr/0003-firmware-partition-ota-rollback.md) | 16 MiB 双 OTA 槽 + 4 MiB 语音资产；签名清单、私有签名、USB 保底 | partition CSV、cloud_ota、`ota.py`、§7.5 分区表；A/B 验证是上机闸门 |
| [0004 存储、配额与保留期](adr/0004-storage-quota-retention.md) | 本地/COS 适配、预留+台账、回收站/遥测/审计保留 | `storage/quota`、模型与清理任务；目标值以运行配置为准（§8.2） |
| [0005 AI 路线与提供商适配器](adr/0005-ai-route-and-provider-adapters.md) | 不绑定单一模型，OpenAI 兼容适配器；设备侧小智服务链与云端助手分清 | `intelligence.py`、`ai.py`、固件 `cloud_voice`；本文只确认源码路径，未做付费端到端 |
| [0006 无 Key 回退与如实状态](adr/0006-no-key-fallback-honest-states.md) | 可选服务未配置就明确不可用；核心本地能力照常 | 状态接口/错误、模板/天气/日历回退；不把 UI 预设蒙层当已生成内容 |
| [0007 设计系统与无头运维](adr/0007-design-system-and-headless-ops.md) | 统一视觉 token/响应式/移动操作，服务器只保留无头可复现运维 | Web `ui.tsx`/Tailwind/主题、部署/脚本；实施细节以实际文件为准，旧架构稿不保证每个 UI 库都落地 |

[架构评审 v1.1](architecture/01-review.md) 本身写明是目标架构/审批记录而不是运行结果；它可以解释“为什么这样选”，不能替代本档案的源码和发布证据。

---

## 9. 演进史、测试与边界

### 9.1 从早期两种脚本抖动到当前 E6 引擎

以下按 `git log -- The relevant service files` 可核对的提交顺序描述，日期为提交日期；不会把某次 UI/文档部署当作新算法上线。

| 提交 | 日期 | 与色彩/版式有关的实质变化 |
|---|---|---|
| `bef9097` | 2026-12-22 首次交付 | 旧 E6 只有 Floyd–Steinberg 和 Atkinson；在 sRGB 上用小型 32³ 查找/加权 RGB 距离、纯 Python 逐像素误差扩散，默认 FS，单套校准目标。它奠定了服务端烘焙、E6R1、模板和 Cloud 平台的主体 |
| `bb207ff` | 2026-12-22 | **当前算法的分水岭**：e6.py 大改（+490 行规模）加入 Stucki/Burkes/蓝噪、三色板 profile、线性光误差、64³ OKLab LUT、autoEnhance、分层 `CrispCanvas/PhotoPlacement` 与 14 个可编辑模板、Studio/UI 全面升级；默认算法切到 Stucki |
| `c3b3fe6` | 2026-12-22 | 评审修复。`e6.py` 尤其把早期蓝噪的简单 RGB 扰动改为现在的**线性 RGB 双色线段投影 + 概率阈值**，避免按通道随机造成的偏色；渲染/Studio 同步修复 |
| `ae297d2` | 2026-12-23 | 艺术版式升级（`templates.py` +313 行）：智能适配/完整保留/柔焦背景等，加入区域量化缓存/渲染缓存（e6.py +36 行但不是新核）；`render_cache` 让同参数预览/保存共享计算 |
| `3804677` | 2026-12-24 | 本次快照 HEAD；平台后续交付/UI 整合、语态与设备同步等提交继续在此前基础上；色彩主文件最后由 `ae297d2` 改动。当前 `main` 工作树除本新文档外无其它改动 |

更早的“初始 FS/Atkinson”不是现在的缺省路径；当前阅读 `bb207ff` 前的文档很可能看到旧结论。升级带来的不是“多两个滤镜”而是整条颜色链改变：旧方式在 sRGB/小 LUT 上算；新方式在感知选择+线性光传误差，并分别给出有序替代分支。若要做研究/比对，应比较每阶段输出而不是只按算法名字。

### 9.2 测试源码索引：每个关键断言防什么

| 测试文件（`backend/tests/`） | 代表性的保护点 |
|---|---|
| [`test_core.py`](../backend/tests/test_core.py) | 参数化五种算法的 E6 编解码 roundtrip、**白边不会误差雪球**、蓝噪平均色调保持、竖屏方向旋转尺寸、坏输入/头字段、色板恰 six codes、14 个模板唯一且可填槽、14 模板横竖都能渲、无图 `note_card`、日期/场景时间窗、路径网络防护、OTA 签名/版本/降级、DND 跨夜、MCP 工具安全、认证/默认模板校验等 |
| [`test_fit_modes.py`](../backend/tests/test_fit_modes.py) | cover/contain/smart/blur schema 与像素、smart 12% 阈值、auto 衬边亮度/饱和度判据、contain 的 paper/ink 实际码、blur 背景+清晰前景层、所有支持模板双方向、旧值/非法回退、小图/极端比例 |
| [`test_photo_presets.py`](../backend/tests/test_photo_presets.py) | 保存配方是基线、显式覆盖/`crop:null` 清除、显式字段优先、非所有者写入拒绝、非法配方拒绝、预设不能夹带模板/文案、竖屏预览与硬件旋转、保存的 crop 实际影响渲染像素 |
| [`test_preview_cache.py`](../backend/tests/test_preview_cache.py) | 重复渲染命中且返回隔离副本、**缓存输出与未缓存字节完全一致**、每个参数变化 miss/再命中、模板参数/天气/设备状态/资产指纹失效、original 懒挂/不泄漏、无损 recipe shortcut、输入不变异、字节 LRU、图像 LRU 预算、并发单飞、旧条目补 original |
| `test_delivery_and_cache.py` | 交付/显示计划与缓存的一致性和回放/确认相关路径 |
| `test_environment_fallback.py` | 真实设备温湿度优先、联网天气仅回退、来源标注/缺测诚实处理 |
| `test_gallery_images.py` | 相册紧凑图代理尺寸/方向/格式与源图保护 |
| `test_playback_queues.py` | 队列模板保存/应用、选择快照、归属与重放约束 |
| `test_presence.py` | 最近同步/实时在线等状态语义，避免未实际连接却报告在线 |
| `test_public_albums.py` | 公共/系统相册只读策展、登录用户可渲染共享图但不能越权改所有权或写回 |
| `test_telemetry_recent_window.py` | 遥测近期窗口/图表的边界与汇总（不是用全部历史填充最近窗口） |

这些是**测试代码存在及断言命中目标**的索引；本档案没有再次运行 pytest，不把“有测试”写成“本次全绿”。固件另有 `firmware/tests/` 的主机协议/声音/UI 测试、Python 工具测试与 `docs/evidence` 的截图/本机验收记录；交付时应运行对应目录的实际命令并记录 Git/固件构建号，不能只引用旧日报的数字。后端测试数量在快照中为 11 个模块，不代表总共只有 11 个 case（参数化会产生多项）。

### 9.3 如何不夸大性能与画质

- **没有声称哪种算法在所有图片上更好**。Stucki 的“自然肤色天空”、Burkes 的“锐利层次”、蓝噪的“极速均匀”等是 UI 的定位提示/实现常识；仓库没有以 PSNR/SSIM/ΔE2000 或受控主观评分证明全场景排名。Atkinson 的误差衰减事实上会降低局部平均保真，这是数学定义直接决定的取舍而非缺陷。
- **没有实测每帧延迟/十倍加速的结论**。NumPy wavefront、查表、LRU、小核/蓝噪并行友好、单进程缓存等结构可以减少计算/重复解码，但具体主板/图像负载/time-of-day 缓存命中决定耗时；本文不写虚假的毫秒/FPS。
- **“色域增强”不是新墨水或 HDR**：它改变送进量化的连续色目标，OKLab/线性数学是确定的；最终仍由六种物理色以空间混色表达。纸白/墨黑/黄/红/蓝/绿的软拷贝为模拟目标，真实观感随照明、面板批次/反射、视角；`e6_vivid` 多一点饱和目标不等于实测画面 Delta-E 更小。
- **Cloud 固件的功能边界随版本**：`.2` 候选/本机可选语音/SHTC3 是新源码，不是 `.1` USB 证据的一部分；SD 缓存禁用、音频端到端、真实 OTA 回滚、深度休眠等未由本文实测。这里不提供刷机步骤或固件二进制承诺；需要发布时走仓库 CLOUD_MODE/证据/私有签名流程与人工确认。
- **页面可达性也是事实**：旧 `StudioPage`/`PlaybackQueuesPage`/`DeviceConfigPanel` 留在源码中不等于用户当前可以到；本档案以 `App.tsx` 静态导入图和实际路由描述产品，不删除历史代码。权限/公共功能不能只凭 UI 路由推断，必须结合后端依赖（如私有资产写回仍要所有者）。

---

## 10. 可直接使用的回答口径与定位速查

### 10.1 30 秒回答“我的抖动/调色/增强分别是什么”

> 目前云端的六色 E6 引擎有 **5 种抖动**：四种误差扩散——默认 Stucki，以及 Floyd–Steinberg、Atkinson、Burkes——加一种有序蓝噪近似。前四种在**线性 RGB 里传播受限残差**，用 **64³ OKLab 加权最近色（L 权重 1.12）** 选墨色；蓝噪不扩散残差，而是在 15 对墨色线段中投影到最佳连续混色，再用可复现的 64×64 阈值图选两端。Atkinson 故意只传 75% 误差，所以更偏高对比、高光干净；蓝噪强度不是误差倍率，而是压/拉混色概率。

> “调色”要拆开讲：我选的是 **3 套量化/预览目标色板**（反射标准、鲜明画廊、暖调纸感），硬件码始终是同一套六色；照片有 **亮度/对比/饱和/锐度四个 Pillow 手动滑杆**，有一个 **E6 色域增强开关**——在 OKLab 中轻微加强明度曲线，并按色相给彩度 ×1.04 到 ×1.18，暖肤/暖色相附近提升最少——还有 **6 个风格预设**把算法、强度、色板、滑杆和开关打包成画廊标准、原片直出、清透胶片、鲜明展厅、暖光纸感、蓝噪版画。预设不是第六种抖动。

> 增强最终不是单一滤镜串联：先手动调，再可选的 E6 增强和墨白线性范围映射，再经过感知选色/抖动；同时用**分层渲染**让文字、线、QR、衬边只落清晰硬件码、不接收照片误差，用 smart/blur/自动衬边做构图；性能上有区域量化缓存和整次渲染缓存，但缓存不改变字节结果。需要诚实边界：三套色板是源码里的模拟/目标色，不是逐台实测；Cloud 固件只使用服务端烘焙的 E6R1，不重跑这五种；超分、AI 人像调色、神经网络 LUT 不在核心路径里。

### 10.2 术语小词典

| 词 | 在本仓库指什么 | 不是什么 |
|---|---|---|
| 抖动 / dither | 把连续 RGB 变成六色码的空间混色；具体为 4 ED + 1 ordered | 给整张图加随机噪点让画面好看；边缘抗锯齿本身 |
| 色板 / palette profile | 六色的 sRGB 目标/模拟值（3 套） | 换硬件墨色、换 6 个码编号、三套不同物理面板 |
| 预设 / style preset | 六个参数配方（内置全局风格） | 算法核；模板；单张照片的保存预设 |
| 照片配方 / photo recipe | `photo_presets` 的受控 JSON，作为照片基线保存 | 模板/文案；可以任意扩展的 settings 包 |
| 强度 / strength | ED：误差权重倍率；蓝噪：双色混色概率函数参数 | 只等于对比度或只等于噪声幅度；两者语义不可混算 |
| 自动 / `auto_enhance` | 确定性的 OKLab L/delta-chroma 变换 | AI 自动选片、自动风格、语义识别皮肤 |
| “原片直出”/`original_png` | 关闭滑杆/自动或用未抖动 RGB 合成的对照；可能已裁切/应用其它配方 | 未裁切的上传文件原字节；设备实际六色输出 |
| 智能适配 / smart | 居中 cover 裁切损失 ≤12% 就铺满，否则 contain+自动衬边 | 神经网络抠图、人脸/主体重要性检测 |
| 自动衬边 / `auto` matte | 边缘亮度/饱和度阈值选清晰黑或白硬件码 | 像素级背景移除 |
| 蓝噪 / blue_noise | 混合 Bayer+IGN 排序生成的确定性蓝噪样阈值 | 经频谱标定的严格 blue-noise；每次变化的随机抖动 |

### 10.3 想读/改某个事实，入口在哪里

| 想知道/定位 | 起点 |
|---|---|
| 六色物理码、三色板数值、格式 | [`services/e6.py`](../backend/app/services/e6.py#L30-L92)，协议 [`02-device-protocol-v1.md`](architecture/02-device-protocol-v1.md) |
| 自动增强公式 | `services/e6.py:_gamut_map_linear`，§4.2 |
| 4 个扩散核、预扰动、误差限幅 | `services/e6.py:_KERNELS` / `_dither_codes`，§4.3–4.5 |
| 蓝噪生成与强度 | `services/e6.py:_blue_noise_64` / `_dither_codes` 蓝噪分支，§4.4 |
| 4 滑杆/顺序/范围 | `services/render.py:apply_edits`，§5.2 |
| 6 个内置风格值 | `routers/studio.py:studio_presets()` 的内联清单（约 92 行起），§5.3 |
| 本张照片保存预设与权限 | `services/photo_presets.py`、`routers/photo_presets.py`，§5.5 |
| 模板目录/槽位 | `services/templates.py:TEMPLATE_DEFS`，§6.1 |
| cover/contain/smart/blur 与 matte | `services/templates.py:place_photo/_auto_matte_code`，§6.2 |
| 清晰层如何盖回 | `services/templates.py:compose_to_codes`，§6.3 |
| 渲染参数优先级/整体路由 | `services/render.py:render_composition`、`routers/studio.py:studio_render`，§2.3 |
| 用户实际编辑器 | [`web/src/components/gallery/PhotoEditorModal.tsx`](../web/src/components/gallery/PhotoEditorModal.tsx)，§7.3；不要从废弃 `StudioPage` 推断入口 |
| 设备协议/数据模型 | `routers/device_protocol.py`、`services/device_sync.py`、`models.py`，§7.1–7.2 |
| 固件校验/显示/语音/环境 | `firmware/components/cloud_core/e6r1.c`、`cloud_mode/cloud_app.cpp/cloud_display.cpp/cloud_voice.h`、`cloud_environment.cpp`，§7.5 |
| Android 真实版本/源码/构建 | [`android/version.json`](../android/version.json)、`android/app/src/main/java/com/photopainter/console/`、`android/build.py`，§7.4 |
| 发布/部署单元 | `deploy/nginx/`、`deploy/systemd/`，§8.1 |
| 回归断言 | `backend/tests/test_core.py/test_fit_modes.py/test_photo_presets.py/test_preview_cache.py`，§9.2 |

### 10.4 后续维护时应一并修正的文档/实现不一致

本文不修改业务代码或旧文档，仅把不一致钉在明处，避免下次又被旧材料带偏：

1. 根 README/协议文本的绿色 `#377753` 与 `e6.py` 的 `#387753` 一位差异；如果协议要成为签名/严格互操作规范，应以代码或修订文档择一；线上码值不受影响。
2. 根 README/每日汇报中算法数量、Android 版本、已/未实机验证边界落后；应标“某日快照”并链接最新版本源（如 `android/version.json`、`e6.py`），不要继续复制旧总结。
3. 固件发布版本在 `Kconfig`/`sdkconfig`（`.2`）、`sdkconfig.defaults`/头文件回退/`CLOUD_MODE.md`（`.1`）不一致；后续构建/发布必须把 Kconfig→sdkconfig→构建产物/发布清单对齐，同时把 `.2` 的 SD、WSS、语音/传感器、回滚实测证据单独记录，而不是在文档里提前宣布。
4. `PhotoEditorModal` 缺完整保存/另存照片配方的可见入口，虽然后端 API/测试已有；若产品承诺“每张保存风格可在 UI 管理”，需要补界面并验收，当前只能说读/恢复可用。
5. 三个未接入旧文件（`StudioPage`、`PlaybackQueuesPage`、`DeviceConfigPanel`）仍在静态导入图外保留，容易导致误读和死代码维护成本；删除/归档需另做代码变更与回归，本文仅记录不在路由。
6. 架构/设计文档中部分技术选型、PWA/旧流程属于目标或历史，实际以 `package.json`、`App.tsx`、后端依赖与本档案为准；技术选型演进后同步 ADR 状态，不要把“批准目标”写“已上线”。

---

**档案结束。**
若需要在文档中扩展某一张真实设备输出、某张模板展开图或某次后端测试的实测数据，应由后续任务用对应固件/运行环境的证据追加到独立日期化报告，而不是把未重跑的旧证据补写成本文的现时结论。
