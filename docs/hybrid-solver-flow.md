# 混合求解与矩阵求解流程设计

混合求解与矩阵求解共用 `isingq_solve`。先保留业务变量、目标和约束，再决定要提交原始运筹模型、已有矩阵，还是只做本机导出。现有[云端机型与本地设备](solver-targets.md)继续使用原有 QUBO 流程。

混合求解 OpenAPI 公开创建路由为 `POST /tasks/create-hybrid`，返回任务类型保持 `type=3`（服务内部派发使用 `task_type=4`），接口形状无变化。最新生产 OpenAPI 已移除补付接口（`pay-hybrid`），错误码 `30008` 表示账户不存在，不引导补付。客户端不调用 `create-template`，也不传 `templateId`。

生产环境已开放混合求解，生产固定为 `https://api.isingq.com`，SIT 固定为 `https://api-sit.isingq.com`。普通环境在未设置 `ISINGQ_HYBRID_ENV` 时默认启用 `prod`。显式设置仅接受 `ISINGQ_HYBRID_ENV=prod`、`sit` 或 `off`，其他拼写及空值均禁止启用混合求解。生产凭据通过既有 `apiKey(env)` 使用 `ISINGQ_API_KEY` 或标准凭据文件；SIT 混合及云端显式 QUBO `environment=sit` 均仅使用独立 `ISINGQ_SIT_API_KEY`，不回退也不混发。元数据中的 `capability` 为 `true` 只说明当前构建支持该路径，账户、凭据与服务实际可用性仍需运行时核对。

### WorkBuddy 生产入口与 SIT 隔离脚本

普通使用继续支持默认 `serve`、技术 `serve --technical` 与 DSH 工作流。面向 WorkBuddy 生产场景新增可选入口 `node bin/isingq-mcp.js serve --workbuddy`，面向生产环境（亦允许显式 `ISINGQ_HYBRID_ENV=off` 以关闭混合求解并保留 QUBO 与本地设备；拒绝 `sit`、空值与未知值），不能与 `--technical` 同用，也不会自动切换外部 Host 配置。

已有[独立 SIT 脚本](../scripts/workbuddy-sit.cjs)仍固定指向伊辛云 SIT（`connection.api_base_url` 为 `https://api-sit.isingq.com`），保留隔离的 WorkBuddy SIT 开关，网络层对缺失已验证动作上下文或越权路由的请求默认拒绝。两种 SIT 模式均保留宿主登记名 `isingq-flow-test`（`serverInfo.name` 与 `connection.name`），默认处于只检查模式，仅在受信任启动时显式配置 `allowHybridSubmit:true` 才启用仅限伊辛云 SIT 的真实混合任务提交。通过 `serverInfo.title` 以及 `isingq_modeling_guide_get` 的 `connection.api_base_url`、`capabilities.hybrid_submit`、`confirm_payment` 区分权限与环境，仅凭包版本或连接名无法区分普通、生产 WorkBuddy、模拟和 SIT 入口。

| 模式 | 启用方式 | 能力与权限范围 |
| --- | --- | --- |
| 默认模式（普通 CLI、MCP `serve` 与 DSH） | 未设置 `ISINGQ_HYBRID_ENV` 或设为 `prod` | 保留既有生产矩阵与本地设备路径，默认开放生产混合求解（`https://api.isingq.com`），不因 WorkBuddy 配置扩大权限 |
| 可选 WorkBuddy 生产入口 | `node bin/isingq-mcp.js serve --workbuddy` | 面向生产环境（亦允许显式 `ISINGQ_HYBRID_ENV=off` 保留 QUBO/本地并关闭混合；拒绝 `sit` 与未知值），不与 `--technical` 同用，提供普通 4 工具，不修改外部配置 |
| WorkBuddy SIT 只检查模式 | `scripts/workbuddy-sit.cjs` 默认关闭 `allowHybridSubmit` | `preparation_only=true`、`hybrid_submit=false`、`confirm_payment=false`。矩阵、本地设备与混合模型均在检查后停止，不上传矩阵、不创建任务、不补付 |
| WorkBuddy SIT 真实混合模式 | `scripts/workbuddy-sit.cjs` 受信任启动配置 `allowHybridSubmit:true` | 仅开放伊辛云 SIT 的真实混合提交（`hybrid_submit=true`、`confirm_payment=true`）。矩阵与本地设备仍始终只检查，不扩大普通矩阵或本地权限 |

