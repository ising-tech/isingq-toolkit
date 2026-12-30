// IsingQ 的原生 DSH 插件：进程内复用 @ising-tech/isingq-core，直接向 DSH 注册工具。
//
// 必须是 ESM：@deepseek-ai/dsh-tools 是 ESM 包，CJS require() 会与 loader 的
// 并发 import() 竞争（ERR_REQUIRE_ESM_RACE_CONDITION）。用静态 import 引入
// defineTool，共享 CJS core 则经 createRequire 加载。
//
// 相比 MCP 桥接，原生插件额外暴露 MCP Resources、拥有类型化输出与 Code Mode
// 支持，且不额外起子进程。只有 API Key 输入走 setup.js 的异步安全输入；
// 求解授权交由 DSH Host 的工具权限与用户确认流程处理。

import { defineTool } from '@deepseek-ai/dsh-tools';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  checkUpdate,
  createBackgroundUpdates,
  RESOURCES,
  SolverService,
  TOOL_DEFINITIONS,
  GUIDED_TOOL_DEFINITION,
  ORDINARY_INSTRUCTIONS,
  configureApiKeyAsync,
  normalizeSetupResult,
  getKnowledge,
  modelingGuide,
  ordinaryModelingGuide,
  readResource,
  validateDelivery,
  DeliveryValidationError,
  VerifiedReportError,
  buildVerifiedReport,
} = require('@ising-tech/isingq-core');

export const name = 'isingq-dsh-plugin';
export const inject = ['tools'];

const OBJECT_SCHEMA = { type: 'object', additionalProperties: true };
const RESOURCE_LIST_SCHEMA = { type: 'array', items: { type: 'object', additionalProperties: true } };
// Complex nested objects in isingq_solve (OR models and math-model-v1 review specs)
// stay opaque at the DSH DSL boundary so core receives all fields losslessly and validates
// unknown keys without silent filtering.
const GUIDED_OPAQUE_FIELDS = new Set(['or_model', 'review']);
const ORDINARY_SHARED_TOOLS = new Set([
  'isingq_api_key_setup',
  'isingq_knowledge_get',
  'isingq_modeling_guide_get',
  'isingq_solve',
]);
const DSH_GUIDED_PREFIX = '【DSH 默认建模与求解入口：原始运筹模型（OR 混合求解）与 QUBO 统一使用本工具；等待用户正式确认或选择目标时（不含主动预检外发文字征询 needs_precheck），先在正文展示本次返回的完整业务正文与报价/规则摘要（有 modeling 时按其 display 展示实际模型与文件链接，原生文件未导出产物时展示原文件摘要），再优先调用 DSH 原生问答工具 ask_user_question 以单题呈现 actions 的全部自然语言选项供点击选择（此时正文不重复列编号菜单）；无该工具时保留完整纯文字菜单，禁止跳过正文直接弹窗】';
const DSH_LEGACY_COMPAT_PREFIX = '【兼容/技术工具：普通优化建模与混合求解请优先使用 isingq_solve，仅主动技术查询或兼容旧流程时调用】';
const DSH_GUIDE_PREFIX = 'DSH 环境下普通优化建模与求解默认使用 isingq_solve（优先保留原始运筹模型并按能力走混合求解，也可处理 QUBO），仅在主动技术查询或兼容旧流程时使用其他细粒度工具。等待用户正式确认或选择目标时（不含主动预检外发文字征询 needs_precheck），先在正文展示本次返回的完整业务正文与报价/规则摘要（有 modeling 时按其 display 展示实际模型与文件链接，原生文件未导出产物时展示原文件摘要），再优先调用 DSH 原生问答工具 ask_user_question 以单题呈现 actions 的全部自然语言选项供点击选择（此时正文不重复列编号菜单）；无该工具时保留完整纯文字菜单，禁止跳过正文直接弹窗。';

