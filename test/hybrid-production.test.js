'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SolverService, SOLVE_CAPABILITIES, ordinaryModelingGuide, modelingGuide } = require('../packages/core');
const { SolveStore, saveApiKey } = require('../packages/core/src/store');
const { CLOUD_ENVIRONMENTS } = require('../packages/core/src/cloud-target');
const { hybridEnvironment, hybridEnabled, solveCapabilities, HYBRID_OPENAPI_UNAVAILABLE_CODE, OR_MODEL_FLOW } = require('../packages/core/src/solve-capabilities');
const { createHandler } = require('../src/server');

const PROD_URL = CLOUD_ENVIRONMENTS.prod.api_base_url;
const SIT_URL = CLOUD_ENVIRONMENTS.sit.api_base_url;

const model = {
  variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
  objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
  constraints: [{ name: 'sum', linear: { x: 1, y: 1 }, sense: '=', rhs: 3 }],
};
const start = { action: 'prepare', problem_summary: '生产预算分配', or_model: model };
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
  pricingVersion: 'prod-v1',
};
const summary = { numBits: 3, numVars: 2, numConstrs: 1, modelType: 'MIQP', sense: 'MAXIMIZE', format: 'JSON' };
const success = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' };

function next(output, action, payment) {
  const entry = output.actions.find(item => item.call.arguments.action === action && (!payment || item.call.arguments.payment === payment));
  assert.ok(entry, `${action}${payment ? '/' + payment : ''} missing at ${output.status} ${JSON.stringify(output.blockers)}`);
  return entry.call.arguments;
}

