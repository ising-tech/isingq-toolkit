'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SolverService } = require('../src/server');
const { GuidedSolve } = require('../packages/core/src/guided-solve');
const { matchesPayment } = require('../packages/core/src/guided-payment');
const { SolveStore, saveApiKey } = require('../packages/core/src/store');
const { SolverProfileStore } = require('../packages/core/src/solver-profiles');
const { createSitHandler, sitFetch } = require('../scripts/workbuddy-sit.cjs');
const { displayInstructions, formatSolveResult } = require('../scripts/workbuddy-display.cjs');

const sit = 'https://api-sit.isingq.com';
const taskId = 'b'.repeat(32);
const modelId = 'c'.repeat(32);
const model = {
  variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
  objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
  constraints: [{ name: 'sum', linear: { x: 1, y: 1 }, sense: '=', rhs: 3 }],
};
const hybrid = { action: 'prepare', problem_summary: '预算分配测试', or_model: model };
const matrix = { action: 'prepare', problem_summary: '矩阵检查测试', qubo: { num_bits: 7 } };
const input = (args, name = 'isingq_solve') => ({ method: 'tools/call', params: { name, arguments: args } });
const next = (d, action, payment) => {
  const item = d.actions.find(x => x.call.arguments.action === action && (!payment || x.call.arguments.payment === payment));
  assert.ok(item, `missing action ${action}${payment ? '/' + payment : ''} at ${d.status}: ${JSON.stringify(d.blockers)}`);
  return item.call.arguments;
};

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-hybrid-live-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(t, { allowHybridSubmit = true } = {}) {
  const home = sandbox(t);
  const cfg = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config', 'isingq-sit') };
  const dataHome = path.join(home, '.local', 'share', 'isingq-workbuddy-sit');
  const requests = [];
  const caps = {
    code: 200,
    schema: { type: 'object', properties: { variables: {}, objective: {} } },
    supportedFormats: ['lp', 'mps', 'json'],
    maxFileBytes: 1048576,
    maxUploadBytes: 2097152,
    maxEncodedBits: 2048,
    minTimeLimit: 1,
    defaultTimeLimit: 11,
    maxTimeLimit: 300,
    price: 3.75,
    creditCost: 6,
    creditEnabled: true,
    pricingVersion: 'v1',
  };
  const summary = { format: 'JSON', numVars: 2, numConstrs: 1, numBits: 17, sense: 'MAXIMIZE', modelType: 'MIQP' };
  const success = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' };
  const f = {
    home,
    dataHome,
    requests,
    caps: structuredClone(caps),
    quboPrice: 3,
    taskStatus: 2,
    billing: 'paid',
    deliverable: true,
    result: structuredClone(success),
    reject: null,
    timeout: false,
    detailOverride: null,
    payload: null,
    nextTaskId: null,
    tasks: new Map(),
    results: new Map(),
  };
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const fakeFetch = async (url, opt) => {
    const body = typeof opt.body === 'string' ? JSON.parse(opt.body) : opt.body;
    requests.push({ url, method: opt.method, auth: Boolean(opt.headers?.Authorization), redirect: opt.redirect, credentials: opt.credentials, body });
    if (url === sit + '/public/computer-types') {
      return json({
        schemaVersion: 1,
        uploadLimits: { maxCsvBytes: 1048576 },
        computerTypes: [{
          id: 15,
          name: 'SIT 矩阵机型',
          spinNumber: '789',
          price: f.quboPrice,
          computeCreditCost: f.quboPrice ? 4 : 0,
          executionCapabilities: {
            problemTypes: ['qubo'],
            inputFormats: ['csv', 'npz'],
            minDimension: 1,
            maxDimension: 789,
            maxCalculateCount: 1,
            fixedPostProcess: null,
            supportsH: false,
          },
        }],
      });
    }
    if (url.startsWith('http://device.test/api/device/')) {
      const answers = { config: { deviceName: 'configured', version: 'fixture', maxScale: 91 }, runtime: { bootTimestamp: 2 }, status: { status: 'stable' } };
      return json({ code: 10000, data: answers[url.split('/').pop()] });
    }
    if (opt.headers?.Authorization !== 'only-sit-fixture') return json({ code: 401 }, 401);
    if (url === sit + '/tasks/hybrid-capabilities') return json(f.caps);
    if (url === sit + '/tasks/validate-hybrid') {
      const m = body.model;
      const quadratic = [m.objective, ...(m.constraints || [])].some(x => Object.keys(x?.quadratic || {}).length);
      return json({
        code: 200,
        model: m,
        summary: {
          ...summary,
          numVars: Object.keys(m.variables || {}).length,
          numConstrs: (m.constraints || []).length,
          sense: m.objective?.sense || summary.sense,
          modelType: quadratic ? 'MIQP' : 'MILP',
        },
      });
    }
    if (url === sit + '/tasks/import-hybrid') {
      return json({
        code: 200,
        modelId,
        fileName: opt.body.get('file').name,
        format: 'lp',
        model,
        summary: { ...summary, format: 'LP' },
        variableNames: ['x', 'y'],
        constraintNames: ['sum'],
      });
    }
    if (url === sit + '/tasks/create-hybrid') {
      if (f.timeout) throw Error('raw-timeout-error');
      if (f.reject) return json({ code: f.reject, message: 'raw-provider-error', data: { field: '$.pricingVersion' } }, f.reject);
      const id = f.nextTaskId || taskId;
      const payload = {
        model: body.model || model,
        timeLimit: body.timeLimit,
        useCredit: body.useCredit,
        pricingVersion: body.pricingVersion,
        ...(body.modelId ? { modelId: body.modelId } : {}),
      };
      f.payload = payload;
      f.tasks.set(id, payload);
      return json({ code: 200, taskId: id, data: { id, type: 3, status: 0, payload } });
    }
    const detailId = url.startsWith(sit + '/tasks/') ? url.slice((sit + '/tasks/').length) : null;
    if (detailId && (detailId === taskId || f.tasks.has(detailId))) {
      return json({
        id: detailId,
        type: 3,
        status: f.taskStatus,
        payload: f.tasks.get(detailId) || f.payload,
        billingStatus: f.billing,
        hasDeliverable: f.deliverable,
        result: f.results.has(detailId) ? f.results.get(detailId) : f.result,
        ...(f.detailOverride || {}),
      });
    }
    throw Error('unexpected test request: ' + opt.method + ' ' + url);
  };
  f.setKey = (key = 'only-sit-fixture') => saveApiKey(key, cfg);
  f.setKey();
  saveApiKey('prod-must-never-be-used', { HOME: home });
  f.handler = (opts = {}) => createSitHandler({
    env: { HOME: home, ISINGQ_API_KEY: 'prod-must-never-be-used' },
    fetch: fakeFetch,
    build: 'test',
    dataHome,
    allowHybridSubmit,
    ...opts,
  });
  f.handle = f.handler();
  f.callRaw = async (args, name = 'isingq_solve', handle = f.handle) => {
    const result = await handle(input(args, name));
    assert.ok(!result.isError);
    assert.doesNotMatch(JSON.stringify(result), /only-sit-fixture|prod-must-never-be-used/);
    return result;
  };
  f.call = async (args, handle = f.handle) => (await f.callRaw(args, 'isingq_solve', handle)).structuredContent.data;
  f.creates = () => f.requests.filter(r => r.url === sit + '/tasks/create-hybrid');
  f.details = () => f.requests.filter(r => r.url === sit + '/tasks/' + taskId);
  return f;
}

