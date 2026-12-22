# Android 控制台证据（2026-12-22）

发布版本：`com.photopainter.console` `1.1.0`（versionCode `1`）。下面所有产物与线上文件一致；真实主机名/IP 已脱敏。

## 截图

| 文件 | 视口 | 说明 |
|---|---|---|
| [`download-desktop.png`](download-desktop.png) | 1440×1100 | 同源下载页首屏（无头 Chromium） |
| [`download-desktop-full.png`](download-desktop-full.png) | 1440px 全页 | 功能、安装步骤、版本信息、更新机制、FAQ、页脚 |
| [`download-mobile.png`](download-mobile.png) | 390×844（DPR 2） | 手机首屏 |
| [`download-mobile-full.png`](download-mobile-full.png) | 390px 全页 | 手机完整长页 |

无头 Playwright 检查结果（[`qa-report.json`](qa-report.json)）：桌面/手机均 HTTP 200，`consoleErrors=[]`，无失败请求，`placeholderLeft=false`，横向溢出 `0`；页面正确读取 `latest.json` 并显示 `1.1.0`、`105 KB`、APK SHA-256 与发布说明，三个下载入口均指向带版本 APK。该 QA 针对本地 `android/dist/index.html`（静态服务的字节与线上一致）。

## 线上校验（[`live-verification.json`](live-verification.json)）

检查时间 `2026-12-22T07:54:48Z`，从发布主机用默认 TLS 信任链访问 `https://<cred.host>:11400/`（使用公开受信 Let's Encrypt IP 证书，未关闭证书校验）：

- `GET /download/android/` → **200**，`text/html`，38,247 B，`Cache-Control: no-cache`；字节与本地 `android/dist/index.html` 一致；`/download/android` → **301** 到带斜杠地址。
- `GET /download/android/latest.json` → **200**，`application/json`，830 B，内容与本地清单一致，`Cache-Control: no-cache`、`X-Content-Type-Options: nosniff`。
- `GET /download/android/photopainter-console-1.1.0.apk` 与稳定别名 `photopainter-console.apk` → **200**，`application/vnd.android.package-archive`，`Content-Length 107895`，`Cache-Control: no-cache`、HSTS、`nosniff`。
- 两个 APK 的线上字节 SHA-256 均等于清单 `sha256`：
  `53ce0744567f52b84be1cbdfeae1fb94d7ead08070f32cd30dbb5fbeb3f0374a`，大小 **107,895 B**。
- 应用签名证书 SHA-256：`ddee117b1208d73be960f6aab9f05ced1866efb7382cccefa3b6e1c75a1d7872`（RSA 3072；APK v2+v3 签名）。
- `GET /healthz` → **200**；`GET /` → **200** 且部署前后 HTML SHA-256 不变（`bce732753c54c865…`，未触碰网页/后端/发布版本）。
- `nginx -t` 通过并 reload；`nginx`、`photopainter-api`、`photopainter-worker`、`photopainter-beat` 均为 `active`；上线当次无新增 Nginx error 日志。
- 配置备份：`/srv/photopainter/backups/photopainter.conf.pre-android-20261222-074019`（变更前）；新配置为仓库模板渲染的真实证书路径版本，仅新增 `/download/android` 两个 location。
- 另用无头 Chromium（Playwright，默认校验 HTTPS 证书）直接访问线上 `https://<cred.host>:11400/download/android/`：桌面与手机视口均 **200**、`https:`、`consoleErrors=[]`、横向溢出 0、无占位符，页面读取线上 `latest.json` 后显示版本 `1.1.0` 与最终 APK SHA-256，全部下载链接为同源 HTTPS；结果见 [`live-browser.json`](live-browser.json)。

## 构建与签名验证（脚本自动断言，可复现）

- `python android/build.py` → `BUILD OK`：aapt2 → javac(Java 8) → d8(min-api 26) → zipalign → apksigner。
- `apksigner verify --verbose --print-certs`：v2、v3 均为 true（v1 false 正常，minSdk 26 不依赖 JAR 签名）；`zipalign -c -p 4` 通过。
- `aapt2 dump badging`：package `com.photopainter.console`，versionCode `1`，versionName `1.1.0`，minSdk 26，targetSdk 34，label `PhotoPainter`，launchable `MainActivity`；round icon/adaptive icon 均打包。
- 权限恰好为 `INTERNET`、`ACCESS_NETWORK_STATE`、`REQUEST_INSTALL_PACKAGES`。
- `latest.json` 的 `size` / `sha256` / `signerSha256` 与 APK 实测一致；稳定别名与带版本 APK 字节一致。
- 最终 dex 包含 `verifyDownloadedApk` / `signerDigests` / `installedSignerDigests`：应用壳更新在 SHA-256 之后还会用 `PackageManager` 校验归档包的包名、versionCode、versionName 与签名证书（并与清单 `signerSha256` / 当前安装应用证书固定比对）；这是编译/静态验证，设备端安装流程仍未实机测试。
- 本机 `adb devices` 为空：**没有真机或模拟器运行证据**；以上仅为构建、签名、静态清单、下载页无头浏览器与线上 HTTPS 发布校验。运行时验收清单与风险见 [`android/README.md`](../../../android/README.md)。
