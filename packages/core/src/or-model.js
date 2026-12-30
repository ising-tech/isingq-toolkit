'use strict';

const crypto = require('node:crypto');

const OR_MODEL_DIGEST_VERSION = 'isingq-or-model-v1';
const TOP_KEYS = new Set(['name', 'variables', 'objective', 'constraints']);
const BINARY_KEYS = new Set(['vtype', 'lb', 'ub', 'encode']);
const INTEGER_KEYS = new Set(['vtype', 'lb', 'ub', 'encode']);
const CONTINUOUS_KEYS = new Set(['vtype', 'lb', 'ub', 'encode', 'precision']);
const OBJECTIVE_KEYS = new Set(['sense', 'constant', 'linear', 'quadratic']);
const CONSTRAINT_KEYS = new Set(['name', 'sense', 'rhs', 'linear', 'quadratic']);
const VTYPES = new Set(['BINARY', 'INTEGER', 'CONTINUOUS']);
const OBJECTIVE_SENSES = new Set(['MINIMIZE', 'MAXIMIZE']);
const CONSTRAINT_SENSES = new Set(['=', '<=', '>=']);

class OrModelError extends Error {
  constructor(code, fieldPath, message) {
    super(message);
    this.name = 'OrModelError';
    this.code = code;
    this.path = fieldPath;
  }
}

const fail = (fieldPath, message) => {
  throw new OrModelError('or_model_invalid', fieldPath, `${message}（field=${fieldPath}）`);
};

const setKey = (target, key, value) =>
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });

function assertPlainObject(value, fieldPath, label = '对象') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const received = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    fail(fieldPath, `必须是 JSON ${label}（received=${received}）`);
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !desc?.enumerable || !Object.hasOwn(desc, 'value')) {
      fail(fieldPath, '必须只包含可枚举的普通 JSON 数据字段');
    }
  }
  return keys;
}

function assertAllowedKeys(obj, allowed, fieldPath, label) {
  const keys = assertPlainObject(obj, fieldPath, label);
  const unknown = keys.filter(key => !allowed.has(key));
  if (unknown.length) fail(`${fieldPath}.${unknown[0]}`, `包含未知字段（fields=${unknown.join(',')}）`);
  return keys;
}

function assertDenseArray(value, fieldPath) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    fail(fieldPath, `必须是 JSON 数组（received=${value === null ? 'null' : typeof value}）`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || keys.some(key => key !== 'length'
    && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')))) {
    fail(fieldPath, '必须是无稀疏空洞、无附加属性的普通 JSON 数组');
  }
  return value;
}

// Diagnostics must not call a rejected value's conversion hooks.
const received = value => value === null ? 'null'
  : typeof value === 'number' || typeof value === 'boolean' ? String(value) : typeof value;

function finiteNumber(value, fieldPath) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(fieldPath, `必须是有限数字（received=${received(value)}）`);
  }
  return value === 0 ? 0 : value;
}

function safeInteger(value, fieldPath) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail(fieldPath, `必须是有限安全整数（received=${received(value)}）`);
  }
  return value === 0 ? 0 : value;
}

function validName(value, fieldPath) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    fail(fieldPath, '名称必须是不含控制字符的非空字符串');
  }
  return value.trim();
}

function validateLinearMap(raw, declaredVars, fieldPath) {
  const keys = assertPlainObject(raw, fieldPath, '线性系数映射');
  const out = {};
  for (const key of keys) {
    const entryPath = `${fieldPath}[${JSON.stringify(key)}]`;
    if (!declaredVars.has(key)) fail(entryPath, `引用了未声明变量（variable=${key}）`);
    setKey(out, key, finiteNumber(raw[key], entryPath));
  }
  return out;
}

function validateQuadraticMap(raw, declaredVars, fieldPath) {
  const keys = assertPlainObject(raw, fieldPath, '二次系数映射');
  const out = {};
  for (const key of keys) {
    const entryPath = `${fieldPath}[${JSON.stringify(key)}]`;
    const parts = key.split(',');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      fail(entryPath, `二次项键必须是逗号分隔的二元变量名 "u,v"（key=${key}）`);
    }
    const [u, v] = parts;
    if (!declaredVars.has(u)) fail(entryPath, `二次项引用了未声明变量（variable=${u}）`);
    if (!declaredVars.has(v)) fail(entryPath, `二次项引用了未声明变量（variable=${v}）`);
    setKey(out, key, finiteNumber(raw[key], entryPath));
  }
  return out;
}

