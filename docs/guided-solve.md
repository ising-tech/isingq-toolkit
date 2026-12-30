# 业务求解门面（1.0.0）

Core 公开 `GUIDED_SOLVE_CONTRACT_VERSION='isingq-guided-solve-v1'` 与 `service.guideSolve(args)`，MCP 为 `isingq_solve`。本版本不会自动替换已有安装、外部配置或用户技能。

普通 `serve` 仅发现安全配置、公开知识、短建模引导和统一求解四个工具，初始化与建模／数据流资源使用普通业务说明。新增可选 WorkBuddy 生产入口 `node bin/isingq-mcp.js serve --workbuddy`，面向生产环境（亦允许显式 `ISINGQ_HYBRID_ENV=off` 关闭混合求解并保留 QUBO 与本地设备；拒绝 `sit`、空值与未知值），不与 `--technical` 同用，也不会自动切换外部 Host 配置。`serve --technical` 或 `createHandler(service,{tools_profile:'technical'})` 显式发现完整技术工具和资源。既有技术工具的显式调用仍保留，原始 Core 目标 API 及记录不变。

| action | 业务输入 | 行为 |
| --- | --- | --- |
| model | 一份模型（`qubo`/`qubo_file`/`or_model`/`or_model_file`）与 problem_summary，可选 model_markdown | 仅本机校验与导出（不接受 `hybrid_file`），不读取目录、设备或凭据，不创建任务 |
| prepare | 首次传一份模型（含开启混合时专用的原生文件 `hybrid_file`）与 problem_summary，已有计划沿用返回的调用 | QUBO 按目标准备；混合求解默认读取生产环境能力与报价（0 上传；原生 `hybrid_file` 此时尚无 OR 导出文件，导入成功后导出）并直达 `ready` 单次确认（仅主动要求免费预检或 SIT 只检查模式时先预检/停在 `needs_precheck`），环境关闭时仅留在本机 |
| precheck | 使用本次外发申请的现成调用 | 可选显式预检路径（普通模式下需以新 `prepare + precheck_consent` 主动申请预览；SIT 只检查模式下停在 `needs_precheck` 后沿此动作继续），向当前混合环境验证完整模型或导入原文件，不创建或结算任务 |
| choose | request_id；可选target_id | 无目标标识时仅查看完整选项，保留原选择；提供选项标识后才改选 |
| confirm_payment | 沿返回的付款求解选项调用，绑定 payment 和 confirmation_ref | 用户确认当前报价与该支付方式后直接提交，不再二次确认 |
| revise | request_id | 保留文件并撤销旧确认，询问修改内容后重新准备 |
| funding | request_id、payment=credits或balance | 普通模式兼容保留（`funding → ready → confirm`，仅记录付款来源、不提交）；只检查模式下亦仅核对资金，不能升级为可提交 |
| confirm | 直接使用当前现成call（含request_id及confirmation_ref） | 仅使用Core保存的计划（免费云目标、本地设备或普通模式经 `funding` 选定资金后的计划）；依据变化先返回新摘要，等待新的确认 |
| status | request_id或solve_id二选一 | 查询原任务，不重新提交 |
| review | request_id或solve_id二选一；可选review业务核验信息 | 仅读原任务候选，解码并复用既有数学报告核验；不查询设备、不上传、不创建任务 |
| history | 可选limit、offset | 按每笔原来源分页查看 |
| manage | 可选request_id | 打开原有连接管理页，不创建求解任务 |
| refresh | request_id | 保留模型与合法选择，刷新可用性及当前摘要 |
| cancel | request_id | 仅停止提交前准备，不等于远程任务取消 |

