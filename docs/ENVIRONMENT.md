# 开发环境

CastoriceWish 是 Windows x64 桌面程序，使用 Tauri 2、React、TypeScript 和 Rust。

## 环境要求

- Windows 11 x64、Microsoft Edge WebView2 Runtime。
- Node.js 24 和 npm；使用仓库中的 `package-lock.json` 安装依赖。
- Rust stable MSVC 工具链、Visual Studio C++ Build Tools 的“使用 C++ 的桌面开发”和 Windows SDK。

在仓库根目录的 PowerShell 中运行：

```powershell
. .\scripts\dev-env.ps1
npm ci
npm run desktop:dev
```

`dev-env.ps1` 加载系统 Rust/MSVC，也支持项目 `.tools/msvc` 中已准备好的便携工具链。`scripts/启动程序.cmd` 是相同开发入口的便利包装，不是发行程序。

## 验证环境

普通前端测试和构建使用 `npm test`、`npm run build`；包含主程序 Rust 检查的命令为 `npm run verify`。助手测试和最终 EXE 验收见 [开发与发行](DEVELOPMENT.md)。

桌面测试使用外部 WebDriver，将 `tauri-driver.exe` 放在 `.tools/bin/`，将与本机 WebView2 Runtime 版本匹配的 `msedgedriver.exe` 放在 `.tools/edge-driver/`。涉及系统选图、窗口焦点和真实画面的验收需要可交互的 Windows 桌面。

正式打包要求 `rustc --version` 与 `licenses/inventory.json` 的 `rustVersion` 一致。改变工具链、依赖或内嵌代码后，按 [许可证维护说明](../licenses/README.md) 重新审查归档；不要绕过完整性检查。

`npm run dist` 和 `scripts/打包Windows.cmd` 会递增发行版本、联网刷新卡池快照并生成便携包。日常编译不使用它们。
