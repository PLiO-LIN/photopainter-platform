# PhotoPainter Android 控制台

PhotoPainter 云端相框控制台的官方 Android 应用。它不是把网页功能重写一遍的“原生 App”，而是一个轻量的原生 WebView 壳：启动后直接加载与电脑、手机浏览器**完全相同的线上网页控制台** `https://<cred.host>:11400/`。因此界面、交互、设计语言和功能与网页端保持一致，云端发布新的 `web/dist` 后，应用下次加载或刷新即可同步获得更新，不需要重新下载 APK。

只有原生壳自身变化（权限、图标、文件选择、下载/更新能力等）才需要发布新的 APK。Android 不允许应用悄悄替换自己的安装包：应用只负责在站内发现并下载校验更新，最终仍由用户按系统提示确认安装。

## 当前版本与下载

| 项目 | 值 |
|---|---|
| 应用名 | PhotoPainter（云端相框控制台） |
| 包名 | `com.photopainter.console` |
| 版本 | `1.1.1`，`versionCode 2`（见 [`version.json`](version.json)） |
| 最低系统 | Android 8.0（API 26） |
| 目标 SDK | 34 |
| 安装包 | `photopainter-console-1.1.1.apk`（约 105 KB），同目录保留稳定别名 `photopainter-console.apk` |
| 下载页 | `https://<cred.host>:11400/download/android/` |
| 更新清单 | `https://<cred.host>:11400/download/android/latest.json` |
| 签名证书 SHA-256 | 构建输出与 `latest.json` 中的 `signerSha256`；发布密钥不随仓库分发 |
| 运行时依赖 | 无第三方库；仅 Android 平台 API + JDK 编译产物（无 Gradle、无 AndroidX） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`REQUEST_INSTALL_PACKAGES`（仅应用壳更新时使用） |

> 安装包的下载页、`latest.json` 与 APK 都只放在生产服务器 `/srv/photopainter/apk/download/android/`。下载页为静态自包含页面（无需外链字体/CDN），视觉沿用网页的暖白画布、浅蓝主色、墨色文字与圆角卡片。

## 为什么这样做

- **一套界面与功能**：线上网页已经是响应式设计，覆盖设备、相册、工作室、AI 助手、账号与管理员等全部页面。WebView 直接加载它，不维护第二套 Android UI，也就不会出现“手机 App 功能落后网页”的分叉。
- **网页更新自动同步**：`index.html` 由服务端以 `Cache-Control: no-cache` 返回，资源带内容哈希。应用每次启动/刷新都会取到云端最新版本；已打开的页面若检测到云端界面变化，会提示“立即刷新 / 稍后”，不会静默丢掉未保存的编辑。
- **更小的维护面**：原生层只补齐浏览器标签页没有的能力：桌面图标与启动画面、返回键导航、系统文件选择器、带登录态下载、离线/证书错误页、站内应用壳更新。
- **同源同安全边界**：网页在 `https://<cred.host>:11400/` 加载；所有链接、下载、更新清单都限定在这一 HTTPS 源。生产入口使用公开受信 CA 签发的证书；应用**不会**忽略 TLS 错误、不会开启明文流量，也不做证书固定（方便证书正常轮换）。

## 目录

```text
android/
  README.md                 本文件
  version.json              版本号与发布说明（每次发版递增）
  build.py                  完整构建/签名/校验脚本（仅标准库）
  local.properties          本机配置：线上域名、SDK/JDK、签名配置路径（.gitignore 排除）
  app/src/main/
    AndroidManifest.xml     权限、Activity、只读更新 Provider
    java/com/photopainter/console/
      MainActivity.java     WebView、导航、文件选择、下载、错误页
      UpdateManager.java    网页指纹比对、应用壳清单检查/下载/校验/安装
      UpdateApkProvider.java 仅暴露 cache/updates/update-<code>.apk 的非导出 Provider
      AppRuntimeConfig.java （构建生成，不在源码树中）线上根地址
    res/                    主题、颜色、文案、布局、启动画面与图标
  site/index.html           下载页模板（占位符由 build.py 填充）
  branding/app-icon.svg     取自 web/public/favicon.svg 的品牌图标源
  build/                    构建中间产物（.gitignore）
  dist/                     可发布产物（.gitignore）：APK、latest.json、index.html
```

