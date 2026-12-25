# PhotoPainter 升级实施与实测

2026-12-25 · 代码基线 `main@3804677` · 本报告为上线前验收记录；后续上线见[生产部署记录](PhotoPainter-20261225-生产部署记录.md)

> **后续更新（2026-12-25）：** 本报告只记录当时完成的六色渲染/编辑器升级。随后已完成平台→专用相框储存卡的持久照片库（上传、实机看卡内平台照片、真实容量、删除/清空），见 [储存卡照片库实施与实机验收](PhotoPainter-储存卡照片库实施与实机验收.md)。下文“没有声称完成的部分”原文保留；储存卡不再属于未完成项，其余大项未由后续工作顺带完成。

本次直接依据研究 DOCX 做的一轮可验证实现。研究原文的 S-OKLab、ΔE、色相角和速度数字是研究里的模拟结果，**不是本仓库的实测结果，也不是实机面板保证**。本报告只写已经写进代码、跑过测试或实际操作验证的内容。

升级前源码索引见 [技术全景与源码地图](PhotoPainter-技术全景与源码地图.md)。那份地图保留基线 `3804677` 的状态；其中“默认 Stucki、5 种抖动、RGB PNG 预览”已被本轮修改，不能再当作当前行为。

## 1. 实际交付

| 研究里的痛点 | 本次落地 | 明确边界 |
|---|---|---|
| 暖纸白参与量化导致中性灰偏色、越界后误差滚雪球 | 量化色表按线性白点归一；保留原实测色板给屏幕预览；越界色在 OKLCh 里沿同色相插入六墨凸包的真实四面体扇面；误差限幅改为保持方向的 L2 缩放 | 改了渲染数学，没有重新标定面板，也没有改 `CALIBRATED_RGB` 或硬件码 |
| 默认扩散算法的方向纹与饱和边缘色偏 | 新的 `spectral_fan`：四个四面体共享黑—白轴，权重和为 1，用固定秩的有序阈值在四种墨里取样。默认只选新算法；Stucki/FS/Atkinson/Burkes/旧双色模式仍可选 | 阈值是 Bayer + IGN 的确定性蓝噪样构造，没有经过频谱标定；不称“真 blue-noise”，也不保证每张图都比扩散好 |
| 预览 payload 大、切参数反复算 | 六色模拟预览额外生成**无损 WebP**并优先下发；原图参考额外生成 q90 **有损 WebP**，仅用于屏幕对照；PNG 仍是内部基准和导出格式 | 没有做低分辨率草稿引擎或离线批处理。WebP 编码本身有 CPU 成本，见 §4 |
| 编辑器太像参数面板 | 图库中实际在用的 `PhotoEditorModal` 改暖纸工作台；先看六张有说明的风格卡，四滑杆其次，六种抖动/色域/颗粒收进默认折叠的“专家选项” | 没有改旧 `StudioPage.tsx`；它已不在当前路由里，活动设备配置的算法标签已同步 |
| 原图很难反复对照 | `E6ComparePreview` 增加“按住看原图”，支持鼠标、触摸和键盘空格/回车；松开回六色模拟；对照时明确标注是压缩原图和屏幕模拟 | 没做双图缩放同步或长按后的图像缓存；是同一个预览区域的状态切换 |
| 专属风格不能保存或入口太深 | 图库编辑器可把色彩、方向、适配、裁切、抖动写入照片专属配方；后端 GET 返回 `editable`，只对所有者/管理员显示保存入口 | 不保存模板或文字、不改原图；普通只读公开照片不会看到必然被服务器拒绝的保存按钮 |
| 并发渲染的峰值内存不可控 | `render_max_concurrency` 默认 1，用进程内 `BoundedSemaphore` 包住完整的重渲染；结果缓存同时计入预览 WebP、原图 PNG 和原图 WebP，schema 升到 3 | 约束的是同进程进入渲染的请求数及其临时大数组，不等于整个进程的 RSS 已测；其它非此入口的重计算不在槽内 |

没有声称完成的部分：Rust/WASM 重写、原生 48MP 解码与后台批渲染、Android 端原生库、真机硬件标定、真正的频谱优化蓝噪、跨设备实拍验收。这些不在本次改动里。

## 2. 代码落点

