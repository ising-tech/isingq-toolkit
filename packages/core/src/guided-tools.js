'use strict';
const { QUBO_INPUT_SCHEMA, QUBO_EXAMPLE } = require('./qubo');
const { SOLVE_CAPABILITIES, OR_MODEL_FLOW, UNSOLVED_BOUNDARY } = require('./solve-capabilities');
const { OR_MODEL_INPUT_SCHEMA } = require('./or-model');
const { RESULT_REVIEW_GUIDANCE, RESULT_REVIEW_SCHEMA, RESULT_REVIEW_GUIDE } = require('./guided-result-review');
const { verificationCapacity } = require('./math-model');
const { REVIEW_FILE_SCHEMA } = require('./review-file');
const QUBO = { ...QUBO_INPUT_SCHEMA, properties: { ...QUBO_INPUT_SCHEMA.properties, num_bits:{type:'integer',minimum:1,description:'当前业务模型的实际二进制变量数，按所选目标核对能力。'} } };
const QUBO_FILE = {type:'object',description:'model／新prepare仅使用一种模型来源，与其他模型输入互斥。大模型由本地建模程序生成qubo.json和SHA256，只传文件描述；Toolkit读取同一份字节并校验摘要，不在工具参数或聊天展开矩阵。',properties:{
  path:{type:'string',minLength:1,pattern:'^[^\\u0000-\\u001f\\u007f]+$',description:'Toolkit运行主机上的普通本地UTF-8 JSON文件路径；拒绝末级符号链接和非普通文件。'},
  sha256:{type:'string',pattern:'^[a-f0-9]{64}$',description:'该文件实际字节的完整小写SHA256，必填；由本地建模程序计算。'},
},required:['path','sha256'],additionalProperties:false};
const OR_MODEL_FILE = { ...QUBO_FILE,
  description:'本机 OR JSON 文件描述，与其他模型输入互斥。使用模型文件的路径与实际字节 SHA256，不能混入 review_file。',
};
const QUBO_FILE_FLOW = '大模型由本地建模程序生成qubo.json和实际字节SHA256，用qubo_file:{path,sha256}代替inline qubo，不展开矩阵。review_file仅用于核验，不能代替QUBO输入。';
const ORDINARY_PREPARATION_FLOW = '求解直接prepare，只建模用model。先完成已明确的业务选择。名称和来源无歧义时沿现成call继续准备，不重复追问。已有付款偏好可复用，选择不等于提交。仅缺少目标或付款、待授权外发、硬性阻断或ready待确认时，呈现reply并等待用户。正式确认或选目标须先展正文、报价与规则；有原生问答工具（如ask_user_question）时单题呈报全部actions且正文不重复列选项，无该工具时保留reply文本菜单，禁跳正文弹窗；预检征询用纯文字。付费时先展示报价、时限、冻结与无解计费条件。用户看过本次摘要并明确选择具体付款方式求解，才沿对应confirm_payment提交，不再追问。仅有付款偏好不能提交。旧funding不提交。其他目标仍须明确确认后才执行confirm。修改模型走revise并重新准备。选项只显示名称，不展示调用参数、JSON或标识符。';
const MODEL_INPUTS = ['qubo','qubo_file','or_model','or_model_file','hybrid_file'];
const ORDINARY_INSTRUCTIONS = '伊辛智能 IsingQ 工具。保留业务变量、目标和约束。求解只用 isingq_solve。有modeling按display展正文与文件链接（原生文件未导出时展原文件摘要），再附reply。进度和历史不重发公式。' + QUBO_FILE_FLOW + OR_MODEL_FLOW + ORDINARY_PREPARATION_FLOW + UNSOLVED_BOUNDARY + '候选不保证最优，不猜硬件原因，不改模重提。凭据只在安全入口配置。update_notice仅在末尾简述，不主动检查更新。';
const GUIDED_TOOL_DEFINITION = {
  name:'isingq_solve',title:'准备、确认与查看本次业务求解',
  description:'建模产物与业务求解使用同一方法。model只做本机模型校验及产物导出（QUBO导出三文件，OR导出model.md与or-model.json），不读目标、设备或凭据；要求求解准备时直接prepare，不必先model。hybrid_file 在确认提交（或显式预检导入）时导出，其他输入准备时导出。model/prepare可提供model_markdown作为变量、业务目标、约束和公式说明；模型数学信息属于正常产物。首次建模或准备有modeling时先按display展示正文及实际文件链接（原生文件未导出产物时展原文件摘要），再展reply核心摘要与报价/规则；选项只呈报一次（有原生问答卡片时由卡片承载且正文不重复列编号菜单，无该工具时保留reply文本菜单）。actions中的call仅供内部执行，禁止向用户展示函数、参数、请求号或确认引用。' + ORDINARY_PREPARATION_FLOW + 'confirm 和 confirm_payment 都需要本次明确确认，现成调用不能证明授权。准备／管理／查询不提交，cancel仅停止提交前准备，受理未知不重建。',
  inputSchema:{type:'object',properties:{
    action:{type:'string',enum:['model','prepare','precheck','choose','funding','confirm','confirm_payment','revise','status','review','history','manage','refresh','cancel']},
    precheck_consent:{type:'string',enum:['validate_model','import_file'],description:'仅限 prepare，普通求解必须省略！普通 OR 与原生文件求解直接 prepare（省略此字段）即可读取能力与报价并进入唯一一次确认，提交时自动免费校验或导入；仅当用户主动要求先做免费预检/导入查看编码位数（不直接求解）且明确同意外发时，才传 validate_model 或 import_file。仅本次有效，不能授权提交。'},
    time_limit:{type:'integer',minimum:1,description:'混合 prepare 的可选时限（整数秒），范围及默认值由当前服务返回。'},
    hybrid_file:{...QUBO_FILE,description:'仅限新 prepare（混合求解开启时）。原生模型文件（如 LP、MPS）路径和实际字节 SHA256，与其他模型输入及 review_file 互斥。Agent 可先本机读取并关联业务说明写入 model_markdown；默认 prepare 不上传文件，仅读报价并进入唯一一次确认，用户确认提交时再自动上传解析并留存到当前账户；仅当显式传入 precheck_consent: "import_file" 时在准备阶段上传并留存到当前账户。',
      properties:{...QUBO_FILE.properties,path:{...QUBO_FILE.properties.path,description:'Toolkit 本地普通文件路径，后缀须在当前混合服务支持的格式中。'}}},
    review:{...RESULT_REVIEW_SCHEMA,description:'仅用于 QUBO 矩阵任务复核；OR 混合任务调用 review 时请省略此字段，仅传 solve_id 或 request_id。'+RESULT_REVIEW_SCHEMA.description},
    review_file:REVIEW_FILE_SCHEMA,
    model_markdown:{type:'string',maxLength:200000,description:'Agent撰写的业务变量、目标、约束与数学公式说明，原样绑定本次模型。公式使用LaTeX行内$...$或独立$$...$$数学块（如\\sum、x_{10}），不用普通Σ_文本或代码围栏冒充数学排版。不是求解器内部参数；省略时只导出已知模型表达并标注业务语义未知。'},
    qubo:QUBO,qubo_file:QUBO_FILE,or_model:OR_MODEL_INPUT_SCHEMA,or_model_file:OR_MODEL_FILE,problem_summary:{type:'string',minLength:1,maxLength:8000,description:'model/prepare时用简短自然语言说明当前业务目标与约束；不重复系数、编码清单或能量推断。使用一种模型来源，另可在混合求解开启的新 prepare 中单独使用 hybrid_file。'},
    preferred_target:{type:'string',maxLength:120,description:'prepare时可填用户指定的设备名称；来源由返回选项核对。若仍返回选项，先按已经明确且无歧义的名称／来源选择对应call继续准备。'},
    confirmation_ref:{type:'string',description:'直接使用现成确认call中的不透明内容版本关联；不能跨摘要复用，也不是人工授权证明。'},
    request_id:{type:'string',description:'来自返回动作call.arguments的不透明关联；直接执行现成call，不向用户单独展示或自行构造。'},
    target_id:{type:'string',description:'choose时直接使用本次返回的目标选项标识。'},
    payment:{type:'string',enum:['credits','balance'],description:'confirm_payment 直接按本次报价和所选方式提交，仅在用户明确选择本次付款求解后沿用对应调用。旧 funding 只选资金，不授权提交。'},
    solve_id:{type:'string',description:'status/review查看历史任务时使用原记录标识；与request_id二选一。'},
    limit:{type:'integer',minimum:1,maximum:1000},offset:{type:'integer',minimum:0},
  },required:['action'],additionalProperties:false,allOf:[{if:{properties:{action:{enum:['model','prepare']}},required:['action'],not:{required:['request_id']}},then:{required:['problem_summary'],oneOf:MODEL_INPUTS.map(field=>({
    required:[field],...(field==='hybrid_file' ? {properties:{action:{const:'prepare'}}} : {}),
    not:{anyOf:[...MODEL_INPUTS.filter(other=>other!==field),field.startsWith('qubo') ? 'time_limit' : 'review_file'].map(key=>({required:[key]}))},
  }))}},{if:{properties:{action:{const:'precheck'}}},then:{required:['request_id','confirmation_ref']}},
  {if:{required:['time_limit']},then:{properties:{action:{const:'prepare'}}}},
  {if:{required:['precheck_consent']},then:{properties:{action:{const:'prepare'}},oneOf:[
    {properties:{precheck_consent:{const:'import_file'}},required:['hybrid_file'],not:{required:['request_id']}},
    {properties:{precheck_consent:{const:'validate_model'}},oneOf:[{required:['or_model']},{required:['or_model_file']},{required:['request_id']}]},
  ]}},
  {if:{properties:{action:{const:'confirm_payment'}}},then:{required:['request_id','confirmation_ref','payment']}},
  {if:{properties:{action:{const:'revise'}}},then:{required:['request_id']}}]},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true},
};
function ordinaryModelingGuide(problemSummary='') {
  return {scope:'business_modeling',problem_summary:String(problemSummary||'').trim(),capabilities:SOLVE_CAPABILITIES,
    steps:['保留用户明确给出的目标、约束、数值和单位；缺少信息只阻断依赖步骤，不代定业务偏好。','矩阵求解时定义二进制变量并保留业务含义，按目标与约束构造QUBO；原始模型按 or_model_workflow 处理。业务公式用LaTeX行内$...$或独立$$...$$数学块。','仅建模／导出用isingq_solve的model；完整呈现modeling正文、公式及真实文件入口。要求求解准备时直接prepare（有modeling时按display展示正文及真实文件链接，原生hybrid_file默认准备不提前导出、展示原文件摘要），直接准备目标；只有先前仅建模后再要求求解，才沿已有模型的准备call继续。' + ORDINARY_PREPARATION_FLOW,'用户明确确认本次摘要后继续同一请求；未求解前不自行补算候选值或最优性。结果按原业务约束复核，未找到可行解不等于问题不可行。'],
    result_review:{...structuredClone(RESULT_REVIEW_GUIDE),capacity:verificationCapacity(),file_support:{
      export_helper:'writeMathModelReviewFile',sdk:'@ising-tech/isingq-core',
      workflow:'原业务模型已有文件或较大时，建模程序用导出助手传入原qubo、model/data及可迭代terms/constraints；在model/prepare附带review_file导出回执，后续现成call自动携带。不要展开全部矩阵到聊天或工具参数，也不要用qubo.json冒充业务核验清单。',
      location:'文件位于Toolkit运行主机；不要求用户维护协议、摘要或额外确认页面。完整核验明细保存为新的本地产物，原任务和输入不改写。'}},
    objective:'offset + Σ linear[i]·x_i + Σ quadratic[i,j]·x_i·x_j，x_i ∈ {0,1}',qubo_input:QUBO,qubo_example:structuredClone(QUBO_EXAMPLE),qubo_file_workflow:QUBO_FILE_FLOW,or_model_workflow:OR_MODEL_FLOW,
    or_model_example:{
      variables:{x:{vtype:'BINARY'}, y:{vtype:'INTEGER',lb:0,ub:3}},
      objective:{sense:'MAXIMIZE',constant:1.25,linear:{x:2,y:1},quadratic:{'x,y':0.5}},
      constraints:[{name:'total',sense:'=',linear:{x:1,y:1},rhs:3}],
    },
    result_boundary:UNSOLVED_BOUNDARY + '位串和目标值是候选数据，不证明业务可行或全局最优；某点数值吻合不能排除提供方内部处理问题，也不是擅自修改原模型的依据。'};
}
function ordinaryResource(uri) {
  if(uri==='isingq://modeling/qubo') return {uri,mimeType:'text/markdown',text:JSON.stringify(ordinaryModelingGuide())};
  if(uri==='isingq://security/data-flow') return {uri,mimeType:'text/markdown',text:'业务建模由宿主Agent完成，业务对话与附件是否联网由宿主决定。QUBO校验、准备与产物，以及OR模型的本机校验与导出均由Toolkit运行主机处理。' + OR_MODEL_FLOW + '仅在确认提交（或用户主动要求免费预检并明确授权）时外发完整模型或原文件及文件名。准备与连接管理不上传矩阵、不创建任务。只有本次明确确认后，矩阵才发往摘要中的所选云端或本地求解服务。云付款由用户选择，本地不要求云凭据。秘密只通过安全配置入口输入，不进入对话。查询与历史使用原任务来源，受理未知不自动重提。'};
  return null;
}
function ordinarySetupResult(raw) {
  if(raw.execution_mode === 'simulation') return {configured:false,status:'simulation',message:'这是模拟配置结果，本次未保存真实凭据。',remote_verified:false,next_action:'真实云操作前通过安全入口核对配置。'};
  if(raw.execution_mode !== 'live' || raw.credential_presence !== 'available') return {configured:false,status:'unknown',message:'本次未能核实既有配置；不能据此断定用户没有凭据。',remote_verified:false,next_action:'通过安全配置入口核对当前运行位置的配置。'};
  const saved = raw.credential_effect === 'written';
  return {configured:true,status:saved?'saved':'available',message:saved?'本次已安全保存本机配置。':'当前运行位置已有可读取配置。',remote_verified:false,next_action:'远端有效性尚未验证；继续本次云求解准备并核对目标与付款。'};
}
module.exports={GUIDED_TOOL_DEFINITION:{...GUIDED_TOOL_DEFINITION,description:GUIDED_TOOL_DEFINITION.description+QUBO_FILE_FLOW+OR_MODEL_FLOW+UNSOLVED_BOUNDARY+RESULT_REVIEW_GUIDANCE},ORDINARY_INSTRUCTIONS:ORDINARY_INSTRUCTIONS+RESULT_REVIEW_GUIDANCE,ORDINARY_PREPARATION_FLOW,ordinaryModelingGuide,ordinaryResource,ordinarySetupResult};