`local.properties`、`build/`、`dist/`、keystore 与密码文件都被 [`.gitignore`](../.gitignore) 排除。生产域名只出现在本机配置和生成的 APK 内，不提交进仓库；文档统一使用 `<cred.host>` 占位符。

## 原生能力与网页功能的对应

| 网页端行为 | 应用内实现 |
|---|---|
| 加载控制台、登录、保持会话 | `WebView` 同源加载线上地址；`CookieManager` 接受同源 Cookie、禁用第三方 Cookie，`onPause` 时 flush；数据目录随应用保留 |
| 路由切换、返回 | 返回键先走 `WebView.goBack()`（Chromium 的会话历史包含 SPA `pushState` 记录）；无历史时 2 秒内双击返回退出 |
| 照片（多选）、音频、固件选择 | `WebChromeClient.onShowFileChooser` → 系统文件选择器 `ACTION_GET_CONTENT` + `CATEGORY_OPENABLE`；按 `accept` 映射 MIME，`image/*,audio/*` 传 `EXTRA_MIME_TYPES`；多选模式加 `EXTRA_ALLOW_MULTIPLE`；固件 `.bin` 放行任意文件由服务端校验；结果（含多选 `ClipData`）只回调一次，避免 `input` 卡住 |
| 下载帧图 `.e6r1` / 固件 `.bin` | `DownloadListener` 或 `shouldOverrideUrlLoading` 捕获后，由原生线程带 WebView 登录 Cookie 发起同源 HTTPS 请求。Android 10+ 写入 `MediaStore.Downloads` 的 `下载/PhotoPainter`；Android 8–9 写入应用专属外部下载目录。全程不申请存储权限。单个文件上限 200 MB。帧图优先使用 `Content-Disposition` 文件名；没有文件名头的签名二进制链接（如固件）自动补 `.bin` |
| 新窗口链接（`target="_blank"` / `window.open`） | `onCreateWindow` 用离屏 WebView 截获首个导航：同源 URL 交回主 WebView（原图可内联显示；固件/帧图触发下载并带上 Cookie），外部 `http(s)` 链接用系统浏览器打开；非 http(s)（`mailto:` 等）交系统处理 |
| “查看原图” | `window.open` → 同源 `/api/v1/media/...` 在主 WebView 内打开图片；返回键回到原页面 |
| 外部资讯/来源链接 | 只允许主 WebView 加载本应用源；外部目标以 `ACTION_VIEW` + `CATEGORY_BROWSABLE` 打开系统浏览器，不在内置 WebView 中加载第三方页面 |
| 相机/麦克风 | 网页端没有 `getUserMedia`/`MediaRecorder` 功能；清单不申请 `CAMERA`/`RECORD_AUDIO`，任何网页 `onPermissionRequest` 一律拒绝 |
| 断网 / 服务端错误 / 证书错误 | 主框架加载失败显示品牌化错误页（网络、服务端、证书等分类）与“重新加载”；子资源失败不遮挡正常页面。TLS 错误一律 `handler.cancel()`，不提供继续访问入口 |
| 渲染进程崩溃 | `onRenderProcessGone` 中重建 Activity，避免整个应用被杀 |
| 系统栏与启动 | 暖白画布状态栏/导航栏 + 深色图标；Android 12+ 启动画面与旧版 `windowBackground` 都使用 Westie 品牌图标；自适应图标为 `@mipmap/ic_launcher` |

应用不注入 JavaScript、不暴露 `addJavascriptInterface`；没有 `addJavascriptInterface`、没有 `evaluateJavascript` 业务接口，网页不能调用原生方法（原生层只通过 WebView 标准回调工作）。

## 自动更新机制

### 1. 网页界面：云端发布即同步

1. WebView 正常加载线上根地址。网页资源每次从云端获取（HTML no-cache，带 hash 的资源文件随新 HTML 引用）。
2. 每次页面成功加载、以及应用回到前台且距上次检查超过 10 分钟时，原生层在后台线程读取两个同源地址：
   - `GET /` 的 HTML 字节做 SHA-256，作为“云端网页版本指纹”；
   - `GET /download/android/latest.json` 检查是否有更新的原生壳。
