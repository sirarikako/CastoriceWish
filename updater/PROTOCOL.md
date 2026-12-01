# 更新助手任务协议 v1

本协议对应 `src/job.rs`、`src/replace.rs`、`src/session.rs` 和 `src/startup.rs`，由主程序原生更新编排生成任务，不直接接受页面提供的当前程序身份。

## 调用与窗口交接

```text
CastoriceWish-Updater.exe --job <job.json绝对路径> [--ready-event <本次随机事件名>]
```

只接受上述参数顺序，不接受任意启动命令或重启参数。事件名格式为 `Local\CastoriceWishUpdaterReady-<UUID>`；助手完整首帧提交且窗口显示后通知。主程序最多等待 15 秒，助手提前退出或超时则保留主界面。事件在内存中交接，不落地握手文件，也不代表安装或应用健康确认。

## job 字段

JSON 使用 camelCase，拒绝未知字段，大小不超过 64 KiB。

| 字段 | 约束 |
|---|---|
| `protocolVersion` | 整数 1 |
| `currentVersion`、`targetVersion` | 不带 v 前缀的正式 SemVer，无 prerelease/build；目标严格递增 |
| `originalExe` | 当前运行 EXE 的本地盘符绝对路径，保留其合法自定义文件名 |
| `stagedExe` | 待安装普通文件的绝对路径，不能等于原路径 |
| `sha256` | 新文件 64 位小写十六进制 SHA-256，与 payload 一致 |
| `process.pid` | 旧主程序非零 PID；助手拒绝自身 PID |
| `process.creationTime` | Windows FILETIME 的十进制字符串，不能用 JSON 浮点数传输 |
| `restart` | 必填布尔值；启用时在原路径无附加参数重启 |
| `ephemeral` | 新任务为 true；省略时按 false 兼容旧任务 |
| `authorization.payload` | 必填，结构见下文 |
| `authorization.keyId`、`authorization.signature` | 当前可省略；恢复验签后须符合编译内置信任策略 |

`ephemeral: true` 时 staged EXE 位于目标同级、与目标文件名绑定的 `.目标文件名.update-session-UUID` 目录，目录包含本次会话、助手、job 和事务。旧固定事务目录仅作兼容恢复，不用于新的下载任务。

路径必须使用有效 Unicode 和反斜杠，长度按 UTF-8 字节计不超过 220。拒绝 UNC、设备命名空间、ADS、相对分量、空分量、尾点/空格、控制字符和保留设备名；路径分量不得为 `CastoriceWish_Data`。沿途目录及文件拒绝不允许的重解析点，受保护文件拒绝硬链接。助手以调用者现有权限运行，不提权。

完整结构示意见 [job.example.json](job.example.json)。其中版本、路径、PID、摘要和大小仅为占位，不能直接安装。

## payload 与签名

payload 包含 `product`、`platform`、`channel`、`currentVersion`、`targetVersion`、`currentSha256`、`targetSha256`、`targetSize`。正式值分别为 `CastoriceWish`、`windows-x86_64`、`production`；摘要为 64 位小写十六进制，目标大小为 1 KiB 至 512 MiB，版本和摘要与 job/实际文件一致。

主程序与助手共用 `../src-tauri/src/update_trust.rs`。当前 `RELEASE_SIGNATURE_VERIFICATION_ENABLED=false`，不验证签名，`signatureVerified=false`；不能把 SHA-256 或可伪造的 PE 元数据描述为发布者签名认证。正式公钥和 Key ID 保留在编译内置表中，不允许从文件、网络、job 或环境变量添加信任。

恢复签名校验时使用严格 Ed25519，签名针对 UTF-8 字节：首行 `CastoriceWish.UpdateAuthorization.v1`，随后依次为上述八个 payload 字段的值，每行 LF，末尾 LF，无 BOM、额外空格或 JSON 序列化。大小使用十进制。实现以 `Payload::signing_bytes()` 为准；签名为 128 位十六进制编码。

轮换通过不同 Key ID 的编译内置公钥表完成，需重新构建并验证两端；生产私钥不进入源码、job、程序资源或运行日志。隔离测试通道和测试密钥不用于正式发行。

## 替换、恢复与结果

旧进程仍存在时同时核对 PID、创建时间和映像路径，等待最多 120 秒。权限或身份不符则停止，不强杀旧程序；替换前另检查目标路径没有其他运行实例。双方 EXE 校验实际大小/摘要、x64 PE、产品和内部版本。

事务经过准备、安装、启动和完成/回滚阶段，保留经校验的原 EXE 副本。失败按实际文件和事务状态恢复，不能用空档或未验证副本覆盖。改名后仍在原路径按原名更新，兼容旧完成事务时也要重新校验本次双方文件。

退出码 0 表示助手操作成功，非 0 表示失败；重启进程及短暂提前退出观察不构成应用级健康握手。一次性目录在成功或恢复完成后清理，助手自身由原 EXE 的清理模式回收；异常中断、持续占用或恢复未完成时不能宣称无残留。数据目录及用户备份始终保留。
