# 0.1.2 预览版验证摘要

- Windows：Orca 1.4.300 已验证独立状态栏和真实 Costs 刷新；未完成金额逐项对账。
- macOS：仅验证自动化及安装脚本，尚未在 macOS 真机验收。
- 此插件读取组织成本，只估算赠额余额；测试不会调用推理 API。

---

# 0.1.0 验证报告

日期：2026-12-10。项目没有依赖 Codex 额度；未使用用户 API Key、未发送推理请求、未充值、未改账单或现有 Agent 配置。对官方 Costs 路径发起了一次无凭据 GET，返回 HTTP 401，只证明公开路径可达，不能验证授权、账单或余额。

基准源码：Orca v1.4.300，提交 `4599350580d7208ee13806f40d7f7c573b025147`。Linux AppImage SHA-256 `a723be834a8aa63814d2bb1e14526f783dc3e0ccbb26e469d6ee031e4a867ef1`，[发布资产](https://github.com/stablyai/orca/releases/expanded_assets/v1.4.300)一致。

## 证据等级

| 范围 | 结果 |
| --- | --- |
| 官方二进制清单校验 | Linux Orca v1.4.300 AppImage 的 `plugin validate` 和 `plugin check` 接受插件。检查了清单、宿主方法、权限、状态栏、命令与面板资产。CLI 的 check 不渲染该 HTML 面板。 |
| 官方 SDK | 同一官方 Orca 二进制运行 `plugin test .`，28 项通过、1 项 Windows 专属测试跳过；SDK 挂载真实 worker 入口，模拟宿主检查状态栏参数、权限、命令注册与面板 RPC；不是桌面 UI 实测。 |
| 核心模块 | 合成响应测试分页、精确累计、时间边界、缺失数据、错误脱敏、重定向、访问超时、429、校准、金额与阈值。 |
| Worker 生命周期 | 以模拟宿主检查预览、刷新、定时器、缓存、错误退避、重启恢复、告警分档、退出以及凭据轮换。 |
| 面板显示 | Chromium 140 离线模拟宿主验证 358 px 布局、演示、凭据输入清空和官方链接；无外部网络调用。可用 `PANEL_CHROMIUM=/path/to/chromium python test/panel-smoke.py` 重跑（需要 Python Playwright）。不是 Orca 真机界面。 |
| 安装 | macOS 脚本在 Linux Bash 中用隔离 HOME 和 CLI fixture 验证安装/卸载；也将真实产物 staged 后交给 Orca CLI 验证。Windows 脚本另已在 Linux PowerShell 7.6.9 下通过解析、DryRun、StageOnly 与有条件移除的真实文件操作；原生 Windows CLI 和应用未运行。 |
| 真机 | 没有接入用户 Windows；未在 Windows/macOS 真机装载。云端 Orca 桌面启动遇到虚拟显示/Unix socket 权限限制。未证明真实状态栏点击、Windows DPAPI 或 macOS Keychain、真实对账。 |

## Windows 优先验收单

1. 打开本机 Orca 1.4.300+，记下底部原有 Codex 指示和一个既有 OpenCode 会话。安装本插件，核对本地文件路径及批准提示。
2. 不输入 key，选普通、低于 20%、低于 5% 三档演示；检查底栏、点击详情、手动刷新反馈以及打开官方账单。此步骤无需任何 API 费用，且不会用测试数据生成正式通知。
3. 完全退出并重新打开 Orca，核对演示仍在，原有 Codex/Agent 配置、会话与额度控件保持不变。
4. 如需真实自动统计，用户本机录入接收赠额组织的独立 Admin Key。禁止在测试报告收集 Key、余额截图、会话内容或带请求头日志。首次按 README 配置，点击刷新，只使用 GET 成本接口，不发推理请求。
5. 记录插件更新时间、项目筛选关闭的 Usage 截止时间，与同组织 Credit Grants 核对。特别说明边界日的日桶和延迟。核对官方成本统计与组织开销是否一致，赠额估算不要求逐分等于官方；录入人工校准后确认来源标识变化。若金额不匹配，保留不确定性，不用猜测值填补。
6. 模拟断网或等待自然网络错误时确认只显示旧数据/未知；恢复后只读刷新。再次重启确认数据留存。低额只用演示验证分档，不刻意花费制造低额。
7. 卸载前移除密钥，撤销插件独立 Admin Key，卸载插件并确认其他控件、设置与会话原样。macOS 用同样验收门槛，并核对密钥链未要求开放给其它应用。

通过这些真实条件后，再把预览标为正式版；除非明确要求，不向公共插件市场发布。
