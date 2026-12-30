'use strict';

// The WorkBuddy SIT connection defaults to preparation-only checks.
// Only explicit process-level opt-in ({ allowHybridSubmit: true }) enables
// single-step paid OR/native hybrid submission and status/review/history on SIT.
const path=require('node:path');
const fs=require('node:fs');
const {AsyncLocalStorage}=require('node:async_hooks');
const http=require('undici');
const {createHandler,SolverService,McpProtocolError}=require('../src/server');
const {GuidedSolve}=require('../packages/core/src/guided-solve');
const {SolverProfileStore}=require('../packages/core/src/solver-profiles');
const {SolveStore,apiKey,roots}=require('../packages/core/src/store');
const {CloudCatalogClient,CLOUD_ENVIRONMENTS}=require('../packages/core/src/cloud-target');
const {LocalSolverTransport}=require('../packages/core/src/local-target');
const {fail}=require('../packages/core/src/hybrid-client');
const {displayInstructions,formatSolveResult}=require('./workbuddy-display.cjs');

const origin=CLOUD_ENVIRONMENTS.sit.api_base_url;
const taskPrefix=origin+'/tasks/';
const taskIdPattern=/^[0-9a-f]{32}$/;
const actionScope=new AsyncLocalStorage();
const verifiedContext=Symbol('workbuddy-sit-action-context');
const connectionName='isingq-flow-test';
const tools=new Set(['isingq_knowledge_get','isingq_modeling_guide_get','isingq_solve']);
const prepActions=new Set(['model','prepare','choose','precheck','funding','refresh','status','revise','cancel','history']);
const submitActions=new Set([...prepActions,'confirm_payment','review']);

const prepInstructions='此连接仅做真实伊辛云 SIT 求解前检查，按实际目录展示设备、时限与正式报价数字一次，勿称仅供参考，不编造结果，仅在用户明确选择本地设备后探测该设备。'
  +'仅在用户已明确授权本次向伊辛云 SIT 外发完整模型或原文件时，prepare 才传 precheck_consent 自动预检（validate_model 或 import_file），授权仅限本次。'
  +'修改模型沿 revise 结束原准备并另建新请求。检查通过后只给文件、校验状态和报价，不询问、不提议试跑或付款，不提交、不扣费、不改投其他服务。';

const submitInstructions='此连接仅允许 OR 或原生导入模型向伊辛云 SIT 提交真实混合求解任务，云矩阵和本地设备仍只做准备检查，不提交、不扣费、不修改设置。'
  +'普通混合求解直接 prepare（省略 precheck_consent）仅读能力与实时报价并进入唯一一次确认，不提前上传模型；仅当用户主动要求先做免费预检或导入预览且明确同意本次外发时，prepare 才传 precheck_consent（validate_model 或 import_file）。'
  +'按实际目录展示设备、时限、正式报价数字及混合任务提交时先免费校验/导入（原生文件留存账户）再冻结、可行解/证明不可行/正式限时无解按报价结算、失败或允许取消解冻提醒一次（不对矩阵或本地任务宣称冻结），勿称仅供参考，不编造结果，仅在用户明确选择本地设备后探测该设备。'
  +'当用户只要校验或禁止提交时，预检后只给文件、校验状态和报价，不询问、不提议试跑或付款。'
  +'仅在用户看过本次完整报价并明确选择具体付款方式求解后，才沿本次返回的 confirmation_ref 调用 confirm_payment 一次提交。历史偏好、只看报价、同意外发、快捷建议及含糊的“继续”“提交”“测试”都不能当作提交授权。'
  +'禁止旧 confirm、不自动换支付、不提示或执行补付、禁止访问生产或任意地址及修改配置。提交后用 status、review、history 查看进度、按原 OR 模型复核和查看历史（历史未结算或待核实记录不提示补付），修改模型沿 revise 结束原准备并另建新请求。';

const solveUsage='model 仅本机导出，prepare 用 or_model、or_model_file、hybrid_file、qubo、qubo_file 之一，模型名只放 or_model.name，勿传顶层 name，仅指定矩阵设备时传 preferred_target。';

const baseRoutes=new Map([
  ['GET '+origin+'/public/computer-types','catalog'],
  ['GET '+origin+'/tasks/hybrid-capabilities','capabilities'],
  ['POST '+origin+'/tasks/validate-hybrid','validate'],
  ['POST '+origin+'/tasks/import-hybrid','import'],
]);

function routeKind(method,url,hybridSubmit) {
  if(typeof method!=='string'||typeof url!=='string')return null;
  const base=baseRoutes.get(method+' '+url);
  if(base)return base;
  if(hybridSubmit) {
    if(method==='POST'&&url===origin+'/tasks/create-hybrid')return 'create';
    if(method==='GET'&&url.startsWith(taskPrefix)&&taskIdPattern.test(url.slice(taskPrefix.length)))return 'detail';
  }
  return null;
}

