'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SolverService } = require('../packages/core');
const { SolveStore } = require('../packages/core/src/store');

const model = {
  variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
  objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
  constraints: [{ name: 'sum', linear: { x: 1, y: 1 }, sense: '=', rhs: 3 }],
};
const start = { action: 'prepare', problem_summary: '测试预算分配', or_model: model };
const taskId = 'b'.repeat(32), modelId = 'c'.repeat(32);
const caps = { code: 200, schema: { type: 'object', properties: { variables: {}, objective: {} } },
  supportedFormats: ['lp','mps','json'], maxFileBytes: 1048576, maxUploadBytes: 2097152, maxEncodedBits: 2048,
  minTimeLimit: 1, maxTimeLimit: 300, defaultTimeLimit: 5, price: 1.25, creditEnabled: true, creditCost: 2, pricingVersion: 'v1' };
const summary = { numBits: 3, numVars: 2, numConstrs: 1, modelType: 'MIQP', sense: 'MAXIMIZE', format: 'JSON' };
const success = { status: 'FEASIBLE', validated: true, feasible: true, x: { x: 1, y: 2 }, objVal: 6.25, billingStatus: 'paid' };

function next(output, action, payment) {
  const entry = output.actions.find(item => item.call.arguments.action === action && (!payment || item.call.arguments.payment === payment));
  assert.ok(entry, action + ' missing at ' + output.status + ' ' + JSON.stringify(output.blockers));
  return entry.call.arguments;
}

function fixture(t, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'isingq-sit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const environment = { XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ISINGQ_HYBRID_ENV: 'sit',
    ISINGQ_SIT_API_KEY: 'fixture-only', ISINGQ_API_KEY: 'production-must-not-be-read', ...env };
  const store = new SolveStore(environment);
  const f = { root, store, environment, calls: [], caps: structuredClone(caps), result: structuredClone(success),
    status: 2, billing: 'paid', deliverable: true };
  const response = (body, status = 200) => new Response(JSON.stringify(body),{status});
  const hybridFetch = async (url, options) => {
    const endpoint = new URL(url).pathname;
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    f.calls.push({ endpoint, body, options, url });
    if (endpoint === '/tasks/hybrid-capabilities') return response(f.caps);
    if (endpoint === '/tasks/validate-hybrid') return response(f.validation ?? { code: 200, model: body.model, summary });
    if (endpoint === '/tasks/import-hybrid') return response({ code: 200, modelId, fileName: 'data.lp', format: 'lp',
      model: f.imported || model, summary: { ...summary, format: 'LP' }, variableNames: ['x','y'], constraintNames: ['sum'], ...f.importOverride });
    if (endpoint === '/tasks/create-hybrid') {
      if (f.timeout) throw Error('raw-provider-response');
      if (f.creationError) return response(f.creationError,400);
      if (f.partialReceipt) return response({code:200,data:{id:taskId,type:3}});
      if (f.reject) return response({code: f.reject, message: 'raw-provider-response', data: {field: '$.pricingVersion'}}, f.reject);
      const { timeLimit, useCredit, pricingVersion } = body;
      f.payload = { model: body.model || f.imported || model, timeLimit, useCredit, pricingVersion,
        ...(body.modelId ? {modelId:body.modelId} : {}) };
      return response({ code: 200, taskId, data: { id: taskId, type: 3, status: 0, payload: f.payload } });
    }
    if (endpoint === '/tasks/' + taskId) return response({id:taskId,type:3,status:f.status,payload:f.payload,
      billingStatus:f.billing,hasDeliverable:f.deliverable,result:f.result, ...f.detail});
    return response({},404);
  };
  f.build = () => new SolverService({store,targetOptions:{environment,hybridFetch}});
  f.call = args => f.build().guideSolve(args);
  f.ready = async (args=start) => {
    const prep = await f.call(args);
    assert.equal(prep.status,'ready',JSON.stringify(prep.blockers));
    return prep;
  };
  f.submitted = async () => f.call(next(await f.ready(),'confirm_payment','balance'));
  f.creates = () => f.calls.filter(x=>x.endpoint === '/tasks/create-hybrid');
  return f;
}

