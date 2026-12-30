'use strict';
process.env.ISINGQ_UPDATE_CHECK = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHandler} = require('../src/server');
const { validateQubo, SOLVE_CAPABILITIES, ordinaryModelingGuide } = require('../packages/core');

test('readonly modeling reply exposes actual runtime identity and capability contracts without constructing a solver', async () => {
  const handler = createHandler(new Proxy({}, {get(){throw Error('SOLVER_FORBIDDEN');}}));
  const reply = await handler({method:'tools/call',params:{name:'isingq_modeling_guide_get',arguments:{problem_summary:'only model'}}});
  const identity = reply.structuredContent.runtime_identity;
  assert.equal(identity.contract_version,'isingq-runtime-identity-v1');
  assert.equal(identity.package_name,'@ising-tech/isingq-mcp');
  assert.equal(identity.package_version,require('../package.json').version);
  assert.match(identity.artifact_sha256,/^[a-f0-9]{64}$/);
  assert.equal(identity.capabilities.guided_solve,'isingq-guided-solve-v1');
  assert.equal(identity.capabilities.solver_target,'isingq-solver-target-v1');
  assert.equal(identity.capabilities.model_artifacts,'isingq-guided-model-artifacts-v1');
  assert.deepEqual(JSON.parse(reply.content[0].text),reply.structuredContent);
  assert.doesNotMatch(JSON.stringify(identity),/package_path|core_path|api_key|credentials|HOME/);
});

test('MCP distinguishes local OR export from hybrid execution on each connection', async () => {
  const expected = {
    or_model: 'isingq-or-model-v1', or_model_file: true, qubo_solve: true, confirm_payment: true,
    hybrid_prepare: true, hybrid_submit: true, hybrid_environment: 'prod',
    hybrid_file: true, hybrid_precheck: true, hybrid_auto_precheck: true,
  };
  assert.deepEqual(SOLVE_CAPABILITIES, expected);
  assert.ok(Object.isFrozen(SOLVE_CAPABILITIES));
  for (const tools_profile of ['normal', 'technical']) {
    const handler = createHandler(new Proxy({}, { get(){ throw Error('SOLVER_FORBIDDEN'); } }), {tools_profile});
    const reply = await handler({method:'tools/call', params:{name:'isingq_modeling_guide_get', arguments:{}}});
    assert.deepEqual(reply.structuredContent.data.capabilities, expected);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(reply.structuredContent.runtime_identity.capabilities[key], value, key);
    }
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    const { tools } = await handler({ method: 'tools/list' });
    const solve = tools.find(t => t.name === 'isingq_solve');
    assert.ok(solve.inputSchema.properties.or_model);
    assert.ok(solve.inputSchema.properties.or_model_file);
    assert.match(solve.description, /未求解.*候选/);
    assert.match(solve.description, /当前连接/);
  }
});

test('QUBO declarations and the minimal example give WorkBuddy the exact accepted term fields', async () => {
  const handler = createHandler({}, { tools_profile: 'technical' });
  const { tools } = await handler({ method:'tools/list' });
  const guide = ordinaryModelingGuide();
  const schemas = [guide.qubo_input, ...tools.map(t => t.inputSchema.properties.qubo).filter(Boolean)];
  assert.ok(schemas.length >= 4);
  for (const schema of schemas) {
    const {linear,quadratic,variables} = schema.properties;
    assert.deepEqual(linear.items.required, ['index','coefficient']);
    assert.deepEqual(quadratic.items.required, ['i','j','coefficient']);
    assert.deepEqual(variables.items.required, ['index','name']);
    assert.equal(linear.items.properties.index.minimum, 0);
    assert.equal(variables.items.properties.name.maxLength, 200);
    assert.deepEqual(schema.required, ['num_bits']);
  }
  const q = validateQubo(guide.qubo_example).qubo;
  assert.equal(q.linear.length, 2);
  assert.equal(q.quadratic.length, 1);
  assert.equal(q.variables.length, 2);
  assert.throws(() => validateQubo({ num_bits:1, linear:[{index:0,value:1}] }), /linear\[0\]\.coefficient/);
  const hints = (await handler({method:'tools/call',params:{name:'isingq_modeling_guide_get',arguments:{}}})).structuredContent.data;
  assert.deepEqual(hints.qubo_example,guide.qubo_example);
});