正常首次建模／准备在存在本机产物时返回`modeling`建模产物段，并统一返回完整程序求解呈现`reply`及`actions`（原生 `hybrid_file` 普通准备未导入前可无 `modeling` 导出产物，导入成功后生成）。普通出口不再重复返回可被自由拼装的summary对象；内部摘要仍用于生成reply与确认绑定。应呈现变量、业务目标、约束、公式及实际文件入口，不能把正常回复压成纯求解摘要。`modeling`含status、markdown、files（label/path）、files_markdown、location、note；纯status可仅返回files_only，不用“已展示”标记推断用户看过。每项为`{label,call:{tool:"isingq_solve",arguments:{...}}}`；控制关联只在现成调用参数内，不作为顶层用户摘要字段。提交前prepare返回后，Host先完成用户已经明确的业务选择：选项与用户给出的名称和来源无歧义相符时，沿该项现成call继续准备，不要求重复选择；已有明确付款选择同样复用，不代选资金或擅自改变目标。选择不等于提交。在缺少目标或付款选择、需要外发授权、遇到阻断或等待本次提交确认时，展示本步回复。正式确认或选择目标时，正文保留完整业务内容（有 `modeling` 时按其 `display` 展示实际模型与文件链接，原生 `hybrid_file` 未导出产物时展示原文件摘要）、实时报价及冻结/结算规则，禁止跳过正文直接弹窗；普通 MCP 与 DSH 原生插件在宿主具备原生问答工具（如 DSH 的 `ask_user_question`）时，优先由原生卡片以单题承载全部 `actions` 自然语言选项，正文不再重复列出编号菜单；WorkBuddy 生产入口按其专用契约仅在最终真实付款或提交确认时使用 `AskUserQuestion`（预检、仅核对付款与目标选择不使用原生弹窗）；无原生问答工具时保留 `reply` 中的完整纯文字菜单（`needs_precheck` 外发征询始终保持纯文字）。选项只显示名称，已有菜单不重复列出。调用参数、请求标识和确认引用只用于内部续接。Host 在用户选择后执行对应的现成调用。业务状态、就绪或具体阻断原因、模型规模、实际目标、数据去向及资源影响仍可核对；目标／付款选项也有现成调用。提交后返回原目标与任务号，存在已核实的网页查看入口时一并展示（混合结果返回任务号与 `status`/`review` 动作，不提供 `task.view`）；候选返回bits、变量映射与含offset的原QUBO目标值，仍须按业务约束核验。设备内部处理、最优性和扣费不能从任务成功推断。

Core在私有记录中持有完整业务摘要、模型、变量映射、目标、参数、准备依据及稳定幂等标识。短reply不照抄传入的长摘要或系数／能量推断，只呈现程序已知的本步事实；业务目标与约束由Host保留原建模上下文。普通调用不接受这些技术参数的注入。确认回放、重启或受理未知均沿原记录，不能换键重提；其他新请求也受原目标引擎的模型占用规则保护。确认call还绑定当前内容及阶段版本；选择目标／付款或实际准备依据变化会撤销或更新版本，旧call不能被最新准备内容静默升级。相同版本已提交的回放只读同一原记录。普通容量事实来自当次设备／目录及明确部署范围，未知如实未知，不从名称推规模或增加内部精度门槛。确认动作必须来自Host本次实际用户确认；不透明请求标识只关联内容，不证明人工授权。

选择时保留全部目标，按已知条件展示支持的变量数。只知道上限就只显示上限。准备完成后，目标和规模各说明一次，保留数据去向、资源或费用说明。`targets[].guidance` 和 `suggestions` 供宿主查阅，不重复拼接到回复中。建议不影响确认绑定，正式求解仍须明确确认。

普通模式（默认 CLI、MCP `serve` 与可选 WorkBuddy 生产入口 `node bin/isingq-mcp.js serve --workbuddy`）保持原有生产矩阵和本机设备路径不变，并默认在生产环境开放混合求解（固定 `https://api.isingq.com`）。环境变量 `ISINGQ_HYBRID_ENV` 未设置时默认 `prod`，显式配置仅支持 `prod`、`sit`、`off`，其他拼写或空值均禁止启用混合求解。生产凭据通过既有 `apiKey(env)` 使用 `ISINGQ_API_KEY` 或标准凭据文件，SIT 固定 `https://api-sit.isingq.com` 且仅使用独立 `ISINGQ_SIT_API_KEY`（云端显式 QUBO 目标的 `environment=sit` 亦强制使用独立 `ISINGQ_SIT_API_KEY`），互不回退、互不混发。普通环境切换 `ISINGQ_HYBRID_ENV` 共用默认本地记录目录，通过记录内的环境与账户绑定阻止跨环境提交或远端查询；`serve --workbuddy` 限定生产环境（允许显式 `ISINGQ_HYBRID_ENV=off` 关闭混合求解并保留 QUBO 与本地设备，仍严格拒绝 `sit` 及未知值）且不与 `--technical` 同用，不会自动切换外部配置。