3. 页面刚加载成功时记录当前 HTML 指纹为基线；之后回到前台若指纹变化，弹窗“云端界面已更新”，提供：
   - **立即刷新**：`WebView.reload()` 载入新 HTML 与新资源；
   - **稍后**：记录新指纹，不打断当前操作；下次打开应用或刷新后自动使用新版本。
4. 所有更新检查失败都静默（仅 logcat debug 日志），不会影响控制台使用。检查使用短超时，不阻塞主线程。

因此，日常改网页 UI/功能只涉及云端部署：用户下次启动、刷新或从后台回来时自动获得新版本，**不需要安装任何 APK**。

### 2. 应用壳：站内提示 + 系统安装确认

清单地址：`https://<cred.host>:11400/download/android/latest.json`，字段如下（`build.py` 自动生成）：

```json
{
  "schema": 1,
  "package": "com.photopainter.console",
  "versionName": "1.1.1",
  "versionCode": 2,
  "minSdk": 26,
  "apkUrl": "photopainter-console-1.1.1.apk",
  "size": 107895,
  "sha256": "<64 位十六进制 APK 哈希>",
  "signerSha256": "<签名证书 SHA-256>",
  "publishedAt": "2026-12-22T19:06:46Z",
  "notes": "• 更新说明……"
}
```