test('without prior consent, prepare sends no model and legacy funding still requires a separate confirmation', async t => {
  const f = fixture(t);
  const modeled = await f.call({...start,action:'model'});
  assert.equal(f.calls.length,0);
  const prep = await f.call(next(modeled,'prepare'));
  assert.equal(prep.status,'ready');
  assert.deepEqual(f.calls.map(x=>[x.endpoint,x.body]),[['/tasks/hybrid-capabilities',undefined]]);
  assert.match(prep.reply,/api-sit.isingq.com/);
  const payCredits = next(prep,'confirm_payment','credits');
  for (const hacked of [{...payCredits,confirmation_ref:'fake'}, {...payCredits,action:'confirm'}, {...payCredits,payment:'balance'}]) {
    assert.equal((await f.call(hacked)).status,'blocked');
  }
  assert.equal(f.calls.length,1);
  const ready = await f.call({action:'funding',request_id:payCredits.request_id,payment:'credits'});
  assert.equal(ready.status,'ready');
  assert.equal(f.calls.length,1);
  assert.match(ready.reply,/算力券/);
  assert.match(ready.reply,/5\s*秒/);
  assert.match(ready.reply,/无可行解|未找到可行解/);
  const confirm = next(ready,'confirm');
  assert.notEqual(confirm.confirmation_ref,payCredits.confirmation_ref);
  assert.equal((await f.call({...confirm,confirmation_ref:payCredits.confirmation_ref})).status,'blocked');
  assert.equal(f.creates().length,0);
  const [first, second] = await Promise.all([f.call(confirm),f.call(confirm)]);
  assert.equal(first.status,'submitted');
  assert.equal(second.task.task_number,taskId);
  assert.equal(f.calls.filter(x=>x.endpoint === '/tasks/validate-hybrid').length,1);
  assert.deepEqual(f.calls.find(x=>x.endpoint === '/tasks/validate-hybrid').body, { model });
  assert.equal(f.creates().length,1);
  const body = f.creates()[0].body;
  assert.deepEqual(body,{model, timeLimit:5,useCredit:true,pricingVersion:'v1',requestId:payCredits.request_id,name:body.name});
  assert.ok(body.name.length<=128 && !body.name.includes('预算'));
  for (const {options,url} of f.calls) {
    assert.equal(new URL(url).origin,'https://api-sit.isingq.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'fixture-only');
    assert.equal(options.headers.channel,'sdk');
  }
  const record = f.store.list().records[0];
  assert.doesNotMatch(JSON.stringify([record,first,ready]),/fixture-only|production-must-not-be-read/);
  assert.equal(f.build().get(record.solve_id).target.kind,'hybrid');
  assert.equal(f.build().listRuns().records[0].target.kind,'hybrid');
  const polled = await f.call(next(first,'status'));
  assert.equal(polled.status,'candidate_ready');
  assert.deepEqual(polled.result.variables,success.x);
  assert.equal(polled.result.objective,6.25);
  assert.equal(polled.result.bits,undefined);
  const reviewed = await f.call(next(polled,'review'));
  assert.equal(reviewed.status,'result_reviewed');
  assert.doesNotMatch(polled.reply + reviewed.reply,/解码|位串/);
  const history = await f.call({action:'history'});
  assert.equal(history.records[0].result.objective,6.25);
  assert.equal((await f.call({action:'status',request_id:payCredits.request_id})).status,'candidate_ready');
  assert.equal(f.creates().length,1);
});

test('SIT requires explicit environment and separate credentials, even if production credentials exist',async t=>{
  for (const env of [{ISINGQ_SIT_API_KEY:''},{ISINGQ_HYBRID_ENV:'off'},{ISINGQ_HYBRID_ENV:''},{ISINGQ_HYBRID_ENV:'PROD'},{ISINGQ_HYBRID_ENV:'https://elsewhere.invalid'}]) {
    const f = fixture(t,env);
    assert.equal((await f.call(start)).status,'blocked');
    assert.equal(f.calls.length,0);
  }
});

test('SIT requires pricing reconfirmation, handles HTTP 409 and stops on ambiguous creation',async t=>{
  const f = fixture(t);
  const original = next(await f.ready(),'confirm_payment','balance');
  f.caps.price = 2;
  f.caps.pricingVersion = 'v2';
  const changed = await f.call(original);
  assert.equal(changed.status,'ready');
  assert.equal(f.creates().length,0);
  const revised = next(changed,'confirm_payment','balance');
  assert.notEqual(revised.confirmation_ref,original.confirmation_ref);
  f.reject = 409;
  const rejected = await f.call(revised);
  assert.equal(rejected.blockers[0].code,'hybrid_price_changed');
  assert.doesNotMatch(rejected.reply,/本次报价为/);
  assert.doesNotMatch(JSON.stringify(rejected),/raw-provider-response/);
  await f.call(revised);
  assert.equal(f.creates().length,1);
  f.reject = null;
  f.caps.pricingVersion = 'v3';
  const refreshed = await f.call(next(rejected,'refresh'));
  const confirmed = next(refreshed,'confirm_payment','balance');
  f.timeout = true;
  assert.equal((await f.call(confirmed)).status,'submission_unknown');
  await f.call(confirmed);
  assert.equal(f.creates().length,2);
  assert.equal(f.creates()[0].body.requestId,f.creates()[1].body.requestId);
  const duplicate = next(await f.ready(),'confirm_payment','balance');
  assert.equal((await f.call(duplicate)).status,'blocked');
  assert.equal(f.creates().length,2);
});

test('native file is digest-bound until import, imports automatically on confirm_payment, and reuses modelId on retryable rejection',async t=>{
  const f = fixture(t);
  const file = path.join(f.root,'data.lp');
  const bytes = 'Maximize\n 2 x + y\nEnd';
  fs.writeFileSync(file,bytes);
  const input = { action:'prepare', problem_summary:'原生文件', time_limit:22,
    hybrid_file:{path:file,sha256:crypto.createHash('sha256').update(bytes).digest('hex')} };
  const prep = await f.call(input);
  assert.equal(prep.status,'ready');
  assert.equal(prep.modeling,undefined);
  assert.match(prep.reply,/data\.lp/);
  assert.match(prep.reply,/22 秒/);
  assert.equal(f.calls.length,1);
  fs.appendFileSync(file,'!');
  const changed = await f.call(next(prep,'confirm_payment','balance'));
  assert.equal(changed.blockers[0].code,'hybrid_file_digest_mismatch');
  assert.equal(f.calls.filter(c=>c.endpoint === '/tasks/import-hybrid').length,0);
  assert.equal(f.creates().length,0);
  assert.equal(f.store.list().records.length,0);
  fs.writeFileSync(file,bytes);
  f.imported = structuredClone(model);
  f.imported.variables.x.lb = 1;
  // Single-step confirm_payment imports atomically; retryable 409 preserves modelId and avoids re-upload on refresh+confirm.
  const refreshed = await f.call(next(changed,'refresh'));
  assert.equal(refreshed.status,'ready');
  f.reject = 409;
  const rejected = await f.call(next(refreshed,'confirm_payment','balance'));
  assert.equal(rejected.blockers[0].code,'hybrid_price_changed');
  assert.equal(f.calls.filter(c=>c.endpoint === '/tasks/import-hybrid').length,1);
  assert.equal(f.creates().length,1);
  const upload = f.calls.find(c=>c.endpoint === '/tasks/import-hybrid');
  assert.equal(upload.body.get('file').name,'data.lp');
  assert.equal(await upload.body.get('file').text(),bytes);
  fs.unlinkSync(file);
  f.reject = null;
  f.caps.pricingVersion = 'v2';
  const recovered = await f.call(next(rejected,'refresh'));
  assert.equal(recovered.status,'ready');
  assert.equal(recovered.modeling.display,'full');
  assert.match(recovered.modeling.markdown,/\{1\}/);
  const submitted = await f.call(next(recovered,'confirm_payment','balance'));
  assert.equal(submitted.status,'submitted');
  assert.equal(f.calls.filter(c=>c.endpoint === '/tasks/import-hybrid').length,1);
  assert.equal(f.creates().length,2);
  assert.equal(f.creates().at(-1).body.modelId,modelId);
  assert.equal(f.creates().at(-1).body.model,undefined);
  assert.equal(f.creates().at(-1).body.timeLimit,22);
  assert.equal((await f.call(next(submitted,'status'))).status,'candidate_ready');
  assert.equal((await f.call({...start,or_model:f.imported})).status,'blocked');
  // Explicit precheck_consent='import_file' still exports full markdown before confirmation.
  const previewDir = path.join(f.root,'preview');
  fs.mkdirSync(previewDir,{recursive:true});
  const file2 = path.join(previewDir,'data.lp');
  fs.writeFileSync(file2,bytes);
  const preview = await f.call({ action:'prepare', problem_summary:'原生预检预览', time_limit:22, precheck_consent:'import_file',
    hybrid_file:{path:file2,sha256:crypto.createHash('sha256').update(bytes).digest('hex')} });
  assert.equal(preview.status,'ready');
  assert.match(preview.modeling.markdown,/\{1\}/);
});

test('limits, disabled credit, preflight mismatch, file and account changes stop before creation',async t=>{
  const f = fixture(t);
  assert.equal((await f.call({...start,time_limit:301})).blockers[0].code,'hybrid_time_limit_invalid');
  f.caps.maxFileBytes = 20;
  assert.equal((await f.call(start)).blockers[0].code,'hybrid_size_limit');
  f.caps = {...caps,price:0};
  assert.equal((await f.call(start)).blockers[0].code,'hybrid_response_invalid');
  f.caps = {...caps,creditEnabled:false};
  f.validation = {code:200,summary,model:{...model,name:'substituted'}};
  const mismatch = await f.call(next(await f.call(start),'confirm_payment','balance'));
  assert.equal(mismatch.blockers[0].code,'hybrid_response_invalid');
  assert.equal(f.creates().length,0);
  assert.equal(f.store.list().records.length,0);
  f.validation = {code:200,summary:{...summary,numBits:2049},model};
  const tooLarge = await f.call(next(await f.call(start),'confirm_payment','balance'));
  assert.equal(tooLarge.blockers[0].code,'hybrid_size_limit');
  assert.equal(f.creates().length,0);
  assert.equal(f.store.list().records.length,0);
  f.validation = null;
  const ready = await f.call(start);
  assert.deepEqual(ready.actions.map(v=>v.call.arguments.payment).filter(Boolean),['balance']);
  assert.equal((await f.call({...next(ready,'confirm_payment','balance'),payment:'credits'})).status,'blocked');
  fs.appendFileSync(ready.modeling.files[0].path,'changed');
  assert.equal((await f.call(next(ready,'confirm_payment','balance'))).blockers[0].code,'model_artifacts_changed');
  const other = await f.ready();
  f.environment.ISINGQ_SIT_API_KEY = 'other-account';
  assert.equal((await f.call(next(other,'confirm_payment','balance'))).blockers[0].code,'hybrid_account_changed');
  assert.equal(f.creates().length,0);
});

test('unpaid results stay hidden even if supplied, query original id only, never pay or repeat',async t=>{
  const f = fixture(t);
  const submitted = await f.submitted();
  const status = next(submitted,'status');
  f.deliverable = false;
  f.billing = 'pending';
  f.result = null;
  for (const [n,expected] of [[0,'queued'],[1,'running'],[0,'running']]) {
    f.status = n;
    assert.equal((await f.call(status)).status,expected);
  }
  f.status = 2;
  f.billing = 'unpaid';
  f.result = {...success,billingStatus:'unpaid'};
  const pending = await f.call(status);
  assert.equal(pending.status,'payment_pending');
  assert.equal(pending.result,undefined);
  assert.equal(pending.task.billing_status,'unpaid');
  assert.doesNotMatch(JSON.stringify([pending,await f.call({action:'history'})]),/6\.25|objVal/);
  assert.equal((await f.call({action:'review',solve_id:status.solve_id})).status,'blocked');
  f.billing = 'paid';
  f.deliverable = true;
  f.result = success;
  const paid = await f.call(next(pending,'status'));
  assert.equal(paid.status,'candidate_ready');
  assert.equal(paid.task.billing_status,'paid');
  assert.equal(f.calls.some(c=>c.endpoint.endsWith('/pay-hybrid')),false);
  assert.equal(f.creates().length,1);
});

test('paid time limit and proven infeasibility are separate from deliverable solutions and failure',async t=>{
  for (const reason of ['time_limit','infeasible','inconclusive']) {
    const f = fixture(t);
    const submitted = await f.submitted();
    f.deliverable = false;
    const failed = reason === 'inconclusive';
    if (failed) { f.status = 3; f.billing = 'free'; }
    f.result = { status:failed ? 'ERROR' : reason === 'time_limit' ? 'NO_FEASIBLE_SOLUTION' : 'INFEASIBLE',
      feasible:false,validated:false,formalSolveStarted:true,provenInfeasible:reason === 'infeasible',
      runtime:5.1,timeLimitSeconds:5,stopReason:reason };
    const checked = await f.call(next(submitted,'status'));
    assert.equal(checked.status,failed ? 'failed' : 'no_solution');
    assert.equal(checked.result,undefined);
    assert.equal(checked.task.billing_status,f.billing);
    assert.equal(checked.task.conclusion,failed ? null : reason === 'infeasible' ? 'proven_infeasible' : reason);
    assert.equal(checked.actions.some(a=>a.call.arguments.action === 'review'),false);
  }
});

test('untrusted task, billing flags, assignments, constraints or objective cannot produce a candidate',async t=>{
  const f = fixture(t);
  const status = next(await f.submitted(),'status');
  for (const detail of [{type:4},{id:'a'.repeat(32)},{payload:{...f.payload,useCredit:true}},
    {payload:{...f.payload,model:{...model,name:'changed'}}}]) {
    f.detail = detail;
    assert.equal((await f.call(status)).status,'blocked');
  }
  f.detail = {};
  for (const changes of [{ validated:false },{ feasible:false },{ x:{x:1} },{ x:{x:0,y:3,z:0} },
    { x:{x:1,y:1}, objVal:4.75 }, { x:{x:0.5,y:2.5},objVal:5.375 }, {objVal:6.1}, {x:{x:2,y:1},objVal:7.25}]) {
    f.result = {...success,...changes};
    const rejected = await f.call(status);
    assert.equal(rejected.status,'result_unavailable');
    assert.equal(rejected.result,undefined);
    assert.equal(f.store.get(status.solve_id).result,null);
  }
  f.result = success;
  assert.equal((await f.call(status)).status,'candidate_ready');
  const tampered = f.store.get(status.solve_id);
  tampered.result.x.y = 3;
  f.store.save(tampered);
  assert.equal((await f.call({action:'history'})).records[0].status,'result_unavailable');
  assert.equal((await f.call({action:'review',solve_id:status.solve_id})).status,'blocked');
});

test('cancellation and wrong input kind cannot access the remote submission path',async t=>{
  const f = fixture(t);
  const ready = await f.ready();
  assert.equal((await f.call(next(ready,'cancel'))).status,'cancelled');
  assert.equal((await f.call(next(ready,'confirm_payment','balance'))).status,'cancelled');
  assert.equal((await f.call({...start,hybrid_file:{}})).status,'blocked');
  assert.equal((await f.call({action:'prepare',problem_summary:'q',qubo:{num_bits:1},time_limit:10})).status,'blocked');
  assert.equal(f.creates().length,0);
});

test('mismatched native import metadata must not authorize creating a task for a different source',async t=>{
  const f = fixture(t);
  const filename=path.join(f.root,'data.lp');
  fs.writeFileSync(filename,'Maximize\n x\nEnd');
  const args={action:'prepare',problem_summary:'文件绑定',hybrid_file:{path:filename,
    sha256:crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex')}};
  for(const override of [{fileName:'other.lp'},{variableNames:['z','y']},{constraintNames:[]}]) {
    f.importOverride=override;
    const result=await f.call(next(await f.call(args),'confirm_payment','balance'));
    assert.equal(result.status,'blocked');
    assert.equal(result.blockers[0].code,'hybrid_response_invalid');
    assert.equal(f.creates().length,0);
    assert.equal(f.store.list().records.length,0);
  }
});

test('new validation schema before submission invalidates confirmation and requires fresh confirmation before re-uploading',async t=>{
  const f = fixture(t);
  const ready = await f.call({...start,precheck_consent:'validate_model'});
  const oldConfirm = next(ready,'confirm_payment','balance');
  f.caps.schema.title='schema revision';
  const changed=await f.call(oldConfirm);
  assert.equal(changed.status,'ready');
  assert.match(changed.reply,/模型规范已更新/);
  assert.equal(f.calls.filter(x=>x.endpoint.endsWith('/validate-hybrid')).length,1);
  assert.equal(f.creates().length,0);
  assert.equal((await f.call(oldConfirm)).status,'blocked');
  const freshConfirm = next(changed,'confirm_payment','balance');
  assert.notEqual(freshConfirm.confirmation_ref,oldConfirm.confirmation_ref);
  assert.equal((await f.call(freshConfirm)).status,'submitted');
  assert.equal(f.calls.filter(x=>x.endpoint.endsWith('/validate-hybrid')).length,2);
  assert.equal(f.creates().length,1);
});

test('ambiguous receipt and conflicting remote requestId stay reserved across restarts',async t=>{
  for (const conflict of [false,true]) {
    const f = fixture(t);
    if (conflict) f.creationError={code:400,data:{field:'$.requestId'}};
    else f.partialReceipt=true;
    const confirm=next(await f.ready(),'confirm_payment','balance');
    const result=await f.call(confirm);
    assert.equal(result.status,'submission_unknown');
    assert.equal((await f.call(confirm)).status,'submission_unknown');
    assert.equal((await f.call(next(await f.ready(),'confirm_payment','balance'))).status,'blocked');
    assert.equal(f.creates().length,1);
  }
});

test('supplemental receipt restores the accepted hybrid task after an interrupted local write',async t=>{
  const f = fixture(t);
  const ready=await f.ready();
  const save=f.store.save.bind(f.store);
  f.store.save=run=>{
    if(run.status==='submitted')throw Error('test write interruption');
    return save(run);
  };
  const first=await f.call(next(ready,'confirm_payment','balance'));
  assert.equal(first.task.task_number,taskId);
  assert.equal(first.status,'submitted');
  f.store.save=save;
  const polled=await f.call(next(first,'status'));
  assert.equal(polled.status,'candidate_ready');
  assert.equal(f.creates().length,1);
});

test('original continuous variables and quadratic constraints are verified before disclosure',async t=>{
  const f=fixture(t);
  const or_model={
    variables:{x:{vtype:'CONTINUOUS',lb:-2,ub:2,encode:true,precision:0.01},y:{vtype:'BINARY'}},
    objective:{sense:'MAXIMIZE',linear:{},constant:-1,quadratic:{'x,x':2,'x,y':1,'y,x':0.5}},
    constraints:[{sense:'>=',quadratic:{'x,y':1},rhs:0.4}],
  };
  const status=next(await f.call(next(await f.ready({...start,or_model}),'confirm_payment','balance')),'status');
  f.result={...success,x:{x:0.25,y:1},objVal:-0.5};
  assert.equal((await f.call(status)).status,'result_unavailable');
  f.result={...success,x:{x:0.5,y:1},objVal:0.25,provenInfeasible:true};
  assert.equal((await f.call(status)).status,'result_unavailable');
  f.result={...success,x:{x:0.5,y:1},objVal:0.2500001};
  assert.equal((await f.call(status)).result.objective,0.25);
});

test('a poll error retains the original status action, without exposing an unverifiable result',async t=>{
  const f=fixture(t);
  const original=next(await f.submitted(),'status');
  f.detail={id:'a'.repeat(32)};
  const blocked=await f.call(original);
  assert.equal(blocked.status,'blocked');
  assert.deepEqual(next(blocked,'status'),original);
  assert.equal(blocked.result,undefined);
  f.detail={};
  assert.equal((await f.call(next(blocked,'status'))).status,'candidate_ready');
});

test('explicit model transfer consent during prepare leads directly to payment-bound solve choices',async t=>{
  const f=fixture(t);
  const prepared=await f.call({...start,precheck_consent:'validate_model'});
  assert.equal(prepared.status,'ready');
  assert.deepEqual(f.calls.map(c=>c.endpoint),['/tasks/hybrid-capabilities','/tasks/validate-hybrid']);
  assert.deepEqual(prepared.actions.map(x=>x.label),['使用算力券求解','使用账户余额求解','修改模型','暂不求解']);
  assert.match(prepared.reply,/2 个变量/);
  assert.match(prepared.reply,/5 秒/);
  assert.match(prepared.reply,/1\.25 元.*2 张算力券/);
  assert.match(prepared.reply,/未找到可行解/);
  assert.doesNotMatch(prepared.reply,/选好后还需确认|再确认一次|request_|confirm_/);
  const credits=next(prepared,'confirm_payment','credits'),balance=next(prepared,'confirm_payment','balance');
  assert.notEqual(credits.confirmation_ref,balance.confirmation_ref);
  for(const invalid of [{...credits,payment:'balance'},{...credits,confirmation_ref:'fake'},{...credits,payment:undefined},
    {...credits,action:'funding'},{...credits,action:'confirm'}]){
    assert.equal((await f.call(invalid)).status,'blocked');
  }
  assert.equal(f.creates().length,0);
  const results=await Promise.all([f.call(credits),f.call(balance)]);
  assert.equal(results[0].status,'submitted');
  assert.equal(results[1].task.task_number,results[0].task.task_number);
  assert.equal(f.creates().length,1);
  assert.equal(f.creates()[0].body.useCredit,true);
});

test('consent is scoped to this OR source, expires on revision, and never transfers QUBO or model-only data',async t=>{
  const f=fixture(t);
  const file=path.join(f.root,'data.lp');fs.writeFileSync(file,'Maximize\n x\nEnd');
  const importArgs={action:'prepare',problem_summary:'文件',hybrid_file:{path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}};
  for(const bad of [{...start,action:'model',precheck_consent:'validate_model'}, {...start,precheck_consent:true},
    {...start,precheck_consent:'import_file'}, {...importArgs,precheck_consent:'validate_model'},
    {action:'prepare',problem_summary:'矩阵',qubo:{num_bits:1},precheck_consent:'validate_model'}]){
    assert.equal((await f.call(bad)).status,'blocked');
  }
  assert.equal(f.calls.length,0);
  const modeled=await f.call({...start,action:'model'});
  assert.equal(f.calls.length,0);
  const ready=await f.call({...next(modeled,'prepare'),precheck_consent:'validate_model'});
  assert.equal(ready.status,'ready');
  assert.equal((await f.call(next(ready,'revise'))).status,'needs_revision');
  await f.call(next(ready,'confirm_payment','balance'));
  assert.equal(f.creates().length,0);
  const imported=await f.call({...importArgs,precheck_consent:'import_file'});
  assert.equal(imported.status,'ready');
  assert.deepEqual(f.calls.map(c=>c.endpoint),['/tasks/hybrid-capabilities','/tasks/validate-hybrid','/tasks/hybrid-capabilities','/tasks/import-hybrid']);
  assert.equal((await f.call(next(imported,'confirm_payment','balance'))).status,'submitted');
  assert.equal(f.creates()[0].body.modelId,modelId);
  assert.equal(f.creates()[0].body.useCredit,false);
});

test('combined hybrid confirmation never upgrades consent after a price or schema change',async t=>{
  const f=fixture(t);
  const first=await f.call({...start,precheck_consent:'validate_model'});
  const prior=next(first,'confirm_payment','credits');
  f.caps={...caps,price:4.25,creditEnabled:false,pricingVersion:'v2'};
  const latest=await f.call(prior);
  assert.equal(latest.status,'ready');
  assert.match(latest.reply,/4\.25 元/);
  assert.doesNotMatch(latest.reply,/使用算力券求解/);
  const balance=next(latest,'confirm_payment','balance');
  assert.equal((await f.call({...balance,payment:'credits'})).status,'blocked');
  assert.equal((await f.call(prior)).status,'blocked');
  f.caps.schema.title='new schema';
  const changed=await f.call(balance);
  assert.equal(changed.status,'ready');
  assert.match(changed.reply,/模型规范已更新/);
  assert.notEqual(next(changed,'confirm_payment','balance').confirmation_ref,balance.confirmation_ref);
  assert.equal((await f.call(balance)).status,'blocked');
  assert.equal((await f.call({action:'refresh',request_id:balance.request_id})).status,'ready');
  assert.equal(f.calls.filter(c=>c.endpoint.endsWith('validate-hybrid')).length,1);
  assert.equal(f.creates().length,0);
});

test('runPreflight rolls back plan state on artifact export/verify failure without polluting preflight or stranding refresh',async t=>{
  // 1) hybrid_file: if modelArtifacts.export fails after import-hybrid, preflight/or_model/artifacts roll back cleanly and refresh recovers.
  const f = fixture(t);
  const file = path.join(f.root,'data.lp');
  const bytes = 'Maximize\n 2 x + y\nEnd\n';
  fs.writeFileSync(file,bytes);
  const fileRef = { path:file, sha256:crypto.createHash('sha256').update(bytes).digest('hex') };
  const prep = await f.call({ action:'prepare', problem_summary:'导出异常回滚', hybrid_file:fileRef });
  const confirmArgs = next(prep,'confirm_payment','balance');
  const { GuidedSolve } = require('../packages/core/src/guided-solve');
  const svc = f.build();
  const guided = new GuidedSolve(svc);
  const origExport = guided.modelArtifacts.export.bind(guided.modelArtifacts);
  guided.modelArtifacts.export = () => { throw Error('simulated-disk-full'); };
  const failed = await guided.call(confirmArgs);
  assert.equal(failed.status,'blocked');
  assert.equal(f.creates().length,0);
  assert.equal(f.store.list().records.length,0);
  const savedPlan = JSON.parse(fs.readFileSync(path.join(f.store.directory,'.guided',confirmArgs.request_id + '.json'),'utf8'));
  assert.equal(savedPlan.state,'blocked');
  assert.equal(savedPlan.hybrid.preflight,undefined);
  assert.equal(savedPlan.or_model,undefined);
  assert.equal(savedPlan.artifacts,undefined);
  // Restoring export allows refresh + confirm_payment to recover cleanly.
  guided.modelArtifacts.export = origExport;
  const refreshed = await guided.call(next(failed,'refresh'));
  assert.equal(refreshed.status,'ready');
  assert.equal((await guided.call(next(refreshed,'confirm_payment','balance'))).status,'submitted');
  assert.equal(f.creates().length,1);

  // 2) OR JSON: if modelArtifacts.verify fails after validate-hybrid, preflight is NOT saved and 0 solve records are created.
  const f2 = fixture(t);
  const prep2 = await f2.call(start);
  const confirm2 = next(prep2,'confirm_payment','balance');
  const guided2 = new GuidedSolve(f2.build());
  let verifyCount = 0;
  const origVerify = guided2.modelArtifacts.verify.bind(guided2.modelArtifacts);
  guided2.modelArtifacts.verify = p => {
    verifyCount += 1;
    // Fail on the post-validate verify call inside runPreflight.
    if (verifyCount === 4) throw Error('simulated-midflight-tamper');
    return origVerify(p);
  };
  const failed2 = await guided2.call(confirm2);
  assert.equal(failed2.status,'blocked');
  assert.equal(f2.creates().length,0);
  assert.equal(f2.store.list().records.length,0);
  const savedPlan2 = JSON.parse(fs.readFileSync(path.join(f2.store.directory,'.guided',confirm2.request_id + '.json'),'utf8'));
  assert.equal(savedPlan2.hybrid.preflight,undefined);

  // 3) Partial multi-file write failure (model.md written, or-model.json fails with ENOSPC):
  // cleans up orphaned model.md, preserves pending_import so refresh + retry reuses modelId without re-uploading.
  const f3 = fixture(t);
  const file3 = path.join(f3.root,'data.lp');
  fs.writeFileSync(file3,bytes);
  const ref3 = { path:file3, sha256:crypto.createHash('sha256').update(bytes).digest('hex') };
  const prep3 = await f3.call({ action:'prepare', problem_summary:'部分写盘回滚', hybrid_file:ref3 });
  const confirm3 = next(prep3,'confirm_payment','balance');
  const guided3 = new GuidedSolve(f3.build());
  const origWrite = guided3.modelArtifacts.workspace.write.bind(guided3.modelArtifacts.workspace);
  let writeCount = 0;
  guided3.modelArtifacts.workspace.write = (rel, content) => {
    writeCount += 1;
    if (writeCount === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return origWrite(rel, content);
  };
  const partialFail = await guided3.call(confirm3);
  assert.equal(partialFail.status,'blocked');
  assert.equal(partialFail.blockers[0].code,'model_artifacts_export_failed');
  assert.equal(f3.creates().length,0);
  const outDir3 = path.join(f3.store.directory,'.guided','round1','output',confirm3.request_id);
  assert.equal(fs.existsSync(path.join(outDir3,'model.md')),false,'partial model.md must be rolled back');
  assert.equal(fs.existsSync(path.join(outDir3,'or-model.json')),false);
  const importsBeforeRetry = f3.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length;
  assert.equal(importsBeforeRetry,1);
  // Restore write -> refresh -> confirm_payment recovers cleanly and reuses modelId without re-uploading.
  guided3.modelArtifacts.workspace.write = origWrite;
  const refreshed3 = await guided3.call(next(partialFail,'refresh'));
  assert.equal(refreshed3.status,'ready');
  assert.match(refreshed3.reply,/已导入原文件/);
  assert.doesNotMatch(refreshed3.reply,/待提交原文件/);
  assert.match(refreshed3.reply,/复用本次已导入的模型/);
  const recovered3 = await guided3.call(next(refreshed3,'confirm_payment','balance'));
  assert.equal(recovered3.status,'submitted');
  assert.equal(f3.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length,1,'must reuse imported modelId');
  assert.equal(f3.creates().length,1);
  assert.equal(fs.existsSync(path.join(outDir3,'model.md')),true);
  assert.equal(fs.existsSync(path.join(outDir3,'or-model.json')),true);

  // 4) Post-export verify failure after fresh hybrid_file export also cleans up both newly written files and recovers on retry.
  const f4 = fixture(t);
  const file4 = path.join(f4.root,'data.lp');
  fs.writeFileSync(file4,bytes);
  const ref4 = { path:file4, sha256:crypto.createHash('sha256').update(bytes).digest('hex') };
  const prep4 = await f4.call({ action:'prepare', problem_summary:'导出后核验失败回滚', hybrid_file:ref4 });
  const confirm4 = next(prep4,'confirm_payment','balance');
  const guided4 = new GuidedSolve(f4.build());
  const origVerify4 = guided4.modelArtifacts.verify.bind(guided4.modelArtifacts);
  let failOnce = true;
  guided4.modelArtifacts.verify = p => {
    if (failOnce) { failOnce = false; throw Error('simulated-post-export-verify-fail'); }
    return origVerify4(p);
  };
  const verifyFail4 = await guided4.call(confirm4);
  assert.equal(verifyFail4.status,'blocked');
  const outDir4 = path.join(f4.store.directory,'.guided','round1','output',confirm4.request_id);
  assert.equal(fs.existsSync(path.join(outDir4,'model.md')),false);
  assert.equal(fs.existsSync(path.join(outDir4,'or-model.json')),false);
  const refreshed4 = await guided4.call(next(verifyFail4,'refresh'));
  assert.equal(refreshed4.status,'ready');
  assert.equal((await guided4.call(next(refreshed4,'confirm_payment','balance'))).status,'submitted');
  assert.equal(f4.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length,1);

  // 5) Reusing pending_import must re-check latest maxEncodedBits (zero create-hybrid if server tightened limit).
  const f5 = fixture(t);
  const file5 = path.join(f5.root,'data.lp');
  fs.writeFileSync(file5,bytes);
  const ref5 = { path:file5, sha256:crypto.createHash('sha256').update(bytes).digest('hex') };
  const prep5 = await f5.call({ action:'prepare', problem_summary:'复用快照编码上限核验', hybrid_file:ref5 });
  const confirm5 = next(prep5,'confirm_payment','balance');
  const guided5 = new GuidedSolve(f5.build());
  const origExport5 = guided5.modelArtifacts.export.bind(guided5.modelArtifacts);
  guided5.modelArtifacts.export = () => { throw Error('simulated-disk-full'); };
  const fail5 = await guided5.call(confirm5);
  assert.equal(fail5.status,'blocked');
  assert.equal(f5.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length,1);
  // Server shrinks maxEncodedBits from 2048 -> 2 (summary.numBits is 3) while schemaDigest stays identical.
  guided5.modelArtifacts.export = origExport5;
  f5.caps.maxEncodedBits = 2;
  const blockedRefresh5 = await guided5.call(next(fail5,'refresh'));
  assert.equal(blockedRefresh5.status,'blocked');
  assert.equal(blockedRefresh5.blockers[0].code,'hybrid_size_limit');
  assert.equal(f5.creates().length,0);
  assert.equal(f5.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length,1);
  // Also verify shrink occurring between refresh and confirm_payment blocks with zero create-hybrid.
  f5.caps.maxEncodedBits = 2048;
  const readyAgain5 = await guided5.call(next(blockedRefresh5,'refresh'));
  assert.equal(readyAgain5.status,'ready');
  f5.caps.maxEncodedBits = 2;
  const blockedConfirm5 = await guided5.call(next(readyAgain5,'confirm_payment','balance'));
  assert.equal(blockedConfirm5.status,'blocked');
  assert.equal(blockedConfirm5.blockers[0].code,'hybrid_size_limit');
  assert.equal(f5.creates().length,0);
  assert.equal(f5.calls.filter(c=>c.endpoint.endsWith('import-hybrid')).length,1);
});

test('single-step hybrid_file with model_markdown writes prose into model.md and preserves files_only links on status/review',async t=>{
  const f = fixture(t);
  const file = path.join(f.root,'data.lp');
  const bytes = 'Maximize\n 2 x + y\nEnd\n';
  fs.writeFileSync(file,bytes);
  const fileRef = { path:file, sha256:crypto.createHash('sha256').update(bytes).digest('hex') };
  const markdown = '### 业务语义\n- `x` 表示主方案，`y` 表示备用档位。';
  const prep = await f.call({ action:'prepare', problem_summary:'原生文件业务语义绑定', hybrid_file:fileRef, model_markdown:markdown });
  assert.equal(prep.status,'ready');
  assert.equal(prep.modeling,undefined);
  assert.equal(f.calls.length,1);
  const submitted = await f.call(next(prep,'confirm_payment','balance'));
  assert.equal(submitted.status,'submitted');
  assert.equal(submitted.modeling.display,'files_only');
  assert.equal(submitted.modeling.files.length,2);
  const mdPath = submitted.modeling.files.find(item => item.path.endsWith('model.md')).path;
  assert.ok(fs.readFileSync(mdPath,'utf8').includes('`x` 表示主方案，`y` 表示备用档位。'));
  const polled = await f.call(next(submitted,'status'));
  assert.equal(polled.status,'candidate_ready');
  assert.equal(polled.modeling.display,'files_only');
  assert.equal(polled.modeling.files.length,2);
  const reviewed = await f.call(next(polled,'review'));
  assert.equal(reviewed.status,'result_reviewed');
  assert.equal(reviewed.modeling.display,'files_only');
  assert.equal(reviewed.modeling.files.length,2);
});