test('opt-in declarations, schema, capabilities and display integration stay consistent and hide raw API URL', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const init = await f.handle({ method: 'initialize', params: {} });
  assert.equal(init.serverInfo.name, 'isingq-flow-test');
  assert.match(init.instructions, /伊辛云 SIT/);
  assert.match(init.instructions, /confirm_payment/);
  assert.ok(init.instructions.includes(displayInstructions));
  assert.doesNotMatch(init.instructions, /api-sit\.isingq\.com|api\.isingq\.com/);

  const list = await f.handle({ method: 'tools/list' });
  assert.deepEqual(list.tools.map(x => x.name).sort(), ['isingq_knowledge_get', 'isingq_modeling_guide_get', 'isingq_solve']);
  const solve = list.tools.find(x => x.name === 'isingq_solve');
  assert.ok(solve.description.includes(displayInstructions));
  assert.doesNotMatch(solve.description, /api-sit\.isingq\.com|api\.isingq\.com/);
  const props = solve.inputSchema.properties;
  assert.ok(props.action.enum.includes('confirm_payment'));
  assert.ok(props.action.enum.includes('review'));
  assert.ok(!props.action.enum.includes('confirm'));
  assert.ok(!props.action.enum.includes('manage'));
  assert.equal(props.review, undefined);
  assert.ok(solve.inputSchema.allOf.some(rule => rule.if?.properties?.action?.const === 'confirm_payment'));

  const guideRaw = await f.callRaw({}, 'isingq_modeling_guide_get');
  const guide = guideRaw.structuredContent;
  assert.deepEqual(JSON.parse(guideRaw.content[0].text), guide);
  assert.equal(guide.data.connection.name, 'isingq-flow-test');
  assert.equal(guide.data.connection.api_base_url, sit);
  assert.doesNotMatch(guide.data.steps.join('\n') + '\n' + guide.data.or_model_workflow, /api-sit\.isingq\.com|api\.isingq\.com/);
  for (const cap of [guide.data.capabilities, guide.runtime_identity.capabilities]) {
    assert.equal(cap.hybrid_environment, 'sit');
    assert.equal(cap.cloud_environment, 'sit');
    assert.equal(cap.hybrid_submit, true);
    assert.equal(cap.confirm_payment, true);
    assert.equal(cap.preparation_only, false);
    assert.equal(cap.qubo_solve, false);
    assert.equal(cap.hybrid_blocker, undefined);
  }

  const knowledgeRaw = await f.callRaw({ topic: 'company' }, 'isingq_knowledge_get');
  assert.equal(JSON.parse(knowledgeRaw.content[0].text).ok, true);

  // Strict boolean opt-in: non-boolean values and tool arguments never enable submit mode,
  // and prep-only tools/list descriptions stay strictly aligned with check-only mode.
  for (const bad of [false, 'true', 1, {}, undefined]) {
    const prepOnly = f.handler({ allowHybridSubmit: bad });
    const prepTools = (await prepOnly({ method: 'tools/list' })).tools;
    const prepProps = prepTools.find(x => x.name === 'isingq_solve').inputSchema.properties;
    assert.match(prepProps.precheck_consent.description, /只检查模式.*不会提交或扣费/);
    assert.doesNotMatch(prepProps.precheck_consent.description, /唯一一次确认|自动免费校验或导入/);
    assert.match(prepProps.hybrid_file.description, /只检查模式.*不会提交求解或扣费/);
    assert.doesNotMatch(prepProps.hybrid_file.description, /用户确认提交时再自动上传/);
    const g = (await prepOnly(input({}, 'isingq_modeling_guide_get'))).structuredContent;
    assert.equal(g.data.capabilities.hybrid_submit, false);
    assert.equal(g.data.capabilities.preparation_only, true);
    const rejected = await prepOnly(input({ ...hybrid, allowHybridSubmit: true }));
    assert.equal(rejected.structuredContent.data.status, 'blocked');
    assert.equal(rejected.structuredContent.data.blockers[0].code, 'input_invalid');
  }
});

test('OR hybrid submit runs single-step prepare -> confirm_payment (auto validate + create), dedup, status, review and history', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const readyRaw = await f.callRaw(hybrid);
  const ready = readyRaw.structuredContent.data;
  assert.equal(ready.status, 'ready');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, sit + '/tasks/hybrid-capabilities');
  const expectedDisplay = formatSolveResult({
    content: [{ type: 'text', text: JSON.stringify(ready) }],
    structuredContent: structuredClone(readyRaw.structuredContent),
    isError: false,
  }, input(hybrid));
  assert.deepEqual(readyRaw.content, expectedDisplay.content);
  assert.match(ready.reply, /2 个变量/);
  assert.match(ready.reply, /11 秒/);
  assert.match(ready.reply, /3\.75 元.*6 张算力券/);
  assert.match(ready.reply, /未找到可行解|不可行/);
  assert.match(ready.reply, /提交时将先发送完整模型至伊辛云 SIT 免费校验/);
  assert.doesNotMatch(ready.reply, /api-sit\.isingq\.com|api\.isingq\.com/);
  assert.deepEqual(ready.actions.map(a => a.call.arguments.action), ['confirm_payment', 'confirm_payment', 'revise', 'cancel']);

  const credits = next(ready, 'confirm_payment', 'credits');
  const balance = next(ready, 'confirm_payment', 'balance');
  assert.notEqual(credits.confirmation_ref, balance.confirmation_ref);

  // Swapping payment method, forged ref, legacy funding/confirm are all blocked with 0 uploads and 0 creates.
  for (const invalid of [
    { ...credits, payment: 'balance' },
    { ...credits, confirmation_ref: 'forged' },
    { action: 'funding', request_id: credits.request_id, payment: 'credits' },
  ]) {
    assert.equal((await f.call(invalid)).status, 'blocked');
  }
  await assert.rejects(f.handle(input({ action: 'confirm', request_id: credits.request_id, confirmation_ref: credits.confirmation_ref })), { code: -32602 });
  assert.equal(f.requests.filter(r => r.url === sit + '/tasks/validate-hybrid').length, 0);
  assert.equal(f.creates().length, 0);

  // Concurrent confirm_payment runs free validate-hybrid once, creates once, and preserves files_only modeling links.
  const expectedFiles = ready.modeling.files.map(file => file.path);
  assert.equal(expectedFiles.length, 2);
  const [first, second] = await Promise.all([f.call(credits), f.call(balance)]);
  assert.equal(first.status, 'submitted');
  assert.equal(first.task.task_number, taskId);
  assert.equal(second.task.task_number, taskId);
  for (const receipt of [first, second]) {
    assert.equal(receipt.modeling.display, 'files_only');
    assert.equal(receipt.modeling.markdown, undefined);
    assert.deepEqual(receipt.modeling.files.map(file => file.path), expectedFiles);
  }
  assert.equal(f.requests.filter(r => r.url === sit + '/tasks/validate-hybrid').length, 1);
  assert.equal(f.creates().length, 1);
  assert.equal(f.creates()[0].body.useCredit, true);
  assert.equal(f.creates()[0].body.timeLimit, 11);

  // Poll status -> queued -> running -> candidate_ready -> review -> history, all retaining files_only links.
  f.taskStatus = 0; f.billing = 'pending'; f.deliverable = false; f.result = null;
  const queued = await f.call(next(first, 'status'));
  assert.equal(queued.status, 'queued');
  assert.equal(queued.modeling.display, 'files_only');
  assert.equal(queued.modeling.markdown, undefined);
  assert.deepEqual(queued.modeling.files.map(file => file.path), expectedFiles);
  f.taskStatus = 1;
  const running = await f.call({ action: 'status', request_id: credits.request_id });
  assert.equal(running.status, 'running');
  assert.equal(running.modeling.display, 'files_only');
  assert.equal(running.modeling.markdown, undefined);
  assert.deepEqual(running.modeling.files.map(file => file.path), expectedFiles);
  f.taskStatus = 2; f.billing = 'paid'; f.deliverable = true;
  f.result = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' };
  const polled = await f.call(next(first, 'status'));
  assert.equal(polled.status, 'candidate_ready');
  assert.deepEqual(polled.result.variables, { x: 1, y: 2 });
  assert.equal(polled.result.objective, 6.25);
  assert.equal(polled.modeling.display, 'files_only');
  assert.equal(polled.modeling.markdown, undefined);
  assert.deepEqual(polled.modeling.files.map(file => file.path), expectedFiles);

  const reviewArgs = next(polled, 'review');
  assert.equal((await f.call({ ...reviewArgs, review: { objective: {} } })).blockers[0].code, 'review_source_changed');
  const reviewed = await f.call(reviewArgs);
  assert.equal(reviewed.status, 'result_reviewed');
  assert.equal(reviewed.modeling.display, 'files_only');
  assert.equal(reviewed.modeling.markdown, undefined);
  assert.deepEqual(reviewed.modeling.files.map(file => file.path), expectedFiles);

  const history = await f.call({ action: 'history' });
  assert.equal(history.total, 1);
  assert.equal(history.records[0].result.objective, 6.25);
  assert.equal(history.records[0].modeling.display, 'files_only');
  assert.equal(history.records[0].modeling.markdown, undefined);
  assert.deepEqual(history.records[0].modeling.files.map(file => file.path), expectedFiles);
  assert.ok(!history.actions.some(a => a.call.arguments.action === 'manage'));
  assert.ok(f.requests.every(r => r.redirect === 'error' && r.credentials === 'omit'));
});

