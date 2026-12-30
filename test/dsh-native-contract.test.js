'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
const { SolverService } = require('../packages/core');
const { IsingQTransport } = require('../packages/core/src/isingq');
const { roots } = require('../packages/core/src/store');
const manager = require('../packages/core/src/target-config-page');
const { publicSession } = require('../packages/core/src/target-config-lifecycle');
const { loadNativeDsh } = require('../test-support/native-dsh');

const localOrigin = 'http://dsh-contract.test';
const qubo = { num_bits: 2, linear: [{ index: 0, coefficient: -1 }] };

function isolate(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-dsh-contract-'));
  const overrides = {
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    XDG_DATA_HOME: path.join(directory, 'data'),
    LOCALAPPDATA: path.join(directory, 'appdata'),
    ISINGQ_UPDATE_CHECK: 'off',
    ISINGQ_API_KEY: 'dsh-contract-test-key',
  };
  const original = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const dispatcher = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.after(async () => {
    setGlobalDispatcher(dispatcher);
    await mock.close();
  });
  return mock;
}

async function nativeDsh(t) {
  const tools = await loadNativeDsh(t);
  let sequence = 0;
  const passed = new Set();
  async function execute(name, args = {}) {
    return tools.execute({
      name, arguments: args, callId: 'contract-' + (++sequence), signal: AbortSignal.timeout(5000),
    });
  }
  return {
    names: [...tools.view().visible.keys()].sort(),
    passed,
    execute,
    async call(name, args) {
      const result = await execute(name, args);
      assert.equal(result.isError, false, name + ': ' + (result.error?.message || ''));
      assert.deepEqual(JSON.parse(result.content[0].text), result.value, name + ' render');
      passed.add(name);
      return result.value;
    },
  };
}

function mockLocalProbe(mock, precision = { maxPrecision: '8bit' }) {
  const pool = mock.get(localOrigin);
  for (const [url, data] of [
    ['/api/device/config', { deviceName: 'DSH fixture', version: '1', maxScale: 16, ...precision }],
    ['/api/device/runtime', { bootTimestamp: 1 }],
    ['/api/device/status', { status: 'stable' }],
  ]) pool.intercept({ method: 'POST', path: url }).reply(200, { code: 10000, data }).persist();
  return pool;
}

test('native DSH receives binary and spin preparation through its lossless output boundary', async t => {
  const mock = isolate(t);
  mockLocalProbe(mock);
  const dsh = await nativeDsh(t);
  for (const [domain, contract] of [
    ['binary', undefined],
    ['spin', { result_domain: 'spin', spin_to_bit: 'plus_is_one' }],
  ]) {
    const profile = await dsh.call('isingq_solver_profiles_save', {
      profile: { name: domain, api_base_url: localOrigin, ...(contract ? { contract } : {}) },
    });
    const preparation = await dsh.call('isingq_target_solve_prepare', {
      target: { kind: 'local', profile_id: profile.id },
      qubo, solver_options: {},
    });
    assert.equal(preparation.ready, true, JSON.stringify(preparation.issues));
    assert.equal(preparation.target.device_capabilities.maxPrecision, '8bit');
    assert.equal(preparation.encoding.result_domain, domain);
    assert.equal(Object.hasOwn(preparation.encoding, 'spin_to_bit'), domain === 'spin');
    if (domain === 'spin') assert.equal(preparation.encoding.spin_to_bit, 'plus_is_one');
  }
});

test('native DSH can prepare when local device display precision is absent', async t => {
  mockLocalProbe(isolate(t), {});
  const dsh = await nativeDsh(t);
  const profile = await dsh.call('isingq_solver_profiles_save', {
    profile: { name: 'no precision reported', api_base_url: localOrigin },
  });
  const preparation = await dsh.call('isingq_target_solve_prepare', {
    target: { kind: 'local', profile_id: profile.id }, qubo, solver_options: {},
  });
  assert.equal(preparation.ready, true);
  assert.equal(Object.hasOwn(preparation.target.device_capabilities, 'maxPrecision'), false);
  assert.equal(preparation.precision.reported_max_precision, null);
});

