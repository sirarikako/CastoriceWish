# 开发、验证与发行

环境准备见 [ENVIRONMENT.md](ENVIRONMENT.md)，模块和数据约束见 [ARCHITECTURE.md](ARCHITECTURE.md)。命令均从仓库根目录执行。

## 日常验证

```powershell
npm test
npm run build
npm run verify
```

`verify` 包含 TypeScript 测试、前端构建、主程序 Rust 测试、格式检查和 Clippy；更新助手另行检查：

```powershell
cargo test --locked --manifest-path updater/Cargo.toml
cargo test --locked --manifest-path updater/Cargo.toml --features test-trust
cargo fmt --manifest-path updater/Cargo.toml --check
cargo clippy --locked --manifest-path updater/Cargo.toml --all-targets -- -D warnings
```

画廊 UI 回归使用 `npm run test:pixiv:ui`。Windows 使用项目工具目录中的 Edge WebDriver，Linux 由 WebdriverIO 配置 Chrome 和驱动。自动测试使用合成档案、模拟 HTTP 和隔离目录；测试通过不代表真实账号、实际网络、游戏帧率或所有硬件已经验收。

主程序与助手共用 `public/castorice-buns-icon-simple.png`／`.ico`。涉及图标引用或构建监听时，复用助手 `first_frame`、`startup` 测试，实际确认图像透明度、窗口图标及启动关闭；再在隔离源码副本分别修改 PNG、ICO，核对助手重建、主程序重新嵌入的字节与摘要，并恢复资源。无改动构建应继续命中缓存；不要为此新增同步副本或只检查路径字符串的测试。运行证据保留在 `.qa/`。

## 桌面与实机验收

```powershell
npm run test:desktop -- --exe release/CastoriceWish-Portable.exe
npm run test:desktop:regression
```

桌面测试将 EXE 复制到独立 `.qa/` 目录，原始结果、截图和驱动日志保留在运行目录。交互回归需要系统选图、窗口恢复和关闭等人工操作，不能用页面截图代替全部原生验收。

最终发行 EXE 应实际确认首次启动、读取/导入、保存后重启、异常提示及正常退出。涉及更新时还须确认原名替换、重启、失败恢复和临时文件清理，始终保护 `CastoriceWish_Data`。

实机验收人在自有测试环境中完成以下项目，记录 EXE 摘要、Windows/游戏版本、显示缩放、执行项和结果：

- 先导出记录并备份数据目录；导入后核对游戏、账号、长 ID、服务器时间、重复导入去重和全量导出范围。
- 真实读取时核对成功结果；取消、失效授权或网络失败后已有档案仍有效。不要在日志或截图中保存授权链接、Token 或真实档案。
- GitHub 备份使用自己的专用私有仓库；核对上传、恢复预览、原档案备份和失败保护，不复用他人凭据。
- 星铁 FPS 配置在退出游戏后操作，保留原始备份，实际进入游戏观察帧率并核对恢复。配置值为 120 不等于实测达到 120 FPS。

## 生成发行包

```powershell
. .\scripts\dev-env.ps1
npm run dist
node tests/verify-portable-release.mjs
```

打包前检查 [许可证归档](../licenses/README.md)。正式发行及更新专项打包每次分配一个未使用的新版本号，默认递增第三段（patch，如 0.4.0 → 0.4.1 → 0.4.2）；即使未发布或构建失败，已分配的版本也不重用。较大的版本调整由维护者明确决定。普通 PR、CI 便携验收包不递增版本，以提交 SHA 区分。