隔离的 WorkBuddy SIT 脚本 `scripts/workbuddy-sit.cjs` 仍固定指向 SIT，使用独立的本地数据目录并支持可选的专用 SIT 私有凭据文件，在两种模式下均保持宿主登记名 `isingq-flow-test`，通过 `serverInfo.title` 与 `capabilities.hybrid_submit`、`confirm_payment` 区分权限，传输层缺失已验证动作上下文时一律拒绝请求。默认处于只检查模式（`allowHybridSubmit` 关闭），矩阵、本地设备与混合模型均在准备检查通过后直接结束，展示检查结果和本机文件，不显示提交或设备管理操作，不上传矩阵、不创建任务、不补付。仅在受信任启动时显式配置 `allowHybridSubmit:true` 后，才开启仅限伊辛云 SIT 的真实混合任务提交，普通矩阵和本地设备不因此扩大权限，WorkBuddy SIT 中的矩阵与本地设备仍始终只检查。真实提交模式下，普通混合求解 `prepare`（省略 `precheck_consent`）仅读取能力与报价（0 上传）直达单次确认，用户看过本次完整报价后明确选择余额或算力券并执行单次 `confirm_payment` 时由程序先自动免费校验/导入再提交（主动要求免费预检时仍可显式传 `precheck_consent`），提交后沿原记录调用 `status`、`review`、`history`。只检查模式的旧计划与旧 `funding` 不能升级为可提交，旧产物仍可查，不自动换支付、不补付也不重提。普通会话和离线测试的行为分别由 `test/guided-solve.test.js` 验证。

普通回复中有建模产物时，先在正文给出模型说明和实际本机文件链接，进度查询与后续回复始终保留用户实际链接。面向用户的普通文案按实际环境称呼“伊辛云”或“伊辛云 SIT”，不反复显示 API 地址。普通求解不再前置外发预检问答，仅在最终求解提交前进行唯一一次目标与付费确认；若用户主动要求免费预检或处于 SIT 只检查模式，外发确认与仅核对资金阶段禁止使用 `AskUserQuestion`。

云端普通调用使用当前公开目录及生产环境，次数为1；明确固定处理要求优先，否则使用产品默认处理。付款不代选。连接管理／准备不上传矩阵，确认后才发送到摘要中的实际目的地。本地默认、文件表示与数学规则仍由原Core维护，业务门面不另写转换。

`ordinarySetupResult(normalizeSetupResult(raw))`提供安全配置的同源普通投影：saved／available／simulation／unknown、configured、远端尚未核实及下一步；保留`configureApiKeyAsync`的私密输入流程，不接收对话秘密。原技术配置结果仍可用于审计。

接口能约束普通参数、持久计划和返回内容，不能控制任意Host最终措辞，也不能验证不可伪造的人类授权。技术profile与旧显式接口保留兼容能力，不属于权限隔离边界。

## 模型输入和混合求解边界

先读取同一连接的 `isingq_modeling_guide_get`，再检查 `isingq_solve` 的输入定义。MCP 的 `data.capabilities`、`runtime_identity.capabilities` 和 DSH 建模引导均来自 Core 的 `SOLVE_CAPABILITIES`。必须区分能力声明与实际可用性，这些字段为 `true` 只说明当前加载构建支持该操作，不代表当前账户、凭据、余额或算力券、环境开关与远端服务已可用，设备状态、权限、报价和用户确认仍须在运行时核对。

| 字段 | 默认生产构建的值 | 调用方处理 |
| --- | --- | --- |
| `or_model` | `isingq-or-model-v1` | 同时确认工具有 `or_model` 输入，再导出原始模型 |
| `or_model_file` | `true` | 文件输入还需对应的文件描述字段 |
| `qubo_solve` | `true` | 可以沿现有矩阵路径准备，实际能否提交取决于所选目标 |
| `hybrid_prepare`、`hybrid_submit` | 默认 `true` | 未设置 `ISINGQ_HYBRID_ENV` 时默认生产环境为 `true`。设为 `off`、空值或无效拼写时禁用混合求解并返回 `hybrid_blocker`。WorkBuddy SIT 只检查模式为 `hybrid_prepare=true` 与 `hybrid_submit=false`，显式配置 `allowHybridSubmit:true` 后再声明 `hybrid_submit=true`。即使字段为 `true`，账户与服务可用性仍需运行时核对 |
| `hybrid_environment`、`hybrid_precheck`、`hybrid_auto_precheck`、`hybrid_file` | 默认 `prod`、`true`、`true`、`true` | 标记当前混合环境（`prod` 或 `sit`）、显式外发预检、自动预检与原生文件导入支持 |

旧版缺少新字段时，既有 QUBO 按旧契约继续。用户明确要求 OR 而能力缺失时，说明需升级或重连，不切换其他服务或把请求改成 QUBO。升级后重新发现工具，不能用版本号、工具名或数量代替能力检查。

