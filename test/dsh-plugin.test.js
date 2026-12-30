'use strict';
// Keep optional release metadata out of unrelated behavior fixtures.
process.env.ISINGQ_UPDATE_CHECK = 'off';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const semver = require('semver');

const root = path.resolve(__dirname, '..');
const corePackage = require('../packages/core/package.json');
const dshPackage = require('../packages/dsh-plugin/package.json');
const lhmManifest = JSON.parse(fs.readFileSync(path.join(root, 'lhm.plugin.json'), 'utf8'));
const lockfile = require('../package-lock.json');
const mcpPackage = require('../package.json');
const {
  GUIDED_TOOL_DEFINITION,
  ORDINARY_INSTRUCTIONS,
  SolverService,
  TOOL_DEFINITIONS,
  modelingGuide,
  ordinaryModelingGuide,
} = require('../packages/core');

const EXPECTED_DSH_RANGE = '>=0.1.0-rc.7 <2.0.0-0 || >=0.2.2-rc.5 <0.2.2 || >=0.3.0-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.4.0';

function assertDshCardGuidance(text, label) {
  assert.match(text, /不含主动预检外发文字征询 needs_precheck/, `${label} must exclude needs_precheck from native card`);
  const bodyMatch = text.match(/先在正文展示本次返回的完整业务正文与报价\/规则摘要/);
  const cardMatch = text.match(/ask_user_question.*单题呈现 actions 的全部自然语言选项/);
  assert.ok(bodyMatch, `${label} must show body and quote before card`);
  assert.ok(cardMatch, `${label} must guide single-question ask_user_question for actions`);
  assert.ok(bodyMatch.index < cardMatch.index, `${label} must instruct body/quote display BEFORE calling ask_user_question`);
  assert.match(text, /有 modeling 时按其 display 展示实际模型与文件链接.*原生文件未导出产物时展示原文件摘要/, `${label} must respect modeling.display and hybrid_file no-artifact prepare`);
  assert.match(text, /此时正文不重复列编号菜单/, `${label} must deduplicate text menu when native card is used`);
  assert.match(text, /无该工具时保留完整纯文字菜单/, `${label} must preserve plain-text fallback`);
  assert.match(text, /禁止跳过正文直接弹窗/, `${label} must forbid skipping body text`);
  assert.doesNotMatch(text, /首次展示modeling正文与文件链接|同时导出模型并准备目标/, `${label} must not retain unconditional artifact export/display wording`);
}

async function loadTools() {
  const plugin = await import(pathToFileURL(path.join(root, 'packages/dsh-plugin/index.mjs')));
  const tools = [];
  plugin.apply({ tools: { register(tool) { tools.push(tool); } } });
  return { plugin, tools };
}

test('keeps MCP, shared core and native DSH adapter as separate packages', () => {
  assert.deepEqual(mcpPackage.workspaces, ['packages/core', 'packages/dsh-plugin']);
  assert.equal(mcpPackage.dependencies?.['@deepseek-ai/dsh-tools'], undefined);
  assert.equal(mcpPackage.dsh, undefined);
  assert.equal(corePackage.name, '@ising-tech/isingq-core');
  assert.equal(dshPackage.name, '@ising-tech/isingq-dsh-plugin');
  assert.equal(dshPackage.dependencies['@ising-tech/isingq-core'], `^${corePackage.version}`);
  assert.equal(lockfile.packages['packages/dsh-plugin'].dependencies['@ising-tech/isingq-core'], `^${corePackage.version}`);
  assert.equal(dshPackage.peerDependencies['@deepseek-ai/dsh-tools'], EXPECTED_DSH_RANGE);
  assert.equal(dshPackage.engines.dsh, EXPECTED_DSH_RANGE);
  assert.equal(dshPackage.devDependencies['@deepseek-ai/dsh-tools'], '0.1.0-rc.8');
  assert.equal(lockfile.packages['packages/dsh-plugin'].peerDependencies['@deepseek-ai/dsh-tools'], EXPECTED_DSH_RANGE);
  assert.equal(lockfile.packages['packages/dsh-plugin'].engines.dsh, EXPECTED_DSH_RANGE);
  assert.equal(lockfile.packages['packages/dsh-plugin'].devDependencies['@deepseek-ai/dsh-tools'], '0.1.0-rc.8');
  assert.equal(mcpPackage.version, corePackage.version);
  assert.equal(corePackage.version, dshPackage.version);

  // Verify semver behavior under both standard npm peer resolution and DSH host includePrerelease:true.
  const peerRange = dshPackage.peerDependencies['@deepseek-ai/dsh-tools'];
  const engineRange = dshPackage.engines.dsh;
  for (const range of [peerRange, engineRange]) {
    for (const version of ['0.1.0-rc.7', '0.1.0-rc.8', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2', '0.5.0', '1.9.9']) {
      assert.equal(semver.satisfies(version, range), true, `default semver must accept ${version}`);
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), true, `includePrerelease must accept ${version}`);
    }
    for (const version of ['0.1.0-rc.6', '0.2.2-rc.4', '0.5.0-rc.1', '1.0.0-rc.1', '2.0.0-rc.1', '2.0.0']) {
      assert.equal(semver.satisfies(version, range), false, `default semver must reject ${version}`);
    }
    for (const version of ['0.2.2-rc.4', '0.5.0-rc.1', '1.0.0-rc.1']) {
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), true, `DSH host includePrerelease must accept ${version}`);
    }
    for (const version of ['0.1.0-rc.6', '2.0.0-rc.1', '2.0.0']) {
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), false, `DSH host includePrerelease must reject ${version}`);
    }
  }
});