- `apkUrl` 相对于 `latest.json` 所在目录解析，且必须与清单同源、HTTPS。
- 只有当 `versionCode` **大于当前安装的 versionCode**、包名一致且未处于 24 小时“稍后提醒”窗口时，才展示“发现新版本”对话框。首次安装当前版本时不会弹窗。
- 用户点“立即更新”后：
  1. 如果尚未授权“安装未知应用”，先说明原因，再打开系统设置 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`；授权返回后自动继续。拒绝或取消则不发安装请求。
  2. 后台线程以 HTTPS 下载 APK 到私有 `cache/updates/`，显示进度对话框，可取消；设置连接/读取超时、80 MB 上限、重定向后仍须同源 HTTPS，以及 `Cache-Control: no-cache`。
  3. 必须同时通过：字节数等于清单 `size`（若给出）、SHA-256 等于清单 `sha256`、文件大小 ≤ 80 MB。
  4. 用 `PackageManager.getPackageArchiveInfo`（API 28+ 使用 `GET_SIGNING_CERTIFICATES`，API 26–27 使用 `GET_SIGNATURES`）校验下载 APK：包名为 `com.photopainter.console`、`versionCode` 与 `versionName` 等于清单值；归档 APK 的签名证书 SHA-256 集合必须与当前已安装应用的签名证书完全一致，并等于清单里的 `signerSha256`。读取清单时也要求 `signerSha256` 与当前安装应用证书一致（证书固定，不信任被替换的清单/签名密钥）。任何失败都删除临时文件并提示“更新包校验失败”。
  5. 校验通过后，把 APK 移到 `cache/updates/update-<versionCode>.apk`，通过只读、非导出、`grantUriPermissions` 的自定义 `ContentProvider`（authority `com.photopainter.console.updates`）生成一次性读授权 URI，发 `ACTION_VIEW` + `application/vnd.android.package-archive` 打开系统安装程序。
  6. 进度对话框取消会中断下载并清理临时文件。下载完成时若应用在后台，不改在后台强行拉起界面；回到前台时自动打开系统安装程序。
- **不会静默安装**。Android 系统安装器仍会显示覆盖安装确认；用户确认后原位升级，保留包名、签名、WebView 登录 Cookie 与本地数据。若用户取消安装，已下载文件留在 cache，下次再提示时重新下载校验。
- 如果“立即更新”时同时检测到网页更新，先处理壳更新；选择“稍后”会接着提示网页刷新。

### 3. 发布流程（发版 runbook）

1. 先备份发布密钥（见下一节）。修改 Android 源码后，在 `android/version.json` 递增 `version_code`（只用正整数，永不复用），更新 `version_name` 与 `release_notes`。
2. 在仓库根执行 `python android/build.py`；脚本会完成编译、对齐、v2+v3 签名、校验并更新 `android/dist/`。
3. 将 `android/dist/` 四个文件上传到服务器 `/srv/photopainter/apk/download/android/`：
   - `photopainter-console-<new>.apk`（带版本的文件，先上传）
   - `photopainter-console.apk`（稳定别名）
   - `latest.json`（后覆盖，指向刚上传的带版本文件）
   - `index.html`（下载页）

   建议先上传到临时目录，再 `mv` 覆盖；APK 必须 644、目录 755。不要放进 `releases/`（滚动发布/回滚不会管理它），也不要放进 `web/dist`。
4. 校验（把 `<cred.host>` 换成生产主机）：
   - `GET /download/android/` → 200，页面显示新版本；
   - `GET /download/android/latest.json` → 200 且 `versionCode/sha256/size` 与本地构建一致；
   - `GET /download/android/<apkUrl>` 下载得到字节，SHA-256 等于 `sha256`；`photopainter-console.apk` 与带版本文件一致；
   - `/healthz` 与 `/` 正常，Nginx 配置 `nginx -t` 通过，未影响其他路由。
5. 老用户打开应用：`onPageFinished`/前台恢复时读到 `versionCode` 增大 → 站内提示 → 确认下载安装。用户已安装的旧版本不需要手动去下载页。
6. 回滚：旧版本带版本 APK 保留即可供手动下载；`latest.json` 改回旧 `versionCode` **不会**让已经升级的用户降级（`UpdateManager` 只接受更高 versionCode，Android 也通常阻止降级安装）。不要复用/切换签名密钥。

## 构建环境与命令

不需要 Android Studio 或 Gradle。需要一个 JDK 17 和 Android SDK 的以下组件：

- `build-tools/34.0.0`（`aapt2`、`zipalign`、`lib/d8.jar`、`lib/apksigner.jar`）
- `platforms/android-34/android.jar`

本机通过 `android/local.properties`（已被 gitignore）提供路径；也可用环境变量/命令行参数：

```properties
# android/local.properties（示例，禁止提交真实值）
app.base_url=https://<cred.host>:11400/
sdk.dir=<ANDROID_SDK_ROOT>
jdk.dir=<JDK17_HOME>
signing.config=<PRIVATE_OPS_DIR>/android/keystore/keystore.json
```

签名配置 JSON（放在仓库外的私有 ops 目录，权限收紧；不提交、不打印密码）：

```json
{
  "keystore": "<path>/photopainter-release.p12",
  "store_type": "PKCS12",
  "alias": "photopainter",
  "store_password": "<随机强密码>",
  "key_password": "<同一密码>"
}
```

也可以使用 `--ks`、`--ks-key-alias`、`--ks-pass`、`--key-pass`，或环境变量 `PP_KS_PASS` / `PP_KEY_PASS` / `PP_SIGNING_CONFIG` / `PP_APP_BASE_URL`。密码通过 `apksigner --ks-pass env:... --key-pass env:...` 传递，不出现在命令行参数或构建日志里。

```powershell
# 仓库根目录
python android/build.py
```

脚本步骤与断言：

1. 校验 `version.json`、HTTPS 根地址（仅允许 origin，不带路径/查询/凭据）和构建/签名配置；
2. 将 Manifest 的 `versionCode`/`versionName` 占位替换，生成到 `build/AndroidManifest.xml`；
3. 仅把线上根地址写入生成文件 `build/generated_src/.../AppRuntimeConfig.java`（不会出现在仓库跟踪文件）；
4. `aapt2 compile` → `aapt2 link`（生成 `R.java`）→ `javac --release 8` → `d8`（min-api 26）→ 将 `classes.dex` 打入 APK；
5. `zipalign -p 4` → `apksigner sign`（v2 + v3；minSdk 26 不需要 v1 JAR 签名）；
6. 校验：`apksigner verify` 的 v2/v3 均为 true；`zipalign -c -p 4`；`aapt2 dump badging` 的包名/版本/标签/启动 Activity/SDK；`aapt2 dump permissions` 必须**恰好**是三项预期权限；ZIP CRC 与必需条目检查；
7. 写出 `android/dist/`：带版本 APK、稳定别名、`latest.json`、填充后的下载页。

构建输出示例（哈希随构建变化，以实际输出和 `latest.json` 为准）：

```text
BUILD OK
  Version: 1.1.1 / versionCode 2 / minSdk 26 / targetSdk 34
  Signature: v2+v3 verified; zipalign 4-byte verified
  permissions = ACCESS_NETWORK_STATE, INTERNET, REQUEST_INSTALL_PACKAGES