function actionAllowsRoute(context,kind,hybridSubmit) {
  if(!context||context[verifiedContext]!==true||context.tool!=='isingq_solve'||context.hybridSubmit!==hybridSubmit)return false;
  switch(context.action) {
    case 'prepare':
      if(kind==='catalog'||kind==='capabilities')return true;
      if(kind==='validate')return context.precheckConsent==='validate_model';
      if(kind==='import')return context.precheckConsent==='import_file';
      return false;
    case 'choose': return kind==='catalog';
    case 'precheck': return context.hasRequestId&&context.hasConfirmationRef&&(kind==='validate'||kind==='import');
    case 'funding': return kind==='catalog'||(!hybridSubmit&&kind==='capabilities');
    case 'refresh': return kind==='catalog'||kind==='capabilities';
    case 'confirm_payment':
      return hybridSubmit&&context.hasRequestId&&context.hasConfirmationRef
        &&['credits','balance'].includes(context.payment)&&(kind==='capabilities'||kind==='validate'||kind==='import'||kind==='create');
    case 'status': return hybridSubmit&&(context.hasRequestId!==context.hasSolveId)&&kind==='detail';
    default: return false;
  }
}

function sitFetch(fetch,{allowHybridSubmit=false}={}) {
  const hybridSubmit=allowHybridSubmit===true;
  return (url,options)=>{
    const kind=routeKind(options?.method,url,hybridSubmit);
    const context=actionScope.getStore();
    if(!kind||!actionAllowsRoute(context,kind,hybridSubmit)) {
      throw Error(hybridSubmit
        ? 'SIT 混合提交入口禁止访问该地址或执行该操作。'
        : 'SIT 检查入口禁止访问该地址或创建、支付任务。');
    }
    return fetch(url,{...options,credentials:'omit',redirect:'error'});
  };
}

function sitKey(env,config) {
  if(env.ISINGQ_SIT_API_KEY?.trim())return env.ISINGQ_SIT_API_KEY;
  const file=path.join(roots(config).config,'api-key');
  try {
    const st=fs.lstatSync(file);
    if(!st.isFile()||fs.realpathSync(file)!==file
      ||(process.platform!=='win32' && (st.uid!==process.getuid() || (st.mode & 0o077)!==0)))throw Error('unsafe');
    // Only the isolated config root is passed. No production key lookup.
    return apiKey(config);
  } catch {
    fail('hybrid_credentials_required','请在本机运行 setup-sit.command 配置独立 SIT Key，然后刷新报价。不要在对话中发送 Key。');
  }
}

