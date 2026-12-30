# @ising-tech/isingq-dsh-plugin

IsingQ 的 DeepSeek Harness 原生 Plugin，支持原始运筹模型（OR 混合求解）与 QUBO 建模、校验、云端及内网本地求解器接入，在 DSH 进程内复用 `@ising-tech/isingq-core`。

简体中文 · [English](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/dsh-plugin/README.en.md)

1.0.0 原生 Plugin 注册 **22 个工具**，新增与 MCP 共用的 `isingq_solve`（旧版 0.9.1 插件含 21 个工具）。安装后请核对实际加载版本与工具清单。

## 安装

### 界面安装

在 DeepSeek Harness 中点击 **插件 → 添加插件**，输入 `@ising-tech/isingq-dsh-plugin`，再点击 **安装**，按界面提示完成即可，无需使用终端。

### 命令行安装

在实际使用的 Profile 中安装：

```bash
dsh plugin --profile <profile> add @ising-tech/isingq-dsh-plugin
```

macOS 桌面端先完全退出应用，使用应用自带的 CLI `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，选择实际使用的 `desktop` Profile。其他入口使用各自的真实 Profile。

重新打开后验证实际加载的 Plugin 版本及对应工具。不要在同一个 Profile 中同时启用原生 Plugin 和 IsingQ MCP Bridge。

插件要求 Node.js **18.17+**，运行 DSH 还须满足对应 Host 的 Node.js 要求。DSH（`engines.dsh`）与 `@deepseek-ai/dsh-tools`（`peerDependencies`）统一声明为 **`>=0.1.0-rc.7 <2.0.0-0 || >=0.2.2-rc.5 <0.2.2 || >=0.3.0-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.4.0`**（标准 npm semver 显式覆盖已实测的 `0.2.2-rc.5`、`0.3.0-rc.5`、`0.4.0-rc.1`，连同 `>=0.2.2-rc.5 <0.2.2`、`>=0.3.0-rc.1 <0.3.0`、`>=0.4.0-rc.1 <0.4.0` 与 `0.1.0`–`1.x` 正式版；DSH 宿主检查 `engines.dsh` 时开启 `includePrerelease: true`，允许安装到后续 `0.x` / `1.x` 预发布版本并排除 `2.0.0` 及以上，详见开发文档）。

## 基本使用

普通建模和求解优先使用 `isingq_solve`，按返回的操作继续。仅需模型文件时可说“用原始运筹模型描述该问题，导出 OR JSON，暂不求解”。`model` 纯本机运行并写出 `model.md` 和 `or-model.json`，不要求云端 API Key。生产环境默认开放混合求解（`https://api.isingq.com`），如需关闭可设置 `ISINGQ_HYBRID_ENV=off`（空值或未识别值同样会禁用混合求解并保留 QUBO 与本地设备）。生产环境下，混合 `prepare` 报价、可选免费预检/导入与云端提交使用既有 `ISINGQ_API_KEY` 或标准本机凭据文件（显式切换到其他测试环境时仅使用该环境独立凭据，绝不回退或发送生产 Key）；能力字段为 `true` 只表示当前版本支持该路径，账户、凭据与服务实际可用性仍需运行时核对。

普通混合求解采用单步确认：`prepare` 默认仅读取能力与实时报价，不提前上传模型，一次展示报价、时限、可用付款方式与资金规则（生产环境下本机已配本地设备时附只读提示）。用户明确选择本次可用付款方式求解后执行单次 `confirm_payment`，提交前自动免费校验 OR 模型或导入 `.lp`/`.mps` 文件（原生文件导入会留存在当前账户，失败或超服务实时编码上限直接停止、不冻结扣费），通过后冻结余额或算力券并建单；获得可行解、证明不可行或正式限时无解时结算，失败或允许取消时解冻，不从付款偏好推断同意，不自动换支付、不补付也不重提。若用户主动要求提前做免费预检（`validate_model`）或导入预览（`import_file`），须经本次明确同意后再外发。最新生产接口已移除补付，错误码 `30008` 表示账户不存在，失效报价需刷新后重新确认。原生文件使用 `hybrid_file`，本机 OR JSON 使用 `or_model_file`。

对 Agent 描述问题，先查看变量、目标函数、约束与模型或矩阵摘要，在确认求解时选择目标并明确确认：

- **云端**：查看公开 QUBO 机型目录无需个人 Key；混合准备报价、免费预检/导入及云端提交需在[云平台](https://console.isingq.com/api-keys)创建个人 API Key，并通过 `isingq_api_key_setup` 安全输入框配置。付费任务按实时报价选择可用算力券或账户余额，免费云端机型直接确认提交。
- **本地**：说“添加／管理本地求解器”，在配置页填写设备名称和服务地址、测试连接。支持多台设备，不要求云端 API Key，不使用云端算力券或余额。

机型建议不阻塞用户选择；保存本地配置不提交求解。调用记录保留原目标与任务号，存在已核实的云平台或本地查阅入口时一并展示。

API Key 不进入对话、工具参数、Profile 配置或日志。云端任务按所选路径提交混合 OR 模型、原生文件（留存当前账户）或 QUBO 矩阵到伊辛云，内网本地任务发送到选定设备（当前本地设备使用 QUBO 矩阵）。

## 更新、卸载与排查

更新时保留原 Profile 和分发方式，按 DSH 的插件管理流程安装已发布版本，再重载并核对实际版本。Toolkit 内置版本检查只提供提醒。

卸载：

```bash
dsh plugin --profile <profile> remove @ising-tech/isingq-dsh-plugin
```

- **工具缺失**：确认选对 Profile、没有重复 MCP Bridge，先重载，必要时重启。
- **版本冲突**：核对上面的 DSH 和 SDK 兼容范围。
- **本地无法连接**：核对网络和服务地址，使用管理页测试连接。
- **云端鉴权失败**：通过安全输入框更换 Key，不要粘贴到聊天中。

[Toolkit 使用说明](https://github.com/ising-tech/isingq-toolkit#readme) · [接口与开发验收](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [求解目标接口](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/solver-targets.md) · [Apache-2.0](https://github.com/ising-tech/isingq-toolkit/blob/main/LICENSE)
