# CastoriceWish 更新助手

独立 Windows x64 Rust/Win32 程序，验证主程序交付的任务，在原进程退出后原位替换 EXE、重启并处理失败恢复。助手使用原生窗口，不依赖 React、Tauri 或单独的 WebView2。

## 构建与测试

在仓库根目录、具备 [开发环境](../docs/ENVIRONMENT.md) 的 PowerShell 中执行：

```powershell
. .\scripts\dev-env.ps1
.\updater\tools\build.ps1
cargo test --locked --manifest-path updater/Cargo.toml
cargo fmt --manifest-path updater/Cargo.toml --check
cargo clippy --locked --manifest-path updater/Cargo.toml --all-targets -- -D warnings
```

独立正式助手输出为 `updater/target/x86_64-pc-windows-msvc/release/CastoriceWish-Updater.exe`。正常发行由主程序构建自动生成并嵌入助手，不手工替换正式包内助手。隔离测试和工具见 `tests/`、`tools/`；`test-trust` 只用于 Debug 测试，不得用于正式交付。

助手与主程序共用仓库 `public/castorice-buns-icon-simple.png` 和 `.ico` 原始资源。独立构建助手也须保留这两个公共文件、根 `package.json` 和 `src-tauri/src/update_trust.rs`；两个构建脚本均监听公共图标变化，主程序会重建并重新嵌入助手。

## 更新生命周期

主程序在 EXE 同级准备本次唯一的 `.目标文件名.update-session-UUID` 工作目录，下载并验证新程序、写出内嵌助手和任务。助手在隐藏状态绘制完整首帧，再显示窗口并通知就绪；主程序确认后正常保存退出。就绪等待失败保留主界面，不以固定延时猜测成功。

助手核对原进程身份、双方版本和摘要、PE、路径及事务，等待旧进程退出后替换，并按原文件名重启。启动进程和短暂未退出不代表应用级健康确认。

每次重新下载更新包，不跨次复用程序更新清单或下载缓存。成功、取消、稍后、下载/保存失败及回滚完成后清理归属明确的工作资料；主 EXE 的早期清理模式等待助手退出后清理助手自身，不额外落地清理程序。

中断或文件被占用时先验证和恢复有效副本，再清理；不能删除仅存的恢复副本，不能虚报清理成功。`CastoriceWish_Data` 和用户已有备份不属于更新临时文件。

## 协议与信任

任务、字段、窗口就绪和恢复边界见 [PROTOCOL.md](PROTOCOL.md)。主程序和助手共同编译 `src-tauri/src/update_trust.rs`；**当前正式 Ed25519 验签关闭**，版本/摘要/路径等检查仍生效，它们不证明发布者身份。更改策略须同时验证两端。

发行和最终 EXE 验收见 [开发与发行](../docs/DEVELOPMENT.md)，分发许可见 [NOTICE](../NOTICE.md) 与 [许可证归档](../licenses/README.md)。
