'use strict';

// Used only by the isolated, network-disabled WorkBuddy test launcher. No
// public tool argument selects this view or changes a live confirmation.
const {createHandler,McpProtocolError}=require('../src/server');
const {GuidedSolve,present}=require('../packages/core/src/guided-solve');

const tools=new Set(['isingq_solve','isingq_modeling_guide_get','isingq_knowledge_get']);
const allowed=new Set(['model','prepare','precheck','choose','funding','status','refresh','cancel','history']);
const instructions='只做离线演示。先展示本次建模说明和文件链接，再展示 reply。选项只展示一次，只写名称。不要展示调用参数、标识符、JSON 或工具代码。检查通过后结束，不再询问是否提交，不切换服务。';

function completed(output,args) {
  const {target,capacity,model_variables:count,or_summary:or}=output.summary;
  let detail;
  if (or) {
    detail='混合模型有 '+or.variable_count+' 个变量、'+or.constraint_count+' 条约束，已完成模拟预检。';
  } else {
    const label=target.location==='本地' ? '模拟设备' : '模拟云端机型';
    const limit=capacity.maximum==null ? '未提供规模上限' : '最多支持 '+capacity.maximum+' 个';
    detail='模型有 '+count+' 个二进制变量，'+label+' '+target.name+' '+limit+'。';
  }
  return {status:'ready',ready:true,actions:[],modeling:output.modeling ? {...output.modeling,display:args.action==='status'?'files_only':'full'} : undefined,
    reply:['离线模拟检查通过。',detail,'本次测试已完成，未提交求解，不占用真实设备，也不会扣费。'].join('\n')};
}

function previewView(output,args) {
  if (output.status==='ready' && output.ready) return completed(output,args);
  const actions=(output.actions||[]).filter(item=>allowed.has(item.action)).map(item=>{
    if(item.action==='precheck')return {...item,label:'继续模拟预检'};
    if(item.action==='cancel')return {...item,label:'结束测试'};
    return item;
  });
  const hybrid=output.summary?.model_kind==='or_model';
  const preview=present({...output,actions},args);
  if(output.status==='needs_precheck' || output.status==='needs_payment') {
    const prompt=output.status==='needs_precheck' ? '模型已准备好。要在本机模拟预检吗？模型不会上传。'
      : (hybrid?'模拟预检通过。':'已选择模拟机型 '+output.summary.target.name+'。')+'请选择要测试的付款方式，不会扣费。';
    preview.reply=[prompt,...preview.actions.map((item,i)=>(i+1)+'. '+item.label)].join('\n');
    delete preview.notice;
  } else if (output.status==='cancelled') {
    preview.reply='本次离线测试已结束，未提交求解。';
    preview.actions=[];
    delete preview.notice;
  } else {
    preview.reply='离线模拟 · '+preview.reply;
  }
  return preview;
}

function createPreviewHandler(service,build) {
  const guided=new GuidedSolve(service);
  const handle=createHandler({guideSolve:async args=>previewView(await guided.dispatch(args),args)});
  return async request=>{
    const {method,params}=request;
    const name=params?.name;
    if(method==='tools/call'){
      const a=params?.arguments||{};
      if(!tools.has(name)||(name==='isingq_solve' && (!allowed.has(a.action)||Object.keys(a).some(k=>k.endsWith('_file'))))){
        throw new McpProtocolError(-32602,'离线测试只接受示例模型，不能提交任务或管理设备。');
      }
    }
    const result=await handle(request);
    if(method==='initialize'){
      result.serverInfo.name='isingq-flow-test';
      result.serverInfo.title='IsingQ 新流程 · 离线测试';
      result.instructions=instructions;
    }
    if(method==='tools/list') {
      result.tools=structuredClone(result.tools.filter(t=>tools.has(t.name)));
      const solve=result.tools.find(t=>t.name==='isingq_solve');
      solve.description='用 OR 或 QUBO 示例测试建模与求解准备。'+instructions;
      const schema=solve.inputSchema;
      schema.properties.action.enum=schema.properties.action.enum.filter(a=>allowed.has(a));
      for(const k of Object.keys(schema.properties))if(k.endsWith('_file')||k==='review')delete schema.properties[k];
      schema.properties.problem_summary.description='用一句话说明业务目标与约束。新建时提供 or_model 或 qubo。';
      schema.properties.confirmation_ref.description='仅供模拟预检内部续接，不在聊天中展示。';
      schema.allOf[0].then.oneOf=[{required:['or_model']},{required:['qubo'],not:{required:['time_limit']}}];
    }
    if(method==='tools/call'&&result.structuredContent?.data){
      const payload=structuredClone(result.structuredContent);
      const d=payload.data;
      if(name!=='isingq_solve')d.offline_preview='isingq-flow-test / '+build;
      if(name==='isingq_modeling_guide_get'){
        for(const caps of [d.capabilities,payload.runtime_identity?.capabilities]){
          if(caps)Object.assign(caps,{hybrid_submit:false,confirm_payment:false,hybrid_file:false,or_model_file:false});
        }
        d.steps=['选择 OR 或 QUBO 示例。未求解时不推算候选值。',instructions];
        d.or_model_workflow='使用 or_model，征得同意后在本机模拟预检和付款选择。';
        delete d.qubo_file_workflow;
      }
      result.structuredContent=payload;
      // Keep callbacks available to text-only clients during real choices.
      // At the preview endpoint no continuation is needed in either channel.
      const terminal=name==='isingq_solve' && ['ready','cancelled'].includes(d.status);
      const text=terminal ? [d.modeling?.markdown,d.modeling?.files_markdown,d.reply].filter(Boolean).join('\n\n')
        : JSON.stringify(name==='isingq_solve'? d:payload);
      result.content=[{type:'text',text}];
    }
    return result;
  };
}
module.exports={createPreviewHandler};