test('auto-precheck consent, native file import, revise invalidation and consent scoping work in hybrid submit mode', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const file = path.join(f.home, 'source.lp');
  const bytes = 'Maximize\n 2 x + y\nEnd\n';
  fs.writeFileSync(file, bytes);
  const fileRef = { path: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };

  assert.equal((await f.call({ ...hybrid, action: 'model', precheck_consent: 'validate_model' })).blockers[0].code, 'input_invalid');
  for (const bad of [
    { ...hybrid, precheck_consent: 'import_file' },
    { action: 'prepare', problem_summary: 'LP', hybrid_file: fileRef, precheck_consent: 'validate_model' },
    { ...matrix, precheck_consent: 'validate_model' },
  ]) {
    assert.equal((await f.call(bad)).blockers[0].code, 'precheck_consent_invalid');
  }
  assert.equal(f.requests.length, 0);

  // Single-step hybrid_file prepare sends 0 uploads and goes straight to ready with filename, retention notice, and quote.
  const fileReady = await f.call({ action: 'prepare', problem_summary: 'LP 单步准备', hybrid_file: fileRef });
  assert.equal(fileReady.status, 'ready');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, sit + '/tasks/hybrid-capabilities');
  assert.match(fileReady.reply, /source\.lp/);
  assert.match(fileReady.reply, /留存到当前账户/);
  assert.doesNotMatch(fileReady.reply, /api-sit\.isingq\.com/);
  assert.ok(next(fileReady, 'confirm_payment', 'balance').confirmation_ref);
  await f.call(next(fileReady, 'cancel'));

  // model -> prepare with validate_model consent -> revise cancels and blocks stale confirm_payment
  const modeled = await f.call({ ...hybrid, action: 'model' });
  const ready = await f.call({ ...next(modeled, 'prepare'), precheck_consent: 'validate_model' });
  assert.equal(ready.status, 'ready');
  assert.doesNotMatch(ready.reply, /做免费预检吗/);
  const staleConfirm = next(ready, 'confirm_payment', 'balance');
  assert.equal((await f.call(next(ready, 'revise'))).status, 'needs_revision');
  assert.equal((await f.call(staleConfirm)).status, 'cancelled');
  assert.equal(f.creates().length, 0);

  // hybrid_file with import_file consent submits modelId only
  const imported = await f.call({ action: 'prepare', problem_summary: 'LP 文件', time_limit: 22, hybrid_file: fileRef, precheck_consent: 'import_file' });
  assert.equal(imported.status, 'ready');
  assert.doesNotMatch(imported.reply, /api-sit\.isingq\.com/);
  fs.unlinkSync(file);
  const submitted = await f.call(next(imported, 'confirm_payment', 'balance'));
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.modeling.display, 'files_only');
  assert.equal(submitted.modeling.markdown, undefined);
  assert.equal(submitted.modeling.files.length, 2);
  assert.equal(f.creates().length, 1);
  assert.equal(f.creates()[0].body.modelId, modelId);
  assert.equal(f.creates()[0].body.model, undefined);
  assert.equal(f.creates()[0].body.timeLimit, 22);
  assert.equal(f.creates()[0].body.useCredit, false);
  const importedPolled = await f.call(next(submitted, 'status'));
  assert.equal(importedPolled.status, 'candidate_ready');
  assert.equal(importedPolled.modeling.display, 'files_only');
  assert.equal(importedPolled.modeling.markdown, undefined);
  assert.deepEqual(importedPolled.modeling.files.map(item => item.path), submitted.modeling.files.map(item => item.path));
});

