# 第三方软件许可证归档

`THIRD-PARTY-NOTICES.txt` 是针对当前锁定依赖、Windows x64 MSVC 默认生产配置审查的分发通知。它与项目 MIT、NOTICE 及 `public/avatars/LICENSE*` 一起由 `scripts/release-licenses.mjs` 原样纳入发行包的 `资源许可.txt`。它不授予游戏图标或在线作品的再分发权利。

`inventory.json` 记录逐组件用途、上游许可表达式、选择的许可分支、正文摘要及来源。没有把所有安装依赖都视为发货组件，也没有用项目 MIT 替代第三方许可。

## 范围与证据

- Vite 的正常生产模块图包含 React、React DOM、scheduler、Lucide、Tauri API、ExcelJS、JSZip 共 7 个 npm 包。ExcelJS 实际入口为 `dist/exceljs.min.js`，其中另外识别到 72 组内嵌来源（有重复包的不同路径／版本）。外层模块图不能代替内嵌代码审查。
- 生成的卡池 schema 校验器另内嵌 `ajv/dist/runtime/ucs2length.js` 和 `ajv-formats/dist/formats.js`；esbuild 输入清单与生成结果逐字节核对，两项 MIT 正文另行归档。它们虽然在 npm 中标记 dev，部分代码实际发货。`inventory.generatedSchema` 固定该证据，后续产物变化必须重新审查。
- ExcelJS 的上游构建没有提供锁文件。归档中的内嵌包版本是与 sourcemap 源码相符的 **source-equivalent** 版本，不声称恢复了上游实际安装版本。比较忽略排版、注释与括号，并核对 Babel 的顶层 `this` 变换；fast-csv 另有 4 个文件的默认参数、箭头函数及 rest 参数变换，经差异复核。来源逐文件摘要保存在 inventory 中。
- ExcelJS 内嵌 JSZip 3.10.1 与直接使用的 JSZip 3.10.2 均选择 MIT 分支，保留完整 MIT 正文与四名作者的版权行。二者的内层 Browserify 图还包含 lie、immediate、pako、setimmediate；pako 的 MIT 与 Zlib 声明同时保留。
- `buffers@0.1.1` 属于 ExcelJS Node 入口的安装链，在已核对的浏览器产物中没有源码。它缺少许可依据的事实仍保留；归档没有将它标成 MIT，也没有重新分发它的源码。`buffer`（单数）是另一项具有 MIT 正文的浏览器组件。
- Lucide 的 ISC 正文明确归属部分图标于 Feather（MIT）；保留该版权行，并补入 Feather 上游 MIT 全文。补充正文的标签仅说明取证来源，不声称恢复了内嵌 Feather 的版本。
- Cargo 根据两个项目的锁文件、目标平台和 `normal,build` 依赖图选取 290 个第三方 crate。236 项是主程序／内嵌助手的运行候选，54 项只用于构建或过程宏。保留后者通知以覆盖生成代码中的可能内容；运行候选也不等于链接器保留了整个 crate。
- `alloc-stdlib`、`webview2-com`、`webview2-com-macros`、`webview2-com-sys` 的缺失正文取自 `.cargo_vcs_info.json` 指定的精确提交。selectors 原文件头明确指向 MPL-2.0，补入 Mozilla 官方正文。其他 AND 组合与 Unicode、ring/BoringSSL、嵌套 NOTICE 均保留，不只收集顶层 MIT。
- MPL 的 cssparser、cssparser-macros、dtoa-short、option-ext、selectors 均未修改；每项通知提供可免费获取的精确 `.crate` 源码地址与 SHA-256。文件级 MPL 权利和告知义务继续适用，参见 [Mozilla 正文](https://www.mozilla.org/MPL/2.0/)及[官方 FAQ](https://www.mozilla.org/MPL/2.0/FAQ/)。
- WebView2 Rust 封装的 MIT 不覆盖所有 SDK 文件。静态加载器与 Microsoft.Web.WebView2 1.0.3800.47 官方 NuGet 包逐字节一致，另保留该包完整 LICENSE / NOTICE。SDK 的大范围聚合 NOTICE 包含未发货的工具组件，不能据此宣称它们均进入 EXE。系统 Evergreen Runtime 不随包分发。
- Rust 标准库的完整上游 library 通知单独保留，来自当前工具链的 `COPYRIGHT-library.html`，仅转为纯文本；它也保守包含目标平台未使用的标准库部分。工具链变化需重新核对。

## 更新与验证

先运行 `npm ci`、Cargo 锁定依赖解析及 `node scripts/prepare-third-party-notices.mjs`。后者输出 **DRAFT** 与缺口清单，退出码 2 表示存在缺口；不能直接改名作为正式通知。

运行 `npm run build`、`node scripts/audit-frontend-licenses.mjs`，核对 `.qa/frontend-license-audit/report.json` 的实际输出摘要、Vite 模块和 ExcelJS 内嵌来源。更换依赖、预打包代码、目标或功能后重新审查来源与适用许可，再更新归档和 inventory。新的安装依赖不一定发货，但必须解释排除依据。

`createResourceLicenses(root)` 在打包递增版本之前校验通知摘要、npm/Cargo 锁定依赖、内嵌输入及 Rust 版本；不匹配即停止，不能静默省略通知。正式构建后再次审查前端，并要求审查后的磁盘产物与原生构建所用文件逐字节一致。仅根包发行版本递增不触发依赖归档失配。

回归：`npx tsx --test tests/release-licenses.test.ts`；浏览器 XLSX：`node --import tsx tests/browser-xlsx-licenses.mjs`（需要匹配系统 Edge 的驱动，可通过 `CASTORICE_EDGE_DRIVER` 指定）。测试仅使用合成资料及独立 `.qa/` 目录。许可拼接可单独调用共享函数写入隔离目录，无须运行会递增版本的 `package.mjs`。