- 矩阵机型和费用来自实时目录。目录中未声明能力的条目仍可见，检查不通过时保留原因。在普通矩阵流程中，若用户未指定目标且本机恰好只配置了一条本地设备连接，准备阶段会自动预选并探测该本地设备（此时可跳过云目录列表）；WorkBuddy SIT 模式禁止该预选，只有用户指定或选择设备后才探测，且矩阵始终只做检查，不上传矩阵、不创建矩阵或本地任务。
- 生产混合与云端矩阵通过既有 `apiKey(env)` 使用 `ISINGQ_API_KEY` 或标准凭据文件。SIT 混合及云端显式 QUBO `environment=sit` 仅使用独立 `ISINGQ_SIT_API_KEY`（独立 WorkBuddy SIT 脚本另支持专用 SIT 私有凭据文件），绝不回退或借用生产 Key。未配置时仍可查看公开 QUBO 目录，混合准备提示配置后刷新。
- 普通求解（生产与开启提交的 SIT）下，`prepare`（省略 `precheck_consent`）仅读取能力与实时报价，**不上传模型、不留存原文件、不扣费**，直接进入唯一一次求解确认（`ready`）。用户看过报价、时限与目标说明后，明确选择可用余额或算力券并执行单次 `confirm_payment`；程序在创建任务前先自动执行免费的 `validate-hybrid`（OR JSON）或 `import-hybrid`（原生文件并留存到当前账户），若校验失败、摘要不符或超过服务实时编码上限（`maxEncodedBits`）则直接停止，零创建、零冻结、零扣费。仅当用户主动要求先做免费预检/导入预览（且明确同意外发）或处于 WorkBuddy SIT 只检查模式时，才传 `precheck_consent` 或走 `needs_precheck -> precheck`。提交后再用原记录调用 `status`、`review`、`history`。
- 普通模式切换 `ISINGQ_HYBRID_ENV` 共用默认本地记录目录，通过记录内的环境与账户绑定严格阻止跨环境提交或远端查询；独立 WorkBuddy SIT 脚本另使用独立数据目录。旧模拟或跨环境请求均不能作为当前环境的外发授权。只检查模式保存的旧计划与旧 `funding` 不能升级为可提交，旧产物仍可查，不自动换支付、不补付也不重提。接口故障时停止并保留原请求，不返回预设机型或报价。
- 普通回复中有产物时先在正文给出模型说明和实际本机文件链接，进度与后续回复始终保留用户实际链接。普通面向用户的文案按环境称呼“伊辛云”或“伊辛云 SIT”，不反复显示 API 地址。普通求解不再拆出前置预检确认，仅在最终求解提交前（选目标/付费方式）进行唯一一次明确确认；若用户主动要求免费预检或处于 SIT 只检查模式，外发确认与仅核对资金阶段禁止使用 `AskUserQuestion`。

## 1. 用户从哪里进入

| 用户意图 | 接入后的处理 | 需要用户决定的事 |
| --- | --- | --- |
| “帮我做一个预算分配方案” | 补齐必要业务条件。混合服务已开通、模型适配且允许上云时，优先推荐混合求解 | 缺失的业务条件、模型外发、适用的付款来源、本次提交确认 |
| “只建模，给我模型 JSON” | 已指定格式就沿用。原始数学模型导出 OR JSON，矩阵需求导出 QUBO | 仅在交付格式影响结果且无法判断时澄清 |
| “用这份 QUBO 求解”或“指定一台云端机型” | 复用已有 QUBO 或由 Agent 编码，按所选机型或设备准备矩阵任务 | 缺失的目标选择、适用的付款来源、本次提交确认 |
| “用实验室设备，数据留在本地” | 沿用本地设备流程。若只有 OR 模型，先在本机完成可验证的 QUBO 编码 | 缺失的设备选择、本次设备占用确认 |

用户指定的目标、数据去向和已有合法选择优先。普通推荐不代替提交授权。没有明确目标且仅配置一台本地设备时，矩阵任务保留现有本地预选行为。云端不可用、编码不支持或执行失败时，保留原模型并说明原因，切换目标由用户决定。

## 2. 从建模到交付