```

### 发布密钥与备份（重要）

- 发布 keystore 是 PKCS12 格式的 RSA 3072 位自签名密钥，别名 `photopainter`，有效期 10000 天。它**不在仓库内**，只保存在私有运维目录与其离线备份中；密码只在私有 `keystore.json`。
- **必须长期保管同一把密钥**：Android 只允许同签名证书的 APK 覆盖升级。丢失密钥或泄露后换钥，现有用户无法站内升级（只能卸载重装，数据与登录会丢）。
- 建议至少两份离线加密备份 keystore 与密码；CI 通过私有 secret 注入 `PP_SIGNING_CONFIG`/密码。不要把 keystore、密码、`local.properties` 或含真实域名的构建产物提交到 git。
- 证书 SHA-256 指纹是公开信息，会写入 `latest.json` 与下载页，方便核对。

## 托管与 Nginx

仓库的 [`deploy/nginx/photopainter.conf.template`](../deploy/nginx/photopainter.conf.template) 已加入：

- `location = /download/android { return 301 /download/android/; }`
- `location ^~ /download/android/ { root /srv/photopainter/apk; ... }`，提供静态下载页、JSON 清单、APK；`types` 显式声明 APK 的 MIME 为 `application/vnd.android.package-archive`；`Cache-Control: no-cache`（清单/页面/未带 hash 的稳定别名都要及时更新）；包含 HSTS 与 `nosniff`。

文件布局（属于生产服务器，不随 `releases/` 回滚）：

```text
/srv/photopainter/apk/download/android/
  index.html
  latest.json
  photopainter-console-<version>.apk
  photopainter-console.apk