function validateVariables(rawVariables, imported) {
  const names = assertPlainObject(rawVariables, 'variables', '变量定义映射');
  if (!names.length) fail('variables', '至少须声明一个变量');
  const declaredVars = new Map();
  const normalized = {};
  const counts = { BINARY: 0, INTEGER: 0, CONTINUOUS: 0 };

  for (const name of names) {
    if (!name || name !== name.trim() || /[\x00-\x1f\x7f,]/.test(name) || name === '__proto__') {
      fail(`variables[${JSON.stringify(name)}]`, '变量名须为非空字符串，不含首尾空白、控制字符或逗号（,）');
    }
    const varPath = `variables.${name}`;
    const spec = rawVariables[name];
    assertPlainObject(spec, varPath, '变量定义');
    const vtype = spec.vtype;
    if (typeof vtype !== 'string' || !VTYPES.has(vtype)) {
      fail(`${varPath}.vtype`, `vtype 必须是 BINARY、INTEGER 或 CONTINUOUS（received=${received(vtype)}）`);
    }

    const entry = { vtype };
    if (vtype === 'BINARY') {
      assertAllowedKeys(spec, BINARY_KEYS, varPath, '变量定义');
      // Only a native import may pin a binary variable to 0 or 1.
      const lb = Object.hasOwn(spec,'lb') ? spec.lb : 0;
      const ub = Object.hasOwn(spec,'ub') ? spec.ub : 1;
      if (imported && lb === ub && (lb === 0 || lb === 1)) {
        entry.lb = lb;
        entry.ub = ub;
      } else {
        if (lb !== 0) fail(`${varPath}.lb`, `BINARY 变量显式声明下界时必须为 0（received=${received(lb)}）`);
        if (ub !== 1) fail(`${varPath}.ub`, `BINARY 变量显式声明上界时必须为 1（received=${received(ub)}）`);
        if (Object.hasOwn(spec,'lb')) entry.lb = 0;
        if (Object.hasOwn(spec,'ub')) entry.ub = 1;
      }
      if (Object.hasOwn(spec, 'encode')) {
        if (typeof spec.encode !== 'boolean') fail(`${varPath}.encode`, `encode 必须是布尔值（received=${typeof spec.encode}）`);
        entry.encode = spec.encode;
      }
    } else if (vtype === 'INTEGER') {
      assertAllowedKeys(spec, INTEGER_KEYS, varPath, '变量定义');
      if (!Object.hasOwn(spec, 'lb')) fail(`${varPath}.lb`, 'INTEGER 变量必须声明有限安全整数下界 lb');
      if (!Object.hasOwn(spec, 'ub')) fail(`${varPath}.ub`, 'INTEGER 变量必须声明有限安全整数上界 ub');
      const lb = safeInteger(spec.lb, `${varPath}.lb`);
      const ub = safeInteger(spec.ub, `${varPath}.ub`);
      if (lb > ub) fail(varPath, `变量 ${name} 上下界冲突（lb=${lb} > ub=${ub}）`);
      entry.lb = lb;
      entry.ub = ub;
      if (Object.hasOwn(spec, 'encode')) {
        if (typeof spec.encode !== 'boolean') fail(`${varPath}.encode`, `encode 必须是布尔值（received=${typeof spec.encode}）`);
        entry.encode = spec.encode;
      }
    } else {
      assertAllowedKeys(spec, CONTINUOUS_KEYS, varPath, '变量定义');
      if (!Object.hasOwn(spec, 'lb')) fail(`${varPath}.lb`, 'CONTINUOUS 变量必须声明有限下界 lb');
      if (!Object.hasOwn(spec, 'ub')) fail(`${varPath}.ub`, 'CONTINUOUS 变量必须声明有限上界 ub');
      const lb = finiteNumber(spec.lb, `${varPath}.lb`);
      const ub = finiteNumber(spec.ub, `${varPath}.ub`);
      if (lb > ub) fail(varPath, `变量 ${name} 上下界冲突（lb=${lb} > ub=${ub}）`);
      if (!Object.hasOwn(spec, 'encode') || spec.encode !== true) {
        fail(`${varPath}.encode`, `CONTINUOUS 变量必须显式声明 encode=true（received=${received(spec.encode)}）`);
      }
      if (!Object.hasOwn(spec, 'precision')) fail(`${varPath}.precision`, 'CONTINUOUS 变量必须显式声明正有限 precision');
      const precision = finiteNumber(spec.precision, `${varPath}.precision`);
      if (precision <= 0) fail(`${varPath}.precision`, `CONTINUOUS 变量 precision 必须是正有限数字（value=${precision}）`);
      entry.lb = lb;
      entry.ub = ub;
      entry.encode = true;
      entry.precision = precision;
    }

    counts[vtype] += 1;
    declaredVars.set(name, entry);
    setKey(normalized, name, entry);
  }
  return { variables: normalized, declaredVars, counts };
}

