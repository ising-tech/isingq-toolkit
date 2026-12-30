<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-logo.png" width="500" alt="伊辛智能 · ISING INTELLIGENT">
</p>

<h1 align="center">IsingQ Toolkit</h1>

<p align="center">
  让 Agent 帮助你完成混合 OR（支持 .lp/.mps 原文件）与 QUBO 建模、本机校验，并通过单步确认调用伊辛云或内网本地求解器
</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://console.isingq.com/">获取 API Key</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@ising-tech/isingq-dsh-plugin"><img src="https://img.shields.io/npm/v/@ising-tech/isingq-dsh-plugin?label=DSH%20Plugin" alt="IsingQ DSH Plugin npm version"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-toolkit-capabilities-demo.gif" width="800" alt="建模与求解演示（旧版流程示意）">
</p>

> 旧版流程示意；工具数量以当前版本为准。

支持标准 MCP、Codex Plugin 和 DeepSeek Harness 原生 Plugin。

## 快速开始

推荐把下面这段话发给当前 Agent：

```text
请读取 https://github.com/ising-tech/isingq-toolkit 中的
skills/install-isingq-mcp/SKILL.zh-CN.md，帮我安装 IsingQ MCP，
只接入当前 Agent。安装后重连，按实际版本和入口核对工具及加载版本。
本地求解不配置云端 API Key；需要云端时再通过安全输入框配置。
不要在对话中索要或显示 API Key。
```

手动接入标准 MCP 需要 Node.js 18.17+ 和 npm：

```bash
# 导出标准 stdio 配置，导入到任意支持 mcpServers 的 Host 设置中
npx @ising-tech/isingq-mcp config --json --npx
```

若使用已知命名 Host 自动写入配置（支持 `workbuddy`、`codex`、`claude-code`、`cursor`、`vscode`，仅配置实际使用的那一个）：

```bash
npx @ising-tech/isingq-mcp configure-host --name <host> --npx
```

导入或写入后重连 `isingq`；Host 无法动态重载时再重启（`--name generic` 会生成 `mcp.generic.json` 文件而非在 stdout 输出 `mcpServers`）。安装后请核对 Host 实际加载的版本；如需从源码本地开发或联调，请参考[开发说明](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md)。

其他接入方式：