test('submitted hybrid runs recover files_only links across restarts and suppress missing or mismatched bindings without network calls', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const taskId2 = 'd'.repeat(32);
  const model2 = {
    variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
    objective: { sense: 'MAXIMIZE', constant: 2.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
    constraints: [{ name: 'sum', linear: { x: 1, y: 1 }, sense: '=', rhs: 3 }],
  };
  f.results.set(taskId, { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' });
  f.results.set(taskId2, { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 7.25, billingStatus: 'paid' });

  const ready1 = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const confirm1 = next(ready1, 'confirm_payment', 'balance');
  const sub1 = await f.call(confirm1);
  const solveId1 = next(sub1, 'status').solve_id;
  assert.equal((await f.call({ action: 'status', solve_id: solveId1 })).status, 'candidate_ready');

  f.nextTaskId = taskId2;
  const ready2 = await f.call({ action: 'prepare', problem_summary: '第二任务', or_model: model2, precheck_consent: 'validate_model' });
  const confirm2 = next(ready2, 'confirm_payment', 'balance');
  const sub2 = await f.call(confirm2);
  const solveId2 = next(sub2, 'status').solve_id;
  assert.equal((await f.call({ action: 'status', solve_id: solveId2 })).status, 'candidate_ready');

  const requestsAfterTerminal = f.requests.length;

  // Recover across fresh handler restarts (submit mode and read-only mode) with zero network calls.
  const restarted = f.handler({ allowHybridSubmit: true });
  const prepOnlyAfter = f.handler({ allowHybridSubmit: false });
  const s1 = await f.call({ action: 'status', solve_id: solveId1 }, restarted);
  const s1ByReq = await f.call({ action: 'status', request_id: confirm1.request_id }, restarted);
  const r1 = await f.call({ action: 'review', solve_id: solveId1 }, restarted);
  const h = await f.call({ action: 'history' }, restarted);
  for (const view of [s1, s1ByReq, r1]) {
    assert.equal(view.modeling.display, 'files_only');
    assert.equal(view.modeling.markdown, undefined);
    assert.equal(view.modeling.files.length, 2);
    assert.ok(view.modeling.files.every(file => file.path.includes(confirm1.request_id)));
  }
  const hRec1 = h.records.find(rec => rec.task.task_number === taskId);
  const hRec2 = h.records.find(rec => rec.task.task_number === taskId2);
  assert.equal(hRec1.modeling.display, 'files_only');
  assert.equal(hRec1.modeling.markdown, undefined);
  assert.ok(hRec1.modeling.files.every(file => file.path.includes(confirm1.request_id)));
  assert.equal(hRec2.modeling.display, 'files_only');
  assert.equal(hRec2.modeling.markdown, undefined);
  assert.ok(hRec2.modeling.files.every(file => file.path.includes(confirm2.request_id)));

  // Read-only mode can view files_only links for submitted hybrid runs without network calls.
  const readOnlyView = await f.call({ action: 'status', solve_id: solveId1 }, prepOnlyAfter);
  assert.equal(readOnlyView.task.task_number, taskId);
  assert.equal(readOnlyView.modeling.display, 'files_only');
  assert.equal(readOnlyView.modeling.files.length, 2);

  const storeDir = new SolveStore({ HOME: f.home, XDG_DATA_HOME: f.dataHome }).directory;
  const guidedDir = path.join(storeDir, '.guided');
  const plan1File = path.join(guidedDir, confirm1.request_id + '.json');
  const plan2File = path.join(guidedDir, confirm2.request_id + '.json');
  const plan2Original = fs.readFileSync(plan2File, 'utf8');

  // 1) Mismatched solve_id on plan2: run2 omits modeling (never leaks run1 files), preserves task_number and result.
  const wrongSolvePlan2 = JSON.parse(plan2Original);
  wrongSolvePlan2.solve_id = solveId1;
  fs.writeFileSync(plan2File, JSON.stringify(wrongSolvePlan2));
  const badBindStatus = await f.call({ action: 'status', solve_id: solveId2 }, restarted);
  assert.equal(badBindStatus.task.task_number, taskId2);
  assert.equal(badBindStatus.result.objective, 7.25);
  assert.equal(badBindStatus.modeling, undefined);
  const badBindReview = await f.call({ action: 'review', solve_id: solveId2 }, restarted);
  assert.equal(badBindReview.status, 'result_reviewed');
  assert.equal(badBindReview.modeling, undefined);
  const badBindHistory = await f.call({ action: 'history' }, restarted);
  assert.equal(badBindHistory.records.find(rec => rec.task.task_number === taskId2).modeling, undefined);
  assert.equal(badBindHistory.records.find(rec => rec.task.task_number === taskId).modeling.files.length, 2);

  // 2) Tampered artifact source_digest on plan2: suppresses modeling, preserves task_number and result.
  const tamperedDigestPlan2 = JSON.parse(plan2Original);
  tamperedDigestPlan2.artifacts.source_digest = '0'.repeat(64);
  fs.writeFileSync(plan2File, JSON.stringify(tamperedDigestPlan2));
  const badDigestStatus = await f.call({ action: 'status', solve_id: solveId2 }, restarted);
  assert.equal(badDigestStatus.task.task_number, taskId2);
  assert.equal(badDigestStatus.result.objective, 7.25);
  assert.equal(badDigestStatus.modeling, undefined);
  fs.writeFileSync(plan2File, plan2Original);

  // 3) Missing artifact file on disk for run1: omits modeling without broken link, preserves task_number and result.
  fs.unlinkSync(s1.modeling.files[0].path);
  const missingArtifactStatus = await f.call({ action: 'status', solve_id: solveId1 }, restarted);
  assert.equal(missingArtifactStatus.task.task_number, taskId);
  assert.equal(missingArtifactStatus.result.objective, 6.25);
  assert.equal(missingArtifactStatus.modeling, undefined);

  // 4) Missing plan file on disk for run1: omits modeling, preserves task_number and result.
  fs.unlinkSync(plan1File);
  const missingPlanStatus = await f.call({ action: 'status', solve_id: solveId1 }, restarted);
  assert.equal(missingPlanStatus.task.task_number, taskId);
  assert.equal(missingPlanStatus.result.objective, 6.25);
  assert.equal(missingPlanStatus.modeling, undefined);
  const missingPlanReview = await f.call({ action: 'review', solve_id: solveId1 }, restarted);
  assert.equal(missingPlanReview.status, 'result_reviewed');
  assert.equal(missingPlanReview.modeling, undefined);

  // Zero network calls during all recovery and error-binding checks.
  assert.equal(f.requests.length, requestsAfterTerminal);
});

test('price change, schema change, artifact tamper, account change, unpaid and tampered result stay safe', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const first = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const prior = next(first, 'confirm_payment', 'credits');

  // Price & creditDisabled change requires reconfirmation.
  f.caps.price = 5.5;
  f.caps.creditEnabled = false;
  f.caps.pricingVersion = 'v2';
  const repriced = await f.call(prior);
  assert.equal(repriced.status, 'ready');
  assert.match(repriced.reply, /5\.50 元/);
  assert.equal(f.creates().length, 0);
  assert.equal((await f.call(prior)).status, 'blocked');

  // Artifact tampering stops before create.
  const latestConfirm = next(repriced, 'confirm_payment', 'balance');
  const modelFile = repriced.modeling.files[0].path;
  const backup = fs.readFileSync(modelFile);
  fs.appendFileSync(modelFile, '\ntampered');
  assert.equal((await f.call(latestConfirm)).blockers[0].code, 'model_artifacts_changed');
  assert.equal(f.creates().length, 0);
  fs.writeFileSync(modelFile, backup);

  // Account rotation stops before create.
  const otherPlan = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  f.setKey('rotated-sit-key');
  assert.equal((await f.call(next(otherPlan, 'confirm_payment', 'balance'))).blockers[0].code, 'hybrid_account_changed');
  assert.equal(f.creates().length, 0);
  f.setKey('only-sit-fixture');

  // Schema change invalidates old confirmation and requires fresh confirmation before re-uploading.
  const thirdPlan = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const oldConfirm = next(thirdPlan, 'confirm_payment', 'balance');
  f.caps.schema.title = 'rev2';
  const schemaPlan = await f.call(oldConfirm);
  assert.equal(schemaPlan.status, 'ready');
  assert.match(schemaPlan.reply, /模型规范已更新/);
  assert.notEqual(next(schemaPlan, 'confirm_payment', 'balance').confirmation_ref, oldConfirm.confirmation_ref);
  assert.equal((await f.call(oldConfirm)).status, 'blocked');
  assert.equal(f.creates().length, 0);

  // Unpaid hides result and never calls /pay-hybrid; tampered result becomes result_unavailable.
  const submitted = await f.call(next(schemaPlan, 'confirm_payment', 'balance'));
  f.billing = 'unpaid'; f.deliverable = false; f.result = { ...f.result, billingStatus: 'unpaid' };
  const unpaid = await f.call(next(submitted, 'status'));
  assert.equal(unpaid.status, 'payment_pending');
  assert.equal(unpaid.result, undefined);
  assert.equal((await f.call({ action: 'review', solve_id: next(submitted, 'status').solve_id })).status, 'blocked');
  assert.equal(f.requests.some(r => r.url.includes('/pay-hybrid')), false);

  f.billing = 'paid'; f.deliverable = true;
  f.result = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 1 }, objVal: 4.75, billingStatus: 'paid' };
  const invalid = await f.call(next(unpaid, 'status'));
  assert.equal(invalid.status, 'result_unavailable');
  assert.equal(invalid.result, undefined);
});

