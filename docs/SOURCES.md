# 数据与资源来源

本页说明当前应用使用的数据源和第三方资源。项目 MIT 的覆盖范围及未确认授权的游戏图标见 [NOTICE](../NOTICE.md)。

| 来源 | 当前用途 | 许可与权利边界 |
|---|---|---|
| [PolyxiaBannerData](https://github.com/sirarikako/PolyxiaBannerData) | 原神／星铁卡池 public/v1 JSON | 依照数据仓库自身许可；引用的游戏内容权利仍归相应权利人 |
| 米哈游国服公开物品目录 | 原神角色／武器与星铁角色图片及标识 | 官方接口可访问不代表素材已获得 MIT 或其他自由再分发许可 |
| HoYoLAB 公开物品目录 | 官方国服目录缺项或下载失败时的备用数据 | 服务条款、角色与物品素材版权另行适用 |
| [Enka.Network](https://enka.network/) | 账号昵称、静态角色／武器／光锥资料，以及星铁光锥完整图 | 遵守其 API 缓存、User-Agent、限流规则；游戏素材版权归原权利人 |
| [Pixiv](https://www.pixiv.net/) | 用户本地的画廊作品搜索、展示及缓存 | 作品版权归各作者等权利人；不受本项目 MIT 许可证覆盖 |
| [GitHub](https://github.com/) | 卡池读取、程序更新、可选的私人数据备份 | 遵守 GitHub 服务及 API 条款；托管不改变文件自身授权 |

## 来源记录

- 现行游戏图标的原始页面、URL 与摘要见 [游戏图标清单](../public/game-icons/provenance.json)；两张图标保留原图，不属于项目 MIT，尚未确认覆盖源码与应用再分发的明确授权。
- 历史内置物品图的来源和摘要见 [头像来源清单](../public/avatars/provenance.json)，当前不再内置这些物品图；Enka 目录固定来源见 [星铁元数据来源](../public/avatars/starrail-source.json)。保留的 CurrentBannerWatcher、hsr-warp 许可位于同目录，项目 MIT 不替代其声明。
- public/v1 Schema 的固定仓库提交和摘要见 [Schema 来源](../src/core/schemas/source.json)。UIGF 4.2 测试 Schema 的精确上游提交、摘要和 MIT 原文见 [测试夹具说明](../tests/fixtures/README.md)。
- 新档案不附带主题背景。推荐背景按钮仅打开 [八城惺架《マダム・キャストリス》原帖](https://x.com/yashiro_seika/status/1974444435686748276/photo/1)，由用户自行取得并选择本地图像；仓库不分发该插画。

## 图片分发

- 应用使用的自制 AI 图标及插画由项目维护者提供；如果图片涉及第三方角色或设定，这部分第三方权益不会由本项目重新授权。
- `public/game-icons/genshin.png` 来自 SteamGridDB 记录的原神图标，`public/game-icons/starrail.png` 来自米哈游官方 CDN；文件的来源和摘要记载在 `public/game-icons/provenance.json`，这些游戏图标不属于项目 MIT 授权。
- 物品图片主要运行时按需获取并缓存。Pixiv 作者作品不应未经授权打包为项目素材。

## 应用自带图像

应用图标由维护者提供的 AI 制作图像生成，文件为 public/castorice-buns-icon-simple 系列。首页无卡池插画 public/no-up-banners.png 为维护者提供的 ChatGPT 图像，原样保留透明度。画廊占位 src/assets/castorice-dozing.png 来自维护者提供的参考 JPG，经生成式背景提取为透明 PNG 后等比缩小至 320×320；这不是逐像素去底。参考图的原始作者与独立再分发授权未由这段处理过程证明，不因此视为项目拥有全部图像权利。

| 当前文件 | SHA-256 |
|---|---|
| public/castorice-buns-icon-simple.png | 3da63cf892c5359cdf02d370937b7efe4bde6faa5ad4da11b18bdc12eacdba88 |
| public/castorice-buns-icon-simple.ico | 0b6ed0fce5c08733985e9ef17448bb8d8b8b08caa5de88fbcc94f41662cf3e96 |
| public/no-up-banners.png | 94bcc5ab69c8a6b09c2e0c3f7fd83e663e2e87a6af1f28402892050a4699feda |
| src/assets/castorice-dozing.png | 5012327e42f17aafc2afa87cde240c7eba2eae9c27809b055af768f384304139 |

涉及第三方角色形象、游戏内容及在线作品的权益仍归相应权利人。图像来源说明和处理记录不构成第三方授权。

主程序与更新助手直接引用上述公共 PNG／ICO，不保存助手专用副本；去重保留公共文件原始字节，减少源码资源 1,436,521 字节（约 1.37 MiB），不代表发行 EXE 会减少相同体积。

## 外部规范

- [Enka API 文档](https://github.com/EnkaNetwork/API-docs)
- [GitHub REST API 文档](https://docs.github.com/en/rest)
- [UIGF 标准](https://uigf.org/)

详情请参考仓库源代码及各外部服务的最新服务条款。以上是来源说明，不构成来自第三方的内容再分发许可。

## 第三方软件

发行通知、许可选择和精确源码来源见 [第三方软件归档](../licenses/README.md)。JSZip 使用 MIT 分支；MPL 文件继续适用 MPL-2.0。ExcelJS Node 安装链中的 `buffers@0.1.1` 缺少许可依据，但未进入已核对的浏览器构建；该结论不等于为它授予 MIT。
