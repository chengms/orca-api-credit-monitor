# Orca OpenAI API 赠额监控

**0.1.5 预览版 · Orca 桌面 1.4.300 或更新 · Windows 优先，提供 macOS 安装脚本**

在 Orca 底部增加独立的 **API 赠额**。不会替换内置 **Codex** 用量，也不读取或修改 Codex/OpenCode 登录、模型和会话。安装后可先用离线演示，不需要密钥、余额或付费调用。已在 Windows 的 Orca 中验证真实刷新；macOS 真机和官方账单对账尚待完成，详见 `docs/TEST-REPORT.md`。

## 先安装、再用演示验收（不需要密钥）

在 Orca 的 About 中确认版本至少 1.4.300，先打开 Orca 桌面应用。下载本仓库源码 ZIP 并解压到普通文件夹，或克隆本仓库。已有可用的本地安装不必重装；不要把 Git URL 安装当作本地安装的原位升级，它可能使用不同的插件身份。不要在 WSL 或远程机安装到错误的 Orca 实例。

**Windows / PowerShell：**

```powershell
.\scripts\install-windows.ps1 -DryRun
.\scripts\install-windows.ps1
```

若 Orca CLI 未加入 PATH，给脚本提供**本机受信任的 Orca CLI**，例如 `-OrcaCli 'C:\…\resources\bin\orca.exe'`。脚本会说明找不到或本地应用未运行，不会改 PATH，也不修改 PowerShell 策略。若公司策略禁用脚本，不要绕过；在 Orca Settings → Plugins 通过本地文件夹安装，选解压后含 `orca-plugin.json` 的项目文件夹。正式本地文件夹安装不可用时，可用 Development folders 添加该文件夹，保留路径、手动批准。

**macOS / Terminal：**

```bash
bash scripts/install-macos.sh --dry-run
bash scripts/install-macos.sh
```

若脚本找不到 CLI，用 `--orca-cli '/Applications/Orca.app/Contents/Resources/bin/orca'`（以实际安装路径为准）。不要给脚本 sudo，也不要关闭 Gatekeeper。

安装弹出 Orca 插件权限审查时，只批准你刚下载、核对过的版本。CLI 若只打印待审批指纹，请照 Orca 当场打印的命令核对并批准，不要复制他人给的指纹。此插件会获准维护自己的存储、加密凭据和桌面通知。若状态栏按钮未弹出面板，可从 Orca 右侧栏打开「OpenAI API 赠额」，或在命令面板搜索「打开 OpenAI API 赠额详情」。

打开详情 →「离线演示与计算说明」，依次选正常、低于 20%、低于 5%，确认状态栏的 **API 演示**、数字和分档有变化；关掉再开 Orca，确认演示和现有 Codex 额度都仍可用。演示不会发送实际额度通知；可随时切回实际模式。

## 真实配置：两种方式