- **无需 Node.js**：从 [GitHub Releases](https://github.com/ising-tech/isingq-toolkit/releases) 下载对应系统的独立程序，用同一 Release 的 `SHA256SUMS` 校验后注册 `serve` 入口。
- **Codex Plugin**：先运行 `codex plugin marketplace add ising-tech/isingq-toolkit --ref main`，再运行 `codex plugin add isingq-mcp@isingq-toolkit`，新建任务后验证连接。
- **DeepSeek Harness**：使用[原生 Plugin](https://github.com/ising-tech/isingq-toolkit/tree/main/packages/dsh-plugin#readme)，同一个 Profile 不重复启用 IsingQ MCP Bridge。

### 安装演示

<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-toolkit-install-demo.gif" width="800" alt="安装演示（旧版流程示意）">
</p>

## 基本使用

直接描述优化问题，或提供本机 `.lp` / `.mps` 模型文件。例如：

**混合 OR 建模与单步求解（1.0.0 默认能力）**：

```text
有 A、B、C、D 四个项目，收益依次为 8、11、6、9，成本为 3、5、2、4。
预算上限 7，最多选两项，目标是总收益最大。
请先建混合 OR 模型并导出本地文件，再帮我准备云端混合求解报价，等我确认后再提交。
```

**QUBO 矩阵与云端 / 本地目标**：

```text
请把 A、B、C 分为两组，让跨组边权之和最大：AB=3、AC=2、BC=1，
两组人数不限。先展示变量、目标函数、约束和矩阵摘要。
确认求解时让我选择云端机型或本地设备，等我确认后再提交。
```

1. **建模**：Agent 先展示模型与本地文件；本机建模、结构校验和查看公开 QUBO 机型目录不需要云端 API Key。
2. **报价与目标准备**：混合 OR 准备（`prepare`）默认只读取能力与实时报价（需个人云端 API Key，不提前上传模型）；QUBO 确认求解时展示可选云端机型、本地设备与适配建议（仅配置一台本地设备且未指定目标时可能直接预选该本地设备；建议不阻塞用户选择）。
3. **单次确认并提交**：核对本次目标、数据去向、报价/资源使用后明确确认再提交。付费云端任务按本次实时报价选择可用付款方式（算力券或余额，以当次报价支持为准），免费云端机型与本地设备仅确认提交；混合任务在提交前自动免费校验或导入原文件，失败或超限直接停止、不扣费。
4. **查看与复核**：让 Agent 查询原任务状态并按原业务模型复核结果；本地记录保留原目标与任务号，若返回已核实的网页查看入口可一并打开。

| 求解目标 | 首次配置 | 资源使用 | 任务查阅方式 |
| --- | --- | --- | --- |
| 云端 | 在[云平台](https://console.isingq.com/api-keys)创建个人 API Key，再让 Agent 打开 `isingq_api_key_setup` 安全输入框 | 付费任务按实时报价选择可用算力券或余额；免费云端机型直接确认提交 | 通过 Agent 按原任务号查询；存在已核实云平台查看入口时一并展示 |
| 本地 | 对 Agent 说“添加／管理本地求解器”，在配置页填写连接名称和服务地址，测试连接 | 占用所选设备，不使用云端算力券或余额（当前使用 QUBO 矩阵） | 通过 Agent 查询原任务；存在已核实本地地址时一并展示 |

本地可保存多台具名设备；保存配置不会提交求解。本机建模、校验和云端公开 QUBO 机型目录无需个人 Key；混合准备报价、免费云预检/导入及实际云端求解均需要个人 API Key。API Key 不应写入聊天、MCP JSON 或日志。

## 工具与版本

下表对应 **1.0.0** 版本（旧版 0.9.1 原生插件含 21 个工具），安装后请按 Host 实际加载版本和入口核对。

| 入口 | 工具数量 |
| --- | ---: |
| 标准 MCP 默认入口（`serve`） | 4 |
| 可选 WorkBuddy 生产入口（`node bin/isingq-mcp.js serve --workbuddy`） | 4 |
| 标准 MCP 技术入口（`serve --technical`） | 20 |
| DSH 原生 Plugin | 22 |

默认 MCP 提供 `isingq_api_key_setup`、`isingq_knowledge_get`、`isingq_modeling_guide_get` 和统一的 `isingq_solve`，DSH 原生插件也提供 `isingq_solve`。可选入口 `node bin/isingq-mcp.js serve --workbuddy` 面向 WorkBuddy 生产场景（允许默认/`prod` 或显式 `ISINGQ_HYBRID_ENV=off` 仅保留 QUBO 与本地设备，拒绝其他环境值），不与 `--technical` 同用，也不会自动修改外部 Host 配置。

生产环境默认开放混合求解（`https://api.isingq.com`），并保留 QUBO 云端和内网本地求解路径。`ISINGQ_HYBRID_ENV` 未设置时默认 `prod`，显式设为 `off`（以及空值或未识别值）可关闭混合求解并保留 QUBO 与本地设备；生产凭据沿用既有 `ISINGQ_API_KEY` 或标准本机凭据文件。元数据中的 `hybrid_prepare` 与 `hybrid_submit` 为 `true` 只代表当前版本具备该能力，账户权限、凭据、余额与服务实际可用性仍须在运行时核对。测试环境隔离与开发联调说明见[开发与集成说明](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md)。

混合求解普通流程采用单步确认：

- **纯本机建模（`model`）**：不联网、不要求 API Key，导出 `model.md` 与 `or-model.json`（QUBO 导出三文件）。
- **零上传准备（`prepare`）**：默认省略 `precheck_consent`，仅使用个人 API Key 读取实时能力与报价，不提前上传模型或留存原文件，一次性展示报价、时限、可用付款方式与结算规则（生产环境如本机已配本地求解器，同步给出只读提示）。
- **单次确认并提交（`confirm_payment`）**：用户明确选择本次可用付款方式求解后仅调用一次。建单前自动免费校验 OR 模型或导入 `.lp`/`.mps` 文件（原生文件导入会留存在当前账户，校验/导入失败或超过服务实时编码上限直接停止、不冻结扣费），通过后按所选方式冻结余额或算力券并建单。
- **结算与边界**：获得可行解、证明不可行或正式限时无解时结算，执行失败或允许取消时解冻，不自动换支付、不补付也不重提；最新生产接口已移除补付，遇到失效报价请刷新后重新确认。若用户主动要求先做免费预检或导入预览，须经本次明确同意后再外发。详见[建模与求解流程](docs/guided-solve.md)与[混合求解流程](docs/hybrid-solver-flow.md)。

## 更新与帮助

Toolkit 内置版本检查只提供更新提醒；安装与重载由当前接入方式负责。专家托管入口按专家的兼容约定自动维护工具版本。

- **工具缺失或版本未变**：核对连接来源和实际加载版本，先重连，必要时重启；避免重复安装多套入口。
- **本地设备不可用**：检查设备网络和服务地址，在管理页测试连接；不需要为此配置云端 Key。
- **云端鉴权失败**：通过安全输入框更换 Key，不要发到对话中。

[开发与集成说明](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [求解目标接口](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/solver-targets.md) · [Core SDK](packages/core/README.md) · [安全说明](SECURITY.md) · [Apache-2.0](LICENSE)