```mermaid
flowchart TD
    A["Agent 核对需求<br/>原生文件可本机先读并关联语义"]
    A -->|原始业务模型| B["OR JSON<br/>变量域与约束"]
    A -->|已有 QUBO 或需矩阵| C["QUBO<br/>编码与变量映射"]
    B -->|prepare 省略 precheck_consent| D["仅查能力与报价（0 上传、0 扣费）"]
    A -->|LP、MPS 等原文件| D
    B --> E["model<br/>仅本机导出"]
    C --> E
    C -->|prepare| F["云端或本地<br/>核对容量与资源"]
    D -->|普通提交模式| QH["混合唯一一次确认：展示模型或原文件说明、报价、时限与结算条件"]
    D -->|主动免费预检（可提交模式）| UP["按授权免费校验 JSON 或导入原文件"]
    UP --> QH
    D -->|WorkBuddy SIT 只检查模式| US["按授权免费预检/导入后仅核对报价"]
    US --> Y["仅核对后结束，不提交"]
    F -->|付费云矩阵| QM["矩阵确认：选择付款方式或更换目标"]
    QH -->|选付款并确认求解| GH["复查能力与报价，尚未预检时自动免费校验/导入<br/>失败或超限直接停止，0 扣费"]
    QH -->|修改模型| A
    QH -->|暂不求解| X["停止准备，保留产物"]
    QM -->|选付款并确认求解| GM["校验依据并提交矩阵任务"]
    QM -->|修改模型| A
    QM -->|暂不求解| X
    F -->|WorkBuddy SIT 只检查| Y
    F -->|普通模式本地或免费机型，用户确认| GM
    GH -->|混合云任务| H["提交 OR 或导入 modelId"]
    GM -->|云端矩阵| I["通过 /files/upload-bytes 上传 CSV 或 NPZ"]
    GM -->|本地设备| J["发送矩阵 CSV 至已配置设备"]
    H --> K["status<br/>续查原任务"]
    I --> K
    J --> K
    K -->|有可交付解| L["review<br/>复核业务结果"]
    K -->|无可交付解| M["说明停止原因<br/>与结算或解冻状态"]
```

用户已要求求解时，直接执行 `prepare`：对于 OR JSON 与 QUBO 输入，一次完成本机校验、文件导出和目标准备；对于原生 `hybrid_file`，默认 `prepare` 仅读取能力与报价（不提前上传、尚无 OR 导出产物），待确认导入或显式预检导入后才生成 `model.md` 与 `or-model.json`。若先前已执行 `model`，沿原 `request_id` 继续准备，复用已核验文件。没有数值实例时，Agent 先给出符号模型，不生成空矩阵。

### 动作与产物

| 阶段 | 矩阵流程 | 混合流程 |
| --- | --- | --- |
| `model` | 本机校验 `qubo` 或 `qubo_file`，导出说明、QUBO 与 CSV | 本机校验 `or_model` 或 `or_model_file`，导出 `model.md` 与 `or-model.json`（不接受 `hybrid_file`） |
| `prepare` | 核对云端机型或本地连接 | 读取能力和报价（0 上传；`hybrid_file` 此时无 OR 导出产物），普通提交模式直接进入 `ready` 单次确认；仅传 `precheck_consent` 主动预检或处于 SIT 只检查模式时提前预检/停在 `needs_precheck` |
| `precheck` | 不适用 | 可选显式预检路径（用户主动要求先看编码位数或 SIT 只检查模式）。校验完整模型或导入原文件（存档到该账户并导出产物），不创建任务 |
| `confirm_payment` | 普通模式付费云机型选择本次支付方式并确认后创建 `create-general`，WorkBuddy SIT 始终只检查矩阵 | 仅在开启提交时开放。用户明确选择本次可用支付方式求解后，先复查实时能力报价与文件摘要，如尚未预检则自动免费执行 `validate-hybrid` 或 `import-hybrid`（失败或超实时编码上限直接停止、不冻结扣费），通过后单次创建 `create-hybrid`，不自动换支付、不补付也不重提 |
| `confirm` | 普通模式本地、免费云机型或经旧 `funding` 选定资金后的计划 | 普通模式兼容经旧 `funding → ready` 选定资金后的单次提交确认（`funding` 本身不提交）；只检查模式旧计划与旧 `funding` 不能升级为可提交，旧产物仍可查 |
| `revise` | 关闭旧准备，保留文件 | 询问修改项，另建请求，重新取得外发和执行授权 |
| `status` | 读取原目标和任务号对应的状态、位串、目标值 | 查询执行状态、结算和可交付性，并独立检查候选 |
| `review` | 用原映射解码并复核业务约束 | 本机复核原变量、定义域、约束和目标，不接受替换模型 |