test('HTTP 409, ambiguous timeout and no_solution outcomes preserve recovery guarantees in hybrid submit mode', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const ready = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const confirm = next(ready, 'confirm_payment', 'balance');
  f.reject = 409;
  const rejected = await f.call(confirm);
  assert.equal(rejected.blockers[0].code, 'hybrid_price_changed');
  assert.doesNotMatch(JSON.stringify(rejected), /raw-provider-error/);

  f.reject = null;
  f.caps.pricingVersion = 'v3';
  const refreshed = await f.call(next(rejected, 'refresh'));
  const retryConfirm = next(refreshed, 'confirm_payment', 'balance');
  f.timeout = true;
  const unknown = await f.call(retryConfirm);
  assert.equal(unknown.status, 'submission_unknown');
  assert.doesNotMatch(JSON.stringify(unknown), /raw-timeout-error/);
  assert.equal((await f.call(retryConfirm)).status, 'submission_unknown');
  assert.equal(f.creates().length, 2);

  // Another plan with the same OR model is blocked while first is unresolved.
  f.timeout = false;
  const dup = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const dupBlocked = await f.call(next(dup, 'confirm_payment', 'balance'));
  assert.equal(dupBlocked.status, 'blocked');
  assert.equal(dupBlocked.blockers[0].code, 'target_unresolved_submission');
  assert.equal(f.creates().length, 2);

  // Paid time_limit no_solution in a clean fixture.
  const f2 = fixture(t, { allowHybridSubmit: true });
  const sub = await f2.call(next(await f2.call({ ...hybrid, precheck_consent: 'validate_model' }), 'confirm_payment', 'balance'));
  f2.deliverable = false;
  f2.billing = 'paid';
  f2.result = {
    status: 'NO_FEASIBLE_SOLUTION',
    feasible: false,
    validated: false,
    formalSolveStarted: true,
    provenInfeasible: false,
    runtime: 11.2,
    timeLimitSeconds: 11,
    stopReason: 'time_limit',
  };
  const noSol = await f2.call(next(sub, 'status'));
  assert.equal(noSol.status, 'no_solution');
  assert.equal(noSol.result, undefined);
  assert.equal(noSol.task.conclusion, 'time_limit');
  assert.equal(noSol.actions.some(a => a.call.arguments.action === 'review'), false);
});

test('QUBO cloud and local devices stay strictly preparation-only even when allowHybridSubmit is true', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  new SolverProfileStore({ HOME: f.home }).save({ name: 'local-dev', api_base_url: 'http://device.test' });

  const prepared = await f.call(matrix);
  assert.equal(prepared.status, 'needs_target');
  const cloudTarget = prepared.targets.find(x => x.name === 'SIT 矩阵机型');
  assert.equal(cloudTarget.location, '云端 SIT');
  const paid = await f.call(cloudTarget.call.arguments);
  assert.equal(paid.status, 'needs_payment');
  assert.ok(paid.actions.every(a => a.call.arguments.action !== 'confirm_payment'));

  const quboFunding = next(paid, 'funding', 'balance');
  const blockedSubmit = await f.call({ action: 'confirm_payment', request_id: quboFunding.request_id, payment: 'balance', confirmation_ref: 'confirm_' + '1'.repeat(32) });
  assert.equal(blockedSubmit.status, 'blocked');
  assert.equal(blockedSubmit.blockers[0].code, 'preparation_only');

  const ready = await f.call(quboFunding);
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.actions, []);
  assert.match(ready.reply, /伊辛云 SIT/);
  assert.match(ready.reply, /未提交/);
  assert.doesNotMatch(ready.reply, /api-sit\.isingq\.com|api\.isingq\.com/);

  const blockedAfterReady = await f.call({ action: 'confirm_payment', request_id: quboFunding.request_id, payment: 'balance', confirmation_ref: 'confirm_' + '2'.repeat(32) });
  assert.equal(blockedAfterReady.blockers[0].code, 'preparation_only');
  assert.equal((await f.call({ action: 'review', request_id: quboFunding.request_id })).blockers[0].code, 'review_not_ready');

  // Local device only probes and stays preparation-only.
  const localPrep = await f.call(matrix);
  const localDev = await f.call(localPrep.targets.find(x => x.name === 'local-dev').call.arguments);
  assert.equal(localDev.status, 'ready');
  assert.deepEqual(localDev.actions, []);
  assert.equal(f.creates().length, 0);
  assert.equal(f.requests.some(r => r.url.includes('/tasks/create-general') || r.url.includes('/files/upload-bytes')), false);
});