test('loads the shared native DSH catalog plus isingq_solve and resource tools', async () => {
  const { plugin, tools } = await loadTools();
  const expectedShared = [...TOOL_DEFINITIONS, GUIDED_TOOL_DEFINITION];
  assert.equal(plugin.name, 'isingq-dsh-plugin');
  assert.deepEqual(tools.slice(0, expectedShared.length).map((tool) => tool.name), expectedShared.map((tool) => tool.name));
  assert.deepEqual(tools.slice(expectedShared.length).map((tool) => tool.name), ['isingq_resource_list', 'isingq_resource_read']);
  assert.equal(tools.length, TOOL_DEFINITIONS.length + 3);
  const ordinaryShared = new Set(['isingq_api_key_setup', 'isingq_knowledge_get', 'isingq_modeling_guide_get', 'isingq_solve']);
  let compatLabeled = 0;
  for (const [index, definition] of expectedShared.entries()) {
    const actual = tools[index].description;
    assert.ok(actual.endsWith(definition.description), `${definition.name} must preserve Core description`);
    if (definition.name === 'isingq_solve') {
      assert.match(actual, /DSH 默认建模与求解入口.*OR 混合求解/);
      assertDshCardGuidance(actual, 'DSH isingq_solve description');
    } else if (ordinaryShared.has(definition.name)) {
      assert.equal(actual, definition.description, `${definition.name} stays ordinary without legacy prefix`);
    } else {
      assert.match(actual, /兼容\/技术工具.*isingq_solve/);
      compatLabeled += 1;
    }
  }
  assert.equal(compatLabeled, 16);
  const lhmSolve = lhmManifest.tools.find((tool) => tool.name === 'isingq_solve');
  assert.ok(lhmSolve, 'lhm.plugin.json must include isingq_solve');
  assert.equal(lhmSolve.description, GUIDED_TOOL_DEFINITION.description);
});

test('translates optional and required MCP inputs to valid DSH parameters', async () => {
  const { tools } = await loadTools();
  const setup = tools.find((tool) => tool.name === 'isingq_api_key_setup');
  const knowledge = tools.find((tool) => tool.name === 'isingq_knowledge_get');
  const solve = tools.find((tool) => tool.name === 'isingq_solve');
  assert.equal(setup.parameters.properties.force.required, undefined);
  assert.deepEqual(knowledge.parameters.required, ['topic']);
  assert.equal(knowledge.parameters.properties.locale.required, undefined);
  assert.deepEqual(solve.parameters.required, ['action']);
  assert.deepEqual(
    Object.keys(solve.parameters.properties).sort(),
    Object.keys(GUIDED_TOOL_DEFINITION.inputSchema.properties).sort(),
  );
  assert.equal(solve.parameters.properties.review.type, 'object');
  assert.equal(solve.parameters.properties.review.additionalProperties, true);
  assert.deepEqual(solve.parameters.properties.qubo.required, ['num_bits']);
  const terms = solve.parameters.properties.qubo.properties;
  assert.deepEqual(terms.linear.items.required, ['index','coefficient']);
  assert.deepEqual(terms.quadratic.items.required, ['i','j','coefficient']);
  assert.deepEqual(terms.variables.items.required, ['index','name']);
  assert.deepEqual(solve.parameters.properties.qubo.properties.offset.oneOf, [{ type: 'number' }, { type: 'null' }]);
  assert.deepEqual(solve.parameters.properties.qubo_file.required, ['path', 'sha256']);
  assert.deepEqual(solve.parameters.properties.review_file.required, ['manifest_path', 'content_digest']);
  assert.equal(Object.hasOwn(GUIDED_TOOL_DEFINITION.inputSchema.properties, 'or_model'), true);
  assert.equal(solve.parameters.properties.or_model.type, 'object');
  assert.equal(solve.parameters.properties.or_model.additionalProperties, true);
  assert.equal(solve.parameters.properties.or_model.description, GUIDED_TOOL_DEFINITION.inputSchema.properties.or_model.description);
  assert.equal(Object.hasOwn(GUIDED_TOOL_DEFINITION.inputSchema.properties, 'or_model_file'), true);
  assert.equal(solve.parameters.properties.or_model_file.type, 'object');
  assert.deepEqual(solve.parameters.properties.or_model_file.required, ['path', 'sha256']);
  assert.equal(solve.parameters.properties.or_model_file.additionalProperties, false);
});

