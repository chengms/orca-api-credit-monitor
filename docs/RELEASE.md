# 维护与发布

- 本仓库发布预览版源码，不等于上架 Orca 社区目录，也不是正式验收版。
- 安装用当前仓库源码目录，不需要私有 Git 历史或额外依赖。
- 每周关注 Orca stable 及 manifest/host API，主要是状态栏、worker 常驻、面板打开、通知和 OS 密钥库；关注 OpenAI 官方 Costs API 和赠额说明。只有文档确认接口存在才可改为真实赠额余额，不使用未公开接口。
- 兼容修复先运行 `npm test`、`orca plugin validate .` 和 `orca plugin test .`，至少在目标 Windows Orca 做一次离线重启和面板测试。风险变更需重新查看授权说明，不自动为用户安装。
- 正式发布门槛：Windows 真机和账单对账通过，macOS 真实安装和 OS 加密功能验证。不同系统或版本的测试结论不互相替代。


## 发行包（0.1.4 起）

在打包前核对提交和版本，运行 `npm test` 和 Orca 清单检查。运行 `node scripts/build-update.mjs /absolute/output/orca-api-credit-monitor-update.json` 只从源码生成更新资产；不得从本机安装、插件配置或加密文件打包。将它和 ZIP 一起附在对应版本的 GitHub Release，保留固定资产名；核对 GitHub API 元数据中的 SHA-256、长度、标签及源码提交。只上传 ZIP 的旧 Release 仍可查看，不作为自动安装源。不得通过移除 SHA、降低检查或自动批准来发布。

插件的「下载并安装」是用户触发的本地升级，非 Orca 全局自动更新。真正验收先做无真实密钥的隔离 Windows 实例：旧版检测、官方 CDN 下载、错误包拒绝、Orca 审查、确认后升级、重启、回滚；不能用单元测试替代。