普通 MCP 与本分支 DSH 原生插件都提供 `isingq_solve`。本机 `model` 在 `qubo`、`qubo_file`、`or_model`、`or_model_file` 中任选其一；新 `prepare` 除上述四种外，在混合求解开启时还支持第五种输入 `hybrid_file`（原生 `.lp`/`.mps`/JSON 文件，默认 `prepare` 阶段仅读能力与报价、无 OR 导出产物，导入成功后导出 `model.md` 与 `or-model.json`）。文件输入均使用 Toolkit 所在主机的普通文件路径 `path` 和原始字节摘要 `sha256`。校验或导入后沿用保存的快照，不再依赖输入路径。

以下调用只导出原始运筹模型。在 `isingq_modeling_guide_get` 的业务引导中也能取得 `or_model_example`，DSH 对应字段在 `guided_modeling` 下。

```json
{
  "action": "model",
  "problem_summary": "分配三个单位，最大化含交叉项的收益",
  "or_model": {
    "variables": {"x": {"vtype": "BINARY"}, "y": {"vtype": "INTEGER", "lb": 0, "ub": 3}},
    "objective": {"sense": "MAXIMIZE", "constant": 1.25, "linear": {"x": 2, "y": 1}, "quadratic": {"x,y": 0.5}},
    "constraints": [{"name": "total", "sense": "=", "linear": {"x": 1, "y": 1}, "rhs": 3}]
  }
}
```

OR 模型在本机生成 `model.md` 和 `or-model.json`。变量名不能含逗号，二次项用逗号分隔两个已声明的变量名。整数变量需要安全整数上下界，连续变量需要有限上下界、`encode: true` 和正数 `precision`。模型允许小数系数。程序核对字段和变量引用，未进行远端编译或求解。OR 输入不接受矩阵专用的 `review_file`。

普通环境默认在生产开启混合求解（`https://api.isingq.com`），显式设置 `ISINGQ_HYBRID_ENV=off`、空值或其他无效拼写时禁用混合求解并在 `hybrid_openapi_unavailable` 停止。显式设置 `ISINGQ_HYBRID_ENV=sit` 时连接 `https://api-sit.isingq.com` 且仅使用独立 `ISINGQ_SIT_API_KEY`，不复用生产 Key 或标准凭据文件，不自动改投矩阵，不扩大普通矩阵或本地权限。详见[混合流程](hybrid-solver-flow.md)。

1. `model` 纯本机运行。普通求解时 `prepare`（省略 `precheck_consent`，可附整数秒 `time_limit`）仅读取能力与实时报价，**不上传模型、不留存原文件**，直接进入 `ready` 等待用户唯一一次确认。仅当用户主动要求先做免费预检/导入查看编码位数（且明确授权本次外发）时，才传一次性 `precheck_consent`（`validate_model` 或 `import_file`）。仅建模、刷新和修改后的新模型不沿用旧授权。
2. 在 WorkBuddy SIT 只检查模式（`preparation_only=true`）下，未传 `precheck_consent` 时仍停在 `needs_precheck`，已有建模产物时先在正文给出模型说明与实际本机文件链接（原生 `hybrid_file` 预检前展示原文件说明与留存提示），用文字确认一次外发后沿 `precheck` 校验，再于 `needs_payment` 仅核对报价并结束（禁止 `AskUserQuestion`）。
3. 可提交连接在 `ready` 一次展示本次报价、时限、可用支付方式与资金规则（提交时冻结余额或算力券，获得可行解、证明不可行或正式限时无解时结算，任务失败或允许取消时解冻；生产分支下若本机已配置本地求解器则附只读提示），仅此时进行唯一一次明确确认。用户看过本次完整报价后明确选择具体可用支付方式求解，才执行单次 `confirm_payment`；若尚未预检，程序会在创建任务前自动免费完成 `validate-hybrid` 或 `import-hybrid`（原文件留存当前账户），校验失败或超实时编码上限直接停止、不冻结扣费。用户先前的资金偏好不能授权提交，不自动换支付、不补付也不重提，报价或规范变化时刷新并重新确认。普通模式仍兼容既有 `funding → ready → confirm` 两步回调（`funding` 本身不提交），但只检查模式遗留的旧计划与旧 `funding` 不能升级为可提交，旧产物仍可查。
4. 提交后沿原记录使用 `status`、`review`、`history`，进度与历史回复保留用户实际文件链接。`status` 只查原任务，最新生产 OpenAPI 已移除补付，不引导补付也不代扣，遇到混合错误码 `30008` 按账户不存在处理并核对凭据。`no_solution` 区分正式限时与不可行证明。只有可交付且通过原模型校验的候选才展示 `result.variables` 与 `result.objective`。沿 `review` 复核，不接收替换模型。

