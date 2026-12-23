# 全站默认公共相册「全站公共精选 · 七寸六色」

更新：2026-12-23。该相册已上线，属于管理员账号、以 `albums.is_system = true` 标识为全站默认公共相册。它由管理员维护；其他已登录用户在相册页自动看到它，可以浏览全部作品、查看原图、阅读说明和原作/授权来源链接，并可把它关联到自己拥有或管理的设备。普通用户没有编辑、增删照片、改封面或删除相册的入口，服务端同样拒绝这些写操作。管理员在网页上可以正常编辑相册和照片。**没有自动修改任何既有设备的播放列表或来源。**

- 生产位置：登录生产控制台后的「相册」页（`/albums`）。
- 拥有者：管理员账号（`super_admin`，管理员邮箱不在本文重复）。
- 初始内容：25 件，按下列顺序展示；封面为第 1 件《神奈川冲浪里》并已显式保存 `cover_asset_id`。
- 内容：浮世绘、新版画、八大山人与石涛的水墨、梵高油画、NASA/JPL 复古太空海报、WPA 国家公园历史海报、恩斯特·海克尔《自然界的艺术形态》科学插图。
- 选件边界：以能取得足够清晰的原始图像、来源和开放授权可核验为标准进行筛选；没有把文章里的每件候选或三张嵌入式图表/拼贴图一并搬入。授权为检索时来源元数据（The Met / CMA Open Access API 的 CC0/公共领域标记，Wikimedia Commons 来源页的 Public domain 标记）；说明文字保留馆藏、作者、年代、授权和来源网址，不替代法律意见。
- 下载方式：11 件由服务器直接向 The Met / CMA 官方 API 给出的原图地址取回；其余 14 件因服务器出站访问限制在本地向来源地址取回后上传。所有最终图均保存来源网址与原始元数据，上传后的原始文件 SHA-256 与本地最终 JPEG 一致。上架版本统一转为 sRGB 兼容 JPEG，长边不超过 2400 像素，共 22,733,630 字节；原始下载件留在仓库外私有目录，未提交到 Git。

## 作品清单