test('native DSH checks arguments, result values and rendered content for every registered tool', async t => {
  const mock = isolate(t);
  const windowsRoot = path.join(path.dirname(process.env.XDG_CONFIG_HOME), 'appdata', 'isingq-mcp');
  const windows = roots(process.env, 'win32');
  assert.ok(windows.config === windowsRoot && windows.data === windowsRoot, 'Windows fixture storage must use the test directory');
  const local = mockLocalProbe(mock);
  const task = 'local-contract-task';
  local.intercept({ method: 'POST', path: '/api/task/create' }).reply(200, {
    code: 10000, data: { status: 'success', taskId: task },
  });
  local.intercept({ method: 'POST', path: '/api/task/detail' }).reply(200, {
    code: 10000, data: { taskId: task, status: 'pending' },
  });
  local.intercept({ method: 'POST', path: '/api/task/detail' }).reply(200, {
    code: 10000, data: { taskId: task, status: 'finished' },
  }).persist();
  local.intercept({ method: 'POST', path: '/api/task/result' }).reply(200, { code: 10021, data: {} });
  local.intercept({ method: 'POST', path: '/api/task/result' }).reply(200,
    '{"code":10000,"data":{"ok":true,"spin_config":[1,-0],"energy":-0,"isingCalcMs":-0}}');

  const cloud = mock.get('https://api.isingq.com');
  cloud.intercept({ method: 'GET', path: '/public/computer-types' }).reply(200, {
    schemaVersion: 1,
    uploadLimits: { maxCsvBytes: 10000 },
    computerTypes: [
      { id: 7, name: '未声明能力', price: 20, computeCreditCost: 1, spinNumber: '16', executionCapabilities: null },
      { id: 8, name: '固定后处理', price: 20, computeCreditCost: 1, spinNumber: '16',
        executionCapabilities: { problemTypes: ['qubo'], inputFormats: ['csv'],
          minDimension: 1, maxDimension: 16, maxCalculateCount: 1, supportsH: false, fixedPostProcess: 1 } },
    ],
  }).persist();
  mock.get('https://registry.npmjs.org').intercept({
    method: 'GET', path: '/@ising-tech%2fisingq-mcp/latest',
  }).reply(200, { name: '@ising-tech/isingq-mcp', version: '9.0.0' });
  const legacySubmit = t.mock.method(IsingQTransport.prototype, 'submit', async () => ({ task_id: 'legacy-contract-task' }));
  cloud.intercept({ method: 'GET', path: '/tasks/legacy-contract-task' }).reply(200,
    '{"status":2,"result":{"bits":[1,-0],"energy":-0}}');
  t.mock.method(manager, 'launchTargetConfig', async () => publicSession({
    origin: 'http://127.0.0.1:12345', token: 'fixture-token', pid: 1, cloud_environment: 'prod', internal_preview: false,
    idle_timeout_ms: 1800000, foreground_lease_ms: 30000, heartbeat_ms: 5000,
  }));

  const dsh = await nativeDsh(t);
  for (const [name, args] of [
    ['isingq_qubo_validate', {}],
    ['isingq_qubo_validate', { qubo: { offset: null } }],
    ['isingq_api_key_setup', { force: 'false' }],
    ['isingq_knowledge_get', { topic: 'not-a-topic' }],
    ['isingq_target_solve_prepare', { target: { kind: 'invalid' }, qubo, solver_options: {} }],
    ['isingq_solve', {}],
    ['isingq_solve', { action: 'not-an-action' }],
    ['isingq_solve', { action: 'model', problem_summary: '缺位数', qubo: { offset: null } }],
  ]) {
    const result = await dsh.execute(name, args);
    assert.equal(result.isError, true, name);
    assert.equal(result.error.info?.code, 'INVALID_ARGS', name + ': ' + result.error.message);
  }
  const invalidTerm = await dsh.execute('isingq_qubo_validate', { qubo: { num_bits: 2, linear: [{ index: 0 }] } });
  assert.equal(invalidTerm.isError, true);
  assert.match(invalidTerm.error.message, /linear\[0\]\.coefficient/);
  assert.equal((await dsh.call('isingq_api_key_setup')).status, 'already_configured');
  assert.equal((await dsh.call('isingq_update_check')).status, 'update_available');
  assert.equal((await dsh.call('isingq_knowledge_get', { topic: 'company', locale: 'zh-CN' })).topic, 'company');
  const guide = await dsh.call('isingq_modeling_guide_get', { problem_summary: '两变量模型' });
  assert.equal(guide.default_entry.tool, 'isingq_solve');
  assert.equal(guide.guided_modeling.scope, 'business_modeling');
  assert.ok(Array.isArray(guide.required_sequence));
  const unknownGuided = await dsh.call('isingq_solve', {
    action: 'model', problem_summary: '未知字段核对', qubo, unexpected_top_field: true,
  });
  assert.equal(unknownGuided.status, 'blocked');
  assert.equal(unknownGuided.blockers[0].code, 'input_invalid');
  const modeled = await dsh.call('isingq_solve', {
    action: 'model', problem_summary: '两变量原生合同模型', qubo: { ...qubo, offset: null },
  });
  assert.equal(modeled.status, 'modeled');
  const cancelCall = modeled.actions.find((item) => item.call?.arguments?.action === 'cancel')?.call;
  assert.ok(cancelCall);
  assert.equal((await dsh.call('isingq_solve', cancelCall.arguments)).status, 'cancelled');
  assert.equal((await dsh.call('isingq_solve', { action: 'history', limit: 10 })).status, 'history');
  assert.equal((await dsh.call('isingq_qubo_validate', { qubo: { ...qubo, offset: null } })).num_bits, 2);
  const resources = await dsh.call('isingq_resource_list');
  assert.ok(resources.length > 0);
  await dsh.call('isingq_resource_read', { uri: resources[0].uri });
  const managerSession = await dsh.call('isingq_solver_config_open');
  assert.equal(managerSession.idle_deadline_at, null);
  assert.equal(managerSession.cloud_environment, 'prod');
  assert.equal((await dsh.call('isingq_delivery_validate', { document: { qubo, candidate_bits: [1, 0] } })).summary.candidate_objective_value, -1);
  const report = await dsh.call('isingq_report_verify', { document: {
    report_contract_version: 'isingq-verified-report-v1',
    model: { schema_version: 'math-model-v1', id: 'dsh-contract', variables: [{ id: 'x', domain: 'binary' }],
      objective: { sense: 'min', expression: { terms: [{ coefficient: -1, variables: ['x'] }] } }, constraints: [] },
    data: {}, candidates: [{ id: 'measured', assignment: { x: 1 } }],
  } });
  assert.equal(report.ranking[0].objective_value, -1);

  const profile = await dsh.call('isingq_solver_profiles_save', { profile: { name: 'fixture', api_base_url: localOrigin } });
  assert.deepEqual((await dsh.call('isingq_solver_profiles_list')).profiles.map(entry => entry.id), [profile.id]);
  await dsh.call('isingq_solver_targets_list', { qubo });
  const cloudInput = { target: { kind: 'cloud', environment: 'prod', computer_type_id: 8 }, qubo };
  assert.equal((await dsh.call('isingq_target_solve_prepare', { ...cloudInput, solver_options: { post_process: 0, use_credit: false } })).ready, false);
  assert.equal((await dsh.call('isingq_target_solve_prepare', { ...cloudInput, solver_options: { post_process: 1, use_credit: false } })).ready, true);
  assert.equal((await dsh.call('isingq_target_solve_prepare', {
    ...cloudInput, target: { ...cloudInput.target, computer_type_id: 7 }, solver_options: { post_process: 1, use_credit: false },
  })).ready, false);

  const legacy = await dsh.call('isingq_solve_start', {
    qubo, model_summary: 'legacy', idempotency_key: 'legacy-contract',
    solver_options: { computer_type_id: 8, post_process: true, use_credit: false },
  });
  assert.equal(legacy.provenance.provider_task_id, 'legacy-contract-task');
  assert.equal(legacySubmit.mock.callCount(), 1);
  const legacyResult = await dsh.call('isingq_solve_poll', { solve_id: legacy.solve_id });
  assert.equal(legacyResult.status, 'succeeded');
  assert.equal(legacyResult.result.provider_energy, 0);
  assert.deepEqual(legacyResult.result.bits, [1, 0]);

  const input = { target: { kind: 'local', profile_id: profile.id }, qubo, solver_options: {} };
  const preparation = await dsh.call('isingq_target_solve_prepare', input);
  assert.equal(preparation.ready, true);
  const confirmation = { ...input, model_summary: 'two bits', idempotency_key: 'local-contract',
    preparation_token: preparation.preparation_token };
  const started = await dsh.call('isingq_target_solve_start', confirmation);
  assert.equal(started.provenance.provider_task_id, task);
  assert.equal((await dsh.call('isingq_target_solve_start', confirmation)).solve_id, started.solve_id);
  const solveId = { solve_id: started.solve_id };
  assert.equal((await dsh.call('isingq_solve_poll', solveId)).status, 'queued');
  assert.equal((await dsh.call('isingq_solve_poll', solveId)).status, 'result_pending');
  const solved = await dsh.call('isingq_solve_poll', solveId);
  assert.equal(solved.status, 'succeeded');
  assert.equal(solved.result.provider_energy, 0);
  assert.equal(solved.result.isingCalcMs, 0);
  assert.deepEqual((await dsh.call('isingq_solve_result_get', solveId)).result.bits, [1, 0]);
  const delivered = await dsh.call('isingq_target_delivery_validate', { ...solveId, document: { qubo, candidate_bits: [1, 0] } });
  assert.equal(delivered.summary.candidate_objective_value, -1);
  assert.equal((await dsh.call('isingq_solver_profiles_delete', { profile_id: profile.id })).deleted, true);
  const history = await dsh.call('isingq_solve_records_list', { limit: 10 });
  assert.deepEqual(new Set(history.records.map(row => row.solve_id)), new Set([started.solve_id, legacy.solve_id]));
  assert.deepEqual([...dsh.passed].sort(), dsh.names, 'each registered tool needs a successful native contract check');
});