```

首次上线需把上述 location 同步进 `/etc/nginx/conf.d/photopainter.conf` 并执行 `sudo nginx -t && sudo systemctl reload nginx`（改前备份）。仓库模板已更新，后续按既有部署流程重新渲染模板不会丢失该路由。`/srv/photopainter`、`apk/`、`download/`、`android/` 目录需对 Nginx worker 可遍历（755），文件 644。

## 已验证与未验证边界

**已完成（可复现的静态/构建/服务验证）**

- 使用 JDK 17 + Android build-tools 34.0.0 从源码完整构建并签名；`apksigner verify --verbose --print-certs` 报告 v2、v3 方案均验证通过，`zipalign -c -p 4` 通过；`aapt2 dump badging/permissions` 与清单一致（包名、`versionCode 2`/`versionName 1.1.1`、minSdk 26、targetSdk 34、启动 Activity、仅三项权限）；APK 内含 `classes.dex`、`resources.arsc`、Manifest、全部图标/布局/字符串资源，无源码文件。
- 构建脚本的版本/权限/包名/哈希断言通过；`latest.json` 的 `size`、`sha256`、`signerSha256` 与签名 APK 实测一致；稳定别名与带版本 APK 字节一致。
- 生产入口 HTTPS 证书由公开受信 Let's Encrypt CA 签发（含当前 IP SAN，TLS 1.3），Android 默认系统信任即可访问；应用不绕过 TLS 错误。
- 下载页通过无头 Chromium 在桌面 1440px 与手机 390px 检查：无控制台错误/失败请求、无横向溢出、无未替换占位符、APK 链接指向版本文件、`latest.json` 更新页面信息正确；视觉 QA 截图在 `docs/evidence/android/`。
- 生产发布后：下载页/清单/带版本 APK/稳定别名均 HTTP 200，字节哈希与本地一致，`/healthz`、`/` 与既有 API 路由不受影响，Nginx 配置校验通过。

**未验证（必须如实认知）**

- 本机 `adb devices` 没有真机或模拟器，**没有在 Android 设备/模拟器上实际安装、启动或操作过该 APK**。以下运行时行为仅经过代码审查与编译/打包/签名静态验证，未经设备端端到端测试：
  - 首次安装/启动、启动画面与图标、登录及重启后 Cookie 保持；
  - WebView 内全部页面与触控交互、软键盘、`pushState` 返回导航、横竖屏切换（已声明 `configChanges` 保持 WebView 实例）；
  - 系统文件选择器的照片多选、音频、固件 `.bin` 选择与上传；
  - 帧图 `.e6r1`、固件 `.bin` 下载、`window.open` 固件下载、Cookie 带上、Android 10+ `MediaStore` 与 Android 8–9 专属目录写入、下载文件名；
  - 原图/同源新窗口路由、外部浏览器跳转、`mailto:` 等；
  - 断网/5xx/证书错误错误页与重试、`onRenderProcessGone` 恢复；
  - 网页指纹变化提示刷新、“稍后”行为；
  - 应用壳更新的授权设置跳转、下载进度、后台返回安装、SHA-256/签名/包名校验、PackageInstaller 对 `UpdateApkProvider` 的 URI 授权、覆盖安装保留数据；不同 OEM 安装器对自签名 APK / `REQUEST_INSTALL_PACKAGES` 的提示差异；
  - Android 8.0–15 各版本及不同系统 WebView 版本的行为差异。

**上架前建议的真机验收清单**

1. 用手机浏览器打开 `https://<cred.host>:11400/download/android/`，完成下载与首次安装；确认桌面图标/启动画面/应用名。
2. 登录后杀进程重启，确认仍保持登录；访问设备、相册、工作室、AI、账号、管理员页面；软键盘输入正常。
3. 相册选择多张照片上传；语音选择音频上传；管理员固件页选择 `.bin` 上传；确认 `input` 不会卡住。
4. 工作室下载帧图，确认文件为 `<id>.e6r1` 且位于 `下载/PhotoPainter`；管理员固件下载确认 `.bin` 文件；核对下载文件 SHA-256。
5. 点“查看原图”返回；点外部来源链接应由系统浏览器打开；在图片/二级页面按返回键应逐级返回，首页双击返回退出。
6. 开飞行模式重开应用，应看到错误页；恢复网络点“重新加载”恢复；不得出现证书错误被忽略的路径。
7. 模拟或发布一次网页界面改动，确认前台恢复时出现“云端界面已更新”→ 立即刷新生效；稍后不丢当前编辑。
8. 发布 `versionCode` 更高的下一版，在已登录旧版应用内走“立即更新”：授权 → 下载进度 → 系统安装确认 → 覆盖安装后仍登录、数据仍在。
9. 测试取消更新/拒绝授权/断网下载等取消路径；确认无崩溃、无死循环弹窗。

因为缺少真机验证，正式面向普通用户大规模分发前，建议先由维护者用一台真实 Android 手机完成以上清单。此限制不改变“APK 已按发布标准构建、签名、校验并上线到下载页”的事实，但意味着设备端运行时仍存在待验证风险（尤其是 WebView 的弹窗/下载和 OEM 安装器兼容性）。

## 后续增强建议

- 在 `web` 的“账号 / 关于”页加入 Android 客户端版本与“检查更新”入口（可复用 `PhotoPainterNative` 仅当未来需要时再加入最小 JS bridge；当前有意不暴露任何 JS→原生接口以缩小攻击面）。
- 对应用壳更新增加可选的 APK 签名证书固定校验（`signerSha256` 已在清单中，可直接比对当前签名证书）。
- 真机验收后建立 Android CI：用同一 `build.py`，但在受控 CI 中运行 lint/单元测试与至少一台模拟器的安装冒烟（当前交付环境无模拟器镜像）。
- 如果网页端未来加入相机/录音或其他浏览器能力，再按最小权限原则扩展 Manifest 与 `onPermissionRequest`，不要预先申请未用权限。
- 如果固件发布接口未来返回更友好的 `Content-Disposition` 文件名（含版本号），Android 端会自动采用；当前对签名 `application/octet-stream` 链接以 `.bin` 后缀兜底。
