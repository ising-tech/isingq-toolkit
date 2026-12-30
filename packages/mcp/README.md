# @ising-tech/isingq-mcp

IsingQ 的标准 stdio MCP 服务，为 Agent 提供公开知识、原始运筹模型（OR 混合求解）与 QUBO 建模指导和校验，以及云端／内网本地求解器接入。

简体中文 · [English](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/mcp/README.en.md)

## 快速开始

不熟悉终端或 MCP 配置时，把下面这段话发送给当前 Agent：

```text
请从 https://github.com/ising-tech/isingq-toolkit 读取
skills/install-isingq-mcp/SKILL.zh-CN.md，按说明帮我安装 IsingQ MCP，
并且只接入当前 Agent。
不要在对话中索要或显示我的 API Key；需要云端 Key 时使用系统安全输入框，
仅使用本地求解器时不要求配置云端 Key。
安装完成后先重连 isingq MCP；不支持动态重载时再提示我重启，
然后核对实际加载版本及对应的 MCP 工具。
```

安装引导会根据当前 Agent 和操作系统选择一种接入方式，不会自动修改电脑上的其他 Agent。Host 不支持自动注册时，会提供可手工导入的 stdio 配置。

### 手动接入

支持 WorkBuddy、Claude Code、Cursor、VS Code 等 stdio MCP Host。使用下方 npx 方式需要 Node.js **18.17+** 和 npm。

以下以 `mcpServers` 格式为例，在 Host 的 MCP 设置中保存后重连：

```json
{
  "mcpServers": {
    "isingq": {
      "command": "npx",
      "args": ["-y", "@ising-tech/isingq-mcp", "serve"]
    }
  }
}
```

也可运行以下命令查看配置，导入其中的 `mcpServers` 设置：

```bash
npx @ising-tech/isingq-mcp config --json --npx
```

重连后核对实际加载版本和下方四个工具，Host 无法动态重载时再重启。如需从源码本地开发，可在源码目录运行 `npm ci` 和 `node bin/isingq-mcp.js config --json` 获取指向当前源码的配置。

## 基本使用

直接向 Agent 描述优化问题，或提供本机 `.lp` / `.mps` 模型文件。例如：

```text
有 A、B、C、D 四个项目，收益依次为 8、11、6、9，成本为 3、5、2、4。
预算上限 7，最多选两项，目标是总收益最大。
先建混合 OR 模型并导出本地文件，再帮我准备云端混合求解报价，等我确认后再提交。
```

如需 QUBO 矩阵与云端／本地设备分流，也可直接说：

```text
请把 A、B、C 分为两组，让跨组边权之和最大：AB=3、AC=2、BC=1，人数不限。
先展示变量、目标函数、约束和矩阵摘要，确认求解时让我选择云端或本地设备，等我确认后再提交。
```

- **云端**：混合 OR 求解默认在生产环境开放（`https://api.isingq.com`，设 `ISINGQ_HYBRID_ENV=off` 可关闭混合并保留 QUBO 与本地设备）；在[云平台](https://console.isingq.com/api-keys)创建个人 API Key 并通过安全输入框配置后，可查询混合报价、执行可选免费预检/导入及提交云端任务。付费云端任务按本次实时报价选择可用算力券或余额，免费云端 QUBO 机型仅确认提交。
- **本地**：对 Agent 说“添加／管理本地求解器”，填写连接名称和服务地址并测试连接。支持多台设备，不需要云端 API Key，不使用云端算力券或余额（当前本地设备使用 QUBO 矩阵）。

本机建模、结构校验与公开 QUBO 机型目录无需云端凭据，保存设备配置不会提交求解；混合准备（`prepare` 读取实时报价）、免费云预检/导入与云端提交需要个人 API Key。普通混合求解采用单步确认：`prepare` 默认仅读取能力与实时报价（不提前上传模型或留存原文件），一次性展示报价、时限与冻结／结算／解冻规则；用户明确选择可用支付方式后经单次 `confirm_payment` 提交，程序在建单前自动免费校验 OR 模型或导入 `.lp`/`.mps` 文件（原生文件导入会留存在当前账户，失败或超服务实时编码上限直接停止、不冻结扣费）。能力字段为 `true` 仅代表构建支持，实际账户、报价与服务可用性须在运行时核对。调用记录保留原目标与任务号，存在已核实网页入口时一并展示；API Key 不应进入聊天、MCP JSON 或日志。

## 默认工具

| 工具 | 用途 |
| --- | --- |
| `isingq_api_key_setup` | 通过安全输入框配置云端 API Key |
| `isingq_knowledge_get` | 查询本地公开知识 |
| `isingq_modeling_guide_get` | 获取原始运筹模型与 QUBO 建模指导及当前主机能力 |
| `isingq_solve` | 建模产物、目标选择、设备管理、求解提交与任务查询 |

高级集成可显式使用 `serve --technical`，提供 20 个工具，普通使用无需切换。另提供可选 WorkBuddy 生产入口 `node bin/isingq-mcp.js serve --workbuddy`（允许默认/`prod` 或显式 `ISINGQ_HYBRID_ENV=off` 仅保留 QUBO 与本地设备，拒绝其他环境值），不与 `--technical` 同用，也不会自动切换外部配置。

## 详细文档

[安装指引](https://github.com/ising-tech/isingq-toolkit/blob/main/skills/install-isingq-mcp/SKILL.zh-CN.md) · [开发与集成](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [Toolkit 总览](https://github.com/ising-tech/isingq-toolkit#readme) · [问题反馈](https://github.com/ising-tech/isingq-toolkit/issues) · [Apache-2.0](https://github.com/ising-tech/isingq-toolkit/blob/main/LICENSE)
