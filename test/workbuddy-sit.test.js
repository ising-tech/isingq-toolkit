'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {SolverService}=require('../src/server');
const {GuidedSolve}=require('../packages/core/src/guided-solve');
const {SolveStore,saveApiKey}=require('../packages/core/src/store');
const {SolverProfileStore}=require('../packages/core/src/solver-profiles');

const sit='https://api-sit.isingq.com';
const matrix={action:'prepare',problem_summary:'验收',qubo:{num_bits:7}};
const model={variables:{x:{vtype:'BINARY'}},objective:{sense:'MAXIMIZE',constant:0,linear:{x:1},quadratic:{}},constraints:[]};
const hybrid={action:'prepare',problem_summary:'验收',or_model:model};
const input=(args,name='isingq_solve')=>({method:'tools/call',params:{name,arguments:args}});
const next=(d,action,payment)=>d.actions.find(x=>x.call.arguments.action===action&&(!payment||x.call.arguments.payment===payment)).call.arguments;

function sandbox(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'sit-workbuddy-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}
test('SIT preparation never picks the only local profile or the production catalog implicitly',async t=>{
  const environment={HOME:sandbox(t),ISINGQ_HYBRID_ENV:'sit'};
  const visited=[];
  const service=new SolverService({store:new SolveStore(environment),targetOptions:{environment,
    catalogClientFactory:(settings,name)=>({get:async()=>{visited.push([settings.api_base_url,name]);return {computerTypes:[]};}}),
    localTransportFactory:()=>({probe:async()=>{visited.push('unexpected device probe');throw Error('unwanted probe');}})}});
  service.profileSave({name:'registered',api_base_url:'http://device.test'});
  const guided=new GuidedSolve(service,{sitPreparationOnly:true});
  const prepared=await guided.call(matrix);
  assert.deepEqual(visited,[[sit,'sit']]);
  assert.equal(prepared.status,'needs_target');
  assert.ok(prepared.targets.some(x=>x.name==='registered'));
  assert.ok(!prepared.actions.some(x=>['manage','confirm'].includes(x.call.arguments.action)));
  const denied=await guided.call({action:'confirm',request_id:next(prepared,'cancel').request_id});
  assert.equal(denied.blockers[0].code,'preparation_only');
});

function fixture(t){
  const {createSitHandler}=require('../scripts/workbuddy-sit.cjs');
  const home=sandbox(t), cfg={HOME:home,XDG_CONFIG_HOME:path.join(home,'.config','isingq-sit')};
  const requests=[];
  const f={home,requests,price:3,networkError:false};
  const json=(v,status=200)=>new Response(JSON.stringify(v),{status});
  const service=async(url,opt)=>{
    requests.push([url,opt.method,Boolean(opt.headers.Authorization),opt.redirect]);
    if(f.networkError)throw Error('fixture connection interrupted');
    if(url===sit+'/public/computer-types'){
      return json({schemaVersion:1,uploadLimits:{maxCsvBytes:1048576},computerTypes:[
        {id:15,name:'来自目录的机型',spinNumber:'789',price:f.price,computeCreditCost:f.price?4:0,
          executionCapabilities:{problemTypes:['qubo'],inputFormats:['csv','npz'],minDimension:1,maxDimension:789,
            maxCalculateCount:1,fixedPostProcess:null,supportsH:false}},
      ]});
    }
    if(url.startsWith('http://device.test/api/device/')){
      const answers={config:{deviceName:'configured',version:'fixture',maxScale:91},runtime:{bootTimestamp:2},status:{status:'stable'}};
      return json({code:10000,data:answers[url.split('/').pop()]});
    }
    if(opt.headers.Authorization!=='only-sit-fixture')return json({code:401},401);
    if(url===sit+'/tasks/hybrid-capabilities')return json({code:200,schema:{type:'object',properties:{variables:{},objective:{}}},
      supportedFormats:['lp','json'],maxFileBytes:1048576,maxUploadBytes:1048576,maxEncodedBits:2048,
      minTimeLimit:1,defaultTimeLimit:11,maxTimeLimit:300,price:f.newPrice??3.75,creditCost:6,creditEnabled:true,pricingVersion:'test-pricing'});
    const summary={format:'JSON',numVars:1,numConstrs:0,numBits:17,sense:'MAXIMIZE',modelType:'MILP'};
    if(url===sit+'/tasks/validate-hybrid')return json({code:200,model:JSON.parse(opt.body).model,summary});
    if(url===sit+'/tasks/import-hybrid')return json({code:200,modelId:'a'.repeat(32),fileName:opt.body.get('file').name,
      format:'lp',model,summary:{...summary,format:'LP'},variableNames:['x'],constraintNames:[]});
    throw Error('unexpected test request');
  };
  f.setKey=(key='only-sit-fixture')=>saveApiKey(key,cfg);
  saveApiKey('prod-must-never-be-used',{HOME:home});
  f.handler=()=>createSitHandler({env:{HOME:home,ISINGQ_API_KEY:'prod-must-never-be-used'},fetch:service,build:'test'});
  f.handle=f.handler();
  f.call=async args=>{
    const result=await f.handle(input(args));
    assert.ok(!result.isError);
    assert.doesNotMatch(JSON.stringify(result),/only-sit-fixture|prod-must-never-be-used|WB-Local|wb-demo\.test|离线模拟|模拟预检/);
    return result.structuredContent.data;
  };
  return f;
}

test('WorkBuddy shows only real catalog data and prices, no fake devices or production fallback', async t=>{
  const f=fixture(t);
  const p=await f.call(matrix);
  assert.equal(p.status,'needs_target');
  assert.deepEqual(p.targets.map(x=>x.name),['来自目录的机型']);
  assert.equal(p.targets[0].location,'云端 SIT');
  const selected=await f.call(next(p,'choose'));
  assert.equal(selected.status,'needs_payment');
  assert.match(selected.reply,/3 元.*4 张/);
  const ready=await f.call(next(selected,'funding','credits'));
  assert.equal(ready.status,'ready');
  assert.match(ready.reply,/789/);
  assert.match(ready.reply,/伊辛云 SIT/);
  assert.doesNotMatch(ready.reply,/api-sit\.isingq\.com/);
  assert.match(ready.reply,/未提交/);
  assert.doesNotMatch(ready.reply,/确认后|确认提交|确认求解|还需确认|api\.isingq\.com/);
  assert.deepEqual(ready.actions,[]);
  f.price=0;
  const free=await f.call({...matrix,preferred_target:p.targets[0].name});
  assert.equal(free.status,'ready');
  assert.match(free.reply,/免费/);
  f.networkError=true;
  const offline=await f.call(matrix);
  assert.ok(!offline.ready);
  assert.match(offline.reply,/不可用|无法读取/);
  assert.ok(f.requests.length>=5);
  for(const r of f.requests)assert.deepEqual(r,[sit+'/public/computer-types','GET',false,'error']);
});

test('hybrid preparation reads the dedicated credential only on demand and requires consent before real transmission',async t=>{
  const f=fixture(t);
  const modeled=await f.call({...hybrid,action:'model'});
  assert.equal(modeled.status,'modeled');
  const blocked=await f.call(next(modeled,'prepare'));
  assert.equal(blocked.blockers[0].code,'hybrid_credentials_required');
  assert.equal(f.requests.length,0);
  f.setKey();
  const p=await f.call(next(blocked,'refresh'));
  assert.equal(p.status,'needs_precheck');
  assert.match(p.reply,/伊辛云 SIT/);
  assert.doesNotMatch(p.reply,/api-sit\.isingq\.com/);
  assert.doesNotMatch(p.reply,/选择付款方式/);
  const consent=next(p,'precheck');
  assert.equal((await f.call({...consent,confirmation_ref:'forged'})).status,'blocked');
  assert.deepEqual(f.requests,[[sit+'/tasks/hybrid-capabilities','GET',true,'error']]);
  f.handle=f.handler();
  const pay=await f.call(consent);
  assert.equal(pay.status,'needs_payment');
  assert.match(pay.reply,/3\.75/);
  assert.equal(f.requests.at(-1)[0],sit+'/tasks/validate-hybrid');
  const ready=await f.call(next(pay,'funding','balance'));
  assert.equal(ready.status,'ready');
  assert.match(ready.reply,/17 位/);
  assert.match(ready.reply,/11 秒/);
  assert.match(ready.reply,/未提交/);
  assert.doesNotMatch(ready.reply,/确认后|确认求解|还需确认/);
  assert.deepEqual(ready.actions,[]);
  assert.equal((await f.call({action:'history'})).total,0);
  assert.deepEqual(f.requests.map(r=>r.slice(0,2)),[
    [sit+'/tasks/hybrid-capabilities','GET'],[sit+'/tasks/validate-hybrid','POST'],[sit+'/tasks/hybrid-capabilities','GET'],
  ]);
  f.setKey('changed-test-key');
  assert.equal((await f.call({action:'refresh',request_id:consent.request_id})).blockers[0].code,'hybrid_account_changed');
  assert.deepEqual(f.requests.map(r=>r.slice(0,2)),[
    [sit+'/tasks/hybrid-capabilities','GET'],[sit+'/tasks/validate-hybrid','POST'],[sit+'/tasks/hybrid-capabilities','GET'],
  ]);
});

test('file import and actual local device checks require separate explicit selections',async t=>{
  const f=fixture(t);
  f.setKey();
  new SolverProfileStore({HOME:f.home}).save({name:'configured',api_base_url:'http://device.test'});
  const p=await f.call(matrix);
  assert.equal(p.targets.length,2);
  assert.equal(f.requests.length,1);
  const dev=await f.call(p.targets.find(t=>t.name==='configured').call.arguments);
  assert.equal(dev.status,'ready');
  assert.match(dev.reply,/91/);
  assert.doesNotMatch(dev.reply,/模拟|扣费|付款|余额|算力券/);
  assert.deepEqual(f.requests.slice(1).map(x=>x[0]),['config','runtime','status'].map(k=>'http://device.test/api/device/'+k));
  assert.equal(f.requests.some(x=>x[2]),false);
  const filename=path.join(f.home,'source.lp');
  fs.writeFileSync(filename,'Maximize\n x\nBinary\n x\nEnd\n');
  const ready=await f.call({action:'prepare',problem_summary:'LP',hybrid_file:{path:filename,sha256:crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex')}});
  assert.equal(ready.status,'needs_precheck');
  assert.equal(f.requests.length,5);
  assert.equal((await f.call(next(ready,'precheck'))).status,'needs_payment');
  assert.equal(f.requests.length,6);
  assert.equal(f.requests.at(-1)[0],sit+'/tasks/import-hybrid');
});

test('SIT menu, raw tool dispatch and network transport all forbid task creation and payment',async t=>{
  const f=fixture(t);
  const {displayInstructions}=require('../scripts/workbuddy-display.cjs');
  const init=await f.handle({method:'initialize',params:{}});
  assert.match(init.instructions,/伊辛云 SIT/);
  assert.ok(init.instructions.includes(displayInstructions));
  assert.doesNotMatch(init.instructions,/离线演示|api-sit\.isingq\.com/);
  const list=await f.handle({method:'tools/list'});
  const solveTool=list.tools.find(t=>t.name==='isingq_solve');
  assert.ok(solveTool.description.includes(displayInstructions));
  assert.doesNotMatch(solveTool.description,/api-sit\.isingq\.com/);
  const props=solveTool.inputSchema.properties;
  assert.ok(props.hybrid_file&&props.or_model_file&&props.action.enum.includes('precheck'));
  assert.deepEqual(props.precheck_consent.enum,['validate_model','import_file']);
  assert.ok(props.action.enum.includes('revise'));
  assert.ok(!props.action.enum.some(k=>['confirm','confirm_payment','manage','review'].includes(k)));
  const info=(await f.handle(input({},'isingq_modeling_guide_get'))).structuredContent;
  assert.equal(info.data.connection.api_base_url,sit);
  assert.doesNotMatch(info.data.steps.join('\n')+'\n'+info.data.or_model_workflow,/api-sit\.isingq\.com/);
  for(const cap of [info.data.capabilities,info.runtime_identity.capabilities]){
    assert.equal(cap.hybrid_submit,false);
    assert.equal(cap.hybrid_environment,'sit');
    assert.equal(cap.hybrid_precheck,true);
    assert.equal(cap.hybrid_auto_precheck,true);
    assert.equal(cap.confirm_payment,false);
    assert.equal(cap.preparation_only,true);
  }
  for(const name of ['isingq_solve_start','isingq_target_solve_start','isingq_api_key_setup','isingq_solver_config_open','isingq_solve_poll']){
    await assert.rejects(f.handle(input({},name)),{code:-32602});
  }
  for(const action of ['confirm','confirm_payment','manage','review']){
    await assert.rejects(f.handle(input({action,request_id:'request_'+'1'.repeat(32)})),{code:-32602});
  }
  const {sitFetch}=require('../scripts/workbuddy-sit.cjs');
  const request=sitFetch(()=>{throw Error('left transport');});
  for(const route of ['/tasks/create-general','/tasks/create-hybrid','/tasks/f/pay-hybrid','/files/upload-bytes','/tasks/create-template']){
    await assert.rejects(async()=>request(sit+route,{method:'POST'}),/SIT/);
  }
  await assert.rejects(async()=>request(sit+'/tasks/'+'a'.repeat(32),{method:'GET'}),/SIT/);
  await assert.rejects(async()=>request('https://api.isingq.com/tasks/hybrid-capabilities',{method:'GET'}),/SIT/);
  assert.equal(f.requests.length,0);
});

test('SIT cannot continue a production plan, or load an offline approval, even in a shared directory',async t=>{
  const environment={HOME:sandbox(t),ISINGQ_HYBRID_ENV:'sit'};
  const service=new SolverService({store:new SolveStore(environment),targetOptions:{environment}});
  const ordinary=new GuidedSolve(service);
  const sitOnly=new GuidedSolve(service,{sitPreparationOnly:true});
  const normal=await ordinary.call({...matrix,action:'model'});
  const isolated=await sitOnly.call({...matrix,action:'model'});
  for(const [guided,other] of [[ordinary,isolated],[sitOnly,normal]]){
    const answer=await guided.call(next(other,'prepare'));
    assert.equal(answer.status,'blocked');
    assert.equal(answer.blockers[0].code,'request_environment_changed');
  }
});

test('SIT refuses old consent, a rotated key and a scripted submit without exposing any credentials',async t=>{
  const f=fixture(t);
  f.setKey();
  const p=await f.call(hybrid);
  const rejected=await f.call({...next(p,'precheck'),request_id:'request_'+'f'.repeat(32)});
  assert.equal(rejected.status,'blocked');
  f.setKey('different-fixture');
  assert.equal((await f.call(next(p,'precheck'))).blockers[0].code,'hybrid_account_changed');
  assert.equal(f.requests.length,1);
  const answer=await f.call(hybrid);
  assert.equal(answer.blockers[0].code,'hybrid_credentials_invalid');
  assert.doesNotMatch(JSON.stringify(answer),/different-fixture/);
  assert.ok(f.requests.every(x=>x[1]==='GET'));
});

test('SIT-only terminal text has no confirmation, command identifiers or substitute prices',async t=>{
  const f=fixture(t);
  f.setKey();
  const checked=await f.call(next(await f.call(hybrid),'precheck'));
  const final=await f.handle(input(next(checked,'funding','credits')));
  const d=final.structuredContent.data, text=final.content[0].text;
  assert.equal(d.status,'ready');
  assert.ok(text.includes(d.reply));
  assert.match(text,/3\.75 元.*6 张/);
  assert.match(text,/预检不扣费/);
  assert.doesNotMatch(text,/request_id|confirmation_ref|确认求解|确认后将|可选操作|离线模拟/);
  assert.deepEqual(d.actions,[]);
});

test('authorized WorkBuddy preparation runs validation once and never advertises a paid submission',async t=>{
  const f=fixture(t);f.setKey();
  const p=await f.call({...hybrid,precheck_consent:'validate_model'});
  assert.equal(p.status,'needs_payment');
  assert.deepEqual(f.requests.map(r=>r[0]),[sit+'/tasks/hybrid-capabilities',sit+'/tasks/validate-hybrid']);
  assert.match(p.reply,/不会扣费/);
  assert.doesNotMatch(p.reply,/使用算力券求解|使用账户余额求解|请确认提交/);
  assert.ok(p.actions.every(x=>!['confirm','confirm_payment'].includes(x.call.arguments.action)));
  const ready=await f.call(next(p,'funding','balance'));
  assert.equal(ready.status,'ready');
  assert.deepEqual(ready.actions,[]);
  await assert.rejects(f.handle(input({...next(p,'funding','balance'),action:'confirm_payment'})),{code:-32602});
  assert.deepEqual(f.requests.map(r=>r.slice(0,2)),[
    [sit+'/tasks/hybrid-capabilities','GET'],[sit+'/tasks/validate-hybrid','POST'],[sit+'/tasks/hybrid-capabilities','GET'],
  ]);
  assert.equal((await f.call({action:'history'})).total,0);
});

test('both preparation-only paths recheck the quote before accepting a test payment choice',async t=>{
  const f=fixture(t);
  f.setKey();
  const matrixView=await f.call({...matrix,preferred_target:'来自目录的机型'});
  assert.deepEqual(matrixView.actions.slice(0,2).map(a=>a.call.arguments.payment),['credits','balance']);
  f.price=9;
  const updated=await f.call(next(matrixView,'funding','balance'));
  assert.equal(updated.status,'needs_payment');
  assert.match(updated.reply,/9 元/);
  assert.match(updated.reply,/变化|更新/);
  const hybridView=await f.call({...hybrid,precheck_consent:'validate_model'});
  f.newPrice=2.25;
  const changed=await f.call(next(hybridView,'funding','credits'));
  assert.equal(changed.status,'needs_payment');
  assert.match(changed.reply,/2\.25 元/);
  assert.match(changed.reply,/变化|更新/);
  assert.equal(f.requests.filter(r=>r[1]==='POST').length,1);
  assert.equal((await f.call(next(changed,'funding','credits'))).status,'ready');
});

test('WorkBuddy prep-only mode keeps static/dynamic precheck consistent and requires model name inside or_model.name',async t=>{
  const f=fixture(t);
  f.setKey();
  const directRaw=await f.handle(input({...hybrid,precheck_consent:'validate_model'}));
  assert.ok(!directRaw.isError);
  assert.doesNotMatch(directRaw.content[0].text,/云端编译能力与可行性尚未验证/);
  assert.match(directRaw.content[0].text,/已完成预检.*17 位/);
  assert.match(directRaw.content[0].text,/尚未求解.*可行性.*最优性/);
  assert.match(directRaw.content[0].text,/正式报价.*3\.75 元.*6 张算力券/);

  const twoStepPrep=await f.handle(input(hybrid));
  const twoStepChecked=await f.handle(input(next(twoStepPrep.structuredContent.data,'precheck')));
  assert.doesNotMatch(twoStepChecked.content[0].text,/云端编译能力与可行性尚未验证/);
  assert.match(twoStepChecked.content[0].text,/已完成预检.*17 位/);
  assert.match(twoStepChecked.content[0].text,/尚未求解.*可行性.*最优性/);

  const badTopName=await f.call({...hybrid,name:'top_level_not_allowed'});
  assert.equal(badTopName.status,'blocked');
  assert.equal(badTopName.blockers[0].code,'input_invalid');
});

test('WorkBuddy SIT modeling resource matches SIT modeling guide and never leaks generic ask_user_question or prod capabilities', async t => {
  const { createSitHandler } = require('../scripts/workbuddy-sit.cjs');
  const home = sandbox(t);
  for (const allowHybridSubmit of [false, true]) {
    const handler = createSitHandler({
      env: { HOME: home, ISINGQ_API_KEY: 'prod-must-never-be-used' },
      fetch: async () => { throw Error('unexpected network call'); },
      build: 'test',
      allowHybridSubmit,
    });
    const guide = (await handler({ method: 'tools/call', params: { name: 'isingq_modeling_guide_get', arguments: {} } })).structuredContent.data;
    const resource = await handler({ method: 'resources/read', params: { uri: 'isingq://modeling/qubo' } });
    const raw = resource.contents[0].text;
    const parsed = JSON.parse(raw);
    assert.doesNotMatch(raw, /ask_user_question/, `allowHybridSubmit=${allowHybridSubmit} must not leak generic ask_user_question`);
    assert.equal(parsed.capabilities.hybrid_environment, 'sit');
    assert.equal(parsed.capabilities.cloud_environment, 'sit');
    assert.equal(parsed.capabilities.hybrid_submit, allowHybridSubmit);
    assert.equal(parsed.capabilities.confirm_payment, allowHybridSubmit);
    assert.equal(parsed.capabilities.preparation_only, !allowHybridSubmit);
    assert.equal(parsed.capabilities.qubo_solve, false);
    assert.deepEqual(parsed.steps, guide.steps);
    assert.equal(parsed.or_model_workflow, guide.or_model_workflow);
    assert.deepEqual(parsed, guide);
  }
});