function validateObjective(raw, declaredVars) {
  assertAllowedKeys(raw, OBJECTIVE_KEYS, 'objective', '目标定义');
  if (typeof raw.sense !== 'string' || !OBJECTIVE_SENSES.has(raw.sense)) {
    fail('objective.sense', `objective.sense 必须是 MINIMIZE 或 MAXIMIZE（received=${received(raw.sense)}）`);
  }
  return {
    sense: raw.sense,
    constant: Object.hasOwn(raw, 'constant') ? finiteNumber(raw.constant, 'objective.constant') : 0,
    linear: Object.hasOwn(raw, 'linear') ? validateLinearMap(raw.linear, declaredVars, 'objective.linear') : {},
    quadratic: Object.hasOwn(raw, 'quadratic') ? validateQuadraticMap(raw.quadratic, declaredVars, 'objective.quadratic') : {},
  };
}

function validateConstraints(raw, declaredVars) {
  if (raw === undefined) return [];
  return assertDenseArray(raw, 'constraints').map((item, i) => {
    const itemPath = `constraints[${i}]`;
    assertAllowedKeys(item, CONSTRAINT_KEYS, itemPath, '约束定义');
    const entry = {};
    if (Object.hasOwn(item, 'name')) entry.name = validName(item.name, `${itemPath}.name`);
    if (typeof item.sense !== 'string' || !CONSTRAINT_SENSES.has(item.sense)) {
      fail(`${itemPath}.sense`, `约束 sense 必须是 "="、"<=" 或 ">="（received=${received(item.sense)}）`);
    }
    entry.sense = item.sense;
    if (!Object.hasOwn(item, 'rhs')) fail(`${itemPath}.rhs`, '缺少必填右端项 rhs');
    entry.rhs = finiteNumber(item.rhs, `${itemPath}.rhs`);
    if (Object.hasOwn(item, 'linear')) entry.linear = validateLinearMap(item.linear, declaredVars, `${itemPath}.linear`);
    if (Object.hasOwn(item, 'quadratic')) entry.quadratic = validateQuadraticMap(item.quadratic, declaredVars, `${itemPath}.quadratic`);
    return entry;
  });
}

function sortRecord(record) {
  const sorted = {};
  for (const key of Object.keys(record).sort()) setKey(sorted, key, record[key]);
  return sorted;
}

function validateOrModel(input, { imported = false } = {}) {
  assertAllowedKeys(input, TOP_KEYS, 'or_model', 'OR 模型');
  if (!Object.hasOwn(input, 'variables')) fail('variables', '缺少必填字段 variables');
  if (!Object.hasOwn(input, 'objective')) fail('objective', '缺少必填字段 objective');

  const name = Object.hasOwn(input, 'name') ? validName(input.name, 'name') : undefined;
  const { variables, declaredVars, counts } = validateVariables(input.variables, imported);
  const objective = validateObjective(input.objective, declaredVars);
  const constraints = validateConstraints(input.constraints, declaredVars);

  const orModel = { ...(name !== undefined ? { name } : {}), variables, objective, constraints };
  const canonical = {
    model_digest_version: OR_MODEL_DIGEST_VERSION,
    ...(name !== undefined ? { name } : {}),
    variables: sortRecord(variables),
    objective: {
      sense: objective.sense,
      constant: objective.constant,
      linear: sortRecord(objective.linear),
      quadratic: sortRecord(objective.quadratic),
    },
    constraints: constraints.map(c => ({
      ...(c.name !== undefined ? { name: c.name } : {}),
      sense: c.sense,
      rhs: c.rhs,
      ...(c.linear ? { linear: sortRecord(c.linear) } : {}),
      ...(c.quadratic ? { quadratic: sortRecord(c.quadratic) } : {}),
    })),
  };
  const modelSha256 = crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');

  return {
    or_model: orModel,
    summary: {
      name: name ?? null,
      variable_count: declaredVars.size,
      variable_counts: counts,
      objective_sense: objective.sense,
      objective_constant: objective.constant,
      objective_linear_terms: Object.keys(objective.linear).length,
      objective_quadratic_terms: Object.keys(objective.quadratic).length,
      constraint_count: constraints.length,
      model_sha256: modelSha256,
    },
  };
}

