'use strict';

const { TOPICS, getKnowledge } = require('./knowledge');
const { modelingGuide } = require('./modeling');

const MODELING_GUIDE = modelingGuide();

const LAST_MODIFIED = '2026-08-17T00:00:00Z';
const SECURITY_LAST_MODIFIED = '2026-08-25T00:00:00Z';

const LOCAL_RESOURCE_CONTENT = {
  'isingq://modeling/qubo': `# QUBO 建模契约

目标函数：offset + Σ linear[i]·x_i + Σ quadratic[i,j]·x_i·x_j，其中 x_i ∈ {0,1}；legacy 校验支持 1 至 2048 个二进制变量；显式目标按当前目录能力或已核实本地合同及客户端容量核对。

输入必填项：${MODELING_GUIDE.qubo_contract.input_schema.required.join(", ")}。linear/quadratic/variables省略为[]，offset省略或null为0；完整规范化输出不是必填清单。

${MODELING_GUIDE.qubo_contract.transport_boundary.description}

意图入口：${Object.keys(MODELING_GUIDE.intent_routes).join(' / ')}。数据阶段：symbolic_model / numeric_matrix / cloud_submission。概念解释不安装，仅建模不要求云权限；缺实例值可先做符号模型，只阻断依赖步骤，不重复追问已知信息。

按当前入口选用步骤：
${MODELING_GUIDE.required_sequence.map((step) => '- ' + step).join('\n')}

用户确认业务范围、目标约束、实际目标、数据去向及适用资源影响；云端展示适用参数与付款选择，本地包括设备占用，不主动列模式或内部后处理；Agent 在本轮上下文中关联校验返回的 model_sha256、求解参数和稳定幂等键。矩阵/hash/日志按需提供，无需用户读懂矩阵；专业技术交付要求完整满足。

结果证据状态：
${Object.entries(MODELING_GUIDE.result_evidence.states).map(([state, evidence]) => '- ' + state + '：' + evidence).join('\n')}

${Object.values(MODELING_GUIDE.explanation_contract).join('\n')}

${MODELING_GUIDE.agent_rules.join('\n')}

isingq_solve_start 被 Host 放行后会立即创建远端任务。MCP 不弹出额外的操作系统求解确认框；Host 可以根据自身工具权限策略再次要求确认。

最低 energy 不自动证明业务约束满足，也不自动证明全局最优。`,
  'isingq://security/data-flow': `# 数据流与安全边界

- 交互环境默认从用户电脑的私有文件读取 IsingQ API Key；Headless 管理员可在 Agent 启动前注入 ISINGQ_API_KEY，运行时不持久化该变量。Agent 不得接收、设置或显示 Key。
- legacy 云 API 固定为 https://api.isingq.com，不支持通过运行时环境变量替换目标域名；显式云目标绑定所选环境。
- 企业知识、建模引导、QUBO 校验以及原始运筹模型（OR JSON）的结构校验与导出完全在用户电脑执行。
- 混合求解（isingq_solve 的 OR 模型或原生文件路径）：普通求解 prepare 仅读取当前混合环境的能力与报价，不上传模型、不留存文件，直接进入唯一一次求解确认；仅在用户明确选择付款方式确认提交后，才先自动免费校验完整模型或上传原生文件（并留存到当前账户），通过后创建任务并冻结所选余额或算力券（校验失败或超限直接停止，不冻结扣费）。若用户主动要求只做免费预检且明确授权外发，仍可通过 precheck 或一次性 precheck_consent 执行。获得可行解、证明不可行或正式限时无解时按报价结算，执行失败或允许取消时解冻；最新生产接口已移除补付。不要将混合冻结与结算规则套用到矩阵或本地设备任务。
- legacy isingq_solve_start 及 target.kind=cloud 的 isingq_target_solve_start 将矩阵经对应云端链路发送至 IsingQ；target.kind=local 的 isingq_target_solve_start 将矩阵发送至所选本地求解服务，不走云上传／创建，不携带云 Key 或付款参数。所有求解提交均须先取得本次执行的明确确认，Host 放行后创建所选目标的任务。
- MCP 不为求解另开操作系统确认框。Agent 必须在调用前取得用户确认，Host 可以根据自身权限策略再次确认。
- legacy 校验保留 2048 边界；显式目标展示所选环境的公开云目录及具名本地连接，执行规模按当前实际能力与客户端容量核对。
- 本地记录保存模型、任务标识、矩阵摘要和结果，不保存 API Key。
- 知识／引导／本地校验不外发模型数据；提交的数据去向以本次明确选择的云端或本地目标为准，不自动换目标。
- 提交结果不确定时会标记 submission_unknown，禁止自动重复创建任务。`,
};

const knowledgeResources = Object.entries(TOPICS).map(([topic, definition]) => ({
  topic,
  uri: definition.uri,
  name: `isingq-${topic.replaceAll('_', '-')}`,
  title: definition.title,
  description: definition.description,
  mimeType: 'text/markdown',
  annotations: { audience: ['user', 'assistant'], priority: 0.8, lastModified: LAST_MODIFIED },
}));

const RESOURCES = [
  {
    uri: 'isingq://about',
    name: 'isingq-about',
    title: 'IsingQ 与伊辛智能（兼容入口）',
    description: '兼容旧版本的公司与 IsingQ 实体说明；内容与 company/profile 一致。',
    mimeType: 'text/markdown',
    annotations: { audience: ['user', 'assistant'], priority: 0.9, lastModified: LAST_MODIFIED },
  },
  ...knowledgeResources.map(({ topic: _topic, ...resource }) => resource),
  {
    uri: 'isingq://modeling/qubo',
    name: 'isingq-qubo-modeling',
    title: 'IsingQ 建模与求解规则（OR 与 QUBO）',
    description: '原始运筹模型（OR 混合求解）与 QUBO 变量、约束、Penalty、Agent/Host 确认责任和结果解释契约。',
    mimeType: 'text/markdown',
    annotations: { audience: ['assistant'], priority: 1, lastModified: LAST_MODIFIED },
  },
  {
    uri: 'isingq://security/data-flow',
    name: 'isingq-data-flow',
    title: 'IsingQ MCP 数据流与安全边界',
    description: 'API Key、知识查询、OR 混合求解预检/导入、QUBO 矩阵与求解结果的本地与远端边界。',
    mimeType: 'text/markdown',
    annotations: { audience: ['user', 'assistant'], priority: 0.9, lastModified: SECURITY_LAST_MODIFIED },
  },
];

const topicByUri = new Map(knowledgeResources.map((resource) => [resource.uri, resource.topic]));

function readResource(uri) {
  if (uri === 'isingq://about') return { uri, mimeType: 'text/markdown', text: getKnowledge('company').answer };
  if (Object.hasOwn(LOCAL_RESOURCE_CONTENT, uri)) {
    return { uri, mimeType: 'text/markdown', text: LOCAL_RESOURCE_CONTENT[uri] };
  }
  const topic = topicByUri.get(uri);
  if (!topic) return null;
  return { uri, mimeType: 'text/markdown', text: getKnowledge(topic).answer };
}

module.exports = { RESOURCES, readResource };