首次请求保留 `problem_summary`，只提供一种模型来源。普通 JSON 文件和原文件均需主机路径及实际字节的小写 SHA-256。`hybrid_file` 仅用于新 `prepare`，支持格式以服务返回为准，包括 LP、MPS 和 JSON。预检前重读同一原文件并核对摘要。导入后保留返回的模型与账户内的 `modelId`，不再依赖输入路径。`or_model_file` 则在本地解析 JSON，后续使用已保存的内联模型。两种路径都不需要 `review_file`。

跨模型切换需要保留原计划。由 OR 转到矩阵时，从原始条件重新编码，保存变量映射并生成新计划。只有矩阵时，无法可靠拆出原约束与罚项，切回混合求解需要取得原模型。新计划重新准备并确认。首版不要求 Toolkit 安装 Python 求解框架或通用编译器。

## 3. 确认、发送与恢复

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as Agent
    participant C as Toolkit Core
    participant S as 云端服务
    A->>C: prepare（省略 precheck_consent，可附 time_limit）
    C->>S: GET /tasks/hybrid-capabilities
    S-->>C: 格式、容量、时限、余额及算力券报价
    C-->>A: ready（0 上传），每种可用付款方式各有独立确认引用
    A->>U: 唯一一次确认：展示模型/文件说明、目标与报价、时限、结算规则
    U-->>A: 明确选择使用算力券或余额求解
    A->>C: confirm_payment，沿用选中方式与引用
    C->>S: GET /tasks/hybrid-capabilities（复查实时报价与规范）
    S-->>C: 最新能力与报价
    alt 报价或规范发生变化
        C-->>A: 停止提交，返回新报价/新引用并重新确认（0 上传）
    else 依据一致
        alt 尚未预检（默认单步流）
            alt OR JSON
                C->>S: POST /tasks/validate-hybrid（免费）
            else 原文件
                C->>S: POST /tasks/import-hybrid（免费，留存当前账户并导出产物）
            end
            S-->>C: 规范化模型、编码位数（导入另有 modelId）
            C->>C: 校验失败或超过实时 maxEncodedBits 则直接停止（0 扣费）
        end
        C->>C: 持久化本地防重占位（reserveStart）
        C->>S: POST /tasks/create-hybrid
        S-->>C: 返回任务号
        C-->>A: 保存并返回任务号与状态续查入口
        A->>C: status
        C->>S: 按原任务号查询
        S-->>C: 执行、结算与可交付结果
        C-->>A: 可复核候选或本次停止原因
    end