test('old sit_preparation_only plans and new hybrid-submit plans are strictly isolated while old records remain viewable', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const prepOnly = f.handler({ allowHybridSubmit: false });
  const submitMode = f.handler({ allowHybridSubmit: true });

  // Create old prep-only OR plans at multiple stages: modeled, needs_precheck, needs_payment, ready.
  const oldModeled = await f.call({ ...hybrid, action: 'model' }, prepOnly);
  const oldPrecheck = await f.call(hybrid, prepOnly);
  const oldNeedsPay = await f.call({ ...hybrid, precheck_consent: 'validate_model' }, prepOnly);
  const oldReadyPay = await f.call({ ...hybrid, precheck_consent: 'validate_model' }, prepOnly);
  const oldReadyReqId = next(oldReadyPay, 'funding', 'balance').request_id;
  const oldReady = await f.call(next(oldReadyPay, 'funding', 'balance'), prepOnly);
  assert.equal(oldReady.status, 'ready');
  const reqCountBeforeSwitch = f.requests.length;

  // In submit mode: old plans are viewable via status (0 network calls, no submit actions), never upgradeable.
  const oldIds = [
    next(oldModeled, 'prepare').request_id,
    next(oldPrecheck, 'precheck').request_id,
    next(oldNeedsPay, 'funding', 'balance').request_id,
    oldReadyReqId,
  ];
  for (const id of oldIds) {
    const viewed = await f.call({ action: 'status', request_id: id }, submitMode);
    assert.match(viewed.reply, /仅供查看/);
    assert.match(viewed.reply, /重新准备|新建/);
    assert.doesNotMatch(viewed.reply, /请选择要核对的付款方式|做免费预检吗|可以将这份模型|可选操作|OR JSON|MIQP|MILP/);
    assert.ok(!viewed.actions.some(a => ['confirm_payment', 'confirm', 'funding', 'precheck', 'prepare', 'refresh'].includes(a.call.arguments.action)));
    for (const mutating of [
      { action: 'confirm_payment', request_id: id, payment: 'balance', confirmation_ref: 'confirm_' + 'a'.repeat(32) },
      { action: 'funding', request_id: id, payment: 'balance' },
      { action: 'prepare', request_id: id },
      { action: 'precheck', request_id: id, confirmation_ref: 'confirm_' + 'b'.repeat(32) },
      { action: 'refresh', request_id: id },
      { action: 'revise', request_id: id },
      { action: 'cancel', request_id: id },
      { action: 'review', request_id: id },
    ]) {
      const denied = await f.call(mutating, submitMode);
      assert.equal(denied.status, 'blocked');
      assert.equal(denied.blockers[0].code, 'request_environment_changed');
    }
  }
  assert.equal(f.requests.length, reqCountBeforeSwitch);
  assert.equal(f.creates().length, 0);

  // Tampering a QUBO plan on disk to claim sit_hybrid_submit is rejected.
  const quboPlan = await f.call(matrix, submitMode);
  const quboId = next(quboPlan, 'cancel').request_id;
  const guidedDir = path.join(new SolveStore({ HOME: f.home, XDG_DATA_HOME: f.dataHome }).directory, '.guided');
  const quboFile = path.join(guidedDir, quboId + '.json');
  const rawQubo = JSON.parse(fs.readFileSync(quboFile, 'utf8'));
  rawQubo.sit_hybrid_submit = true;
  fs.writeFileSync(quboFile, JSON.stringify(rawQubo));
  assert.equal((await f.call({ action: 'status', request_id: quboId }, submitMode)).blockers[0].code, 'request_invalid');

  // Even tampering an old prep-only OR plan with fake confirmation refs cannot upgrade it.
  const oldNeedsPayId = next(oldNeedsPay, 'funding', 'balance').request_id;
  const oldOrFile = path.join(guidedDir, oldNeedsPayId + '.json');
  const rawOldOr = JSON.parse(fs.readFileSync(oldOrFile, 'utf8'));
  rawOldOr.confirmation = { basis: 'fake', refs: { balance: 'confirm_' + '9'.repeat(32) } };
  fs.writeFileSync(oldOrFile, JSON.stringify(rawOldOr));
  assert.equal((await f.call({ action: 'confirm_payment', request_id: oldNeedsPayId, payment: 'balance', confirmation_ref: 'confirm_' + '9'.repeat(32) }, submitMode)).blockers[0].code, 'request_environment_changed');

  // New hybrid-submit plan created & submitted in submitMode cannot be mutated from prepOnly, only viewed locally.
  const newReady = await f.call({ ...hybrid, precheck_consent: 'validate_model' }, submitMode);
  const newId = next(newReady, 'confirm_payment', 'balance').request_id;
  const viewUnsubmitted = await f.call({ action: 'status', request_id: newId }, prepOnly);
  assert.ok(!viewUnsubmitted.actions.some(a => ['confirm_payment', 'confirm', 'funding', 'precheck', 'refresh'].includes(a.call.arguments.action)));
  assert.equal((await f.call({ action: 'refresh', request_id: newId }, prepOnly)).blockers[0].code, 'request_environment_changed');

  const submitted = await f.call(next(newReady, 'confirm_payment', 'balance'), submitMode);
  const solveId = next(submitted, 'status').solve_id;
  const reqCountAfterSubmit = f.requests.length;
  const viewSubmitted = await f.call({ action: 'status', request_id: newId }, prepOnly);
  assert.equal(viewSubmitted.task.task_number, taskId);
  assert.ok(!viewSubmitted.actions.some(a => a.call.arguments.action === 'review'));
  const viewBySolveId = await f.call({ action: 'status', solve_id: solveId }, prepOnly);
  assert.equal(viewBySolveId.task.task_number, taskId);
  assert.equal(f.requests.length, reqCountAfterSubmit);

  // Ordinary non-SIT GuidedSolve cannot load a sit_hybrid_submit plan.
  const ordinary = new GuidedSolve(new SolverService({
    store: new SolveStore({ HOME: f.home, XDG_DATA_HOME: f.dataHome }),
    targetOptions: { environment: { HOME: f.home, XDG_DATA_HOME: f.dataHome, ISINGQ_HYBRID_ENV: 'sit' } },
  }));
  assert.equal((await ordinary.call({ action: 'status', request_id: newId })).blockers[0].code, 'request_environment_changed');

  // Direct matchesPayment guard: only trusted allowHybridSubmit + sit_hybrid_submit OR plans pass.
  const ref = 'confirm_' + '7'.repeat(32);
  const args = { payment: 'balance', confirmation_ref: ref };
  const baseConfirmation = { basis: 'b', refs: { balance: ref } };
  const trustedOwner = { sitPreparationOnly: true, allowHybridSubmit: true };
  const prepOwner = { sitPreparationOnly: true, allowHybridSubmit: false };
  const sitOrNew = { state: 'needs_payment', model_kind: 'or_model', sit_preparation_only: true, sit_hybrid_submit: true, confirmation: baseConfirmation };
  const sitOrOld = { state: 'needs_payment', model_kind: 'or_model', sit_preparation_only: true, confirmation: baseConfirmation };
  const sitQubo = { state: 'needs_payment', qubo: { num_bits: 1 }, sit_preparation_only: true, sit_hybrid_submit: true, confirmation: baseConfirmation };
  const normalQubo = { state: 'needs_payment', qubo: { num_bits: 1 }, confirmation: baseConfirmation };
  assert.equal(matchesPayment(sitOrNew, args, 'b', trustedOwner), true);
  assert.equal(matchesPayment(sitOrNew, args, 'b', prepOwner), false);
  assert.equal(matchesPayment(sitOrNew, args, 'b'), false);
  assert.equal(matchesPayment(sitOrOld, args, 'b', trustedOwner), false);
  assert.equal(matchesPayment(sitQubo, args, 'b', trustedOwner), false);
  assert.equal(matchesPayment(normalQubo, args, 'b'), true);
  assert.equal(matchesPayment(normalQubo, args, 'b', trustedOwner), false);
});

test('sitFetch and MCP boundary enforce exact SIT paths, methods, actions, no redirects and no production access', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  for (const toolName of [
    'isingq_solve_start', 'isingq_target_solve_start', 'isingq_api_key_setup',
    'isingq_solver_config_open', 'isingq_solve_poll', 'isingq_solver_profiles_save',
    'isingq_solver_targets_list', 'isingq_target_solve_prepare',
  ]) {
    await assert.rejects(f.handle(input({}, toolName)), { code: -32602 });
  }
  for (const action of ['confirm', 'manage']) {
    await assert.rejects(f.handle(input({ action, request_id: 'request_' + '1'.repeat(32) })), { code: -32602 });
  }

  // Without handler action context, direct sitFetch must reject create-hybrid and task detail as well as forbidden routes.
  const seen = [];
  const restricted = sitFetch(async (url, opts) => {
    seen.push([opts.method, url, opts.redirect, opts.credentials]);
    return new Response('{}');
  }, { allowHybridSubmit: true });

  const forbidden = [
    ['POST', sit + '/tasks/create-hybrid'],
    ['GET', sit + '/tasks/' + '0123456789abcdef0123456789abcdef'],
    ['POST', sit + '/tasks/' + taskId],
    ['POST', sit + '/tasks/' + taskId + '/pay-hybrid'],
    ['GET', sit + '/tasks/' + taskId + '/pay-hybrid'],
    ['GET', sit + '/tasks/' + 'A'.repeat(32)],
    ['GET', sit + '/tasks/' + 'a'.repeat(31)],
    ['GET', sit + '/tasks/' + 'a'.repeat(33)],
    ['GET', sit + '/tasks/' + taskId + '?expand=1'],
    ['GET', sit + '/tasks/create-hybrid'],
    ['POST', sit + '/tasks/create-general'],
    ['POST', sit + '/files/upload-bytes'],
    ['POST', sit + '/tasks/create-template'],
    ['GET', 'https://api.isingq.com/tasks/hybrid-capabilities'],
    ['POST', 'https://api.isingq.com/tasks/create-hybrid'],
    ['GET', 'https://api.isingq.com/tasks/' + taskId],
    ['GET', 'https://evil.example/tasks/' + taskId],
  ];
  for (const [method, url] of forbidden) {
    await assert.rejects(async () => restricted(url, { method }), /SIT/);
  }
  assert.equal(seen.length, 0);

  // Allowed SIT routes succeed only through the full handler with action context and safe fetch flags.
  const ready = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  const submitted = await f.call(next(ready, 'confirm_payment', 'balance'));
  assert.equal(submitted.status, 'submitted');
  assert.equal((await f.call(next(submitted, 'status'))).status, 'candidate_ready');
  assert.deepEqual(f.requests.map(r => [r.method, r.url, r.redirect, r.credentials]), [
    ['GET', sit + '/tasks/hybrid-capabilities', 'error', 'omit'],
    ['POST', sit + '/tasks/validate-hybrid', 'error', 'omit'],
    ['GET', sit + '/tasks/hybrid-capabilities', 'error', 'omit'],
    ['POST', sit + '/tasks/create-hybrid', 'error', 'omit'],
    ['GET', sit + '/tasks/' + taskId, 'error', 'omit'],
  ]);
});