function dshToolDescription(definition) {
  if (definition.name === GUIDED_TOOL_DEFINITION.name) return `${DSH_GUIDED_PREFIX}${definition.description}`;
  if (ORDINARY_SHARED_TOOLS.has(definition.name)) return definition.description;
  return `${DSH_LEGACY_COMPAT_PREFIX}${definition.description}`;
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function dshParameters(inputSchema, { opaqueFields = null } = {}) {
  const required = new Set(inputSchema.required || []);
  return Object.fromEntries(Object.entries(inputSchema.properties || {}).map(([key, schema]) => {
    if (opaqueFields?.has(key)) {
      return [key, {
        type: 'object',
        additionalProperties: true,
        ...(schema.description !== undefined ? { description: schema.description } : {}),
        ...(required.has(key) ? { required: true } : {}),
      }];
    }
    // The DSH schema subset rejects minimum/maximum and default. Numeric
    // bounds remain visible in descriptions and are enforced by shared core.
    const parameter = Object.fromEntries(
      ['type', 'description', 'enum', 'additionalProperties']
        .filter((field) => schema[field] !== undefined)
        .map((field) => [field, schema[field]]),
    );
    // DSH expresses nullable primitive unions with oneOf, not a type array.
    if (Array.isArray(parameter.type)) {
      parameter.oneOf = parameter.type.map(type => ({ type }));
      delete parameter.type;
    }
    if (parameter.type === 'object' && parameter.additionalProperties === undefined) {
      parameter.additionalProperties = true;
    }
    // DSH expects a property map with per-property required:true at every
    // depth, rather than JSON Schema's required array on the object itself.
    if (schema.properties) parameter.properties = dshParameters(schema);
    if (schema.items) parameter.items = dshParameters({ properties: { item: schema.items } }).item;
    if (required.has(key)) parameter.required = true;
    return [key, parameter];
  }));
}

function nativeModelingGuide(problemSummary) {
  return {
    default_entry: {
      tool: GUIDED_TOOL_DEFINITION.name,
      instructions: `${DSH_GUIDE_PREFIX}${ORDINARY_INSTRUCTIONS}`,
    },
    guided_modeling: ordinaryModelingGuide(problemSummary),
    ...modelingGuide(problemSummary),
  };
}

export function apply(ctx, { backgroundUpdates } = {}) {
  if (GUIDED_TOOL_DEFINITION?.name !== 'isingq_solve' || typeof ordinaryModelingGuide !== 'function') {
    throw new Error('当前 @ising-tech/isingq-core 缺少统一求解入口。请将插件与同一构建的 Core 配套安装后重载 DSH Profile。');
  }
  try {
    if (backgroundUpdates === undefined) backgroundUpdates = createBackgroundUpdates({ mode: 'inline' });
    backgroundUpdates?.start();
  } catch { backgroundUpdates = null; }
  let service;
  const getService = () => service ||= new SolverService();
  const execute = {
    isingq_update_check: (args) => checkUpdate(args),
    isingq_api_key_setup: async (args) => normalizeSetupResult(await configureApiKeyAsync({ force: args.force === true })),
    isingq_knowledge_get: (args) => getKnowledge(args.topic, args.locale),
    isingq_modeling_guide_get: (args) => nativeModelingGuide(args.problem_summary),
    isingq_solve: (args) => getService().guideSolve(args),
    isingq_delivery_validate: (args) => {
      if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(key => key !== 'document')) {
        throw new DeliveryValidationError('delivery_unknown_field', 'arguments', '仅允许 document 字段；所有交付声明必须放在 document 内');
      }
      return validateDelivery(args.document);
    },
    isingq_report_verify: (args) => {
      if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(key => key !== 'document')) {
        throw new VerifiedReportError('report_unknown_field', 'arguments', '仅允许 document 字段；所有核验输入必须放在 document 内');
      }
      try { return buildVerifiedReport(args.document); }
      catch (error) {
        if (error instanceof VerifiedReportError) throw error;
        throw Object.assign(new Error('本地报告核验未完成；请检查可信运行时完整性与兼容性，再重试 report verify。'), { code: 'report_failed' });
      }
    },
    isingq_qubo_validate: (args) => getService().validate(args.qubo),
    isingq_solve_start: (args) => getService().start(args),
    isingq_solve_poll: (args) => getService().poll(args.solve_id),
    isingq_solve_result_get: (args) => getService().get(args.solve_id),
    isingq_solver_targets_list: (args) => getService().listTargets(args),
    isingq_target_solve_prepare: (args) => getService().prepareTarget(args),
    isingq_target_solve_start: (args) => getService().startTarget(args),
    isingq_solver_profiles_list: () => ({ profiles: getService().profileList() }),
    isingq_solver_profiles_save: (args) => getService().profileSave(args.profile),
    isingq_solver_profiles_delete: (args) => getService().profileDelete(args.profile_id),
    isingq_solver_config_open: () => getService().openTargetConfig(),
    isingq_solve_records_list: (args) => getService().listRuns(args),
    isingq_target_delivery_validate: (args) => getService().validateTargetDelivery(args),
  };
  for (const definition of [...TOOL_DEFINITIONS, GUIDED_TOOL_DEFINITION]) {
    ctx.tools.register(defineTool({
      name: definition.name,
      description: dshToolDescription(definition),
      // DSH uses a schema DSL rather than arbitrary nested JSON Schema. Keep
      // opaque document boundaries shallow; the shared core owns all strict
      // validation, including unknown fields, OR models and claimed statistics.
      parameters: definition.name === 'isingq_delivery_validate'
        ? { document: { type: 'object', additionalProperties: true, required: true,
          description: 'QUBO delivery document；含 qubo，可选 candidate_bits/claimed_summary/test_ledger/business_solution；由本地 core 严格校验，引用不执行。' } }
        : definition.name === 'isingq_report_verify'
          ? { document: { type: 'object', additionalProperties: true, required: true,
            description: 'isingq-verified-report-v1 document；model/data/candidates 及可选 baseline/top_k 由本地 core 严格校验。只消费核验结果，不自行补数字、排名或约束结论。' } }
          : definition.name === GUIDED_TOOL_DEFINITION.name
            ? dshParameters(definition.inputSchema, { opaqueFields: GUIDED_OPAQUE_FIELDS })
            : dshParameters(definition.inputSchema),
      output: { schema: OBJECT_SCHEMA, render: renderJson },
      execute: (args) => {
        const deliver = (data) => {
          if (['isingq_modeling_guide_get', 'isingq_qubo_validate', 'isingq_knowledge_get'].includes(definition.name)) {
            try {
              const notice = backgroundUpdates?.takeNotice();
              if (notice) return { ...data, update_notice: notice };
            } catch { /* Keep optional update delivery out of the business result path. */ }
          }
          return data;
        };
        const data = execute[definition.name](args);
        return data && typeof data.then === 'function' ? data.then(deliver) : deliver(data);
      },
    }));
  }

  ctx.tools.register(defineTool({
    name: 'isingq_resource_list',
    description: '列出 isingq-mcp 本机公开知识资源清单（URI、标题、说明）。这些资源在 MCP 桥接模式下不可见。',
    parameters: {},
    output: { schema: RESOURCE_LIST_SCHEMA, render: renderJson },
    execute() {
      return RESOURCES;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'isingq_resource_read',
    description: '读取指定的 isingq-mcp 本机资源内容（URI 见 isingq_resource_list）。',
    parameters: {
      uri: { type: 'string', required: true, description: '资源 URI，如 isingq://modeling/qubo' },
    },
    output: { schema: OBJECT_SCHEMA, render: renderJson },
    execute(args) {
      const content = readResource(args.uri);
      if (!content) throw new Error(`资源不存在（uri=${args.uri}）`);
      return content;
    },
  }));
}
