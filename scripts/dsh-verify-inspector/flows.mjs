// Invoked only in the verifier's throwaway profile. Exercise the installed
// plugin via the host registry, never the Core service directly.
import { basename, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const local = 'http://dsh-verification.test';
const catalog = 'https://api.isingq.com';
const localProbe = {
  config: { deviceName: 'Fixture', version: '1', maxScale: 32 },
  runtime: { bootTimestamp: 1 },
  status: { status: 'stable' },
};

function machine(id, name, price) {
  return {
    id, name, price, computeCreditCost: price ? 2 : 0, spinNumber: '32',
    executionCapabilities: { problemTypes: ['qubo'], minDimension: 1, maxDimension: 32,
      inputFormats: ['csv', 'npz'], maxCalculateCount: 1, supportsH: false, fixedPostProcess: null },
  };
}

function continuation(value, action, payment) {
  const found = value.actions.find(item => item.call.arguments.action === action
    && (!payment || item.call.arguments.payment === payment));
  assert.equal(found?.call.tool, 'isingq_solve', `missing ${action} at ${value.status}`);
  return found.call.arguments;
}

export async function verifyPreSubmit(invoke, record) {
  const { DSH_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, LOCALAPPDATA, VERIFY_PLUGIN_DIR } = process.env;
  assert.ok(DSH_HOME && XDG_CONFIG_HOME && XDG_DATA_HOME && LOCALAPPDATA && !process.env.ISINGQ_API_KEY);
  assert.equal(resolve(XDG_CONFIG_HOME), resolve(DSH_HOME, 'config'));
  assert.equal(resolve(XDG_DATA_HOME), resolve(DSH_HOME, 'data'));
  assert.equal(resolve(LOCALAPPDATA), resolve(DSH_HOME, 'appdata'));
  const core = createRequire(join(VERIFY_PLUGIN_DIR, 'package.json')).resolve('@ising-tech/isingq-core');
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = createRequire(core)('undici');
  const requests = [];
  class OfflineDispatcher extends MockAgent {
    dispatch(options, handler) {
      requests.push(options.method + ' ' + options.origin + options.path);
      return super.dispatch(options, handler);
    }
  }
  const previous = getGlobalDispatcher();
  const mock = new OfflineDispatcher();
  mock.disableNetConnect();
  const testSit = process.env.VERIFY_HYBRID_MOCK === '1';
  assert.equal(process.env.ISINGQ_SIT_API_KEY,testSit ? 'offline-dsh-fixture' : undefined);
  const hybridHost = testSit ? 'https://api-sit.isingq.com' : catalog;
  const allowed = new Set(['GET ' + catalog + '/public/computer-types']);
  mock.get(catalog).intercept({ method: 'GET', path: '/public/computer-types' }).reply(200, {
    schemaVersion: 1, uploadLimits: { maxCsvBytes: 1048576 },
    computerTypes: [machine(1, 'Free', 0), machine(2, 'Paid', 1)],
  }).persist();
  for (const [key, data] of Object.entries(localProbe)) {
    const path = '/api/device/' + key;
    allowed.add('POST ' + local + path);
    mock.get(local).intercept({ method: 'POST', path }).reply(200, { code: 10000, data }).persist();
  }
  setGlobalDispatcher(mock);
  const flow = async (label, args, status) => {
    assert.ok(['model','prepare','choose','revise','cancel','history','precheck'].includes(args.action));
    const result = await invoke('isingq_solve', args);
    const confirm = result.actions.some(item => ['confirm','confirm_payment'].includes(item.call.arguments.action));
    assert.equal(result.status, status, label + ' returned ' + result.status);
    assert.equal(confirm, status === 'ready', label + ' confirmation visibility');
    record[label] = { called: true, passed: true, status, confirm_available: confirm };
    return result;
  };
  const checkPaymentOptions = result => {
    const credits=continuation(result,'confirm_payment','credits');
    const balance=continuation(result,'confirm_payment','balance');
    assert.ok(credits.confirmation_ref && balance.confirmation_ref);
    assert.notEqual(credits.confirmation_ref,balance.confirmation_ref);
    assert.match(result.reply,/使用算力券求解/);
    assert.match(result.reply,/使用账户余额求解/);
    assert.equal(result.actions.some(item=>item.call.arguments.action==='funding'),false);
  };
  try {
    // This fixture is set only after real network access has been disabled.
    if (!testSit) process.env.ISINGQ_API_KEY = 'offline-dsh-prod-fixture';
    const problem_summary = 'DSH 离线验收';
    const or_model = {
      variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
      objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
      constraints: [{ name: 'total', sense: '=', rhs: 3, linear: { x: 1, y: 1 } }],
    };
    const or = await flow('or_model', { action: 'model', or_model, problem_summary }, 'modeled');
    assert.deepEqual(or.modeling.files.map(f => basename(f.path)).sort(), ['model.md', 'or-model.json']);
    const path = or.modeling.files.find(f => basename(f.path) === 'or-model.json').path;
    const bytes = readFileSync(path);
    assert.deepEqual(JSON.parse(bytes), or_model);
    const or_model_file = { path, sha256: createHash('sha256').update(bytes).digest('hex') };
    const summary = { numBits:3,numVars:2,numConstrs:1,modelType:'MIQP',sense:'MAXIMIZE',format:'JSON' };
    for (const [method, route, body] of [
      ['GET','hybrid-capabilities',{schema:{type:'object',properties:{variables:{},objective:{}}},supportedFormats:['json','lp'],
        maxFileBytes:1048576,maxUploadBytes:2097152,maxEncodedBits:2048,minTimeLimit:1,maxTimeLimit:300,defaultTimeLimit:5,
        price:1.25,creditCost:2,creditEnabled:true,pricingVersion:'fixture'}],
      ['POST','validate-hybrid',{model:or_model,summary}],
      ['POST','import-hybrid',{model:or_model,summary,format:'json',modelId:'a'.repeat(32),fileName:'or-model.json',variableNames:['x','y'],constraintNames:['total']}],
    ]) {
      const path = '/tasks/' + route;
      allowed.add(method + ' ' + hybridHost + path);
      mock.get(hybridHost).intercept({method,path}).reply(200,{code:200,...body}).persist();
    }
    assert.equal(requests.length,0,'local model export must remain offline');
    const inputs = [['hybrid_resume', continuation(or, 'prepare')],
      ['hybrid_file', { action: 'prepare', or_model_file, problem_summary }]];
    inputs.push(['hybrid_import',{action:'prepare',hybrid_file:or_model_file,time_limit:12,problem_summary}]);
    for (const [label, args] of inputs) {
      const before = requests.length;
      let ready;
      if (label==='hybrid_resume') {
        ready = await flow(label,args,'ready');
        assert.deepEqual(requests.slice(before),['GET ' + hybridHost + '/tasks/hybrid-capabilities']);
      } else {
        ready = await flow(label + '_ready',{...args,precheck_consent:args.hybrid_file?'import_file':'validate_model'},'ready');
        assert.deepEqual(requests.slice(before),['GET ' + hybridHost + '/tasks/hybrid-capabilities',
          'POST ' + hybridHost + '/tasks/' + (args.hybrid_file?'import-hybrid':'validate-hybrid')]);
      }
      checkPaymentOptions(ready);
      if (args.time_limit) assert.match(ready.reply,/12 秒/);
      await flow(label + '_cancel',continuation(ready,'cancel'),'cancelled');
    }
    const continuous = { variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, precision: 0.05, encode: true } },
      objective: { sense: 'MINIMIZE', linear: { w: 1 } } };
    await flow('continuous', { action: 'model', or_model: continuous, problem_summary }, 'modeled');
    const wrong = { ...continuous, variables: { w: { ...continuous.variables.w, encode: 'binary' } } };
    const rejected = await flow('invalid_or', { action: 'prepare', or_model: wrong, problem_summary }, 'blocked');
    assert.equal(rejected.blockers[0].code, 'or_model_invalid');
    assert.equal(rejected.modeling, undefined);
    const qubo = { num_bits: 2, linear: [{ index: 0, coefficient: -1 }] };
    const model = await flow('qubo_model', { action: 'model', qubo, problem_summary }, 'modeled');
    assert.deepEqual(model.modeling.files.map(f => basename(f.path)).sort(), ['matrix.csv','model.md','qubo.json']);
    assert.equal(requests.length, 5, 'only capabilities and explicit prechecks may use the transport');
    const choose = await flow('targets', continuation(model, 'prepare'), 'needs_target');
    const paid = choose.targets.find(t => t.name === 'Paid');
    const payment = await flow('paid_cloud', paid.call.arguments, 'ready');
    checkPaymentOptions(payment);
    await flow('cancel', continuation(payment, 'cancel'), 'cancelled');
    const prepare = { action: 'prepare', problem_summary, qubo };
    const balance = await flow('paid_direct', { ...prepare, preferred_target: 'Paid' }, 'ready');
    checkPaymentOptions(balance);
    await flow('revise',continuation(balance,'revise'),'needs_revision');
    await flow('free_cloud', { ...prepare, preferred_target: 'Free' }, 'ready');
    await invoke('isingq_solver_profiles_save', { profile: { name: 'Fixture', api_base_url: local } });
    const device = await flow('local_device', { ...prepare, preferred_target: 'Fixture' }, 'ready');
    assert.match(device.reply, /Fixture/);
    assert.doesNotMatch(device.reply, /算力券|账户余额/);
    const limit = await flow('device_capacity', { ...prepare, qubo: { num_bits: 33 }, preferred_target: 'Fixture' }, 'blocked');
    assert.match(limit.reply, /规模|容量|上限/);
    const history = await flow('history', { action: 'history' }, 'history');
    assert.equal(history.records.length, 0);
    assert.deepEqual(new Set(requests), allowed, 'only explicit fixture routes are allowed');
    record.no_submission = { passed: true, catalog_reads: requests.filter(v => v.startsWith('GET ' + catalog)).length,
      device_reads: requests.filter(v => v.startsWith('POST ' + local)).length,
      hybrid_environment:testSit ? 'sit' : 'prod', hybrid_prechecks:requests.filter(v=>v.startsWith('POST ' + hybridHost)).length, solve_records: history.records.length };
  } finally {
    if (!testSit) delete process.env.ISINGQ_API_KEY;
    setGlobalDispatcher(previous);
    await mock.close();
  }
}