test('WorkBuddy SIT precheck paths avoid static/dynamic contradiction, keep legacy files valid, format constraint table safely, and suppress model on cancel', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const multiConstraintModel = {
    name: 'sit_regression',
    variables: {
      A: { vtype: 'BINARY' },
      B: { vtype: 'INTEGER', lb: 0, ub: 3 },
      C: { vtype: 'INTEGER', lb: 0, ub: 3 },
    },
    objective: { sense: 'MAXIMIZE', constant: 0, linear: { A: 5, B: 4, C: 2 }, quadratic: { 'A,B': -1 } },
    constraints: [
      { name: 'cap', sense: '<=', rhs: 10, linear: { A: 4, B: 6, C: 3 } },
      { name: 'quad', sense: '>=', rhs: -2, linear: { A: -2 }, quadratic: { 'B,C': -1.5, 'C,C': 0.5 } },
    ],
  };

  // Path 1: prepare(precheck_consent='validate_model')
  const directRaw = await f.callRaw({
    action: 'prepare',
    problem_summary: '直通预检验证',
    or_model: multiConstraintModel,
    precheck_consent: 'validate_model',
  });
  const directText = directRaw.content[0].text;
  assert.doesNotMatch(directText, /云端编译能力与可行性尚未验证/);
  assert.match(directText, /## 核对范围[\s\S]*本机.*校验.*数学表达/);
  assert.match(directText, /已完成预检.*17 位/);
  assert.match(directText, /尚未求解.*可行性.*最优性/);
  assert.match(directText, /\| cap \| `4\*A \+ 6\*B \+ 3\*C` \| <= \| 10 \|/);
  assert.match(directText, /\| quad \| `- 2\*A - 1\.5\*B\*C \+ 0\.5\*C\^2` \| >= \| -2 \|/);
  assert.match(directText, /正式报价.*3\.75 元.*6 张算力券/);
  assert.match(directText, /11 秒/);
  assert.match(directText, /未找到可行解.*不可行.*计费/);
  assert.match(directText, /只看报价不会提交/);
  assert.doesNotMatch(directText, /仅供参考/);

  // Path 2: single-step prepare (without precheck_consent) goes directly to ready with full modeling + formal quote; cancel suppresses full model.
  const stepPrep = await f.callRaw({
    action: 'prepare',
    problem_summary: '单步确认验证',
    or_model: multiConstraintModel,
  });
  const stepText = stepPrep.content[0].text;
  assert.equal(stepPrep.structuredContent.data.status, 'ready');
  assert.doesNotMatch(stepText, /云端编译能力与可行性尚未验证/);
  assert.match(stepText, /尚未求解.*可行性.*最优性/);
  assert.match(stepText, /正式报价.*3\.75 元.*6 张算力券/);
  assert.match(stepText, /提交时将先发送完整模型至伊辛云 SIT 免费校验/);

  // Cancel suppresses full model table in both structured data and Markdown content, keeping clickable links.
  const cancelArgs = next(stepPrep.structuredContent.data, 'cancel');
  const cancelledRaw = await f.callRaw(cancelArgs);
  const cancelled = cancelledRaw.structuredContent.data;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.modeling.display, 'files_only');
  assert.equal(cancelled.modeling.markdown, undefined);
  assert.equal(cancelled.modeling.files.length, 2);
  assert.doesNotMatch(cancelledRaw.content[0].text, /## 约束清单|\| cap \|/);
  assert.match(cancelledRaw.content[0].text, /model\.md/);
  assert.match(cancelledRaw.content[0].text, /or-model\.json/);

  // Stale confirm_payment after cancel stays cancelled with files_only (no model re-dump, no submit).
  const staleAfterCancel = await f.callRaw(next(stepPrep.structuredContent.data, 'confirm_payment', 'balance'));
  assert.equal(staleAfterCancel.structuredContent.data.status, 'cancelled');
  assert.equal(staleAfterCancel.structuredContent.data.modeling.display, 'files_only');
  assert.equal(staleAfterCancel.structuredContent.data.modeling.markdown, undefined);
  assert.doesNotMatch(staleAfterCancel.content[0].text, /## 约束清单|\| cap \|/);
  assert.equal(f.creates().length, 0);

  // Legacy already-exported model.md with old text and matching hash still passes refresh/cancel and check-only precheck untouched.
  assert.notEqual(directRaw.structuredContent.data.modeling.display, 'files_only');
  assert.match(directRaw.structuredContent.data.modeling.markdown, /## 约束清单/);
  const prepOnlyHandle = f.handler({ allowHybridSubmit: false });
  const legacyPrep = await f.callRaw({ action: 'prepare', problem_summary: '旧文件兼容', or_model: model }, 'isingq_solve', prepOnlyHandle);
  assert.notEqual(legacyPrep.structuredContent.data.modeling.display, 'files_only');
  assert.match(legacyPrep.structuredContent.data.modeling.markdown, /## 约束清单/);
  const legacyArgs = next(legacyPrep.structuredContent.data, 'precheck');
  const legacyFiles = legacyPrep.structuredContent.data.modeling.files.map(file => file.path);
  const mdPath = legacyFiles.find(file => file.endsWith('model.md'));
  const legacyMd = fs.readFileSync(mdPath, 'utf8').replace(/## 核对范围[\s\S]*$/, '## 核对范围\n\n本机已校验 OR 模型结构并生成数学表达。请对照业务说明检查约束是否完整。云端编译能力与可行性尚未验证。\n');
  const legacyBuf = Buffer.from(legacyMd, 'utf8');
  const legacySha = crypto.createHash('sha256').update(legacyBuf).digest('hex');
  fs.writeFileSync(mdPath, legacyBuf);
  const guidedDir = path.join(new SolveStore({ HOME: f.home, XDG_DATA_HOME: f.dataHome }).directory, '.guided');
  const planPath = path.join(guidedDir, legacyArgs.request_id + '.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const mdMeta = plan.artifacts.files.find(item => item.relative_path.endsWith('/model.md'));
  mdMeta.sha256 = legacySha;
  mdMeta.size_bytes = legacyBuf.length;
  plan.artifacts.markdown = legacyMd;
  fs.writeFileSync(planPath, JSON.stringify(plan));
  const legacyRefreshed = await f.callRaw({ action: 'refresh', request_id: legacyArgs.request_id }, 'isingq_solve', prepOnlyHandle);
  const legacyChecked = await f.callRaw(next(legacyRefreshed.structuredContent.data, 'precheck'), 'isingq_solve', prepOnlyHandle);
  const legacyData = legacyChecked.structuredContent.data;
  const legacyText = legacyChecked.content[0].text;
  assert.equal(legacyData.status, 'needs_payment');
  assert.equal(legacyData.modeling.display, 'files_only');
  assert.equal(legacyData.modeling.integrity, 'current_verified');
  assert.doesNotMatch(legacyText, /未重新核对当前文件字节/);
  assert.equal(legacyData.modeling.markdown, undefined);
  assert.deepEqual(legacyData.modeling.files.map(file => file.path), legacyFiles);
  assert.doesNotMatch(legacyText, /云端编译能力与可行性尚未验证|## 约束清单|## 核对范围/);
  assert.match(legacyText, /已完成预检.*编码 17 位/);
  assert.match(legacyText, /尚未求解.*可行性.*最优性/);
  assert.match(legacyText, /正式报价.*3\.75 元.*6 张算力券/);
  assert.match(legacyText, /未找到可行解.*不可行.*计费/);
  assert.match(legacyText, /model\.md/);
  assert.match(legacyText, /or-model\.json/);
  assert.equal(fs.readFileSync(mdPath, 'utf8'), legacyMd);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(mdPath)).digest('hex'), legacySha);

  const legacyCancelled = await f.callRaw(next(legacyChecked.structuredContent.data, 'cancel'), 'isingq_solve', prepOnlyHandle);
  assert.equal(legacyCancelled.structuredContent.data.status, 'cancelled');
  assert.equal(legacyCancelled.structuredContent.data.modeling.display, 'files_only');
  assert.equal(legacyCancelled.structuredContent.data.modeling.markdown, undefined);
  assert.equal(legacyCancelled.structuredContent.data.modeling.files.length, 2);
  assert.equal(fs.readFileSync(mdPath, 'utf8'), legacyMd);

  // Native file explicit precheck_consent='import_file' creates or_model for the first time and shows full modeling.
  const lpFile = path.join(f.home, 'first-precheck.lp');
  const lpBytes = 'Maximize\n 2 x + y\nEnd\n';
  fs.writeFileSync(lpFile, lpBytes);
  const lpRef = { path: lpFile, sha256: crypto.createHash('sha256').update(lpBytes).digest('hex') };
  const lpChecked = await f.callRaw({ action: 'prepare', problem_summary: '原生文件首次预检', hybrid_file: lpRef, precheck_consent: 'import_file' });
  assert.equal(lpChecked.structuredContent.data.status, 'ready');
  assert.notEqual(lpChecked.structuredContent.data.modeling.display, 'files_only');
  assert.match(lpChecked.structuredContent.data.modeling.markdown, /## 约束清单/);
  assert.match(lpChecked.content[0].text, /## 约束清单/);
});

test('WorkBuddy entry guides model name strictly into or_model.name without weakening schema or altering generic MCP', async t => {
  const f = fixture(t, { allowHybridSubmit: true });
  const { validateOrModel } = require('../packages/core/src/or-model');
  const { createHandler } = require('../src/server');

  for (const allow of [false, true]) {
    const handle = f.handler({ allowHybridSubmit: allow });
    const list = await handle({ method: 'tools/list' });
    const solve = list.tools.find(tool => tool.name === 'isingq_solve');
    assert.equal(solve.inputSchema.additionalProperties, false);
    assert.equal(solve.inputSchema.properties.name, undefined);
    assert.match(solve.description, /or_model\.name/);
    assert.match(solve.inputSchema.properties.or_model.description, /or_model\.name.*顶层 name/);
    assert.match(solve.inputSchema.properties.or_model.description, /INTEGER.*CONTINUOUS/);
    assert.match(solve.inputSchema.properties.or_model.properties.name.description, /or_model\.name/);

    const guide = (await handle(input({}, 'isingq_modeling_guide_get'))).structuredContent.data;
    assert.equal(typeof guide.or_model_example.name, 'string');
    assert.ok(guide.or_model_example.name.length > 0);
    assert.doesNotThrow(() => validateOrModel(guide.or_model_example));
    assert.equal(guide.or_model_prepare_example.action, 'prepare');
    assert.equal(guide.or_model_prepare_example.name, undefined);
    assert.equal(guide.or_model_prepare_example.or_model.name, guide.or_model_example.name);
    assert.match(guide.steps.join('\n'), /or_model\.name/);
    assert.match(guide.or_model_workflow, /or_model\.name/);

    // Strict runtime rejection: top-level name is never ignored or silently moved.
    const rejected = await f.call({ ...hybrid, name: 'wrong_top_level_name' }, handle);
    assert.equal(rejected.status, 'blocked');
    assert.equal(rejected.blockers[0].code, 'input_invalid');
  }

  // Generic MCP server remains untouched.
  const genericHandle = createHandler({});
  const genericGuide = (await genericHandle(input({}, 'isingq_modeling_guide_get'))).structuredContent.data;
  assert.equal(genericGuide.or_model_prepare_example, undefined);
  assert.equal(genericGuide.or_model_example.name, undefined);
});

test('WorkBuddy MCP guidance enforces formal quote and validate-only stop boundaries while keeping single-step payment submit and non-WB combined wording intact', async t => {
  const f = fixture(t, { allowHybridSubmit: true });

  // MCP-controllable contract: instructions, tool schema descriptions, and modeling guide enforce the boundary
  // (host-side UI quick-reply generation itself remains non-deterministic and outside MCP control).
  const init = await f.handle({ method: 'initialize', params: {} });
  const list = await f.handle({ method: 'tools/list' });
  const solve = list.tools.find(tool => tool.name === 'isingq_solve');
  const guide = (await f.callRaw({}, 'isingq_modeling_guide_get')).structuredContent.data;

  for (const text of [init.instructions, solve.description]) {
    assert.match(text, /变量.*目标.*约束.*公式/);
    assert.match(text, /正式报价/);
    assert.match(text, /仅供参考/);
    assert.match(text, /冻结.*结算.*解冻/);
    assert.match(text, /不对矩阵或本地任务宣称冻结/);
    assert.match(text, /不提示或执行补付/);
    assert.match(text, /只要校验|禁止提交/);
    assert.match(text, /试跑.*付款|不提议试跑/);
    assert.match(text, /快捷建议.*继续.*提交/);
    assert.match(text, /明确选择具体付款方式求解.*confirm_payment/);
  }
  assert.match(solve.inputSchema.properties.payment.description, /快捷建议.*继续.*提交/);
  assert.match(solve.inputSchema.properties.confirmation_ref.description, /不构成用户授权/);
  assert.match(guide.steps.join('\n'), /仅供参考/);
  assert.match(guide.steps.join('\n'), /试跑.*付款|不提议试跑/);
  assert.match(guide.or_model_workflow, /尚未求解.*可行性.*最优性/);

  // Non-WorkBuddy combined flow retains original quote prefix, confirmation line, and option header.
  const env = { HOME: f.home, XDG_CONFIG_HOME: path.join(f.home, 'ord-cfg'), XDG_DATA_HOME: path.join(f.home, 'ord-data'), ISINGQ_HYBRID_ENV: 'sit', ISINGQ_SIT_API_KEY: 'only-sit-fixture' };
  const ordinaryService = new SolverService({
    store: new SolveStore(env),
    targetOptions: {
      environment: env,
      hybridFetch: async (url, opt) => {
        const ep = new URL(url).pathname;
        if (ep === '/tasks/hybrid-capabilities') return new Response(JSON.stringify(f.caps));
        if (ep === '/tasks/validate-hybrid') return new Response(JSON.stringify({ code: 200, model: JSON.parse(opt.body).model, summary: { format: 'JSON', numVars: 2, numConstrs: 1, numBits: 17, sense: 'MAXIMIZE', modelType: 'MIQP' } }));
        return new Response('{}', { status: 404 });
      },
    },
  });
  const ordinaryReady = await new GuidedSolve(ordinaryService).call({ ...hybrid, precheck_consent: 'validate_model' });
  assert.match(ordinaryReady.reply, /本次报价为余额 3\.75 元/);
  assert.match(ordinaryReady.reply, /选择付款方式求解即确认按上述报价提交，可能产生费用。/);
  assert.match(ordinaryReady.reply, /请选择本次操作/);
  assert.match(ordinaryReady.reply, /尚未求解.*可行性.*最优性/);

  // Normal WorkBuddy user who reviewed the formal quote and explicitly picks a payment method still submits in one step.
  const ready = await f.call({ ...hybrid, precheck_consent: 'validate_model' });
  assert.equal(ready.status, 'ready');
  assert.equal(f.creates().length, 0);
  const submitted = await f.call(next(ready, 'confirm_payment', 'balance'));
  assert.equal(submitted.status, 'submitted');
  assert.equal(f.creates().length, 1);
  assert.equal(f.creates()[0].body.useCredit, false);
});
