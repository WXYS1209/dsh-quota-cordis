<div align="center">

<img src="docs/icon.png" alt="DSH Quota+ 插件图标" width="160">

# DSH Quota+

**面向 DeepSeek Harness Desktop：额度与用量展示面板（多提供商余额、订阅额度与 OpenAI 组织支出），以及增强 DSH 官方模型管理的多供应商模型管理——授权、可选模型与推理强度。无 npm 运行时依赖或安装脚本。**

[![Stars](https://img.shields.io/github/stars/WXYS1209/dsh-quota-cordis?style=flat&label=stars&color=f59e0b)](https://github.com/WXYS1209/dsh-quota-cordis/stargazers)
[![npm](https://img.shields.io/npm/v/dsh-quota-cordis?label=npm&color=0891b2&logo=npm)](https://www.npmjs.com/package/dsh-quota-cordis)
[![开放插件市场](https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.org%2Fbadge%2Fdsh-quota-cordis.json)](https://dshopen.org/zh/plugins/dsh-quota-cordis/)

[English](<README.md>) &nbsp;|&nbsp; [npm](https://www.npmjs.com/package/dsh-quota-cordis) &nbsp;|&nbsp; [MIT](<LICENSE>)

</div>

## 安装

本说明对应 **0.8.2**。DSH 兼容声明与运行期版本判断统一为 `>=0.2.2-rc.1 <0.5`；`0.3.0-rc.2`/`0.3.0-rc.4` 与当前 Desktop `0.4.0-rc.1`（Cordis 4.3 / pi-ai 1.11）已通过宿主/API、目录刷新与桌面界面验收。`0.2.2-rc.5` 保留为模型目录与历史额度核对的基线；中间版本未逐一重测。

```sh
dsh plugin --profile desktop add dsh-quota-cordis
# 或从本地仓库安装
dsh plugin --profile desktop add /path/to/checkout
```

更新插件代码后需重启 DSH 并完整刷新页面；表单的**重新载入**只刷新数据，不更新代码。

## 功能

设置页标题为 **DSH Quota+**，包含**模型**、**额度**、**设置**三个标签：

- **模型**：多供应商分组/搜索；在 DSH 官方模型设置之上编辑提供商与模型、发现模型、管理自定义 API 路由，并支持授权、可选模型与推理强度；不支持编辑的入口只读展示。
- **额度**：展示多提供商余额、订阅额度与 OpenAI 组织支出。额度页的 OpenAI 卡片内可展开配置独立的组织账单密钥；推理 Key 和 Codex 登录仍在**模型**中管理。
- **设置**：自定义剩余额度颜色阈值和下方额度栏样式。选择「文字」（默认，显示百分比）或「圆环」（不显示百分比）后点「保存设置」；余额和支出始终显示为金额。
- **输入框摘要**：当前提供商的紧凑状态与向上展开的浮层。
- **Agent 工具**：`provider_quota`、`quota_color_settings`、`provider_company_rules`。

## 截图

**额度** —— 按提供商汇总余额与订阅窗口。

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/zh/quotas.png" alt="额度面板：按提供商汇总卡片与剩余百分比" width="760">

**模型** —— 提供商归组、路由管理与模型目录。

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/zh/models.png" alt="模型页：提供商列表与路由数量" width="760">

**底部栏** —— 输入区里的当前提供商额度摘要。

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/zh/bottom-bar.png" alt="底部栏显示当前提供商的五小时、周限、月度窗口" width="760">

**额度详情** —— 向上弹出的面板，含每个窗口的用量与重置时间。

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/zh/composer-popup.png" alt="额度详情弹层：五小时、周限、月度窗口与重置时间" width="760">

## 提供商支持

| 提供商 | 展示内容 | 状态 |
|---|---|---|
| DeepSeek API | 可用、充值、赠送余额 | 历史验收 |
| DeepSeek 账户 | 充值与赠送钱包分列 | 历史验收 |
| GLM Coding Plan 国内版 | 订阅窗口 | 历史验收 |
| GLM Coding Plan 国际版 | 订阅窗口 | 预览 |
| GLM Standard API 国内版 | CNY 余额与资源包 | 预览 |
| Z.AI Standard API 国际版 | 识别与状态 | 不查询余额 |
| OpenAI API | UTC 今日、昨天、7d/30d 组织支出及 API Key 细分 | 历史验收 |
| OpenAI Codex | 订阅窗口与已报告的 Credits | 窗口历史验收；Credits 预览 |
| OpenCode Go | 已报告的五小时/周/月窗口 | 预览 |
| MiniMax 中国 M Plan | 剩余额度 | 历史验收 |
| 其他提供商/中转 | 状态和原因 | 无额度适配器 |

缺失数据不当成零；Credits 是用量积分，不是 API 现金余额。

## 使用说明

- **导航与草稿**：滚动时，标签栏和提供商详情中的返回按钮吸附在顶部。视窗高度足够时，模型编辑器的**保存**和**取消**按钮吸附在底部。若在 Quota+ 内导航会丢弃未保存的模型页草稿，只会弹出一次确认，可选择继续编辑或放弃更改并继续。写入期间会阻止此类导航。
- **OpenAI 支出需单独的组织级 Admin Key**，不能使用推理 Key。前往 **Quota+ → 额度**，在 OpenAI 卡片内展开 **OpenAI Admin Key** 并保存；该区域仅在存在受支持的 OpenAI API 路由时显示。支出按整个组织统计，数据可能延迟或被修订。
- 提供商归属优先按 Host 确认的实际端点；没有路由地址时，版本匹配且模型端点一致的内置目录可提供单独标明来源的展示域名，不改变请求地址。已有用户设置或认证记录的提供商优先，组内按当前语言名称排序，未知端点始终最后。仅默认启用不算已保存。编辑在原卡片内展开，模型发现使用弹窗并明确选择；最终点击**保存**才持久化，不切换当前/默认模型。
- **推理档位**按路由和模型显示。进入模型编辑器后，显式模型在参数中查看；使用默认目录的原生路由可展开「目录内模型的推理档位」。目录内模型只允许勾选已核实的档位。添加目录外的 ID 时，受支持的 Responses 路由（含 Codex 和 Azure）及明确配置档位兼容性的 Chat Completions 路由，可在该模型参数中选「手动声明档位」，和模型一起保存。不默认勾选、不探测服务端、不提供 Off，请按提供商文档选择。高级平台参数映射只在适用协议下显示；「恢复继承」撤销该模型的档位覆盖，默认目录不会因此被替换。「不提供档位」只移除会话中的档位选择，不强制服务端停止推理。会话实际用哪一档仍由 DSH 原生模型选择器决定。
- **自动补齐推理档位**：在受支持的 Desktop 版本（`>=0.2.2-rc.1 <0.3.1`）中，把匹配的目录外模型添加到其原生路由时，同一次保存即可补档。覆盖固定版本的 [Codex 官方目录](https://github.com/openai/codex/blob/95335361c31fb9ce11512b7b05145613b2588627/codex-rs/models-manager/models.json)、[OpenAI 直连 `gpt-6.1-terra`](https://developers.openai.com/api/docs/models/gpt-6.1-terra.md)、[Anthropic `claude-fable-5-2` 和 `claude-mythos-5-2`](https://platform.claude.com/docs/en/build-with-claude/effort.md)（自适应思考），以及 [xAI `grok-4.20-multi-agent`](https://docs.grok.com/developers/model-capabilities/text/reasoning.md)。已有目录与手动配置优先，不需要登录 CLI 或请求供应商，不补 Off 或 Ultra。补档结果作为显式模型设置保存，不会自动刷新；查不到时仍按原流程保存。
- **获取可用模型**对受支持的列表接口（OpenAI 兼容、Anthropic、Gemini）优先查询平台，并标明来源和凭据范围。实时发现失败或不支持时，仅在可安全回退的路由上使用 DSH 内置目录，不重复请求失败的自定义端点；平台成功返回空列表不回退。固定平台端点遵循 DSH Host 的出站代理配置；自定义端点需通过公网 HTTPS 直连。OpenAI 实时列表使用 API Key，不使用 ChatGPT 订阅授权。
- **补充模型目录**：在原有 `openai-codex`、`zai-coding-cn` 或 `openai` 路由里点「获取可用模型」，没有平台实时结果可用时会用上游 pi-ai 的公开目录补充 DSH 随附的模型（例如 Codex 的 `gpt-6.2-sol`、智谱 Coding Plan 国内版的 `glm-5.4`）。勾选并保存才会加入该路由；不会新增提供商或改变认证、协议与地址。目录候选不代表当前订阅有调用权限。上游暂不可用时仍可浏览内置目录。
- **直接勾选模型**：「获取可用模型」中，当前列表（含继承的默认模型）已勾选，新发现的模型未勾选。直接勾选添加、取消勾选移除，应用选择后再保存。当前列表中本次未发现的模型会单独标注，不会自动移除。若无法核实原列表，或现有 `modelOverrides` 与自选列表冲突，编辑器不会覆盖路由。DSH 明确指出新加的模型不在目录中时，才补齐该模型并重试一次，不会改整条路由的协议或地址来强行保存。
- **OpenCode Go 模型同步（不新增界面）**：在受支持的 Desktop 版本上，agent 工具 `opencode_go_model_sync`（`action: sync`）可从公开目录更新原生 `opencode-go`；`gatewaySync.auto: true` 可开启每 6 小时同步。也可在现有「模型」页添加 `minimax-m4` 等模型，由保存流程按需补齐，无需先同步整份列表。依赖补充目录的模型列表必须在元数据成功持久化后才能写入；重启时离线恢复缓存，再刷新已核实的原生适配器。同步不新增路由，不改凭据、协议或地址；跳过已改接的路由，保留默认目录与并发编辑，不把缺少密钥当作模型无效。只拿到旧目录时不会移除模型。
- **Codex 登录**位于 **Quota+ → 模型 → OpenAI** 的内置 `openai-codex` 路由卡片内，默认收起，使用 DSH 原生 OAuth，无需额外 OAuth UI 插件。只有明确点击登录才发起授权；缺少原生能力时不可登录。已有原生授权的额度/Credits 查询不依赖在此登录。该登录集成仅有源码/合成验证，尚未新增真实账户 OAuth 验收。

## 隐私与维护

凭据仅在本机 Host 使用，不进入额度结果。额度查询只读，仅访问固定官方 HTTPS 地址并拒绝重定向。原生 DeepSeek 地址无效、无法确认或属于中转时安全停止，不代用官方余额查询或旧缓存。额度适配器不读取 CLI 凭据、Cookie 或刷新令牌，不刷新授权，也不发起推理。

端点优先级、状态处理与规则维护细节见[安全说明](<SECURITY.md>)和[提供商规则覆盖](<docs/COMPANY_COVERAGE.md>)。

## 开发

- `index.js` / `client.js`：Host 与浏览器入口。
- `src/`：运行时模块；内置数据位于 `src/data/`。
- `company-rules.json`：对外发布的提供商规则数据，运行时也会在线拉取，因此保留在仓库根目录。
- `locale/`、`icon.png`、`cordis.patch.yml`：插件包资源。
- `test/`、`scripts/`、`docs/`：测试、维护脚本与文档。

```sh
npm run check
npm test
npm run test:company-coverage
```

测试不能替代真实页面/提供商验收。更新记录见[Changelog](<CHANGELOG.md>)。
