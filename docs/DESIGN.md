# 技术决策（2026-12-10）

## S0：接口与版本

- [Orca v1.4.300 固定版本](https://github.com/stablyai/orca/releases/tag/v1.4.300)的[清单](https://github.com/stablyai/orca/blob/v1.4.300/docs/reference/plugin-manifest.md)正式支持 `contributes.statusBarItems`。使用独立 ID，不接管内置 Codex/OpenCode 额度。没有必要 patch 主程序。
- [Host API](https://github.com/stablyai/orca/blob/v1.4.300/docs/reference/plugin-host-api.md) 和 [插件编写说明](https://github.com/stablyai/orca/blob/v1.4.300/docs/reference/plugin-authoring.md)：使用独立可信 worker、隔离面板、插件私有 storage、OS keyring-backed secrets。面板不能直接联网，统计请求由 worker 发出。通过 Orca 自身的插件授权确认，不开启全局弱安全设置。
- 对照 [Usage Status Bar 社区插件](https://api.onorca.dev/plugins/jajaspider/orca-usage-statusbar) 与 [Orca 内置 Usage Tracking](https://github.com/stablyai/orca/blob/v1.4.300/docs/site/content/docs/agents/usage-tracking.mdx)：现有产品面向 Agent 登录配额；没有发现它们提供所需的 ChatGPT Pro API 赠额读取。复用 Orca 官方扩展点，不引入第三方代码。
- OpenAI [Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) 是组织级 GET、USD 日聚合、分页，需要同一赠额组织的独立 Admin API Key，而不是 OpenCode project key。未找到文档支持的赠额余额或赠额归因读取 API；[Credit Grants](https://platform.openai.com/settings/organization/billing/credit-grants) 是核对来源。账期按[订阅续费周期](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)，不是自然月。手动填写实际生效/失效时间，不因到期自动生成新赠额。
- [OpenAI 用量文档](https://help.openai.com/en/articles/10478918-reviewing-api-usage-and-costs)区分用量统计、信用额度与结算。组织级成本包含其他项目开销，不等于只统计 OpenCode，数据延迟、截断日期、免扣项目、退款、更正和多笔赠额均可能让估算偏离实际。按对应周期和同一组织比较。
- 未找到或使用未公开的账单接口，不读 Cookie。没有推理、充值、账单写请求。证书校验保持默认，不接受重定向。

## S1：数据模型

带时区的 `cycleStart`（含）和 `cycleEnd`（不含），USD 赠送总额、可选组织 ID、可选校准（官方余额 + 观察时间，可附同一统计范围下的成本基线）。引擎返回周期、官方成本统计值、估算已用赠额/余额/比率、来源标签、更新时刻和分档；密钥不在该结构内。

1. 未配置或成本不可读且无手动快照：未知，不显示为 0。
2. 成本可读：赠额 − 同组织当期成本，限制在 0 到赠额之间。计算结果为估算，不能替代账单。
3. 手动填入官方余额及观察时刻：显示「手动快照」，不是实时值。也填成本基线时，后续仅减去新增成本，显示「校准估算」。若报告数据被修正，余额可上调，仍受原始赠额约束。
4. 到期：不跨期复用缓存或校准；核对新赠额后手动登记。有网络错误时旧数据只可标为缓存，更新时间不前移；告警按阈值变化去重。

## 权限与威胁边界

Orca `trusted-worker` 是有本机 Node 权限的插件，不能把其平台审查提示误称为系统沙箱。OpenAI Admin Key 是管理凭据，即使插件代码只执行只读 GET，也不能把该 key 称为只读密钥。只运行自己审阅过的固定版本，且仅当 Orca 的 OS 级保护可用才保存。凭据不使用环境变量、不传给 dot、不进配置或日志、不共享给其他插件。插件停用或卸载前先清除插件凭据；不再使用时在官方 Admin Keys 页面撤销**该插件独立密钥**，而不是撤销现有 OpenCode 的 key。生产环境不要用 Electron 的测试调试参数。