## QUBO 的本机产物

引导中的 `qubo_example` 可直接用作 `qubo` 输入。位索引从 0 开始。一次项使用 `index` 和 `coefficient`，二次项使用不同的 `i`、`j` 和 `coefficient`。可选的 `variables` 中每项须有 `index` 和 `name`。仅建模或准备时展示公式和状态，未取得候选前不补算候选目标值或声称最优。

Core导出`GUIDED_MODEL_ARTIFACT_CONTRACT_VERSION=isingq-guided-model-artifacts-v1`。可选`model_markdown`是Agent编写的业务说明，完整保存并绑定本次QUBO；工具不据此认证业务语义等价。Core复用WorkspaceArtifacts，在私有目录固定轮次的本请求output目录创建model.md、qubo.json、matrix.csv，拒绝覆盖及不安全路径。数学表达、变量映射、normalized QUBO与CSV来自同一输入；小模型完整展开，大模型用精确求和式与映射概述，完整系数和映射在文件，不把大矩阵内联到对话。

同一计划choose/status/refresh复用文件，不重复导出。确认前及最终异步目标准备后核对文件字节与输入绑定；改动／缺失／损坏会阻断并撤销旧确认版本，恢复后仍需新的明确确认，不覆盖、自动修复或自动提交。已受理历史仍按原记录读取。

业务建模由宿主Agent完成，业务对话是否联网由宿主决定；QUBO校验／准备／产物处理在Toolkit运行主机进行。文件入口仅代表该主机上的实际本机文件；当前范围为本地stdio，不为远程客户端承诺可点即开，也没有新增下载服务。

完整模型正文展示前核对当前文件字节；不一致、缺失或不安全时不返回缓存正文冒充文件，未提交计划转阻断并撤销旧确认。已受理任务仍读取原输入和原状态，文件问题单独标注。纯进度的files_only不重复大文件哈希，status/integrity为not_checked并明确未重新核对；已发现的失配仍如实unavailable。只建模计划在文件核对、故障和恢复中保持纯本机处理，只有用户显式选择prepare才进入目标阶段。文件链接使用合法Markdown目标编码，实际files[].path保持真实绝对路径。

矩阵路径就绪主操作按目标类别区分：免费云端与本地设备为确认求解、更换求解目标、管理本地设备、暂不提交四项；付费云端合并为直接选算力券求解、余额求解、修改模型、更换求解目标、暂不求解（更换目标或取消后再管理本地设备）；具体目标只在选择阶段列出。refresh底层能力保留，但不作为每次就绪菜单项；管理后提供“配置完成，继续检查”的现成回调，实际阻断时可重新检查。明确要求求解准备时直接prepare（同时导出并准备目标），model仅用于纯建模／导出，不是前置强制轮次。

新导出的自动QUBO数学段使用独立LaTeX `$$…$$` 和 `aligned`，数值、符号及多位下标由已验证QUBO机械生成；科学计数使用乘以10的幂，不把字母e当变量。小模型分行完整表达，大模型用精确求和式及完整文件。`modeling.math_format`仅标记自动QUBO段：新导出为latex，旧manifest无标记为legacy_text；不迁移或覆盖旧文件。Agent的model_markdown原文保留，公式由生产者使用行内或独立LaTeX数学块，不由程序猜改任意文本。

## 候选结果的业务收尾

`GUIDED_RESULT_REVIEW_CONTRACT_VERSION=isingq-guided-result-review-v1`。普通 MCP 仍是四个工具，增加的是同一 `isingq_solve` 中的只读 `review` 动作；整个工具仍含提交、管理等动作，不能将整体标成只读。