test('executes local knowledge, guide and resource tools through the native adapter', async () => {
  const { tools } = await loadTools();
  const knowledge = tools.find((tool) => tool.name === 'isingq_knowledge_get');
  const guide = tools.find((tool) => tool.name === 'isingq_modeling_guide_get');
  const resourceList = tools.find((tool) => tool.name === 'isingq_resource_list');
  const result = await knowledge.execute({ topic: 'company', locale: 'zh-CN' });
  assert.equal(result.topic, 'company');
  assert.match(result.answer, /北京伊辛智能科技有限公司/);
  const guideResult = await guide.execute({ problem_summary: '三单位分配' });
  const legacyGuide = modelingGuide('三单位分配');
  for (const [key, value] of Object.entries(legacyGuide)) {
    assert.deepEqual(guideResult[key], value, `legacy modelingGuide field ${key} must remain compatible`);
  }
  assert.equal(guideResult.default_entry.tool, GUIDED_TOOL_DEFINITION.name);
  assertDshCardGuidance(guideResult.default_entry.instructions, 'DSH modeling guide instructions');
  assert.match(guideResult.default_entry.instructions, /DSH 环境下普通优化建模与求解默认使用 isingq_solve/);
  assert.ok(guideResult.default_entry.instructions.endsWith(ORDINARY_INSTRUCTIONS));
  assert.deepEqual(guideResult.guided_modeling, ordinaryModelingGuide('三单位分配'));
  const guidedStepsText = guideResult.guided_modeling.steps.join('\n');
  assert.match(guidedStepsText, /有modeling时按display展示正文及真实文件链接.*原生hybrid_file默认准备不提前导出/);
  assert.doesNotMatch(guidedStepsText, /同时导出模型并准备目标/);
  assert.equal(guideResult.capabilities.or_model, 'isingq-or-model-v1');
  assert.equal(guideResult.capabilities.hybrid_submit, true);
  assert.equal(guideResult.capabilities.hybrid_environment, 'prod');
  assert.deepEqual(guideResult.capabilities, guideResult.guided_modeling.capabilities);
  assert.equal((await resourceList.execute({})).length, 13);
});

test('isingq_solve delegates to SolverService.guideSolve without filtering complex or unknown fields', async (t) => {
  const received = [];
  t.mock.method(SolverService.prototype, 'guideSolve', async (args) => {
    received.push(structuredClone(args));
    return { status: 'modeled', reply: 'mocked', actions: [] };
  });
  const { tools } = await loadTools();
  const solve = tools.find((tool) => tool.name === 'isingq_solve');
  const payload = {
    action: 'model',
    problem_summary: '三单位分配模型',
    or_model: {
      name: 'allocate_three',
      variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
      objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
      constraints: [{ name: 'total', sense: '=', rhs: 3, linear: { x: 1, y: 1 } }],
      unknown_or_field: 'preserve-for-core',
    },
    unknown_top_field: true,
  };
  const output = await solve.execute(payload);
  assert.equal(output.status, 'modeled');
  assert.deepEqual(received, [payload]);
});

test('native QUBO input preserves required fields, omitted defaults and nullable offset', async () => {
  const { tools } = await loadTools();
  const tool = tools.find(tool => tool.name === 'isingq_qubo_validate');
  assert.deepEqual(tool.parameters.properties.qubo.required, ['num_bits']);
  assert.deepEqual(tool.parameters.properties.qubo.properties.offset.oneOf, [{ type: 'number' }, { type: 'null' }]);
  const omitted = await tool.execute({ qubo: { num_bits: 1 } });
  const explicit = await tool.execute({ qubo: { num_bits: 1, linear: [], quadratic: [], variables: [], offset: 0 } });
  const nullable = await tool.execute({ qubo: { num_bits: 1, offset: null } });
  assert.deepEqual(omitted, explicit); assert.deepEqual(omitted, nullable);
});