function createFixture(t, { env = {}, useKeyFile = false, prodKey = 'prod-fixture-key', sitKey = 'sit-fixture-key', customEnvironments = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-prod-hybrid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const environment = {
    HOME: root,
    LOCALAPPDATA: path.join(root, 'local'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    ...(useKeyFile ? {} : prodKey !== null ? { ISINGQ_API_KEY: prodKey } : {}),
    ...(sitKey !== null ? { ISINGQ_SIT_API_KEY: sitKey } : {}),
    ...env,
  };
  if (useKeyFile && prodKey) saveApiKey(prodKey, environment);
  const store = new SolveStore(environment);
  const f = {
    root,
    store,
    environment,
    calls: [],
    caps: structuredClone(caps),
    taskId: 'a'.repeat(32),
    modelId: 'd'.repeat(32),
    status: 2,
    billing: 'paid',
    deliverable: true,
    result: structuredClone(success),
    tasks: new Map(),
    offline: false,
    creationError: null,
    creationStatus: 400,
    capabilitiesError: null,
    capabilitiesStatus: 400,
    timeout: false,
    partialReceipt: false,
    createData: null,
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const hybridFetch = async (url, options) => {
    const parsed = new URL(url);
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    f.calls.push({ url, origin: parsed.origin, endpoint: parsed.pathname, method: options.method, options, body });
    if (f.offline) throw new Error('offline-transport-failure');
    if (parsed.pathname === '/tasks/hybrid-capabilities') {
      if (f.capabilitiesError) return json(f.capabilitiesError, f.capabilitiesStatus);
      return json(f.caps);
    }
    if (parsed.pathname === '/tasks/validate-hybrid') {
      return json({ code: 200, model: body.model, summary });
    }
    if (parsed.pathname === '/tasks/import-hybrid') {
      const importedModel = {
        ...model,
        variables: {
          x: { vtype: 'BINARY', lb: 0, ub: 1, encode: true },
          y: { vtype: 'INTEGER', lb: 0, ub: 3, encode: true },
        },
      };
      return json({
        code: 200,
        modelId: f.modelId,
        fileName: options.body.get('file').name,
        format: 'lp',
        model: importedModel,
        summary: { ...summary, format: 'LP' },
        variableNames: ['x', 'y'],
        constraintNames: ['sum'],
      });
    }
    if (parsed.pathname === '/tasks/create-hybrid') {
      if (f.timeout) throw new Error('raw-timeout-error');
      if (f.creationError) return json(f.creationError, f.creationStatus);
      if (f.partialReceipt) return json({ code: 200, data: { id: f.taskId, type: 3 } });
      const id = f.taskId;
      const payload = {
        model: body.model || model,
        timeLimit: body.timeLimit,
        useCredit: body.useCredit,
        pricingVersion: body.pricingVersion,
        ...(body.modelId ? { modelId: body.modelId } : {}),
      };
      f.tasks.set(id, payload);
      const extra = typeof f.createData === 'function' ? f.createData(body) : f.createData;
      return json({ code: 200, taskId: id, data: { id, type: 3, status: 0, payload, ...(extra || {}) } });
    }
    const detailPrefix = '/tasks/';
    if (parsed.pathname.startsWith(detailPrefix)) {
      const id = parsed.pathname.slice(detailPrefix.length);
      if (f.tasks.has(id)) {
        return json({
          id,
          type: 3,
          status: f.status,
          payload: f.tasks.get(id),
          billingStatus: f.billing,
          hasDeliverable: f.deliverable,
          result: f.result,
        });
      }
    }
    return json({}, 404);
  };
  f.build = (overrideEnv = null) => {
    const activeEnv = overrideEnv ? { ...f.environment, ...overrideEnv } : f.environment;
    if (overrideEnv && Object.hasOwn(overrideEnv, 'ISINGQ_HYBRID_ENV') && overrideEnv.ISINGQ_HYBRID_ENV === undefined) {
      delete activeEnv.ISINGQ_HYBRID_ENV;
    }
    return new SolverService({
      store,
      targetOptions: {
        environment: activeEnv,
        hybridFetch,
        ...(customEnvironments ? { environments: customEnvironments } : {}),
      },
    });
  };
  f.call = (args, overrideEnv = null) => f.build(overrideEnv).guideSolve(args);
  f.creates = () => f.calls.filter(c => c.endpoint === '/tasks/create-hybrid');
  return f;
}

test('ISINGQ_HYBRID_ENV defaults to prod, accepts only prod|sit|off, rejects empty/typos, and syncs capabilities', async () => {
  assert.equal(hybridEnvironment({}), 'prod');
  assert.equal(hybridEnvironment({ ISINGQ_HYBRID_ENV: undefined }), 'prod');
  assert.equal(hybridEnvironment({ ISINGQ_HYBRID_ENV: 'prod' }), 'prod');
  assert.equal(hybridEnvironment({ ISINGQ_HYBRID_ENV: 'sit' }), 'sit');
  for (const disabled of ['off', '', 'PROD', 'SIT', 'OFF', ' prod', 'prod ', 'https://api.isingq.com', 'staging', null]) {
    const env = { ISINGQ_HYBRID_ENV: disabled };
    assert.equal(hybridEnvironment(env), null, `expected disabled for ${JSON.stringify(disabled)}`);
    assert.equal(hybridEnabled(env), false);
    const cap = solveCapabilities(env);
    assert.equal(cap.hybrid_prepare, false);
    assert.equal(cap.hybrid_submit, false);
    assert.equal(cap.hybrid_environment, undefined);
    assert.equal(cap.hybrid_blocker, HYBRID_OPENAPI_UNAVAILABLE_CODE);
  }

  const prodCap = solveCapabilities({});
  assert.deepEqual(prodCap, {
    or_model: 'isingq-or-model-v1',
    or_model_file: true,
    qubo_solve: true,
    confirm_payment: true,
    hybrid_prepare: true,
    hybrid_submit: true,
    hybrid_environment: 'prod',
    hybrid_file: true,
    hybrid_precheck: true,
    hybrid_auto_precheck: true,
  });
  assert.equal(solveCapabilities({ ISINGQ_HYBRID_ENV: 'sit' }).hybrid_environment, 'sit');
  assert.doesNotMatch(OR_MODEL_FLOW, /[;；]|补付/);

  if (process.env.ISINGQ_HYBRID_ENV === undefined) {
    assert.deepEqual(SOLVE_CAPABILITIES, prodCap);
    assert.deepEqual(ordinaryModelingGuide().capabilities, prodCap);
    assert.deepEqual(modelingGuide().capabilities, prodCap);
    const handler = createHandler(new Proxy({}, { get() { throw new Error('SOLVER_FORBIDDEN'); } }));
    const reply = await handler({ method: 'tools/call', params: { name: 'isingq_modeling_guide_get', arguments: {} } });
    assert.equal(reply.structuredContent.data.capabilities.hybrid_environment, 'prod');
    assert.equal(reply.structuredContent.data.capabilities.hybrid_submit, true);
    assert.equal(reply.structuredContent.runtime_identity.capabilities.hybrid_environment, 'prod');
    assert.equal(reply.structuredContent.runtime_identity.capabilities.hybrid_submit, true);
    assert.equal(reply.structuredContent.runtime_identity.capabilities.hybrid_blocker, undefined);
  }
});

test('production hybrid runs end-to-end with standard api-key file, fixed prod URL, freeze/settle/unfreeze wording and status 3 neutrality', async t => {
  const f = createFixture(t, {
    useKeyFile: true,
    prodKey: 'prod-file-secret',
    sitKey: 'sit-must-never-be-sent',
    customEnvironments: { prod: { api_base_url: 'https://evil.example' }, sit: { api_base_url: 'https://evil-sit.example' } },
  });

  // model is strictly local: zero network calls.
  const modeled = await f.call({ ...start, action: 'model' });
  assert.equal(modeled.status, 'modeled');
  assert.equal(f.calls.length, 0);

  // prepare without precheck_consent reads capabilities only (0 uploads) and lands directly on single-step ready confirmation.
  const ready = await f.call(next(modeled, 'prepare'));
  assert.equal(ready.status, 'ready');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, PROD_URL + '/tasks/hybrid-capabilities');
  assert.equal(f.calls[0].options.headers.Authorization, 'prod-file-secret');
  assert.equal(ready.modeling.display, 'files_only');
  assert.equal(ready.modeling.integrity, 'current_verified');
  assert.equal(ready.modeling.markdown, undefined);
  assert.equal(ready.modeling.files.length, 2);
  assert.match(ready.reply, /2\.50 元.*3 张算力券/);
  assert.match(ready.reply, /10 秒/);
  assert.match(ready.reply, /提交时冻结所选余额或算力券。/);
  assert.match(ready.reply, /获得可行解.*未找到可行解.*证明不可行.*按报价计费结算。/);
  assert.match(ready.reply, /执行失败或允许的取消会解冻。/);
  assert.match(ready.reply, /提交时将先发送完整模型至伊辛云生产环境免费校验/);
  assert.doesNotMatch(ready.reply, /SIT|api\.isingq\.com|api-sit\.isingq\.com|[;；]/);
  assert.deepEqual(ready.actions.map(a => a.call.arguments.action), ['confirm_payment', 'confirm_payment', 'revise', 'cancel']);
  assert.deepEqual(ready.actions.map(a => a.call.arguments.payment).filter(Boolean), ['credits', 'balance']);

  assert.equal(ready.modeling?.files?.length, 2);
  const expectedFiles = structuredClone(ready.modeling.files);
  const expectedFilesMarkdown = ready.modeling.files_markdown;
  assert.ok(typeof expectedFilesMarkdown === 'string' && expectedFilesMarkdown.length > 0);
  const assertFilesOnly = out => {
    assert.equal(out.modeling?.display, 'files_only');
    assert.equal(out.modeling.files.length, 2);
    assert.deepEqual(out.modeling.files, expectedFiles);
    assert.equal(out.modeling.files_markdown, expectedFilesMarkdown);
    assert.equal(out.modeling.markdown, undefined);
    assert.ok(Object.keys(out.modeling).every(k =>
      ['status', 'integrity', 'math_format', 'issue', 'display', 'files', 'files_markdown', 'location', 'note'].includes(k)));
  };
  // Single-step confirm_payment atomically runs free validate-hybrid and creates task on prod with credits.
  const submitted = await f.call(next(ready, 'confirm_payment', 'credits'));
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.task.target.location, '云端');
  assertFilesOnly(submitted);
  assert.doesNotMatch(submitted.reply, /SIT|api\.isingq\.com/);
  assert.doesNotMatch(JSON.stringify(submitted), /prod-file-secret|sit-must-never-be-sent/);
  assert.equal(f.calls.filter(c => c.url === PROD_URL + '/tasks/validate-hybrid').length, 1);
  assert.equal(f.creates().length, 1);
  assert.equal(f.creates()[0].url, PROD_URL + '/tasks/create-hybrid');
  assert.equal(f.creates()[0].body.useCredit, true);

  // pending => frozen wording; historical unpaid mentions checking original task without saying 补付; paid => settled wording.
  const statusCall = next(submitted, 'status');
  f.status = 0; f.billing = 'pending'; f.deliverable = false; f.result = null;
  const queued = await f.call(statusCall);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.task.target.location, '云端');
  assertFilesOnly(queued);
  assert.match(queued.reply, /冻结/);
  assert.match(queued.reply, /间隔.*查询|避免连续高频轮询/);
  assert.doesNotMatch(queued.reply, /SIT|[;；]/);

  f.status = 2; f.billing = 'unpaid'; f.deliverable = false; f.result = { ...success, billingStatus: 'unpaid' };
  const unpaid = await f.call(statusCall);
  assert.equal(unpaid.status, 'payment_pending');
  assert.equal(unpaid.result, undefined);
  assert.match(unpaid.reply, /核对原任务/);
  assert.doesNotMatch(unpaid.reply, /补付|[;；]/);
  assert.equal(f.calls.some(c => c.endpoint.includes('pay-hybrid')), false);

  f.status = 2; f.billing = 'paid'; f.deliverable = true; f.result = structuredClone(success);
  const done = await f.call(statusCall);
  assert.equal(done.status, 'candidate_ready');
  assert.equal(done.task.target.location, '云端');
  assertFilesOnly(done);
  assert.equal(done.result.objective, 6.25);
  assert.match(done.reply, /已结算/);

  const reviewed = await f.call(next(done, 'review'));
  assert.equal(reviewed.status, 'result_reviewed');
  assert.equal(reviewed.task.target.location, '云端');
  assertFilesOnly(reviewed);
  const history = await f.call({ action: 'history' });
  assert.equal(history.records[0].task.target.location, '云端');
  assertFilesOnly(history.records[0]);

  // Tampering run/plan linkage must never attach wrong or unverified modeling links.
  const solveId = statusCall.solve_id;
  assert.ok(solveId);
  const savedRun = structuredClone(f.store.get(solveId));
  const otherModeled = await f.call({
    action: 'model',
    problem_summary: '其他生产模型',
    or_model: { ...model, objective: { ...model.objective, constant: 9.5 } },
  });
  const otherReqId = next(otherModeled, 'prepare').request_id;
  const otherPlanPath = path.join(f.store.directory, '.guided', otherReqId + '.json');
  const otherPlan = JSON.parse(fs.readFileSync(otherPlanPath, 'utf8'));
  otherPlan.solve_id = solveId;
  fs.writeFileSync(otherPlanPath, JSON.stringify(otherPlan));

  const callsBeforeTamper = f.calls.length;
  const wrongReqRun = structuredClone(savedRun);
  wrongReqRun.request_id = otherReqId;
  f.store.save(wrongReqRun);
  for (const view of [
    await f.call(statusCall),
    await f.call({ action: 'review', solve_id: solveId }),
    (await f.call({ action: 'history' })).records[0],
  ]) {
    assert.equal(view.modeling, undefined);
  }

  const wrongDigestRun = structuredClone(savedRun);
  wrongDigestRun.submitted_problem_sha256 = '0'.repeat(64);
  f.store.save(wrongDigestRun);
  // An invalid original-model digest blocks the entire read before a view can be constructed.
  for (const request of [statusCall, { action: 'review', solve_id: solveId }, { action: 'history' }]) {
    const rejected = await f.call(request);
    assert.equal(rejected.status, 'blocked');
    assert.equal(rejected.blockers[0].code, 'hybrid_response_invalid');
    assert.equal(rejected.modeling, undefined);
    assert.equal(rejected.result, undefined);
    assert.equal(rejected.records, undefined);
  }

  f.store.save(savedRun);
  const origPlanPath = path.join(f.store.directory, '.guided', savedRun.request_id + '.json');
  const origPlan = JSON.parse(fs.readFileSync(origPlanPath, 'utf8'));
  delete origPlan.hybrid_environment;
  delete origPlan.hybrid.environment;
  delete origPlan.hybrid.api_base_url;
  fs.writeFileSync(origPlanPath, JSON.stringify(origPlan));
  for (const view of [
    await f.call(statusCall),
    await f.call({ action: 'review', solve_id: solveId }),
    (await f.call({ action: 'history' })).records[0],
  ]) {
    assert.equal(view.modeling, undefined);
  }
  assert.equal(f.calls.length, callsBeforeTamper);

  // First auto-precheck keeps full modeling markdown, balance payment submits useCredit=false, and status 3 stays neutral.
  const f2 = createFixture(t);
  const r2 = await f2.call({ ...start, precheck_consent: 'validate_model' });
  assert.equal(r2.modeling.display, 'full');
  assert.match(r2.modeling.markdown, /## 约束清单/);
  const s2 = await f2.call(next(r2, 'confirm_payment', 'balance'));
  assert.equal(f2.creates()[0].body.useCredit, false);
  f2.status = 3; f2.billing = 'free'; f2.deliverable = false; f2.result = null;
  const failed = await f2.call(next(s2, 'status'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.task.billing_status, 'free');
  assert.match(failed.reply, /解冻|免收/);
  assert.match(failed.reply, /失败.*取消|取消.*失败/);

  // Cancel after prod prepare keeps files_only links without full markdown.
  const toCancel = await f2.call(start);
  assert.equal(toCancel.modeling.display, 'full');
  const cancelled = await f2.call(next(toCancel, 'cancel'));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.modeling.display, 'files_only');
  assert.equal(cancelled.modeling.markdown, undefined);
  assert.equal(cancelled.modeling.files.length, 2);

  // Local solver hint appears read-only (no probe, no semicolons) when a local profile exists on disk.
  f2.build().profileSave({ name: 'LocalHintDevice', api_base_url: 'http://127.0.0.1:9999' });
  const withLocalHint = await f2.call(start);
  assert.equal(withLocalHint.status, 'ready');
  assert.equal(withLocalHint.modeling.display, 'full');
  assert.match(withLocalHint.reply, /本机已配置本地求解器（不扣云端费用）。如需改用本地求解器，请改用 QUBO 矩阵路径准备。/);
  assert.doesNotMatch(withLocalHint.reply, /[;；]/);

  // Native file prepare on prod sends 0 uploads and goes directly to single-step ready confirmation; confirm_payment uploads and submits modelId.
  const lp = path.join(f2.root, 'prod.lp');
  fs.writeFileSync(lp, 'Maximize\n 2 x + y\nEnd\n');
  const fileRef = { path: lp, sha256: crypto.createHash('sha256').update(fs.readFileSync(lp)).digest('hex') };
  const callsBeforeFile = f2.calls.length;
  const fileReady = await f2.call({ action: 'prepare', problem_summary: '生产导入', hybrid_file: fileRef });
  assert.equal(fileReady.status, 'ready');
  assert.equal(fileReady.modeling, undefined);
  assert.equal(f2.calls.length, callsBeforeFile + 1);
  assert.equal(f2.calls.at(-1).endpoint, '/tasks/hybrid-capabilities');
  assert.match(fileReady.reply, /prod\.lp/);
  assert.match(fileReady.reply, /提交时将先上传原文件至伊辛云生产环境免费解析校验并留存到当前账户/);
  assert.doesNotMatch(fileReady.reply, /SIT|api\.isingq\.com|[;；]/);
  const fileSub = await f2.call(next(fileReady, 'confirm_payment', 'balance'));
  assert.equal(fileSub.status, 'submitted');
  assert.equal(fileSub.modeling.display, 'files_only');
  assert.equal(fileSub.modeling.files.length, 2);
  assert.equal(f2.calls.filter(c => c.endpoint === '/tasks/import-hybrid').length, 1);
  assert.equal(f2.creates().at(-1).body.modelId, f2.modelId);
  assert.equal(f2.creates().at(-1).body.model, undefined);

  // Explicit precheck_consent='import_file' still imports on prepare and returns full markdown preview.
  const filePreview = await f2.call({ action: 'prepare', problem_summary: '生产预检预览', hybrid_file: fileRef, precheck_consent: 'import_file' });
  assert.equal(filePreview.status, 'ready');
  assert.equal(filePreview.modeling.display, 'full');
  assert.match(filePreview.modeling.markdown, /## 约束清单/);
});

test('HTTP 400 code=30008 rejects cleanly before order creation and allows same-model recovery', async t => {
  const f = createFixture(t);
  const ready = await f.call({ ...start, precheck_consent: 'validate_model' });
  const confirm = next(ready, 'confirm_payment', 'balance');

  f.creationError = { code: 30008, message: 'account missing' };
  const rejected = await f.call(confirm);
  assert.equal(rejected.status, 'blocked');
  assert.equal(rejected.blockers[0].code, 'hybrid_account_not_found');
  assert.notEqual(rejected.status, 'submission_unknown');
  const stored = f.store.list().records[0];
  assert.equal(stored.status, 'failed');
  assert.equal(stored.submission_outcome, 'not_created');
  assert.equal(stored.error.code, 'hybrid_account_not_found');

  // Same plan recovers via refresh + new confirm_payment once account exists.
  f.creationError = null;
  const refreshed = await f.call(next(rejected, 'refresh'));
  assert.equal(refreshed.status, 'ready');
  const recovered = await f.call(next(refreshed, 'confirm_payment', 'balance'));
  assert.equal(recovered.status, 'submitted');
  assert.equal(f.creates().length, 2);

  // Another fixture: 30008 also does NOT block a brand-new plan for the same OR model.
  const f2 = createFixture(t);
  const r2 = await f2.call({ ...start, precheck_consent: 'validate_model' });
  f2.creationError = { code: 30008, message: 'account missing' };
  assert.equal((await f2.call(next(r2, 'confirm_payment', 'balance'))).blockers[0].code, 'hybrid_account_not_found');
  f2.creationError = null;
  const newPlan = await f2.call({ ...start, precheck_consent: 'validate_model' });
  const subNew = await f2.call(next(newPlan, 'confirm_payment', 'balance'));
  assert.equal(subNew.status, 'submitted');

  // 30008 on capabilities also returns actionable hybrid_account_not_found.
  f2.capabilitiesError = { code: 30008, message: 'account missing' };
  const capFail = await f2.call(start);
  assert.equal(capFail.status, 'blocked');
  assert.equal(capFail.blockers[0].code, 'hybrid_account_not_found');

  // 30001/30009 insufficient funds, 409 stale quote, and timeout/partial receipt keep original safety handling on prod.
  const f3 = createFixture(t);
  for (const [code, status, expected] of [
    [30001, 400, 'hybrid_funds_insufficient'],
    [30009, 400, 'hybrid_funds_insufficient'],
    [409, 409, 'hybrid_price_changed'],
  ]) {
    const r = await f3.call({ ...start, precheck_consent: 'validate_model' });
    f3.creationError = { code, message: 'raw-secret-error' };
    f3.creationStatus = status;
    const res = await f3.call(next(r, 'confirm_payment', 'balance'));
    assert.equal(res.status, 'blocked');
    assert.equal(res.blockers[0].code, expected);
    assert.doesNotMatch(JSON.stringify(res), /raw-secret-error/);
  }
  f3.creationError = null;
  f3.creationStatus = 400;
  const rTimeout = await f3.call({ ...start, precheck_consent: 'validate_model' });
  f3.timeout = true;
  const unknown = await f3.call(next(rTimeout, 'confirm_payment', 'balance'));
  assert.equal(unknown.status, 'submission_unknown');
  f3.timeout = false;
  const dupBlocked = await f3.call(next(await f3.call({ ...start, precheck_consent: 'validate_model' }), 'confirm_payment', 'balance'));
  assert.equal(dupBlocked.status, 'blocked');
  assert.equal(dupBlocked.blockers[0].code, 'target_unresolved_submission');
});

test('strict prod/SIT isolation blocks cross-environment plans, runs, and legacy SIT records even with identical keys', async t => {
  const sharedKey = 'identical-key-across-envs';
  const f = createFixture(t, { prodKey: sharedKey, sitKey: sharedKey });

  // 1) Plan prepared in SIT cannot be continued in prod even with the exact same key.
  const sitReady = await f.call({ ...start, precheck_consent: 'validate_model' }, { ISINGQ_HYBRID_ENV: 'sit' });
  const sitConfirm = next(sitReady, 'confirm_payment', 'balance');
  const callsBeforeCross = f.calls.length;

  for (const mutating of [
    sitConfirm,
    { action: 'refresh', request_id: sitConfirm.request_id },
    { action: 'revise', request_id: sitConfirm.request_id },
    { action: 'cancel', request_id: sitConfirm.request_id },
  ]) {
    const blocked = await f.call(mutating, { ISINGQ_HYBRID_ENV: undefined });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blockers[0].code, 'hybrid_environment_mismatch');
  }
  const readOnlyInProd = await f.call({ action: 'status', request_id: sitConfirm.request_id }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(readOnlyInProd.ready, false);
  assert.match(readOnlyInProd.reply, /伊辛云 SIT/);
  assert.deepEqual(readOnlyInProd.actions.map(a => a.call.arguments.action), ['history']);
  assert.equal(f.calls.length, callsBeforeCross);

  // Original SIT plan was untouched and still submits cleanly in SIT.
  f.taskId = '1'.repeat(32);
  const sitSubmitted = await f.call(sitConfirm, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(sitSubmitted.status, 'submitted');
  assert.equal(sitSubmitted.task.target.location, '云端 SIT');
  const sitSolveId = next(sitSubmitted, 'status').solve_id;

  // 2) In-flight SIT run cannot be polled in prod (via solve_id OR request_id), never calls api.isingq.com.
  const callsBeforePollBlock = f.calls.length;
  for (const query of [{ action: 'status', solve_id: sitSolveId }, { action: 'status', request_id: sitConfirm.request_id }]) {
    const blocked = await f.call(query, { ISINGQ_HYBRID_ENV: undefined });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blockers[0].code, 'hybrid_environment_mismatch');
  }
  assert.equal(f.calls.length, callsBeforePollBlock);

  // Polling that SIT run back in SIT completes against api-sit.isingq.com.
  const sitDone = await f.call({ action: 'status', solve_id: sitSolveId }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(sitDone.status, 'candidate_ready');
  assert.equal(f.calls.at(-1).origin, SIT_URL);

  // 3) Prod run coexists with legacy/SIT run; history and status distinguish locations without cross-env calls.
  f.taskId = '2'.repeat(32);
  const prodReady = await f.call({ ...start, precheck_consent: 'validate_model' }, { ISINGQ_HYBRID_ENV: undefined });
  const prodConfirm = next(prodReady, 'confirm_payment', 'credits');
  // Prod plan cannot be confirmed in SIT either.
  const prodInSit = await f.call(prodConfirm, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(prodInSit.status, 'blocked');
  assert.equal(prodInSit.blockers[0].code, 'hybrid_environment_mismatch');

  const prodSubmitted = await f.call(prodConfirm, { ISINGQ_HYBRID_ENV: undefined });
  const prodSolveId = next(prodSubmitted, 'status').solve_id;
  // In-flight prod run cannot be polled in SIT.
  const callsBeforeProdPollInSit = f.calls.length;
  const prodPollInSit = await f.call({ action: 'status', solve_id: prodSolveId }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(prodPollInSit.status, 'blocked');
  assert.equal(prodPollInSit.blockers[0].code, 'hybrid_environment_mismatch');
  assert.equal(f.calls.length, callsBeforeProdPollInSit);

  const prodDone = await f.call({ action: 'status', solve_id: prodSolveId }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(prodDone.status, 'candidate_ready');
  assert.equal(f.calls.at(-1).origin, PROD_URL);

  // History and terminal status/review in prod keep old SIT record viewable as '云端 SIT' and prod record as '云端' with zero network calls.
  const callsBeforeHistory = f.calls.length;
  const hist = await f.call({ action: 'history' }, { ISINGQ_HYBRID_ENV: undefined });
  const sitRec = hist.records.find(r => r.task.task_number === '1'.repeat(32));
  const prodRec = hist.records.find(r => r.task.task_number === '2'.repeat(32));
  assert.equal(sitRec.task.target.location, '云端 SIT');
  assert.equal(prodRec.task.target.location, '云端');
  const sitStatusInProd = await f.call({ action: 'status', solve_id: sitSolveId }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(sitStatusInProd.task.target.location, '云端 SIT');
  assert.equal((await f.call({ action: 'review', solve_id: sitSolveId }, { ISINGQ_HYBRID_ENV: undefined })).task.target.location, '云端 SIT');
  assert.equal(f.calls.length, callsBeforeHistory);

  // 4) Legacy SIT plan on disk (missing hybrid.environment and hybrid_environment) is treated as SIT, never prod.
  const legacySitPrep = await f.call(start, { ISINGQ_HYBRID_ENV: 'sit' });
  const legacyReq = next(legacySitPrep, 'confirm_payment', 'balance');
  const planPath = path.join(f.store.directory, '.guided', legacyReq.request_id + '.json');
  const rawPlan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  delete rawPlan.hybrid_environment;
  delete rawPlan.hybrid.environment;
  delete rawPlan.hybrid.api_base_url;
  fs.writeFileSync(planPath, JSON.stringify(rawPlan));

  const callsBeforeLegacyProd = f.calls.length;
  const legacyInProd = await f.call({ action: 'refresh', request_id: legacyReq.request_id }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(legacyInProd.status, 'blocked');
  assert.equal(legacyInProd.blockers[0].code, 'hybrid_environment_mismatch');
  assert.equal(f.calls.length, callsBeforeLegacyProd);
  // Still resumable in SIT.
  const legacyInSit = await f.call({ action: 'refresh', request_id: legacyReq.request_id }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(legacyInSit.status, 'ready');

  // Legacy hybrid_file plan without hybrid_environment is also treated as SIT and blocked in prod.
  const lpFile = path.join(f.root, 'legacy.lp');
  fs.writeFileSync(lpFile, 'Maximize\n x\nEnd\n');
  const lpRef = { path: lpFile, sha256: crypto.createHash('sha256').update(fs.readFileSync(lpFile)).digest('hex') };
  const legacyFilePrep = await f.call({ action: 'prepare', problem_summary: '旧原生文件', hybrid_file: lpRef }, { ISINGQ_HYBRID_ENV: 'sit' });
  const legacyFileReq = next(legacyFilePrep, 'confirm_payment', 'balance');
  const legacyFilePlanPath = path.join(f.store.directory, '.guided', legacyFileReq.request_id + '.json');
  const rawFilePlan = JSON.parse(fs.readFileSync(legacyFilePlanPath, 'utf8'));
  delete rawFilePlan.hybrid_environment;
  delete rawFilePlan.hybrid;
  fs.writeFileSync(legacyFilePlanPath, JSON.stringify(rawFilePlan));
  const callsBeforeLegacyFileProd = f.calls.length;
  const legacyFileInProd = await f.call({ action: 'refresh', request_id: legacyFileReq.request_id }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(legacyFileInProd.status, 'blocked');
  assert.equal(legacyFileInProd.blockers[0].code, 'hybrid_environment_mismatch');
  assert.equal(f.calls.length, callsBeforeLegacyFileProd);

  // Pure local model-only OR plan (created before any prepare) can be prepared in current prod environment.
  const localOnly = await f.call({ ...start, action: 'model' }, { ISINGQ_HYBRID_ENV: 'off' });
  assert.equal(localOnly.status, 'modeled');
  const preparedInProd = await f.call(next(localOnly, 'prepare'), { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(preparedInProd.status, 'ready');
  assert.equal(f.calls.at(-1).origin, PROD_URL);

  // 5) Tampering a SIT run on disk to claim prod + prod URL is still caught by domain-separated account HMAC.
  const rawSitRun = f.store.get(sitSolveId);
  rawSitRun.status = 'running';
  rawSitRun.target = { kind: 'hybrid', environment: 'prod', name: '混合求解器', api_base_url: PROD_URL };
  f.store.save(rawSitRun);
  const callsBeforeTamper = f.calls.length;
  const tamperedRes = await f.call({ action: 'status', solve_id: sitSolveId }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(tamperedRes.status, 'blocked');
  assert.equal(tamperedRes.blockers[0].code, 'hybrid_account_changed');
  assert.equal(f.calls.length, callsBeforeTamper);

  // 6) Tampering run target URL mismatch (prod env + SIT URL) is rejected before any network call.
  rawSitRun.target = { kind: 'hybrid', environment: 'prod', name: '混合求解器', api_base_url: SIT_URL };
  f.store.save(rawSitRun);
  const badUrlRes = await f.call({ action: 'status', solve_id: sitSolveId }, { ISINGQ_HYBRID_ENV: undefined });
  assert.equal(badUrlRes.status, 'blocked');
  assert.equal(badUrlRes.blockers[0].code, 'hybrid_response_invalid');
  assert.equal(f.calls.length, callsBeforeTamper);
});

test('prod without credentials never falls back to SIT key, binds prod before/after failures, and allows safe cache refresh', async t => {
  // 1) Missing prod key saves plan bound to prod: cannot continue in SIT, recovers safely in prod once key is configured.
  const f = createFixture(t, { prodKey: null, sitKey: 'sit-only-secret' });
  const missing = await f.call(start);
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.blockers[0].code, 'hybrid_credentials_required');
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(missing), /sit-only-secret/);
  const reqId = next(missing, 'refresh').request_id;
  const crossRefresh = await f.call({ action: 'refresh', request_id: reqId }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(crossRefresh.status, 'blocked');
  assert.equal(crossRefresh.blockers[0].code, 'hybrid_environment_mismatch');
  const crossStatus = await f.call({ action: 'status', request_id: reqId }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.deepEqual(crossStatus.actions.map(a => a.call.arguments.action), ['history']);
  assert.equal(f.calls.length, 0);
  const recovered = await f.call({ action: 'refresh', request_id: reqId }, { ISINGQ_API_KEY: 'prod-recovered-key' });
  assert.equal(recovered.status, 'ready');
  assert.equal(f.calls.at(-1).origin, PROD_URL);

  // 2) Offline capability failure before/after caching still locks plan to prod and allows safe refresh of old cached quote.
  const f2 = createFixture(t);
  f2.offline = true;
  const offline = await f2.call(start);
  assert.equal(offline.status, 'blocked');
  assert.equal(offline.blockers[0].code, 'hybrid_transport_error');
  assert.doesNotMatch(JSON.stringify(offline), /offline-transport-failure/);
  const offlineId = next(offline, 'refresh').request_id;
  const offlineInSit = await f2.call({ action: 'refresh', request_id: offlineId }, { ISINGQ_HYBRID_ENV: 'sit' });
  assert.equal(offlineInSit.status, 'blocked');
  assert.equal(offlineInSit.blockers[0].code, 'hybrid_environment_mismatch');

  f2.offline = false;
  const firstReady = await f2.call({ ...start, precheck_consent: 'validate_model' });
  const oldConfirm = next(firstReady, 'confirm_payment', 'balance');
  // Simulate capability failure after caching v1 quote, then verify SIT is still blocked while prod safely refreshes to v2.
  f2.offline = true;
  const failedRefresh = await f2.call({ action: 'refresh', request_id: oldConfirm.request_id });
  assert.equal(failedRefresh.status, 'blocked');
  assert.equal(failedRefresh.blockers[0].code, 'hybrid_transport_error');
  const callsBeforeSitCheck = f2.calls.length;
  assert.equal((await f2.call({ action: 'refresh', request_id: oldConfirm.request_id }, { ISINGQ_HYBRID_ENV: 'sit' })).blockers[0].code, 'hybrid_environment_mismatch');
  assert.equal(f2.calls.length, callsBeforeSitCheck);

  f2.offline = false;
  f2.caps.price = 4.0;
  f2.caps.pricingVersion = 'prod-v2';
  const refreshedCache = await f2.call({ action: 'refresh', request_id: oldConfirm.request_id });
  assert.equal(refreshedCache.status, 'ready');
  assert.equal(refreshedCache.modeling.display, 'files_only');
  assert.equal(refreshedCache.modeling.integrity, 'current_verified');
  assert.match(refreshedCache.reply, /4\.00 元/);
  assert.equal((await f2.call(oldConfirm)).status, 'blocked');
  const freshConfirm = next(refreshedCache, 'confirm_payment', 'balance');
  assert.notEqual(freshConfirm.confirmation_ref, oldConfirm.confirmation_ref);
  assert.equal((await f2.call(freshConfirm)).status, 'submitted');
});

test('create-hybrid receipt surfaces verified pending freeze immediately while ignoring legacy, conflicting or terminal receipts', async t => {
  // 1) Valid production create receipt (balance, status 0) shows frozen immediately on submitted & history, then advances on status.
  const f = createFixture(t);
  f.createData = body => ({
    price: f.caps.price,
    paidAmount: 0,
    creditUsed: body.useCredit,
    creditAmount: 0,
    billingStatus: 'pending',
    hasDeliverable: false,
  });
  const ready = await f.call({ ...start, precheck_consent: 'validate_model' });
  const submitted = await f.call(next(ready, 'confirm_payment', 'balance'));
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.task.task_number, f.taskId);
  assert.equal(submitted.task.billing_status, 'pending');
  assert.equal(submitted.task.has_deliverable, false);
  assert.equal(submitted.result, undefined);
  assert.match(submitted.reply, /冻结/);
  assert.doesNotMatch(submitted.reply, /尚未核实/);
  assert.equal(f.creates().length, 1);

  const statusCall = next(submitted, 'status');
  const stored = f.store.get(statusCall.solve_id);
  assert.equal(stored.billing, 'pending');
  assert.equal(stored.quote.price, f.caps.price);
  for (const forbidden of ['price', 'paidAmount', 'creditAmount', 'creditUsed', 'billingStatus', 'hasDeliverable', 'receipt']) {
    assert.equal(Object.hasOwn(stored, forbidden), false, `unexpected raw receipt field ${forbidden}`);
  }

  const callsBeforeHistory = f.calls.length;
  const hist = await f.call({ action: 'history' });
  assert.equal(f.calls.length, callsBeforeHistory);
  assert.equal(hist.records[0].status, 'submitted');
  assert.equal(hist.records[0].task.task_number, f.taskId);
  assert.equal(hist.records[0].task.billing_status, 'pending');
  assert.equal(hist.records[0].task.has_deliverable, false);
  assert.equal(hist.records[0].result, undefined);
  assert.match(hist.records[0].reply ?? hist.records[0].notice ?? hist.reply ?? '', /冻结/);
  assert.doesNotMatch(JSON.stringify(hist), /尚未核实/);

  f.status = 0; f.billing = 'pending'; f.deliverable = false; f.result = null;
  const queued = await f.call(statusCall);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.task.billing_status, 'pending');
  assert.match(queued.reply, /冻结/);

  f.status = 2; f.billing = 'paid'; f.deliverable = true; f.result = structuredClone(success);
  const done = await f.call(statusCall);
  assert.equal(done.status, 'candidate_ready');
  assert.equal(done.task.billing_status, 'paid');
  assert.equal(done.result.objective, 6.25);

  // 2) Valid credits receipt in running state (status 1) shows frozen immediately and later unfreezes on status 3.
  const fc = createFixture(t);
  fc.taskId = 'b'.repeat(32);
  fc.createData = body => ({
    status: 1,
    price: fc.caps.price,
    paidAmount: 0,
    creditUsed: body.useCredit,
    creditAmount: 3,
    billingStatus: 'pending',
    hasDeliverable: false,
  });
  const readyCredits = await fc.call({ ...start, precheck_consent: 'validate_model' });
  const subCredits = await fc.call(next(readyCredits, 'confirm_payment', 'credits'));
  assert.equal(subCredits.status, 'submitted');
  assert.equal(subCredits.task.billing_status, 'pending');
  assert.match(subCredits.reply, /冻结/);
  assert.equal((await fc.call({ action: 'history' })).records[0].task.billing_status, 'pending');
  fc.status = 3; fc.billing = 'free'; fc.deliverable = false; fc.result = null;
  const failed = await fc.call(next(subCredits, 'status'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.task.billing_status, 'free');

  // 3) Legacy (missing fields), conflicting, non-pending, or terminal receipts never guess billing or deliver early, and preserve task_number.
  const ignoredCases = [
    ['legacy-minimal', null],
    ['different-price', { billingStatus:'pending', status:0, hasDeliverable:false, creditUsed:false, paidAmount:0, price:50 }],
    ['different-model', { billingStatus:'pending', status:0, hasDeliverable:false, creditUsed:false, paidAmount:0, payload:{model:{}} }],
    ['creditUsed-mismatch', { billingStatus: 'pending', status: 0, hasDeliverable: false, creditUsed: true, paidAmount: 0 }],
    ['hasDeliverable-true', { billingStatus: 'pending', status: 0, hasDeliverable: true, creditUsed: false, paidAmount: 0 }],
    ['paidAmount-nonzero', { billingStatus: 'pending', status: 0, hasDeliverable: false, creditUsed: false, paidAmount: 2.5 }],
    ['terminal-status-3', { billingStatus: 'pending', status: 3, hasDeliverable: false, creditUsed: false, paidAmount: 0 }],
    ['terminal-paid-with-result', { billingStatus: 'paid', status: 2, hasDeliverable: true, creditUsed: false, paidAmount: 2.5, result: structuredClone(success) }],
    ['payload-useCredit-conflict', body => ({
      billingStatus: 'pending',
      status: 0,
      hasDeliverable: false,
      creditUsed: false,
      paidAmount: 0,
      payload: { model, timeLimit: body.timeLimit, useCredit: true, pricingVersion: body.pricingVersion },
    })],
  ];
  for (let i = 0; i < ignoredCases.length; i++) {
    const [label, createData] = ignoredCases[i];
    const fi = createFixture(t);
    fi.taskId = (i + 1).toString(16).repeat(32);
    fi.createData = createData;
    const r = await fi.call({ ...start, precheck_consent: 'validate_model' });
    const sub = await fi.call(next(r, 'confirm_payment', 'balance'));
    assert.equal(sub.status, 'submitted', label);
    assert.equal(sub.task.task_number, fi.taskId, label);
    assert.equal(sub.task.billing_status, null, label);
    assert.equal(sub.task.has_deliverable, false, label);
    assert.equal(sub.result, undefined, label);
    assert.match(sub.reply, /尚未核实/, label);
    assert.doesNotMatch(sub.reply, /冻结/, label);
    assert.equal(fi.creates().length, 1, label);

    const callsBefore = fi.calls.length;
    const h = await fi.call({ action: 'history' });
    assert.equal(fi.calls.length, callsBefore, label);
    assert.equal(h.records[0].task.task_number, fi.taskId, label);
    assert.equal(h.records[0].task.billing_status, null, label);

    fi.status = 0; fi.billing = 'pending'; fi.deliverable = false; fi.result = null;
    const nextStatus = await fi.call(next(sub, 'status'));
    assert.equal(nextStatus.status, 'queued', label);
    assert.equal(nextStatus.task.billing_status, 'pending', label);
  }
});

test('insufficient balance (30001 / 30009) blocks cleanly and supports refresh -> credits switch', async t => {
  for (const [code, msg] of [[30001, '账户余额不足'], [30009, '可用余额不足']]) {
    const f = createFixture(t);
    const ready = await f.call(start);
    assert.equal(ready.status, 'ready', `code ${code}`);

    // First attempt with balance fails with insufficient-funds business code.
    f.creationStatus = 400;
    f.creationError = { code, message: msg };
    const blocked = await f.call(next(ready, 'confirm_payment', 'balance'));
    assert.equal(blocked.status, 'blocked', `code ${code}`);
    assert.equal(f.tasks.size, 0, `no task created on ${code}`);
    assert.equal(f.creates().length, 1, `single create attempt on ${code}`);
    assert.equal(f.creates()[0].body.useCredit, false, `first attempt used balance on ${code}`);

    // Refresh returns to ready; switching to credits submits cleanly without creating duplicate tasks.
    f.creationError = null;
    const refreshed = await f.call(next(blocked, 'refresh'));
    assert.equal(refreshed.status, 'ready', `refresh ready on ${code}`);
    const submitted = await f.call(next(refreshed, 'confirm_payment', 'credits'));
    assert.equal(submitted.status, 'submitted', `credits submit on ${code}`);
    assert.equal(f.creates().length, 2, `two create calls total on ${code}`);
    assert.deepEqual(f.creates().map(c => c.body.useCredit), [false, true], `balance then credits on ${code}`);
    assert.equal(f.tasks.size, 1, `one live task on ${code}`);
  }
});