test('native DSH keeps an uncertain submission queryable and prevents a second create', async t => {
  const pool = mockLocalProbe(isolate(t));
  let creates = 0;
  pool.intercept({ method: 'POST', path: '/api/task/create' }).reply(() => {
    creates += 1;
    return { statusCode: 500, data: { code: 10030, msg: 'fixture-private-provider-body' } };
  }).persist();
  const dsh = await nativeDsh(t);
  const profile = await dsh.call('isingq_solver_profiles_save', { profile: { name: 'uncertain', api_base_url: localOrigin } });
  const input = { target: { kind: 'local', profile_id: profile.id }, qubo, solver_options: {} };
  const ready = await dsh.call('isingq_target_solve_prepare', input);
  const start = { ...input, model_summary: 'uncertain result', idempotency_key: 'uncertain-contract',
    preparation_token: ready.preparation_token };
  for (const attempt of [start, start]) {
    const rejected = await dsh.execute('isingq_target_solve_start', attempt);
    assert.equal(rejected.isError, true);
    assert.notEqual(rejected.error.info?.code, 'INVALID_TOOL_OUTPUT');
    assert.doesNotMatch(rejected.error.message, /fixture-private-provider-body/);
  }
  assert.equal(creates, 1);
  const { records } = await dsh.call('isingq_solve_records_list');
  assert.equal(records.length, 1);
  const kept = await dsh.call('isingq_solve_result_get', { solve_id: records[0].solve_id });
  assert.equal(kept.status, 'submission_unknown');
  assert.equal(kept.provenance.provider_task_id, null);
  assert.equal(kept.recovery.action, 'reconcile_externally');
});

