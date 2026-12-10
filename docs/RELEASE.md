# 维护与发布

- 本仓库发布 0.1.2 预览版源码，不等于上架 Orca 社区目录，也不是正式验收版。
- 安装用当前仓库源码目录，不需要私有 Git 历史或额外依赖。
- 每周关注 Orca stable 及 manifest/host API，主要是状态栏、worker 常驻、面板打开、通知和 OS 密钥库；关注 OpenAI 官方 Costs API 和赠额说明。只有文档确认接口存在才可改为真实赠额余额，不使用未公开接口。
- 兼容修复先运行 `npm test`、`orca plugin validate .` 和 `orca plugin test .`，至少在目标 Windows Orca 做一次离线重启和面板测试。风险变更需重新查看授权说明，不自动为用户安装。
- 正式发布门槛：Windows 真机和账单对账通过，macOS 真实安装和 OS 加密功能验证。不同系统或版本的测试结论不互相替代。
