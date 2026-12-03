# UIGF v4.2 官方验证资料

`uigf-v4.2.schema.json` 为官方文件原文，未删改规则，测试不依赖网络。

- 标准：[统一可交换抽卡记录标准 v4.2](https://uigf.org/zh/standards/uigf.html)。
- 上游：[UIGF-org/UIGF-org.github.io](https://github.com/UIGF-org/UIGF-org.github.io)。
- 文件：[docs/.vuepress/public/schema/uigf.json](https://github.com/UIGF-org/UIGF-org.github.io/blob/9570eeecd1bf4b60734274afbe72e82ff9c789d4/docs/.vuepress/public/schema/uigf.json)。
- 固定提交：`9570eeecd1bf4b60734274afbe72e82ff9c789d4`（UIGF 4.2，2026-01-24）；2026-10-31 获取并确认与 main 当前文件一致。
- 原文 SHA-256（UTF-8、LF）：`94910b6f8442e22fadf608f1963e42de390c9d1bfdf182d978b4448fbf1f26c1`。
- 许可证：[UIGF-LICENSE.txt](UIGF-LICENSE.txt)，保留上游 MIT 声明。

测试复用已有 Ajv 的 draft 2020-12 实现。官方 `hk4e_ugc` 数组含对象关键字，故使用 `strict: false` 编译原文；不对官方 Schema 做本地“修正”。本程序仍只交换已支持的原神和星铁记录，没有新增其他游戏。

官方 Schema 允许额外属性，因此“仅导出标准字段”由另一组递归白名单断言检查，白名单从该 Schema 的 `properties` 读取，避免将应用要求冒充官方验证规则。目录内 `.gitattributes` 固定 Schema 为 LF，保证 Windows Git 检出后仍与上游原文指纹一致。

[uigf-v4.2-minimal.json](uigf-v4.2-minimal.json) 同时用于回归和 Windows 人工验收。文件只使用官方必填字段，含两个游戏、各一条未知物品记录、相同的合成 UID 和 19 位记录 ID，以及各自的时区。
