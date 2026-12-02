<p align="center">
  <img src="public/castorice-buns-icon-simple.png" alt="CastoriceWish App 图标" width="128">
</p>

# CastoriceWish

一款基于 Tauri 2、React、TypeScript 和 Rust 的 Windows 原神／崩坏：星穹铁道抽卡记录工具。

**非官方项目**，与米哈游／HoYoverse、Pixiv、Enka.Network 无隶属关系。

## 功能

- 读取和导入双游戏抽卡记录，支持 UIGF 4.2 导入／导出。
- 多账号管理、保底和抽卡统计、卡池数据查询及基于物品 ID、时间和卡池类型的 UP 校准。
- 从 [PolyxiaBannerData](https://github.com/sirarikako/PolyxiaBannerData) 获取公开卡池数据，内置离线备用快照。
- 按需加载官方物品图片与 Enka 光锥图片，Pixiv 画廊支持随机展示、换一批及本地缓存。
- GitHub 私有仓库备份、应用自动更新、主题自定义和星铁 120 FPS 本地配置工具。

## 下载

Windows 便携版请前往 [CastoriceWish Releases](https://github.com/sirarikako/CastoriceWish/releases/latest)。

解压后运行 `CastoriceWish-Portable.exe`，将程序放在有写权限的位置。需要 Windows WebView2 Runtime；用户数据默认保存在程序旁的 `CastoriceWish_Data` 中。升级时保留该目录。

## 使用

首次使用可读取游戏记录，或导入已有的 UIGF 文件。升级或移动程序时，请保留整个 `CastoriceWish_Data` 目录，避免让新旧程序同时写入同一份档案。

## 从源码运行

在 Windows 11 x64 安装 Node.js、Rust MSVC 工具链、Visual Studio C++ Build Tools / Windows SDK 后：

```powershell
. .\scripts\dev-env.ps1
npm ci
npm run desktop:dev
npm run verify
```

也可使用 `scripts/启动程序.cmd` 启动开发程序，使用 `scripts/打包Windows.cmd` 生成发行包。

完整环境要求见 [开发环境说明](docs/ENVIRONMENT.md)，验证、打包与发布见 [开发与发行](docs/DEVELOPMENT.md)，数据规则见 [架构说明](docs/ARCHITECTURE.md)。`npm run dist` 会递增版本并重新获取卡池快照，不要把它当作普通编译或测试命令。

## 数据与外部服务

卡池数据默认来自 [PolyxiaBannerData](https://github.com/sirarikako/PolyxiaBannerData)，并按照其自身许可使用。图片和昵称使用米哈游／HoYoLAB、Enka.Network 等公开接口；Pixiv 画廊所展示的作品属于对应作者及权利人。详情见 [数据与资源来源](docs/SOURCES.md)。

## 许可证

本项目贡献者有权授权的源代码和自有资源采用 [MIT License](LICENSE)。**原神、崩坏：星穹铁道相关素材、游戏图标、Pixiv 作品及其他第三方内容不因此获得 MIT 授权。**

第三方代码许可证及素材的版权边界见 [第三方资源与版权说明](NOTICE.md) 和 [许可证归档](licenses/README.md)。项目不提供游戏厂商、Pixiv 作者或其他权利人的独立授权。