```

`model` 纯本机执行。普通混合求解中，`prepare`（省略 `precheck_consent`）仅读取能力与报价，不上传模型、不留存原文件，直接进入 `ready` 等待用户唯一一次目标与付费方式确认；待用户明确选择具体付款方式提交时，由 `confirm_payment` 在创建任务前自动完成免费的 `validate-hybrid` 或 `import-hybrid`（失败或超限直接停止、不冻结扣费；若导入成功而创建遇到可重试拒收如 HTTP 409，会复用已保存的 `modelId` 而不重复上传）。仅当用户主动要求先做免费预检/导入查看编码位数（且明确同意本次外发）时，`prepare` 才传一次性 `precheck_consent`（`validate_model` 或 `import_file`），两者不能混用；WorkBuddy SIT 只检查模式继续保留 `needs_precheck -> precheck -> 仅核对` 流程。取消准备不会删除已导入的文件。

- 付款偏好不能授权提交。最终提交前一次展示本次报价、时限、可用支付方式与资金规则，即提交时冻结余额或算力券，获得可行解、证明不可行或正式限时无解时结算，任务失败或允许取消时解冻，仅此时有一次明确确认。用户明确选择本次可用支付方式求解后，Host 仅执行选中选项的单次 `confirm_payment`。不同支付方式有独立的 `confirmation_ref`，不能替换、跨请求使用或拿预检引用提交。普通模式仍兼容 `funding → ready → confirm` 两步（`funding` 本身不提交），但只检查模式遗留的旧计划与旧 `funding` 不能升级为可提交。Host 负责取得用户同意。
- 创建请求使用 `name`、稳定的 `requestId`、`timeLimit`、`useCredit`、`pricingVersion`，以及二选一的 `model` 或 `modelId`。名称由请求标识生成，业务摘要和 Markdown 不进入创建参数。
- 能力或报价变化撤销旧确认。若创建时收到报价失效的 HTTP 409，刷新报价后重新选择支付方式并确认，沿用原请求号。余额或算力券不足时停止，不自动换支付方式。收到混合任务错误码 `30008` 时按账户不存在处理，提示核对当前账户与凭据，不引导补付。
- 先持久化占位，再发送创建请求。网络超时或回执不完整时按 `submission_unknown` 处理，保留记录，禁止换键或自动重提。拿到任务号后沿 `GET /tasks/{id}` 续查，查询不会创建或补付任务。

## 4. 怎样判断任务结果

仅在详情与原任务、原模型和提交参数一致，且 `status=2`、`billingStatus=paid`、`hasDeliverable=true`、`result.validated=true`、`result.feasible=true` 时进入候选核验。原变量、约束和目标通过复算后才显示 `candidate_ready`。调用 `review` 可沿原记录本机再核验，仍需对照用户的业务语义。

| 观察到的情况 | Toolkit 应交付的内容 |
| --- | --- |
| 已交付可行候选，包括限时找到的解 | 按原变量复算，报告业务目标与约束。只有存在有效最优性证明时才称最优 |
| 已证明不可行 | 展示证明结论和可用依据，不生成变量表 |
| 限时未找到可行解 | 报告时限与停止原因，可行性仍未知 |
| 已完成但待核对结算 | 保留任务号与续查动作（混合结果不提供 `task.view` 网页入口），不展示尚未交付的变量和目标值，不引导补付 |
| 变量缺失、复算不一致或数值能力不足 | 返回 `result_unavailable`，隐藏未核实的数值，沿原任务续查 |
| 服务执行失败或已取消 | 展示已知失败或取消原因、解冻说明和原任务号续查动作，区分受理未知与已明确失败 |

检查 `x` 变量集合与原模型完全相同。逐一复算边界、整数域、线性项与二次项，目标含常数。可行性和目标绝对容差均为 `1e-6`，目标值与 `objVal` 比对另允许相对容差 `1e-9`。不将变量赋值转换成位串。

生产混合任务在提交时冻结所选余额或算力券，获得可行解、证明不可行或正式求解达到任务时限仍无可行解时进行结算，任务失败或允许取消时解冻。仅以任务详情认定结算与交付状态。最新生产 OpenAPI 已移除 `pay-hybrid` 补付接口，不引导补付也不自动补付，错误码 `30008` 按账户不存在提示核对账户与凭据。

## 5. 本机复核样例

下例覆盖整数上下界、常数、二次项和等式，在 [Core 隔离测试](../test/guided-hybrid.test.js)中用合成回包验收。

```json
{
  "name": "allocate_three",
  "variables": {
    "x": {"vtype": "BINARY"},
    "y": {"vtype": "INTEGER", "lb": 0, "ub": 3}
  },
  "objective": {
    "sense": "MAXIMIZE",
    "constant": 1.25,
    "linear": {"x": 2, "y": 1},
    "quadratic": {"x,y": 0.5}
  },
  "constraints": [
    {"name": "total", "sense": "=", "rhs": 3, "linear": {"x": 1, "y": 1}}
  ]
}
```

枚举 8 种赋值，只有两种可行。用下列三组输入检查复核结果，避免只看目标值选解。

| x | y | 原目标值 | 预期判断 |
| --- | --- | --- | --- |
| 1 | 2 | 6.25 | 可行，枚举最优 |
| 0 | 3 | 4.25 | 可行，目标值较低 |
| 1 | 3 | 7.75 | 不可行，等式左侧为 4，要求为 3 |

负例还要覆盖未定义变量、上下界冲突、模型文件被改动，以及把求解结果 JSON 当成输入模型。校验失败应指出字段或文件，不能发起远端任务。

### 生产开放与运行时核验边界

生产环境已开放混合求解，`1.0.0` 默认连接生产 `https://api.isingq.com`。历史 SIT 联调仅作为既有阶段记录，生产与 SIT 的实际目录、计价、限额与账户权限始终以当次运行接口返回为准，能力标记为 `true` 不替代运行时可用性核对。

## 6. DSH 提交前验收

测试使用临时 Profile，打包安装同一分支的 Core 和原生插件。原版插件的版本声明会被 DSH 0.3.0-rc.2 拒绝。更新后的插件保留 21 个旧工具，新增 `isingq_solve`，普通 MCP 仍为 4 个工具。