| 文件 | 改动 |
|---|---|
| [`e6.py`](../backend/app/services/e6.py#L45) | `RENDERER_VERSION = 3`、默认 `spectral_fan`、六算法白名单；白点归一量化表；33³ 线性 RGB 色域 LUT；OKLab 色相代价、四四面体权重和有序扇面取样；矢量误差上限；公共实测 RGB 解码保持原样；无损 WebP 编码器。 |
| [`render.py`](../backend/app/services/render.py#L464) | 渲染进程槽；预览 PNG + 无损 WebP；原图参考 PNG + 有损 WebP；缓存命中缺任一新格式时只补原图合成并附加；`preview_data_url` / `original_preview_data_url` 向 Studio 和设备配置回传对应 MIME；WebP 编码不可用时回退已有 PNG。 |
| [`render_cache.py`](../backend/app/services/render_cache.py#L38) | 结果 schema 3，额外字节计入 24 MiB 结果缓存；`attach_original` 可独立补齐 PNG/WebP；旧 schema 不混用。 |
| [`config.py`](../backend/app/config.py#L61) | `render_max_concurrency: int = 1`。单 API worker 部署下每进程一个槽；多 worker 是每 worker 一个，不是全机一个。 |
| [`studio.py`](../backend/app/routers/studio.py#L93)、[`devices.py`](../backend/app/routers/devices.py#L596) | 六个风格配方改新默认与有序说明；响应改为选择紧凑预览格式，帧字节不再经过图片编码器。 |
| [`photo_presets.py`](../backend/app/routers/photo_presets.py#L32) | GET 增加布尔 `editable`，PUT 的归属与版本校验没有放宽。 |
| [`PhotoEditorModal.tsx`](../web/src/components/gallery/PhotoEditorModal.tsx#L1066)、[`E6ComparePreview.tsx`](../web/src/components/E6ComparePreview.tsx#L228)、[`index.css`](../web/src/index.css) | 暖纸风格卡、四滑杆、折叠专家区、风格套用与专属风格命名/说明/更新、按住原图及退出清理、诚实模拟说明；样式只在 `.editor-gallery` 作用域。 |
| [`dither.ts`](../web/src/lib/dither.ts)、[`DeviceConfigPanel.tsx`](../web/src/components/device/DeviceConfigPanel.tsx)、[`DeviceConfigModals.tsx`](../web/src/components/device/DeviceConfigModals.tsx) | 共享六算法标签；活动设备配置及历史版本/预览标签也认识 `spectral_fan`，恢复默认使用同一个新常量，避免显示裸 ID 或恢复到旧算法。 |
| [`test_color_pipeline.py`](../backend/tests/test_color_pipeline.py)、[`test_preview_cache.py`](../backend/tests/test_preview_cache.py)、[`test_core.py`](../backend/tests/test_core.py)、[`test_photo_presets.py`](../backend/tests/test_photo_presets.py) | 新增 24 个用例并更新受影响断言，见 §3。 |
| [`benchmark_upgrade.py`](../backend/scripts/benchmark_upgrade.py) | 可复跑的 800×480 合成图微基准：用 `git show 3804677:…/e6.py` 加载旧默认，在同一进程对比新默认、输出完整 JSON；默认写回本节证据文件，也可用 `--output` 另存。 |

### 2.1 色彩管线到底改了什么

1. **模拟色板与量化目标分开。** `rgb_from_codes()`、公开色板和预览仍用原来的实测反射 RGB。量化时另把线性色表除以线性白点，让白顶点成为中性白；否则“暖纸白”会被指标当成偏黄，补偿成黄/绿点。黑色顶点、各彩色顶点相对白点的比例没有改。
2. **先色域映射，再选墨。** 新的 33³ LUT 把线性 sRGB 映射到六墨凸包；包内色原样通过；包外色保持 OKLCh 色相，在允许的小幅明度偏移里二分最大可行彩度，按色相优先代价选最佳点。不是逐 R/G/B 硬裁切，也不是任意把三个以上墨混合后直接约成最近六色点。
3. **扇面在真实色域内凸组合。** 黑、白、蓝、红、黄、绿按色相环相邻组成四个四面体：`(black,white,blue,red)`、`(black,white,red,yellow)`、`(black,white,yellow,green)`、`(black,white,green,blue)`。测试对三套内置色板检查四面体体积和等于凸包体积，并随机取凸组合验证落在包内。
4. **有序扇面不是随机撒点。** 每个像素按四个顶点权重；根据一个共享的 64×64、已重排为精确均匀秩的阈值图，用累计权重选墨。`strength=0` 取最大权重单色，增大时由硬边向均匀分布变化。这里没有向邻像素扩散误差，所以不会形成蛇形的方向误差；但有序纹理本身可能不适合所有题材。
5. **旧内核没有删。** 显式传 `stucki` 等旧 id 仍运行原名的扩散核，但共用修正后的前端/色表。因此**同一旧 id 重渲染的像素可能不同**；这是有意修复偏色，同时也是升级风险。Atkinson 仍保留欠扩散，其它核仍各有取舍。误差限幅由逐通道独立 clip 改成 L2 向量缩放，方向不再被改变。

### 2.2 预览与导出的格式边界

- 六色模拟的 `preview_webp` 是**无损**的：测试把 WebP 解码成 RGB，与旧 `rgb_from_codes` 生成的 PNG 解码逐像素比较相等。它不是有损降质来换体积。
- `original_webp` 是 q90 有损、method 4，只服务屏幕上的“原图”参照，UI 明示“原图对照使用压缩预览”。它不写回原图、不覆盖原图 PNG 缓存，也不用于导出。
- “导出图片”在桌面和 Android WebView 都走已保存 frame 的服务器 `/preview.png?download=1`，下载的是真实 PNG。浏览器实测校验过 PNG magic；没有把 `data:image/webp` 改后缀冒充 PNG。
- 服务端仍生成 PNG（内部、导出、旧客户端兼容），新增的 WebP 是额外工作，不是拿掉 PNG 编码。旧原生设备拿到的 `frame_bytes` 仍是 32 字节头 + 192000 字节码，长度和线协议未变。

### 2.3 兼容性与升级影响

- 不传 `dither` 的渲染、模板默认和默认设置现在选 `spectral_fan`；显式传旧 id 的行为仍接受。
- `RENDERER_VERSION` 与结果缓存 schema 均升级，旧的内存渲染结果不会和新格式混读。没有数据库表结构迁移；帧与风格记录仍是原模型。
- 六个风格预设保留原 id，视觉配方有意重调：画廊/原片/胶片/鲜明用扇面，暖光纸感改 Floyd–Steinberg + 纸感色表，`fast_art` id 保留、旧双色阈值内核保留，展示名改“有序版画”，避免把近似阈值说成已标定蓝噪。
- 以前明确存了 `stucki` 等算法的照片专属风格不会改选算法；在新渲染器下其色彩前端会变。用户已保存的 frame 字节不重写。
- WebP 不可用时预览路径回退到 PNG；正常 UI 的 `<img>` 接收由响应声明的 `image/webp` data URL。未测试旧浏览器矩阵。
- 当前构建里没有可达的旧 Studio 页面；`web/src/pages/StudioPage.tsx` 仍留有旧本地列表，若以后恢复该页需先迁移到共享 `dither.ts`。本轮有意不动这个死文件。

## 3. 验证

### 3.1 自动化

| 检查 | 最终结果 |
|---|---|
| 后端全套 pytest | **245 passed, 76 warnings，77.15 秒**；改前基线 221 passed，净增 24 个测试，无失败/跳过/删测。 |
| 新增色彩测试 | 预览色板 RGB 与旧接口不变；三色板和=凸包、随机凸点在包内；中性灰 64/128/175/224 近似无偏色；5 组高饱和色相偏移限制；灰/肤/黄扇面混色权；强度 0 硬选到 1 的过渡；误差限幅保持方向；默认版本/算法；WebP 与 PNG RGB 逐像素一致。 |
| 新增/补强集成测试 | 预览与原始参考 WebP 均小于 PNG；原始参考 WebP 与原图 RGB 平均误差受限；缓存复用与新字段收纳；并发信号量峰值 1、异常后释放；照片预设 `editable` 对所有者/管理员为真、普通读者为假，服务端仍拒绝无权 PUT。 |
| 前端 | `tsc --noEmit` 通过；改动相关 6 个 TS/TSX 文件 ESLint 通过；`vite build` 通过（3.60 秒，JS 883.04 kB / gzip 254.34 kB，CSS 205.43 kB / gzip 62.15 kB）。没有做整仓 lint/包体优化。 |

测试里有两个需要交代的旧断言变化：`test_core.py` 的黄色和蓝色 roundtrip 限制由 `0.85` 放宽到 `0.70`，因为白点归一后这两个点的混色误差确实变了；没有改黑/红等其余阈值，没有删除算法参数化。76 条 warning 是现有 Starlette/httpx 和农历 API 的弃用提示，不是新功能失败。

### 3.2 浏览器实际走通

用独立的 SQLite 临时库、真实后端路由和最终 `vite build` 产物，在无头 Chromium 中登录本地审阅账号操作。它是隔离预览，不是生产、也不是照片写实质量评测；样张为自制合成风景及插画式“人像”（不是真正人像摄影）。报告原始结果见 [editor-qa-report.json](evidence/upgrade/editor-qa-report.json)。

| 操作 | 实测 |
|---|---|
| 首次打开图库中的风景样张 | POST 渲染成功；返回 `dither=spectral_fan`；六色模拟和原始参考前缀均为 `data:image/webp;base64,UklGR…`；两张图均完成解码。 |
| 调色页 | “先选一种感觉”可见，共 6 张风格卡；专家区初始折叠。 |
| 点“暖光纸感” | 选中态切到该卡；下一次渲染 `dither=floyd_steinberg`、色表 `e6_paper`；新增截图中的颗粒随之变化。 |
| 展开专家选项 | 六值 `spectral_fan / floyd_steinberg / stucki / atkinson / burkes / blue_noise`，显示友好的短标签；强度滑杆、自动增强仍可用。 |
| 按住看原图 | 按下后按钮 `aria-pressed=true`、徽标“原图 · 松开返回”可见，显示原图；松手后恢复 E6，徽标消失。 |
| 保存专属风格 | 填名“湖畔暖金”、说明后点保存，PUT 200、version 1，配方记录 `floyd_steinberg + e6_paper`；刷新重开自动显示该名称并选中暖光纸感，重渲染仍是 FS。 |
| 导出 | 真实下载事件，建议文件名 `photopainter-9aef2225.png`，8 字节 PNG magic 为 `89504e470d0a1a0a`，非 `RIFF/WEBP`，151334 字节。 |
| 手机 | 390×844、触摸视口的图库→详情→创作→调色/专家流程；对话框宽度和内部横向滚动检查通过。 |
| 登录后控制台 | 无 page error、无 console error、无 failed request；登录前引导探测的预期 401/abort 单独计数，不计入操作后错误。 |

桌面最终截图（自制合成样张）：

![桌面调色与折叠专家区](evidence/upgrade/editor-desktop-expert.png)

![桌面按住看原图](evidence/upgrade/editor-desktop-holding-original.png)

![手机专家选项](evidence/upgrade/editor-mobile-expert.png)

更多截图：[默认调色工作台](evidence/upgrade/editor-desktop-tune.png)、[保存专属风格后](evidence/upgrade/editor-desktop-saved-preset.png)、[刷新重开](evidence/upgrade/editor-desktop-reopened.png)、[手机调色页](evidence/upgrade/editor-mobile-tune.png)、[下载的真实 PNG](evidence/upgrade/exported-frame.png)。本地审阅服务与 Vite 预览在验证后已停止，临时库在仓库之外，没有写生产数据。

## 4. 本机微基准：有收益，也有代价

环境：Windows 11、Python 3.13.11、NumPy 2.5.5、Pillow 11.3.0。输入是 [`benchmark_upgrade.py`](../backend/scripts/benchmark_upgrade.py) 生成的 800×480 合成图（渐变、暖高光、冷阴影、山形和细噪声）；旧代码用 `git show 3804677` 加载到同一进程，新代码是当前工作区。表中是 ms 中位数，单进程、本开发机，只测对应函数，**不是 API 尾延迟、相框刷新速度或所有图片的保证**。完整原始数和各算法结果见 [benchmark-synthetic.json](evidence/upgrade/benchmark-synthetic.json)。

保存证据后再跑一次脚本（写到另存文件，不覆盖本表）：新旧冷启动为 1132.63 / 516.59 ms，新旧暖中位为 354.40 / 434.35 ms；仍复现“冷启动约慢一倍、暖核心更快”，但幅度随负载波动，所以下表只代表那一次保存结果，不写承诺倍率。

| 800×480 合成图 | 旧默认 Stucki | 新默认 spectral_fan | 解读 |
|---|---:|---:|---|
| 首次默认量化（冷缓存） | 565.04 ms | 1179.23 ms | 新算法首次要建 33³ 色域 LUT，冷启动约慢一倍；不是“全面提速”。 |
| 缓存已暖后的量化，3 次中位 | 522.88 ms | 345.71 ms | 稳态核心约少 34%；原测量波动较大（522.88 / 462.92 / 571.59 对 345.71 / 337.24 / 348.81）。 |
| 量化输出帧长 | 192032 B | 192032 B | 帧长度没变；像素内容按新算法改变。 |
| 六色模拟 PNG（各算法输出） | 157510 B / 44.47 ms | 86291 B / 36.24 ms | 新默认的 PNG 也随内容和算法改变，不把体积差全归功于编码。 |
| 六色模拟无损 WebP | 对旧码表编码需 72008 B / 159.3 ms | **34622 B / 103.12 ms** | 对各自六色输出无损；比各自 PNG 小约 54.3% / 59.9%，解码 RGB 与 PNG 相等。 |
| 原图参考 PNG（保存的内部规范） | 489765 B / 29.1 ms | 489765 B / 29.1 ms | 原始合成图未变，无损。 |
| 原图参考实际下发 WebP q90 | 旧版没有 | **59376 B / 75.73 ms** | 比原图 PNG 小 87.9%；有损，平均每通道绝对误差 1.764、最大 13/255、并非逐像素相等，只作屏幕原图参考。 |

把上表中位数按当前路径相加，可以看清为什么不能只报加速：

- 旧默认热路径：量化 522.88 + 预览 PNG 44.47 + 原图 PNG 29.1 ≈ **596 ms**。
- 新默认热路径含原图对照：量化 345.71 + 新预览 PNG 36.24 + 新预览无损 WebP 103.12 + 原图 PNG 29.1 + 原图有损 WebP 75.73 ≈ **590 ms**。
- 也就是说，“新核心更快”大部分被更丰富的双格式编码抵消；在这张合成图上端到端渲染耗时基本持平。只有不需要原始参考的路径才明显少编码时间，但内部 PNG 仍保留给导出与兼容。
- 浏览器响应的两张图片二进制，从旧 `157510 + 489765 = 647275 B` 变成新 `34622 + 59376 = 93998 B`，减少约 **85.5%**（未计 JSON 其它字段与 base64 的约 1/3 膨胀；实际 UI 的三次渲染原始字符数已留在 QA 报告里）。这是本轮最确定的性能收益：网络传输与页面数据量下降，不是宣称计算更快。
- 原图若用**无损** WebP（本机 313558 B，1474.93 ms）也明显比 PNG 慢，所以没有拿它替代参考图；无损 WebP 只用在像素极少的六色模拟上。其大小和耗时依赖图片、纹理、CPU 和 Pillow 构建，不能用此表推算手机上一定同幅提升或耗时。

## 5. 质量结论与剩余风险

- 确定性测试支持的是“中性灰不因暖纸白被系统性推黄绿、包外色保持目标色相、扇面混合权在凸包内且强度语义一致、缓冲限幅不旋转误差方向”。**这些不是全图艺术质量或实拍一致性证明。**开发中的小色块抽查也见过新默认在个别草地色上误差并不优于旧算法；因此没有写“所有场景更真实、更好看”，也没有把研究 DOCX 的分数移植到本项目。
- 没有实体 PhotoPainter 的拍摄对照、没有标定新硬件、没有测人物肤色在不同纸种/照明下的主观偏好。屏幕用的 `CALIBRATED_RGB` 仍是旧模拟值，不能由这次 WebP/扇面改动推出面板实际色差。
- 没有做 RSS 峰值和长期稳定性测试。默认信号量只限制进入 `render_composition` 的并发；单进程单槽配 24 MiB 结果缓存是保守默认，不保证宿主其它服务的内存上限。
- 没有实现/验证研究里的原生大图解码、分块后台任务、Android 原生渲染、WASM 客户端实时预览、真频谱蓝噪或硬件反演。当前仍是服务端 Pillow/NumPy 管线加有序阈值近似。
- 浏览器验证覆盖 Chromium 的桌面视口和 390×844 触摸视口，不是 Safari/Firefox/iOS/所有 Android WebView；没有做完整 WCAG 审计或键盘遍历全站。长按原图的鼠标/触摸路径已实际操作，键盘监听已实现但未单独用屏幕阅读器验收。
- 旧 Studio 页面还在仓库但当前不可达；新增文案、六个可选算法、预设说明已覆盖活动编辑器与设备配置，未重新设计旧归档截图/历史文档。

## 6. 复验命令

```powershell
cd backend
python -m pytest -q

cd web
node_modules\typescript\bin\tsc --noEmit
node_modules\eslint\bin\eslint.js src/components/gallery/PhotoEditorModal.tsx src/components/E6ComparePreview.tsx src/lib/dither.ts src/lib/types.ts src/components/device/DeviceConfigPanel.tsx src/components/device/DeviceConfigModals.tsx
node_modules\vite\bin\vite.js build

# 可选：回仓库根目录重新测本机微基准；不加 --output 会覆盖已保存的本机证据
python backend\scripts\benchmark_upgrade.py --output photopainter-bench.json
```

虚拟环境、临时 SQLite、本地预览服务与截图驱动都在仓库外的审阅目录；仓库只留实现、正式测试、报告和证据截图。没有启动或修改 DSH 的 Web GUI，没有操作生产 PhotoPainter 服务，也没有提交/推送代码。是否合并、部署到哪套环境需要另行决定；部署前仍应在实际候选主机测 RSS/并发，并用真实设备照片和实体相框做视觉验收。