test('native DSH runs guided isingq_solve lifecycle with opaque review and rejects unknown fields without silent filtering', async t => {
  const local = mockLocalProbe(isolate(t));
  const task = 'guided-local-contract-task';
  local.intercept({ method: 'POST', path: '/api/task/create' }).reply(200, {
    code: 10000, data: { status: 'success', taskId: task },
  });
  local.intercept({ method: 'POST', path: '/api/task/detail' }).reply(200, {
    code: 10000, data: { taskId: task, status: 'finished' },
  }).persist();
  local.intercept({ method: 'POST', path: '/api/task/result' }).reply(200,
    '{"code":10000,"data":{"ok":true,"spin_config":[1,0],"energy":-1,"isingCalcMs":2}}').persist();

  const dsh = await nativeDsh(t);
  await dsh.call('isingq_solver_profiles_save', { profile: { name: 'guided-local', api_base_url: localOrigin } });
  const prepared = await dsh.call('isingq_solve', {
    action: 'prepare', problem_summary: '两变量本地引导求解', qubo,
  });
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.ready, true);
  const confirmAction = prepared.actions.find((item) => item.call?.arguments?.action === 'confirm');
  assert.ok(confirmAction);
  const confirmed = await dsh.call('isingq_solve', confirmAction.call.arguments);
  assert.equal(confirmed.status, 'submitted');
  const statusAction = confirmed.actions.find((item) => item.call?.arguments?.action === 'status');
  assert.ok(statusAction);
  const polled = await dsh.call('isingq_solve', statusAction.call.arguments);
  assert.equal(polled.status, 'candidate_ready');
  assert.deepEqual(polled.result.bits, [1, 0]);
  const reviewAction = polled.actions.find((item) => item.call?.arguments?.action === 'review');
  assert.ok(reviewAction);
  const reviewModel = {
    schema_version: 'math-model-v1',
    id: 'dsh-guided-review',
    variables: [
      { id: 'x_0', domain: 'binary', label: '选择项 0' },
      { id: 'x_1', domain: 'binary', label: '选择项 1' },
    ],
    objective: { sense: 'min', expression: { terms: [{ coefficient: -1, variables: ['x_0'] }] } },
    constraints: [
      {
        id: 'pick_one',
        label: '最多选一项',
        expression: { terms: [{ coefficient: 1, variables: ['x_0'] }, { coefficient: 1, variables: ['x_1'] }] },
        relation: 'le',
        rhs: 1,
      },
    ],
  };
  const rejectedReview = await dsh.call('isingq_solve', {
    ...reviewAction.call.arguments,
    review: { model: reviewModel, data: {}, unexpected_review_field: true },
  });
  assert.equal(rejectedReview.status, 'review_blocked');
  assert.equal(rejectedReview.blockers[0].code, 'input_error');
  const reviewed = await dsh.call('isingq_solve', {
    ...reviewAction.call.arguments,
    review: { model: reviewModel, data: {} },
  });
  assert.equal(reviewed.status, 'result_reviewed');
  assert.equal(reviewed.review.status, 'feasible');
  assert.equal(reviewed.review.objective.value, -1);
});