| 被测环境 | 入口 | 通过条件 |
| --- | --- | --- |
| DSH CLI 0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.5、0.4.0-rc.1，Node.js 24.22.x | 原生工具注册表 | 能发现并执行统一工具，沿返回的动作继续，终态符合下表 |
| 桌面端自带 CLI 0.2.2-rc.5，Node.js 24.21.0 | 隔离的 Host 和原生工具注册表 | 实测兼容旧调用协议下相同的准备路径可达，Host 正常关闭 |

`packages/dsh-plugin/package.json` 的 `engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh-tools"]` 统一声明为 `>=0.1.0-rc.7 <2.0.0-0 || >=0.2.2-rc.5 <0.2.2 || >=0.3.0-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.4.0`：标准 npm semver 显式覆盖上表已实测的 `0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.5`、`0.4.0-rc.1`（对应 `>=0.2.2-rc.5 <0.2.2`、`>=0.3.0-rc.1 <0.3.0`、`>=0.4.0-rc.1 <0.4.0` 范围）与 `0.1.0`–`1.x` 正式版；DSH 宿主检查 `engines.dsh` 时开启 `includePrerelease: true`，允许安装到后续 `0.x` / `1.x` 预发布版本并排除 `2.0.0` 及以上。

| 用例 | 观测到的状态 | 允许出现确认操作 |
| --- | --- | --- |
| 只建模 | QUBO 导出三份文件，OR 导出两份，均为 `modeled` | 否 |
| 混合 OR 续接、JSON 文件、原文件导入 | 普通续接 `prepare` 仅读能力直达 `ready`（0 上传），显式预检/导入同样到达 `ready`，检查两种确认选项后取消 | 是，验收仅核对选项后取消 |
| 连续变量 | 有界、`encode: true` 和正精度时导出成功，字符串编码被拒绝 | 否 |
| 付费云端机型 | `ready`，确认选项分别绑定算力券和余额 | 是，验收只查看选项 |
| 免费云端机型 | 直接进入 `ready` | 是 |
| 本地设备 | 能力匹配时 `ready`，超出容量时 `blocked` | 仅容量匹配时 |
| 准备后取消 | `cancelled`，任务历史为空 | 否 |

[完整包验收脚本](../scripts/verify-dsh-plugin.js)通过 [DSH 原生调用](../scripts/dsh-verify-inspector/flows.mjs)执行隔离验证：安装阶段使用指定的本地 Plugin 与 Core tarball（依赖解析可能访问包源），工具流执行阶段使用 `MockAgent` 禁止真实网络并检查未进入创建、未产生求解记录。默认模式模拟生产混合链路（`https://api.isingq.com`），加 `--hybrid-mock` 时切换为模拟 SIT 混合链路（`https://api-sit.isingq.com`），同时覆盖矩阵目录与本地设备探测（`ISINGQ_HYBRID_ENV=off` 的阻断行为另由单测覆盖，不在本脚本用例表内）。宿主内的原生工具调用不验证在线模型自主选路，真实扣费与线上提交须单独核对。

WorkBuddy 生产模式通过可选入口 `node bin/isingq-mcp.js serve --workbuddy` 启动，面向生产环境（亦允许显式 `ISINGQ_HYBRID_ENV=off` 关闭混合并保留 QUBO/本地；拒绝 `sit` 与未知值）且不与 `--technical` 同用，不会自动修改外部配置。已有 `scripts/workbuddy-sit.cjs` 仍为隔离 SIT 入口，默认只做准备检查，受信任启动配置 `allowHybridSubmit:true` 后仅开放伊辛云 SIT 真实混合提交，自动化用例见[准备检查测试](../test/workbuddy-sit.test.js)。

## 7. 代码位置

| 入口 | 职责 |
| --- | --- |
| [工具定义](../packages/core/src/guided-tools.js) · [请求分发](../packages/core/src/guided-solve.js) | 校验输入、保存计划、分流矩阵和混合请求 |
| [本机产物](../packages/core/src/guided-model-artifacts.js) | 按模型类型导出和核验文件 |
| [混合引导](../packages/core/src/guided-hybrid.js) · [混合接口](../packages/core/src/hybrid-client.js) | 外发授权、报价、付款选择、提交确认和接口校验 |
| [混合任务](../packages/core/src/hybrid-runs.js) · [共用生命周期](../packages/core/src/solve-lifecycle.js) | 提交占位、防重、查询、结算状态与原变量复核 |
| [矩阵目标](../packages/core/src/target-service.js) · [矩阵传输](../packages/core/src/cloud-target.js) | 保留既有机型、设备和矩阵协议 |