1. 正常求解返回 `candidate_ready` 时提供“核对并解读本次结果”现成 call。Host 继续原求解链，不停在位串／任务成功处，也不再问用户是否允许解读。
2. Host 沿用原建模上下文，只在该 call 中补充 `review` 业务信息。`model`、`data` 复用既有 math-model-v1；可选 `baseline` 是同模型参考方案。变量直接使用原位 ID `x_0`、`x_1` 等，或提供原编码 `bindings`。不修改原控制关联，不把 QUBO 罚项目标当作业务目标。
3. 程序只读取一次原任务快照，从该记录的位串构造本次赋值；不接收候选替换、自报目标或核验结论。先用共享 QUBO 函数核对位串及原 QUBO 值，再调用 `buildVerifiedReport` 复算原业务模型的目标、变量域、逐条约束与可比基线。
4. `result_reviewed` 表示本次复核操作完成，业务结果另看 `review.status=feasible|infeasible`；原任务的技术状态和结果文件不改写。回复直接给业务变量、目标值、逐项复核、参考方案比较及明确范围。Host 再基于这些已核对事实解释业务含义，不新增未核实数字、硬件或收益结论。

业务输入示例（仅示范结构，实际数值和约束须逐项沿用原模型）：

```json
{
  "model": {
    "schema_version": "math-model-v1",
    "id": "original-business",
    "variables": [{"id":"x_0","domain":"binary","label":"原决策含义"}],
    "objective": {"sense":"max","expression":{"terms":[{"coefficient":3,"variables":["x_0"]}]}},
    "constraints": [{"id":"limit","expression":{"terms":[{"coefficient":1,"variables":["x_0"]}]},"relation":"le","rhs":1}]
  },
  "data": {},
  "baseline": {"x_0":0}
}
```

整数／补码／取反等编码必须用原映射显式表示。`bindings` 为业务变量 ID 到 math-model-v1 表达式的对象，例如 `q=x_0+2*x_1`：`{"q":{"terms":[{"coefficient":1,"variables":["x_0"]},{"coefficient":2,"variables":["x_1"]}]}}`。映射系数使用整数常量；引用必须落在原位串范围。解码表达式也由既有精确整数计算器执行，不执行任意代码。

解码先代入原记录中已知的0/1位，再交给同一精确整数求值器；这些原位不占用业务变量配额。每项引用1到2个原位，纯常量使用 `constant`，不使用空引用项。代入保留项的顺序和零项，非法系数即便会乘到0也拒绝，中间溢出也拒绝，不只检查最终总值。

没有原业务核验信息时返回 `needs_review_model`，仍提供已核对的位串解码和 QUBO 值，业务目标与可行性保持未知。原业务信息由 Host 整理；真有业务缺项时只询问缺项，不要求用户提供 JSON、字段名或内部协议。不从模型说明自由文本解析出权威约束，也不默认为无约束。

数学核验保持有限整数、目标至多二次、约束仿射与安全整数运算。业务变量、约束、模型总项及映射总项不再沿用原型的256／1024／20000数量上限；完整原模型按实际规模核验，也不以设备位数推算约束数。统一使用 `isingq-verification-capacity-v1` 输入容量保护，普通review对完整model/data/baseline/bindings合计计算紧凑UTF-8 JSON字节，默认按4095满二次模型加余量计算为1 GiB，运行设置为 `ISINGQ_MAX_VERIFICATION_INPUT_BYTES`（十进制整数字节）。同源Core模型及报告入口也对各自完整核验输入作聚合检查；不复用求解记录或矩阵文件的容量设置。核验容量属于宿主后台信息，不在正常业务答复中展开。容量超限、配置无效、映射越界或算术溢出时为 `review_blocked`，不截断、缩放、改模、重算或把失败当可行；维护者调整核验进程容量后可重试同一保存候选。所有历史／再次核对均只消费原记录，不读云 Key，不访问设备或账单；历史列表不批量自动复核。

普通review复用 `buildVerifiedReport(document,{render:false})` 的同一份候选核验事实、摘要及数值比较，不构建随后会被丢弃的完整报告Markdown；独立报告入口默认仍完整渲染。聊天表格仍最多40行，完整变量域与全部约束先核验并保留结构数据，失败项优先展示；4095位机型不意味着只取256个业务变量。

输入模型及映射仍由 Host 负责表达原业务语义；数值核验不自动证明自然语言完整性、QUBO 等价或全局最优。普通回复由同一次核验事实生成，完整技术报告能力继续由既有报告 API 提供；本动作不新增结果网页或强制文件交付。

较大模型通过Core的 `writeMathModelReviewFile` 生成清单与分块数据，model/prepare附带 `review_file` 后，确认／状态／候选复核沿同一原请求自动携带引用。review_file与内联review互斥；复核仅消费保存候选，不允许文件自报候选或核验结论。文件方式会写新的完整核验明细，原任务、模型和结果不写回。当前默认依据及云端规则责任边界见 [文件分块核验](../packages/core/REVIEW-FILE.md)。