function createSitHandler({env=process.env,fetch=http.fetch,build='local',dataHome,allowHybridSubmit=false}={}) {
  const hybridSubmit=allowHybridSubmit===true;
  const allowedActions=hybridSubmit ? submitActions : prepActions;
  const instructions=hybridSubmit ? submitInstructions : prepInstructions;
  const home=fs.realpathSync(env.HOME);
  const config={HOME:home,XDG_CONFIG_HOME:path.join(home,'.config','isingq-sit')};
  const environment={...config,ISINGQ_HYBRID_ENV:'sit',
    XDG_DATA_HOME:dataHome || path.join(home,'.local','share','isingq-workbuddy-sit')};
  Object.defineProperty(environment,'ISINGQ_SIT_API_KEY',{get:()=>sitKey(env,config)});
  const cloud=sitFetch(fetch,{allowHybridSubmit:hybridSubmit});
  const service=new SolverService({store:new SolveStore(environment),transport:{},targetOptions:{
    environment,environments:{sit:CLOUD_ENVIRONMENTS.sit},
    profileStore:new SolverProfileStore({HOME:home,XDG_CONFIG_HOME:env.XDG_CONFIG_HOME}),
    catalogClientFactory:()=>new CloudCatalogClient({baseUrl:origin,fetch:cloud}),
    cloudTransportFactory:()=>{throw Error('SIT 测试连接不创建矩阵任务。');},
    localTransportFactory:({profile_id:id,revision,name,api_base_url,web_base_url,contract})=>{
      const profile={id,revision,name,api_base_url,web_base_url,contract};
      const transport=new LocalSolverTransport({profile,environment,fetch:(url,opts)=>{
        if(opts.method!=='POST'||!['config','runtime','status'].some(k=>url===profile.api_base_url+'/api/device/'+k))
          throw Error('只允许查询已选设备的配置和状态。');
        return fetch(url,opts);
      }});
      return {probe:()=>transport.probe()};
    },
    hybridFetch:cloud,
  }});
  const guided=new GuidedSolve(service,{sitPreparationOnly:true,allowHybridSubmit:hybridSubmit});
  const handle=createHandler({guideSolve:args=>guided.call(args)});
  const adaptSitGuide=(data,extraCaps=[])=>{
    for(const cap of [data.capabilities,...extraCaps].filter(Boolean)){
      delete cap.hybrid_blocker;
      Object.assign(cap,{hybrid_environment:'sit',hybrid_prepare:true,hybrid_precheck:true,hybrid_file:true,
        hybrid_auto_precheck:true,hybrid_submit:hybridSubmit,confirm_payment:hybridSubmit,qubo_solve:false,
        preparation_only:!hybridSubmit,cloud_environment:'sit'});
    }
    data.connection={name:connectionName,build,api_base_url:origin};
    if(data.or_model_example && typeof data.or_model_example==='object'){
      data.or_model_example={name:'demo_or_model',...data.or_model_example};
      data.or_model_prepare_example={
        action:'prepare',
        problem_summary:'示例预算分配',
        or_model:structuredClone(data.or_model_example),
      };
    }
    data.steps=hybridSubmit
      ? ['核对业务目标、约束与输入来源。仅建模用 model，检查或混合求解用 prepare，模型名只放 or_model.name，勿传顶层 name。',
        '用户只要校验或禁止提交时，预检后只给文件、校验状态和正式报价数字一次，勿称仅供参考，不提议试跑或付款。',
        '仅 OR 或原生导入模型在用户看过本次报价并明确选择具体付款方式求解后经 confirm_payment 一次提交至伊辛云 SIT，快捷建议、“继续”“提交”、历史偏好或同意外发不能当作授权。提交后用 status、review、history，云矩阵和本地设备仍只做准备检查。']
      : ['核对业务目标、约束与输入来源。仅建模用 model，需要检查时用 prepare，模型名只放 or_model.name，勿传顶层 name。',
        '此连接只做真实伊辛云 SIT 求解前检查，按实际目录展示设备和正式报价数字一次，勿称仅供参考，检查通过后直接结束，不提交、不扣费。'];
    data.or_model_workflow=hybridSubmit
      ? 'OR JSON 用 or_model 或 or_model_file（模型名只放 or_model.name，勿传顶层 name），原生文件用 hybrid_file。普通混合求解 prepare 省略 precheck_consent，仅读能力与报价并直达单次确认，提交时自动先免费校验或导入（原生文件留存当前账户），失败或超限直接停止不扣费；仅当用户主动要求先免费预检且明确授权外发时才传 precheck_consent。准备或预检通过均尚未求解，无法判断可行性或最优性。明确选择具体付款方式求解后再用 confirm_payment 一次提交，快捷建议和“继续”“提交”不能当作授权，修改模型沿 revise 另建新请求。'
      : 'OR JSON 用 or_model 或 or_model_file（模型名只放 or_model.name，勿传顶层 name），原生文件用 hybrid_file。仅在用户明确授权本次外发时，prepare 才传 precheck_consent 自动预检，未授权的 prepare 只查能力和报价。预检通过仅代表校验与编码完成，尚未求解，无法判断可行性或最优性。修改模型沿 revise 另建新请求。';
    return data;
  };
  return async function sitHandler(request) {
    const name=request.params?.name;
    const args=request.params?.arguments;
    const action=args?.action;
    if(request.method==='tools/call' && (!tools.has(name)
      || (name==='isingq_solve' && !allowedActions.has(action)))) {
      throw new McpProtocolError(-32602, hybridSubmit
        ? '当前为伊辛云 SIT 混合求解入口，仅允许真实混合计划经单步 confirm_payment 提交及查询复核，禁止旧 confirm、其他提交入口或更改配置。'
        : '当前为伊辛云 SIT 准备检查入口，不能提交求解、扣费或更改配置。');
    }
    const result=request.method==='tools/call' && name==='isingq_solve'
      ? await actionScope.run({
          [verifiedContext]:true,
          tool:name,
          action,
          hybridSubmit,
          precheckConsent:args?.precheck_consent,
          payment:args?.payment,
          hasRequestId:typeof args?.request_id==='string'&&args.request_id.length>0,
          hasSolveId:typeof args?.solve_id==='string'&&args.solve_id.length>0,
          hasConfirmationRef:typeof args?.confirmation_ref==='string'&&args.confirmation_ref.length>0,
        },()=>handle(request))
      : await handle(request);
    if(request.method==='initialize'){
      result.serverInfo.name=connectionName;
      result.serverInfo.title=hybridSubmit ? 'IsingQ · SIT 混合求解' : 'IsingQ · SIT 求解前检查';
      result.instructions=instructions+displayInstructions;
    }
    if(request.method==='tools/list'){
      result.tools=structuredClone(result.tools.filter(tool=>tools.has(tool.name)));
      const solve=result.tools.find(t=>t.name==='isingq_solve');
      solve.description=solveUsage+instructions+displayInstructions;
      const props=solve.inputSchema.properties;
      props.action.enum=props.action.enum.filter(a=>allowedActions.has(a));
      if(!hybridSubmit){
        solve.inputSchema.allOf=solve.inputSchema.allOf.filter(rule=>rule.if?.properties?.action?.const!=='confirm_payment');
      }
      if(props.or_model){
        props.or_model.description='模型名只放在 or_model.name，不要传顶层 name。'+(props.or_model.description||'');
        if(props.or_model.properties?.name){
          props.or_model.properties.name.description='可选模型名，只能放在 or_model.name，不要传顶层 name。';
        }
      }
      if(props.precheck_consent){
        props.precheck_consent.description=hybridSubmit
          ? '仅限伊辛云 SIT 混合 prepare，普通混合求解必须省略。普通 OR 与原生文件求解直接 prepare（省略此字段）即可读取能力与报价并直达单次确认，提交时自动免费校验或导入；仅当用户主动要求先做免费预检或导入预览且明确同意本次向伊辛云 SIT 外发时，才传 validate_model 或 import_file。仅本次有效，不授权提交。'
          : '仅限伊辛云 SIT 只检查模式的 prepare。未获用户明确同意本次向伊辛云 SIT 外发模型或原文件时必须省略；仅在用户明确同意外发预检时，才传 validate_model 或 import_file。此连接仅做准备检查，不会提交或扣费。';
      }
      if(props.hybrid_file){
        props.hybrid_file.description=hybridSubmit
          ? '仅限伊辛云 SIT 混合新 prepare。原生模型文件（如 LP、MPS）路径和实际字节 SHA256，与其他模型输入及 review_file 互斥。Agent 可先本机读取并关联业务说明写入 model_markdown；默认 prepare 不上传，用户确认提交时再自动上传至伊辛云 SIT 解析校验并留存到当前账户；仅当显式传入 precheck_consent: "import_file" 时在准备阶段上传并留存到当前账户。'
          : '仅限伊辛云 SIT 只检查模式的新 prepare。原生模型文件（如 LP、MPS）路径和实际字节 SHA256，与其他模型输入及 review_file 互斥。未获外发授权时 prepare 仅读取能力与报价；获用户明确同意后经 precheck 或 precheck_consent 上传至伊辛云 SIT 做免费导入预检并留存到当前账户，不会提交求解或扣费。';
      }
      props.confirmation_ref.description=hybridSubmit
        ? '用于用户同意后的伊辛云 SIT 预检（precheck）或最终混合付款提交（confirm_payment），严格沿用本次返回引用，不跨摘要或给矩阵使用，引用本身不构成用户授权。'
        : '仅用于用户同意后的真实伊辛云 SIT 预检，沿用本次返回的引用。';
      props.payment.description=hybridSubmit
        ? '仅在用户看过本次完整报价并明确选择具体付款方式求解后经 confirm_payment 提交伊辛云 SIT 混合任务，快捷建议、“继续”“提交”、历史偏好或仅校验都不能当作授权。矩阵云目标的 funding 仍只核对报价且不会实际支付。'
        : '只核对用户选择的付款方式，不会实际支付。';
      if(hybridSubmit && props.solve_id){
        props.solve_id.description='status 或 review 查看和复核已提交的伊辛云 SIT 混合任务时使用原记录标识，与 request_id 二选一。';
      }
      delete props.review;
    }
    if(request.method==='resources/read' && request.params?.uri==='isingq://modeling/qubo' && Array.isArray(result.contents)){
      result.contents=result.contents.map(item=>{
        if(item?.uri!=='isingq://modeling/qubo' || typeof item.text!=='string') return item;
        const parsed=adaptSitGuide(JSON.parse(item.text));
        return {...item,text:JSON.stringify(parsed)};
      });
    }
    if(request.method==='tools/call' && !result.isError && result.structuredContent?.data) {
      if(name==='isingq_solve') return formatSolveResult(result,request);
      if(name==='isingq_modeling_guide_get'){
        const payload=structuredClone(result.structuredContent);
        adaptSitGuide(payload.data,[payload.runtime_identity?.capabilities]);
        result.structuredContent=payload;
        result.content=[{type:'text',text:JSON.stringify(payload)}];
      }
    }
    return result;
  };
}

function serveSit(build,{allowHybridSubmit=false}={}) {
  process.umask(0o077);
  const {runStdio}=require('../src/stdio-protocol');
  return runStdio({input:process.stdin,output:process.stdout,handle:createSitHandler({build,allowHybridSubmit:allowHybridSubmit===true})});
}

if (require.main===module) serveSit('local');
module.exports={createSitHandler,sitFetch,serveSit};