test('native DSH forwards isingq_solve OR payloads and unknown keys losslessly through ToolRuntime', async t => {
  isolate(t);
  const received = [];
  t.mock.method(SolverService.prototype, 'guideSolve', async (args) => {
    received.push(structuredClone(args));
    return { status: 'modeled', reply: 'mocked', actions: [] };
  });
  const dsh = await nativeDsh(t);
  const orModelPayload = {
    action: 'model',
    problem_summary: '三单位分配测试',
    or_model: {
      name: 'allocate_three',
      variables: {
        x: { vtype: 'BINARY' },
        y: { vtype: 'INTEGER', lb: 0, ub: 3 },
      },
      objective: {
        sense: 'MAXIMIZE',
        constant: 1.25,
        linear: { x: 2, y: 1 },
        quadratic: { 'x,y': 0.5 },
      },
      constraints: [
        { name: 'total', sense: '=', rhs: 3, linear: { x: 1, y: 1 } },
      ],
      unknown_or_field: 'must-reach-core',
    },
    unknown_top_field: 42,
  };
  await dsh.call('isingq_solve', orModelPayload);

  const orModelFilePayload = {
    action: 'prepare',
    problem_summary: '文件模型测试',
    or_model_file: { path: '/tmp/or-model.json', sha256: 'a'.repeat(64) },
  };
  await dsh.call('isingq_solve', orModelFilePayload);

  const quboAndReviewFilePayload = {
    action: 'model',
    problem_summary: '矩阵与核验文件测试',
    qubo_file: { path: '/tmp/qubo.json', sha256: 'b'.repeat(64) },
    review_file: { manifest_path: '/tmp/review-manifest.json', content_digest: 'c'.repeat(64) },
  };
  await dsh.call('isingq_solve', quboAndReviewFilePayload);

  assert.deepEqual(received, [orModelPayload, orModelFilePayload, quboAndReviewFilePayload]);
});