| # | 作品 | 作者 / 年代 | 上架分辨率 | 原作 / 来源页 | 授权标记 |
| ---: | --- | --- | --- | --- | --- |
| 1 | 神奈川冲浪里 | 葛饰北斋，约 1830–1832 年 | 2400×1613 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/45434) | CC0 1.0 |
| 2 | 凯风快晴（赤富士） | 葛饰北斋，约 1830–1832 年 | 2400×1655 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/36490) | CC0 1.0 |
| 3 | 山下白雨（黑富士） | 葛饰北斋，约 1830–1832 年 | 1969×1336 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/36492) | CC0 1.0 |
| 4 | 大桥安宅骤雨 | 歌川广重，1857 年 | 1648×2400 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/55433) | CC0 1.0 |
| 5 | 鱼石图 | 八大山人（朱耷），1699 年 | 1406×2400 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/41491) | CC0 1.0 |
| 6 | 重阳山水图 | 石涛（朱若极），1705 年 | 1378×1999 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/49183) | CC0 1.0 |
| 7 | 麦田与柏树 | 文森特·梵高，1889 年 | 2400×1910 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/436535) | CC0 1.0 |
| 8 | 鸢尾花 | 文森特·梵高，1890 年 | 2400×1903 | [The Metropolitan Museum of Art 原作/来源页](https://www.metmuseum.org/art/collection/search/436528) | CC0 1.0 |
| 9 | 筑后川的傍晚 | 吉田博，1927 年 | 2400×1620 | [Cleveland Museum of Art 原作/来源页](https://clevelandart.org/art/1930.95) | CC0 1.0 |
| 10 | 雨后的神乐坂 | 吉田博，1929 年后 | 1634×2400 | [Cleveland Museum of Art 原作/来源页](https://clevelandart.org/art/2014.359) | CC0 1.0 |
| 11 | 舞狐 | 小原古邨，1900–1910 年代 | 1252×2400 | [Cleveland Museum of Art 原作/来源页](https://clevelandart.org/art/2016.546) | CC0 1.0 |
| 12 | 宏大之旅 · The Grand Tour | NASA / JPL-Caltech，2016 年 | 1600×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_Grand_Tour.jpg) | Public domain（来源页标注） |
| 13 | 火星 · Mars | NASA / JPL-Caltech，2018 年 | 1600×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_Mars.jpg) | Public domain（来源页标注） |
| 14 | 木卫二 · Europa | NASA / JPL-Caltech，2016 年 | 1600×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_Europa.jpg) | Public domain（来源页标注） |
| 15 | 土卫二 · Enceladus | NASA / JPL-Caltech，2016 年 | 1600×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_Enceladus.jpg) | Public domain（来源页标注） |
| 16 | 开普勒-186f · Kepler-186f | NASA / JPL-Caltech，2016 年 | 1666×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_Kepler-186f.jpg) | Public domain（来源页标注） |
| 17 | PSO J318.5-22 | NASA / JPL-Caltech，2016 年 | 1661×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:JPL_Visions_of_the_Future,_PSO_J318.5-22.jpg) | Public domain（来源页标注） |
| 18 | 黄石国家公园 | 美国国家公园管理局 / WPA 海报艺术项目，1938 年 | 800×1080 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Yellowstone_Natl_Park_poster_1938.jpg) | Public domain（来源页标注） |
| 19 | 大峡谷国家公园 | 美国国家公园管理局 / WPA 海报艺术项目，1938 年 | 722×984 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Grand_Canyon_poster_1938.jpg) | Public domain（来源页标注） |
| 20 | 锡安国家公园 | 美国国家公园管理局 / WPA 海报艺术项目，1938 年 | 723×989 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Zion_National_Park_poster_1938.jpg) | Public domain（来源页标注） |
| 21 | 拉森火山国家公园 | 美国国家公园管理局 / WPA 海报艺术项目，1938 年 | 1776×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Lassen_Volcanic_Natl_Park_poster_1938.jpg) | Public domain（来源页标注） |
| 22 | 马里恩堡国家纪念区 | 美国国家公园管理局 / WPA 海报艺术项目，约 1938 年 | 1782×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Ft_Marion_Natl_Monument_poster_1938.jpg) | Public domain（来源页标注） |
| 23 | 盘水母 · Discomedusae | 恩斯特·海克尔（Ernst Haeckel），1904 年 | 1673×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Haeckel_Discomedusae_8.jpg) | Public domain（来源页标注） |
| 24 | 放射虫 · Phaeodaria | 恩斯特·海克尔（Ernst Haeckel），1904 年 | 1695×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Haeckel_Phaeodaria_1.jpg) | Public domain（来源页标注） |
| 25 | 蛇尾 · Ophiodea | 恩斯特·海克尔（Ernst Haeckel），1904 年 | 1696×2400 | [Wikimedia Commons 原作/来源页](https://commons.wikimedia.org/wiki/File:Haeckel_Ophiodea.jpg) | Public domain（来源页标注） |

## 实现要点

- 可见性与编辑权分离：`is_system` 相册对任何已登录用户可读，`can_edit` 仅管理员/拥有者为真。公开列表还会合并用户自己的相册与协作者从设备共享的相册，但不会把管理员私人相册或私有照片泄漏给普通用户。
- 媒体读取：收入全站公共相册且状态为 `active` 的照片，其详情、缩略图、预览和原图对已登录用户可读；普通用户不能修改、移入回收站、恢复、彻底删除或管理语音。普通用户查看公共照片的详情时，只显示全站公共相册关联，不显示管理员的私人相册或语音备注。
- 设备轮播：设备所有者/管理员可以在「设备 → 共享与相册」里关联公共相册，关联后自动加入轮播来源。新关联到有配置的设备时先 `flush` 新关联，再校验播放来源；调度池只纳入**已关联到该设备**的公共相册作品。取消关联仅移除该设备上的关联和来源，不删除公共相册或其中的照片。静态校验、临时设备端到端验收和浏览器操作均覆盖此路径。
- 普通写接口不变：相册改名、改描述、改封面、增删条目、删除相册，以及照片编辑/删除等仍只允许拥有者或管理员；没有新增让普通用户设置 `is_system` 的入口。

## 验证摘要

- 后端测试：`66 passed`（新增公共相册权限、私有内容隐藏、状态限制、设备代理和新关联 flush 时序的离线回归）；Web `eslint .` 与生产构建通过。
- 生产 API 端到端检查 12 组通过：管理员编辑权、普通用户只读、未登录 401、管理员私人相册/私有照片 404、25 件作品的详情/缩略图/预览/原图可解码且原图 SHA-256 匹配、普通用户写操作 404 且数据未变、普通用户自己设备关联后播放队列 25 件可轮播、取消关联后相册完整、管理员改描述写回并恢复。
- 浏览器实测（桌面 1440×1000、手机 390×844）：普通用户相册列表与详情均见「公共相册」标识、25 张、无编辑/添加/删除/设封面控件；照片详情显示只读说明、可点击的原作来源链接及查看原图，无脚本错误（登录前 `/auth/me` 401 属预期）；管理员可见编辑、添加、设封面等入口并可打开编辑对话框。用普通用户在临时设备的分享面板实际完成「关联到设备」，界面与配置更新成功。
- 验收用临时普通用户、临时离线设备及其会话、审计、配置、关联已清除；正式普通用户、既有设备及其配置未改动。最终相册仍有 25 件 active 作品，显式封面有效。
- 站点后端与网页已发布；本功能为服务端/网页变更，不改变固件协议或显示引擎。逐字的产物与命令证据保存在仓库外私有运维目录。

## 后续运维

- 管理员直接在网页相册详情编辑标题和描述、添加/移出照片、设封面或编辑单张照片的说明/标签；公共状态沿用现有 `is_system` 数据标记。当前网页未提供拖拽排序，顺序由加入相册的先后决定。
- 新增全站默认公共相册属于管理员/运维操作，本次没有为普通用户开放该标记，也没有新增额外的公开相册管理页面。
- 用户在自己的设备中关联后即可轮播；如需更新整机固件，仍按 `firmware/CLOUD_MODE.md` 的备份、应用分区写入与恢复流程执行。