**A. 无 Admin Key：**在 Personal（或实际接收赠额的组织）的 [Credit Grants](https://platform.openai.com/settings/organization/billing/credit-grants) 核实本期总额、周期与当前剩余。打开面板「配置周期和余额校准」，填 USD 和带时区的起止时间。若只填剩余和核对时刻，插件显示**手动快照**，不是实时余额；以后可手工更新。

**B. 自动刷新：**只有你允许此设备保存管理凭据时，在[接收赠额组织的 Admin Keys](https://platform.openai.com/settings/organization/admin-keys)新建一把专供插件使用的 **Admin API Key**，在 Orca 详情的密码输入框本地粘贴。不要把 key 贴进聊天、PowerShell、README、Git 或共享配置。不要替换 OpenCode 的现有项目 key。建议先保存新 key，再录入周期与校准；替换 key 会清空已有的缓存和校准，以免把另一组织的数据误认作本期。

- 周期用 [Credit Grants](https://platform.openai.com/settings/organization/billing/credit-grants) 的真实生效和失效时刻，格式示例 `2026-01-15T09:00:00+08:00`；示例不是你的真实续费时刻。额度到期后会停在「周期已结束」，核实下一笔到账后再填新周期，不自动假设到账。
- 插件只用官方 [Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)，不测推理、不充值、不改账单。如果网络或 TLS 失败，先处理本机到 `api.openai.com` 的连通性，别改 Orca 或 OpenCode 登录，也别关闭 TLS 证书校验。
- 查看组织级消费：在 [Usage](https://platform.openai.com/usage) 选同一组织、同一周期，取消项目筛选后对比成本。对比官方赠额余额用 Credit Grants 页面。若两者带来明显差异，可将核对时的**官方赠额剩余 + 同一查询范围累计成本**同时填入，以后的估算只扣增量。不同账期/组织或不同日期边界的成本不要混用。
- 页面会分开显示官方 Costs 金额和推算消耗。自动估算不是账单可用金额，也不是实际扣卡或硬限额。数据延迟、日桶边界、返还、调整、不同赠额或购买余额都会造成偏差。网络异常显示缓存或未知，必要时以官方页面为准。
- 自动刷新每 5 分钟（Orca 和插件运行时），有手动刷新；遇限流按官方重试时间退避，手动刷新不跳过退避。自动告警基于新统计结果、分档去重；低于 20% 或 5% 是严格小于。应用关闭期间不轮询。
- 仅保存 Admin Key 不会立即读取成本：请先保存正在生效的赠额周期，或从演示切回实际数据。若创建 Admin Key 时可按范围授予权限，只尝试启用 Usage API Scope 的 Read，其他权限设为 None；不要为排查刷新切换为 All。真实权限生效和 Costs 接口回执仍以本地验证为准。
- 「网络代理」默认自动：优先检查 Orca 工作进程继承的本机 HTTPS_PROXY；Windows 还支持启用的固定系统 HTTP 代理。若自动未识别，可手动填代理软件的 HTTP 或混合端口（例如 `http://127.0.0.1:7890`）。不要填 SOCKS 端口，也不要填用户名或密码。浏览器扩展、自动代理脚本 PAC 和远程代理不会被读取。找到本机代理后若连接失败，不回退直连；真实凭据只发至通过证书校验的官方 HTTPS 接口。

## 检查新版与安装更新

插件详情内「检查新版」查询本项目公开 GitHub Releases；Orca 正在运行且插件在实际模式时也会自动检查（启动后以及大约每 6 小时）。无需 GitHub 登录；只发送公开仓库查询，不向 GitHub 发送 OpenAI 密钥、账户、额度或账单。限流和失败会退避。发现新版时，底栏提示「有新版」；若该 Release 附有受支持的更新包，会出现「下载并安装」。点击后只从本项目下载、校验 GitHub 提供的 SHA-256，再交给 Orca 原位安装。Orca 要求审查时，需再点击一次「批准此版本并安装」。无匹配更新包时仍可打开对应发布页。

已有本地安装请下载已核对的发行版源码，解压后用本文的 Windows/macOS 安装脚本原位安装，同一插件 ID 不需要先卸载。不要把 Git URL 安装当本地升级。Orca 原生的目录自动安装是另一条发布路径：需要配置有固定 commit 和内容哈希的目录，并从该目录安装。当前项目未启用该路径。插件内按钮不会改动 Orca 全局设置，也不会在后台自动下载或安装。若升级改变清单、权限或最低 Orca 版本，则需要通过 Orca 的标准流程手动审查。

## 卸载

先在详情点击「移除 Admin Key」，再在官方 Admin Keys 撤销**该插件用的独立密钥**（不要撤销 OpenCode 的 key）。

```powershell
.\scripts\uninstall-windows.ps1 -DryRun
.\scripts\uninstall-windows.ps1
```

```bash
bash scripts/uninstall-macos.sh --dry-run
bash scripts/uninstall-macos.sh
```

脚本仅处理本插件与经校验的安装文件。若通过 Orca UI 安装/添加开发目录，按同一路径在 Orca Settings → Plugins 卸载或移除；不清除其它插件的数据。升级前先备份非敏感周期值，并阅读新版变更说明。

## 源码与测试

不需下载依赖。源码测试用 Node.js 22+：`npm test`。有 Orca CLI 时，运行 `orca plugin validate .` 或 `orca plugin test .`，后者使用官方 SDK 模拟 host。Windows/macOS 验收步骤见 `docs/TEST-REPORT.md`，设计及风险见 `docs/DESIGN.md`。不依赖 Codex 额度。