[RELEASES.json](RELEASES.json) 的 `latestVersion` 是已知分配版本的下限，`attempts` 是实际本地打包记录，不是公开发行历史。已正式发布的版本以 [GitHub Releases](https://github.com/sirarikako/CastoriceWish/releases) 为准；分配前核对公开标签、源码版本、正式发行工作流中实际进入 Windows 打包阶段的历史（含随后失败或取消的运行）、本地打包记录和已有产物，确保目标高于已分配的版本。不得凭空补写历史打包或验收记录。正式发行完成后，将已知版本下限同步回 main；保留本地实际记录，不将内部运行资料作为公开发行历史提交。

先在源码中预置本次新版本，合并版本准备 PR 后再进行正式打包；脚本会在首次打包时使用尚未占用的预置版本，若已有尝试记录则递增。同步 npm/Cargo/Tauri/PE 版本。禁止通过强制版本参数重用旧版；若打包失败或版本发生变化，先同步新的目标版本至 main，再从对应提交重新打包。

脚本重新获取并校验完整的 PolyxiaBannerData v1 manifest 和双游戏数据，嵌入离线快照，记录来源、生成时间和摘要。产物先在独立暂存目录验证，再写入 `release/`：固定文件名的 EXE、ZIP、中文说明、许可、内部清单和 SHA-256。主程序自动构建并嵌入助手，不另外交付 Setup。

`npm run dist:update-test` 同样会递增版本；产物位于 `release-update-test/<版本>/`，使用独立数据目录并禁用正式下载安装，只用于隔离验收。不能以测试包替代正式发行包。

## 最终产物验收记录

验收报告保存在被忽略的 `.qa/release-acceptance/`，不作为源码文档提交。发布器只接受与当前正式包版本和 EXE/ZIP 摘要一致、桌面验收通过的记录。本地手动发行根据实际运行的 `results.json`、实际界面显示的版本与最终产物整理为以下结构；示意值不是通过证据：

```json
{
  "version": "<本次版本>",
  "executable": { "sha256": "<最终 EXE 的 SHA-256>" },
  "archive": { "sha256": "<最终本地 ZIP 的 SHA-256>" },
  "validation": {
    "desktop": {
      "passed": true,
      "exeSha256": "<实际验收 EXE 的 SHA-256>",
      "uiVersion": "v<本次版本>",
      "checks": [{ "name": "<实际执行项>", "passed": true }]
    }
  }
}
```

云端工作流的原生启动报告为另一种验收模式，见下节；不能替代本地 UI 验收。未执行、失败或跳过的项目不能登记为通过。原始运行证据继续保留在 `.qa/`；发布前还须有 `docs/RELEASES.json` 中对应正式包的成功登记。新工作区不包含旧运行资料，不能借旧版本的记录放行新包。

## 通用正式发行工作流（本地或云端代理）

维护者明确要求正式发行后，代理执行以下流程。普通开发或单纯构建不触发公开发布。

1. 获取最新 `main`，检查未合并 PR、正式发行工作流中已进入 Windows 打包阶段的历史、公开及草稿 Release、标签、版本基准和本地记录。选择高于所有已分配版本的下一 patch（除非维护者指定更大的版本）。在独立版本准备 PR 中同步 `package.json`、`package-lock.json`、主程序和助手 Cargo 版本及相关锁文件；不得将 `RELEASES.json` 的下限提前设成本次待打包版本。确认必要检查通过，仅合并该发行准备 PR。
2. 核对合并后 `main` 对应提交的 CI 成功；如没有对应的运行，可手动触发 `ci.yml`，并核对运行的 SHA。确认涉及真实账号、系统配置、原生 UI 或更新协议的变更已经完成必要人工及专项验收，不能用 CI 启动探针代替这些检查。
3. 在已认证且有 Actions 触发权限的环境运行下列命令（示例版本需替换为本次实际版本）。工作流仅允许从 main 手动触发，固定来源提交，默认 `publish=false` 只生成并上传 Actions 构件，不创建 Release，也不同步 Pages；EXE/ZIP 等构件保留 14 天，有仓库读取权限的 GitHub 登录用户可以下载，不能将其视为私密验收包。需要私密验收时使用本地隔离打包，不上传公开仓库。正式发布需显式指定 `publish=true`。

```bash
gh workflow run release.yml --ref main -f version=0.4.1 -f publish=true
```

4. [正式发行工作流](../.github/workflows/release.yml) 检查来源和未使用版本，Windows 打包后执行实际 EXE 原生启动、关闭、合成档案保留与重启探针，并由现有发布脚本校验发行包、生成公开附件。发布作业与构建作业分离，仅发布作业具备 Release 写权限；核验 Draft 附件后公开并设为 Latest，随后显式触发 Pages 工作流并核验公开更新清单。原生探针不是完整人工 UI、真实账号或升级验收，也未读取关于页的版本。工作流使用独立 `validation.nativeStartup` 报告，记录实测 PE 版本、两次启动日志中的实际版本、EXE 摘要及四项原生检查；发布预检显式使用 `native-startup` 模式核对上述证据。不得填写未经读取的 `uiVersion`，也不得把原生探针当作本地手动发行所需的 UI 验收报告。
5. 核对工作流和公开 Release 的来源提交、版本、附件和 Pages；将 `RELEASES.json` 的已知版本下限同步至实际已分配版本，通过仅版本基准的 PR 合并，不提交构建报告或本地哈希记录。报告 Release、EXE、ZIP、Actions 链接和验证结果。

每次实际进入正式打包或打包专项阶段的运行消耗一个版本。正式工作流以 Windows `package` 作业的 `Allocate version for packaging` 步骤已开始且未跳过为分配标志；仅在预检中失败、输错参数或未进入该阶段的取消运行不占用版本，可修正后重新触发。对已经分配的版本不得重跑打包作业或以同版本重新触发；即使只打包也须在下一次发行前分配更高版本。失败时保留运行和草稿作为证据，先检查实际远端状态，不覆盖附件、不删除旧 Release/Tag。若 Release 已公开而 Pages 同步失败，只修复 Pages 同步并重新核验，不重新打包；未公开的失败草稿由维护者决定后续处理。权限不足或必要人工验收未完成时停止并说明。

## 本地手动发布（备用）

```powershell
npm run release:publish -- --check
```

预检不会上传、打包或执行测试。脚本校对版本、实际 PE、EXE/ZIP 字节、校验文件、发行登记和桌面验收记录，并生成临时公开附件。原始发行文件保持，公开 ZIP 去除内部 `release-manifest.json` 和私有清单信息，保留许可原文。

将正式发行版本预置到源码，并从合并后的对应提交打包。上传前会核对构建提交已合入默认分支，以及该提交的项目版本与发行包一致。

不用通用工作流而改为本地手动发行时，维护者明确决定上传后，先用 `gh auth login --hostname github.com` 登录具备目标仓库权限的账号，再执行：

```powershell
npm run release:publish -- --publish
```

目标固定为 `sirarikako/CastoriceWish`。脚本拒绝同名 Tag/Release，创建 Draft，回下载校验附件；不会自动公开或设为 Latest。发布者在复核后决定正式发布，并同步官方 Pages 备用 `update.json`，核对公开附件摘要。不要为本地构建修改正式更新来源或签名策略；当前策略见 [更新协议](../updater/PROTOCOL.md)。

## 旧发行库迁移（已完成，仅供维护参考）

已完成 0.3.36 → 0.3.38 → 0.4.0 升级验收。后续日常开发和发行仅使用 `sirarikako/CastoriceWish`，不向旧发行库重复发布，也不改动 Legacy 源码。旧发行库保留 0.3.38 过渡包、更新清单及 Pages，以便尚未迁移的用户升级；不删除旧附件或关闭过渡入口。以下为历史迁移操作，仅在维护者明确要求排查或恢复过渡时参考。

旧发行库的已装版本仍从旧地址检查和下载。过渡版使用高于旧库 Latest 和已打包版本的新版本号，先按上文完成一次正式打包及最终 EXE 验收，然后执行：

```powershell
npm run release:publish -- --prepare-bridge
```

命令在 `.qa/release-bridge-*/` 导出 `current` 与 `legacy` 两组附件。两边使用相同的 EXE、ZIP 和 SHA-256 文件，各自的 `update.json` 绑定对应仓库。命令不上传，仅适用于当前使用未签名清单的发行包。

先发布 `current` 到源码仓库，核对 Latest 和匿名下载摘要。源码仓库的 Pages 发布源设为 GitHub Actions。确认其工作流输出的备用清单与 Release 附件一致后，再将 `legacy` 附件作为旧库同版本的最后一次发行，并确认旧 Pages 同步。两边的 Release 说明均指向 [新下载入口](https://github.com/sirarikako/CastoriceWish/releases/latest)。

用旧版正式 EXE 和合成数据验收迁移。在 Windows 上运行 `node --import tsx tests/app-update-public.mjs --bridge --old <旧版目录> --new <过渡版目录>`，两个目录使用对应的 EXE 和 `release-manifest.json`。确认旧版从旧库升级、重启后能查到新库的过渡版、数据保留且更新临时文件清理。旧库继续保留过渡附件和 Pages；归档或关闭入口前须另行确认对尚未迁移用户的影响。后续版本只通过源码仓库发布。若旧版升级验收失败，将旧库先前的稳定版重新设为 Latest 并手动同步旧 Pages。已经升级的用户可使用保留的数据备份恢复，或等待更高版本修复。

## 源码与运行资料

源码仓库只保留当前代码、文档和许可。打包/验收输出、截图、用户数据、凭据及构建产物保存在被忽略的目录；不为每个版本新增文档。迁移到新公开仓库时使用复核后的最新文件集，保留最高版本，旧尝试列表和旧 Git 历史不随源码迁移。