const cell = value => String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

function codeCell(value) {
  const escaped = cell(value);
  let maxRun = 0;
  for (const match of escaped.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const pad = /^`|`$/.test(escaped) || (/^ .* $/.test(escaped) && escaped.trim().length > 0) ? ' ' : '';
  return `${fence}${pad}${escaped}${pad}${fence}`;
}

function latexMagnitude(value) {
  const [mantissa, exponent] = String(value).toLowerCase().split('e');
  if (exponent === undefined) return mantissa;
  const power = '10^{' + Number(exponent) + '}';
  return mantissa === '1' ? power : mantissa + String.raw` \times ` + power;
}

const latexVar = name => /^[A-Za-z][A-Za-z0-9]*$/.test(name)
  ? name
  : String.raw`\text{` + name.replace(/([\\{}$%&#_^~])/g, '\\$1') + '}';

function formatTerms(constant, linear = {}, quadratic = {}, latex = true) {
  const terms = [];
  const push = (coeff, symbol = '') => {
    if (latex && coeff === 0) return;
    const mag = Math.abs(coeff);
    const num = latex ? latexMagnitude(mag) : String(mag);
    const body = symbol && mag === 1 ? symbol : symbol ? `${num}${latex ? ' ' : '*'}${symbol}` : num;
    terms.push({ negative: coeff < 0, body });
  };
  if (constant !== 0) push(constant);
  for (const [name, coeff] of Object.entries(linear)) push(coeff, latex ? latexVar(name) : name);
  for (const [pair, coeff] of Object.entries(quadratic)) {
    const [u, v] = pair.split(',');
    const symbol = latex
      ? (u === v ? `${latexVar(u)}^{2}` : `${latexVar(u)} ${latexVar(v)}`)
      : (u === v ? `${u}^2` : `${u}*${v}`);
    push(coeff, symbol);
  }
  return terms.length ? terms : [{ negative: false, body: '0' }];
}

const joinTerms = terms =>
  terms.map((t, i) => (i === 0 ? (t.negative ? '- ' : '') : t.negative ? ' - ' : ' + ') + t.body).join('');

function renderOrLatex(orModel, summary) {
  const rows = [];
  const senseOp = orModel.objective.sense === 'MAXIMIZE' ? String.raw`\max` : String.raw`\min`;
  const totalConstraintTerms = orModel.constraints.reduce(
    (sum, c) => sum + Object.keys(c.linear || {}).length + Object.keys(c.quadratic || {}).length, 0
  );
  const small = summary.variable_count <= 40
    && (summary.objective_linear_terms + summary.objective_quadratic_terms) <= 40
    && summary.constraint_count <= 40
    && totalConstraintTerms <= 80;

  if (small) {
    const objTerms = formatTerms(orModel.objective.constant, orModel.objective.linear, orModel.objective.quadratic, true);
    for (let start = 0; start < objTerms.length; start += 3) {
      let line = start === 0 ? `${senseOp} &` : String.raw`&\quad`;
      for (let idx = start; idx < Math.min(start + 3, objTerms.length); idx++) {
        const term = objTerms[idx];
        line += (idx === 0 ? (term.negative ? ' - ' : ' ') : term.negative ? ' - ' : ' + ') + term.body;
      }
      rows.push(line);
    }
    orModel.constraints.forEach((c, index) => {
      const prefix = index === 0 ? String.raw`\text{s.t.} &\quad ` : String.raw`&\quad `;
      const op = c.sense === '<=' ? String.raw`\le` : c.sense === '>=' ? String.raw`\ge` : '=';
      const rhs = (c.rhs < 0 ? '- ' : '') + latexMagnitude(Math.abs(c.rhs));
      rows.push(`${prefix}${joinTerms(formatTerms(0, c.linear, c.quadratic, true))} ${op} ${rhs}`);
    });
  } else {
    const constant = (orModel.objective.constant < 0 ? '- ' : '') + latexMagnitude(Math.abs(orModel.objective.constant));
    rows.push(`${senseOp} & ${constant} + \\sum_{v \\in \\mathcal{L}} c_{v} v + \\sum_{(u,v) \\in \\mathcal{Q}} q_{u,v} u v`);
    if (summary.constraint_count > 0) {
      rows.push(String.raw`\text{s.t.} &\quad g_{k}(x) \bowtie_{k} b_{k},\quad 1 \le k \le ` + summary.constraint_count);
    }
  }
  return {
    small,
    lines: ['$$', String.raw`\begin{aligned}`, ...rows.map((r, i) => r + (i < rows.length - 1 ? String.raw` \\` : '')), String.raw`\end{aligned}`, '$$'],
  };
}

function renderOrModel(orModel, summary, prose) {
  const provided = typeof prose === 'string' && prose.trim().length > 0;
  const senseLabel = orModel.objective.sense === 'MAXIMIZE' ? 'MAXIMIZE（最大化）' : 'MINIMIZE（最小化）';
  const lines = [
    '# 建模产物', '', '## 业务建模说明', '',
    provided ? prose : '未提供业务建模说明；当前仅按输入OR模型保存数学表达。未提供的业务目标、约束语义及变量含义保持未知，不从名称或系数反推业务语义。',
    '', '## 模型规模与摘要', '',
    '- 原始运筹模型（OR JSON），本次不生成 QUBO 矩阵。',
    ...(orModel.name ? [`- 模型名称：${cell(orModel.name)}`] : []),
    `- 变量规模：共 ${summary.variable_count} 个原变量（BINARY ${summary.variable_counts.BINARY}，INTEGER ${summary.variable_counts.INTEGER}，CONTINUOUS ${summary.variable_counts.CONTINUOUS}）`,
    `- 目标方向：${senseLabel}；常数项 ${summary.objective_constant}；线性项 ${summary.objective_linear_terms} 个；二次项 ${summary.objective_quadratic_terms} 个`,
    `- 约束数量：共 ${summary.constraint_count} 条`,
    '', '## OR数学表达', '',
  ];

  const latex = renderOrLatex(orModel, summary);
  lines.push(...latex.lines, '');
  if (!latex.small) lines.push('完整目标系数、变量定义域与全部约束保存在 or-model.json 中，不在正文展开大规模系数。', '');

  lines.push('## 变量与定义域', '');
  if (summary.variable_count <= 40) {
    lines.push('| 变量 | 类型 | 定义域 | 精度 / 编码 |', '| --- | --- | --- | --- |');
    for (const [name, spec] of Object.entries(orModel.variables)) {
      const binary = (spec.lb ?? 0) === (spec.ub ?? 1) ? '{' + spec.lb + '}' : '{0, 1}';
      const domain = spec.vtype === 'BINARY' ? binary : spec.vtype === 'INTEGER' ? `[${spec.lb}, ${spec.ub}] ∩ Z` : `[${spec.lb}, ${spec.ub}]`;
      const extra = [
        ...(spec.precision !== undefined ? [`precision=${spec.precision}`] : []),
        ...(spec.encode !== undefined ? [`encode=${spec.encode}`] : []),
      ].join(', ') || '-';
      lines.push(`| ${cell(name)} | ${spec.vtype} | ${cell(domain)} | ${cell(extra)} |`);
    }
  } else {
    lines.push(`共有 ${summary.variable_count} 个原变量（BINARY ${summary.variable_counts.BINARY}，INTEGER ${summary.variable_counts.INTEGER}，CONTINUOUS ${summary.variable_counts.CONTINUOUS}），完整变量定义与上下界见 or-model.json。`);
  }

  lines.push('', '## 约束清单', '');
  if (!orModel.constraints.length) {
    lines.push('未声明显式约束；仅保留变量定义域。');
  } else if (orModel.constraints.length <= 40) {
    lines.push('| 约束 | 表达式 | 关系 | 右端项 |', '| --- | --- | --- | --- |');
    orModel.constraints.forEach((c, index) => {
      const linearCount = Object.keys(c.linear || {}).length;
      const quadCount = Object.keys(c.quadratic || {}).length;
      const exprCell = linearCount + quadCount > 20
        ? cell(`共 ${linearCount} 个线性项、${quadCount} 个二次项（完整系数见 or-model.json）`)
        : codeCell(joinTerms(formatTerms(0, c.linear, c.quadratic, false)));
      lines.push(`| ${cell(c.name || `#${index + 1}`)} | ${exprCell} | ${c.sense} | ${c.rhs} |`);
    });
  } else {
    lines.push(`共有 ${orModel.constraints.length} 条约束，完整约束定义见 or-model.json。`);
  }

  lines.push('', '## 核对范围', '', '本机检查仅覆盖 OR 模型结构校验与数学表达生成，不包含求解、可行性或最优性结论。请对照业务说明检查约束是否完整。', '');
  return lines.join('\n');
}

const OR_MODEL_INPUT_SCHEMA = {
  type: 'object',
  description: '原始运筹模型 OR JSON。variables 按变量名声明 vtype，INTEGER 需 lb/ub，CONTINUOUS 另需 encode=true 和正数 precision。objective.sense 为 MINIMIZE 或 MAXIMIZE，支持 constant、linear 和以 x,y 为键的 quadratic。constraints 用 sense（=、<=、>=）、rhs 和对应系数。可选模型名请放在 or_model.name，不要传顶层 name。本机建模；混合求解可用时普通求解由 confirm_payment 自动免费校验并提交（主动预检需本次明确同意）。与其他模型输入及 review_file 互斥。',
  properties: {
    name: { type: 'string', minLength: 1, description: '可选的模型名称。' },
    variables: {
      type: 'object',
      minProperties: 1,
      description: '变量定义映射（变量名不含逗号）。BINARY 可选 lb=0、ub=1、布尔 encode；INTEGER 须安全整数 lb/ub、可选布尔 encode；CONTINUOUS 须有限 lb/ub、显式 encode=true 及正有限 precision。',
      additionalProperties: {
        oneOf: [
          {
            type: 'object',
            properties: { vtype: { const: 'BINARY' }, lb: { const: 0 }, ub: { const: 1 }, encode: { type: 'boolean' } },
            required: ['vtype'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              vtype: { const: 'INTEGER' },
              lb: { type: 'integer' },
              ub: { type: 'integer' },
              encode: { type: 'boolean' },
            },
            required: ['vtype', 'lb', 'ub'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              vtype: { const: 'CONTINUOUS' },
              lb: { type: 'number' },
              ub: { type: 'number' },
              encode: { const: true },
              precision: { type: 'number', exclusiveMinimum: 0 },
            },
            required: ['vtype', 'lb', 'ub', 'encode', 'precision'],
            additionalProperties: false,
          },
        ],
      },
    },
    objective: {
      type: 'object',
      description: '目标函数定义：sense 为 MINIMIZE 或 MAXIMIZE，支持 constant、linear 与逗号二元键 quadratic（如 "x,y"）。',
      properties: {
        sense: { type: 'string', enum: ['MINIMIZE', 'MAXIMIZE'] },
        constant: { type: 'number', default: 0 },
        linear: { type: 'object', additionalProperties: { type: 'number' }, default: {} },
        quadratic: { type: 'object', additionalProperties: { type: 'number' }, default: {} },
      },
      required: ['sense'],
      additionalProperties: false,
    },
    constraints: {
      type: 'array',
      description: '可选约束列表，每条须包含 sense（"="、"<="、">="）与 rhs；允许省略或空 linear/quadratic 表示左侧为 0 的常量约束。',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          sense: { type: 'string', enum: ['=', '<=', '>='] },
          rhs: { type: 'number' },
          linear: { type: 'object', additionalProperties: { type: 'number' } },
          quadratic: { type: 'object', additionalProperties: { type: 'number' } },
        },
        required: ['sense', 'rhs'],
        additionalProperties: false,
      },
      default: [],
    },
  },
  required: ['variables', 'objective'],
  additionalProperties: false,
};

module.exports = { OR_MODEL_INPUT_SCHEMA, OrModelError, renderOrModel, validateOrModel };