test('native DSH runs full production hybrid lifecycle: precheck, confirm_payment, billing gates, review, hybrid_file and 30008', async t => {
  const mock = isolate(t);
  const cloud = mock.get('https://api.isingq.com');
  const orModel = {
    name: 'dsh_hybrid_demo',
    variables: {
      x: { vtype: 'BINARY' },
      y: { vtype: 'INTEGER', lb: 0, ub: 3 },
    },
    objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
    constraints: [{ name: 'sum', sense: '=', rhs: 3, linear: { x: 1, y: 1 } }],
  };
  const summary = { numBits: 3, numVars: 2, numConstrs: 1, modelType: 'MIQP', sense: 'MAXIMIZE', format: 'JSON' };
  const caps = {
    code: 200,
    schema: { type: 'object', properties: { variables: {}, objective: {} } },
    supportedFormats: ['lp', 'mps', 'json'],
    maxFileBytes: 1048576,
    maxUploadBytes: 2097152,
    maxEncodedBits: 2048,
    minTimeLimit: 1,
    maxTimeLimit: 300,
    defaultTimeLimit: 10,
    price: 2.5,
    creditEnabled: true,
    creditCost: 3,
    pricingVersion: 'dsh-prod-v1',
  };
  const modelId = 'd'.repeat(32);
  const createdPayloads = new Map();
  let taskCounter = 0;
  let forceCreate30008 = false;
  const taskViews = new Map();

  cloud.intercept({ method: 'GET', path: '/tasks/hybrid-capabilities' }).reply(200, caps).persist();
  cloud.intercept({ method: 'POST', path: '/tasks/validate-hybrid' }).reply(({ body }) => {
    const parsed = JSON.parse(String(body));
    return { statusCode: 200, data: { code: 200, model: parsed.model, summary } };
  }).persist();
  cloud.intercept({ method: 'POST', path: '/tasks/import-hybrid' }).reply(200, {
    code: 200,
    modelId,
    fileName: 'dsh-hybrid.lp',
    format: 'lp',
    model: orModel,
    summary: { ...summary, format: 'LP' },
    variableNames: ['x', 'y'],
    constraintNames: ['sum'],
  }).persist();
  cloud.intercept({ method: 'POST', path: '/tasks/create-hybrid' }).reply(({ body }) => {
    if (forceCreate30008) {
      return { statusCode: 400, data: { code: 30008, message: 'account missing' } };
    }
    const parsed = JSON.parse(String(body));
    taskCounter += 1;
    const id = `${String(taskCounter).padStart(2, '0')}${'a'.repeat(30)}`;
    const payload = {
      model: parsed.model || orModel,
      timeLimit: parsed.timeLimit,
      useCredit: parsed.useCredit,
      pricingVersion: parsed.pricingVersion,
      ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
    };
    createdPayloads.set(id, payload);
    return { statusCode: 200, data: { code: 200, taskId: id, data: { id, type: 3, status: 0, payload } } };
  }).persist();
  cloud.intercept({ method: 'GET', path: /^\/tasks\/[0-9a-f]{32}$/ }).reply(({ path: reqPath }) => {
    const id = reqPath.slice('/tasks/'.length);
    const queue = taskViews.get(id) || [];
    const current = queue.length > 1 ? queue.shift() : queue[0];
    return {
      statusCode: 200,
      data: {
        id,
        type: 3,
        payload: createdPayloads.get(id),
        ...current,
      },
    };
  }).persist();

  const dsh = await nativeDsh(t);
  const pickAction = (res, action, payment) => {
    const item = res.actions.find(a => a.call?.arguments?.action === action
      && (!payment || a.call.arguments.payment === payment));
    assert.ok(item, `missing action ${action}${payment ? '/' + payment : ''} at ${res.status}`);
    return item.call.arguments;
  };

  // 1) OR model: single-step prepare -> ready -> confirm_payment (auto validate + create) -> pending/unpaid/paid -> review
  const ready = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 生产混合闭环',
    or_model: orModel,
  });
  assert.equal(ready.status, 'ready');
  const submitted = await dsh.call('isingq_solve', pickAction(ready, 'confirm_payment', 'credits'));
  assert.equal(submitted.status, 'submitted');
  const taskId1 = [...createdPayloads.keys()][0];
  assert.equal(createdPayloads.get(taskId1).useCredit, true);

  const feasible = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' };
  taskViews.set(taskId1, [
    { status: 1, billingStatus: 'pending', hasDeliverable: false, result: null },
    { status: 2, billingStatus: 'unpaid', hasDeliverable: false, result: { ...feasible, billingStatus: 'unpaid' } },
    { status: 2, billingStatus: 'paid', hasDeliverable: true, result: feasible },
  ]);
  const statusCall1 = pickAction(submitted, 'status');
  const running = await dsh.call('isingq_solve', statusCall1);
  assert.equal(running.status, 'running');
  assert.equal(running.task.billing_status, 'pending');
  assert.equal(running.result, undefined);

  const unpaid = await dsh.call('isingq_solve', statusCall1);
  assert.equal(unpaid.status, 'payment_pending');
  assert.equal(unpaid.task.billing_status, 'unpaid');
  assert.equal(unpaid.result, undefined);
  assert.doesNotMatch(unpaid.reply, /补付/);

  const delivered = await dsh.call('isingq_solve', statusCall1);
  assert.equal(delivered.status, 'candidate_ready');
  assert.equal(delivered.task.billing_status, 'paid');
  assert.equal(delivered.task.has_deliverable, true);
  assert.equal(delivered.result.objective, 6.25);
  assert.deepEqual(delivered.result.variables, { x: 1, y: 2 });

  const reviewed = await dsh.call('isingq_solve', pickAction(delivered, 'review'));
  assert.equal(reviewed.status, 'result_reviewed');
  assert.equal(reviewed.review.status, 'verified');
  assert.equal(reviewed.review.objective, 6.25);

  // 2) hybrid_file: single-step prepare -> ready (0 uploads, cancellable) & direct confirm_payment (auto import + create) -> proven_infeasible
  const lpFile = path.join(path.dirname(process.env.XDG_CONFIG_HOME), 'dsh-hybrid.lp');
  fs.writeFileSync(lpFile, 'Maximize\n 2 x + y\nEnd\n');
  const fileRef = { path: lpFile, sha256: crypto.createHash('sha256').update(fs.readFileSync(lpFile)).digest('hex') };
  const fileCancel = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 原文件取消',
    hybrid_file: fileRef,
    time_limit: 15,
  });
  assert.equal(fileCancel.status, 'ready');
  await dsh.call('isingq_solve', pickAction(fileCancel, 'cancel'));

  const fileReady = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 原文件单步导入',
    hybrid_file: fileRef,
    time_limit: 15,
  });
  assert.equal(fileReady.status, 'ready');
  const fileSub = await dsh.call('isingq_solve', pickAction(fileReady, 'confirm_payment', 'balance'));
  assert.equal(fileSub.status, 'submitted');
  const taskId2 = [...createdPayloads.keys()][1];
  assert.equal(createdPayloads.get(taskId2).modelId, modelId);
  assert.equal(createdPayloads.get(taskId2).timeLimit, 15);
  assert.equal(createdPayloads.get(taskId2).useCredit, false);

  taskViews.set(taskId2, [
    {
      status: 2,
      billingStatus: 'paid',
      hasDeliverable: false,
      result: {
        status: 'INFEASIBLE',
        stopReason: 'infeasible',
        provenInfeasible: true,
        formalSolveStarted: true,
        validated: false,
        feasible: false,
        timeLimitSeconds: 15,
        runtime: 1.2,
      },
    },
  ]);
  const infeasible = await dsh.call('isingq_solve', pickAction(fileSub, 'status'));
  assert.equal(infeasible.status, 'no_solution');
  assert.equal(infeasible.task.conclusion, 'proven_infeasible');
  assert.equal(infeasible.result, undefined);

  // 3) time_limit no_solution & free failure & 30008 account missing
  const ready3 = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 限时无解',
    or_model: orModel,
    precheck_consent: 'validate_model',
  });
  const sub3 = await dsh.call('isingq_solve', pickAction(ready3, 'confirm_payment', 'balance'));
  const taskId3 = [...createdPayloads.keys()][2];
  taskViews.set(taskId3, [
    {
      status: 2,
      billingStatus: 'paid',
      hasDeliverable: false,
      result: {
        status: 'NO_FEASIBLE_SOLUTION',
        stopReason: 'time_limit',
        formalSolveStarted: true,
        validated: false,
        feasible: false,
        timeLimitSeconds: 10,
        runtime: 10.1,
      },
    },
  ]);
  const timedOut = await dsh.call('isingq_solve', pickAction(sub3, 'status'));
  assert.equal(timedOut.status, 'no_solution');
  assert.equal(timedOut.task.conclusion, 'time_limit');
  assert.equal(timedOut.result, undefined);

  const ready4 = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 失败解冻',
    or_model: orModel,
    precheck_consent: 'validate_model',
  });
  const sub4 = await dsh.call('isingq_solve', pickAction(ready4, 'confirm_payment', 'balance'));
  const taskId4 = [...createdPayloads.keys()][3];
  taskViews.set(taskId4, [
    { status: 3, billingStatus: 'free', hasDeliverable: false, result: null },
  ]);
  const failedFree = await dsh.call('isingq_solve', pickAction(sub4, 'status'));
  assert.equal(failedFree.status, 'failed');
  assert.equal(failedFree.task.billing_status, 'free');
  assert.equal(failedFree.result, undefined);

  const ready5 = await dsh.call('isingq_solve', {
    action: 'prepare',
    problem_summary: 'DSH 账户不存在',
    or_model: orModel,
    precheck_consent: 'validate_model',
  });
  forceCreate30008 = true;
  const missingAccount = await dsh.call('isingq_solve', pickAction(ready5, 'confirm_payment', 'balance'));
  assert.equal(missingAccount.status, 'blocked');
  assert.equal(missingAccount.blockers[0].code, 'hybrid_account_not_found');
  assert.doesNotMatch(missingAccount.reply, /补付/);
});
