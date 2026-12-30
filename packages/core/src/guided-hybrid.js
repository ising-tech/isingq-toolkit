'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { HybridClient, SIT, hybridBaseUrl, envTitle, digest, fail } = require('./hybrid-client');
const { isHybridRun, publicHybrid, startHybrid } = require('./hybrid-runs');
const { canRetrySubmission } = require('./solve-lifecycle');
const { hybridEnvironment } = require('./solve-capabilities');
const { isOrPlan } = require('./guided-model-artifacts');
const { paymentConfirmation, matchesPayment, paymentActions } = require('./guided-payment');

const action = (action,label,extra) => ({action,label,...extra});
const check = 'needs_precheck';
const BILLING_RULES = '提交时冻结所选余额或算力券。获得可行解、正式求解达到时限仍未找到可行解或证明不可行时按报价计费结算。执行失败或允许的取消会解冻。';

const planHybridEnv = plan => {
  if (plan.hybrid) return plan.hybrid.environment || 'sit';
  if (plan.hybrid_file) return plan.hybrid_environment || 'sit';
  return plan.hybrid_environment || null;
};
const hybridTarget = env => ({ name:'混合求解器', location:env === 'sit' ? '云端 SIT' : '云端' });

function hybridRunView(run, review = false) {
  const env = run.target?.environment;
  if (!['prod','sit'].includes(env)) fail('hybrid_response_invalid','原混合任务缺少有效环境信息。');
  const target = hybridTarget(env);
  const ref = { solve_id:run.solve_id };
  let status = run.status;
  if (status === 'submitting' || run.submission_outcome === 'unknown') status = 'submission_unknown';
  if (status === 'result_pending') status = run.billing === 'unpaid' ? 'payment_pending' : 'waiting_result';
  if (status === 'result_invalid') status = 'result_unavailable';
  if (status === 'succeeded') status = run.result ? (review ? 'result_reviewed' : 'candidate_ready') : 'no_solution';
  const notices = {
    paid:'云端记录显示已结算。',
    unpaid:'原任务为历史未结算记录，请在原账户核对原任务后再续查。本工具不会自动扣款或重提。',
    free:'云端记录显示未计费（免收或已解冻）。',
    pending:'云端记录显示费用已冻结，待结算核实。',
  };
  let notice = notices[run.billing] || '尚未核实结算状态。';
  if (status === 'queued' || status === 'running' || status === 'waiting_result') {
    notice += ' 任务仍在云端处理中，建议间隔约 5 秒后再查状态，避免连续高频轮询。';
  }
  if (status === 'failed') notice += ' 原任务未成功完成（云端状态 3 可能为执行失败或已取消，无法据此区分具体原因）。';
  if (status === 'no_solution') notice += run.conclusion === 'proven_infeasible'
    ? ' 云端报告已证明原模型不可行，无可交付解。' : ' 正式求解达到时限，未找到可行解，不能据此推断模型不可行。';
  if (run.result) notice += ' 已按原 OR 变量域、约束及目标复算，仍需核对业务语义。'
    + (run.result.provider_proven_optimal ? '云端报告有最优证明。' : '未核实全局最优性。');
  if (run.receipt_persistence) notice += run.receipt_persistence.instructions;
  if (review && !run.result) fail('review_not_ready','原混合任务暂无已结算且可核验的解，请继续查看原任务。');
  return { ...ref, status, notice, task:{ task_number:run.provider_task_id, target, status, model_kind:'or_model',
    billing_status:run.billing, has_deliverable:run.has_deliverable, conclusion:run.conclusion },
    ...(run.result ? { result:run.result } : {}),
    ...(review ? { review:{ status:'verified',scope:'original_or_model',objective:run.result.objective } } : {}),
    actions:[
      ...(run.result && !review ? [action('review','复核原 OR 模型',ref)] : []),
      action('status','继续查看原任务',ref), action('history','查看调用历史'),
    ] };
}

async function hybridStatus(service, raw) {
  try { return hybridRunView(await service.poll(raw.solve_id)); }
  catch (error) {
    const issue = error.guided ? {code:error.code,message:error.message}
      : {code:'hybrid_poll_failed',message:'无法更新原混合任务，请保留原记录并检查本机存储后续查。'};
    return { status:'blocked', ready:false, blockers:[issue], actions:[
      action('status','继续查看原任务',{solve_id:raw.solve_id}),action('history','查看调用历史'),
    ] };
  }
}

function canSubmitHybrid(owner, plan) {
  if (!owner.sitPreparationOnly) return !plan.sit_preparation_only && !plan.sit_hybrid_submit;
  return owner.allowHybridSubmit === true && plan.sit_preparation_only === true && plan.sit_hybrid_submit === true && isOrPlan(plan);
}
const needsSeparatePrecheck = (owner, plan) => owner.sitPreparationOnly && !canSubmitHybrid(owner, plan);

function basis(plan) {
  const env = planHybridEnv(plan);
  return digest({ state:plan.state, id:plan.request_id, environment:env, api_base_url:env ? hybridBaseUrl(env) : null,
    hybrid:plan.hybrid, model:plan.or_model, source:plan.hybrid_file,
    problem:plan.problem_summary, markdown:plan.model_markdown, files:plan.artifacts?.files, payment:plan.payment,
    ...(plan.sit_preparation_only ? { sit_preparation_only:true } : {}),
    ...(plan.sit_hybrid_submit ? { sit_hybrid_submit:true } : {}) });
}
const methods = caps => caps.creditEnabled ? ['credits','balance'] : ['balance'];
function transition(owner, plan, state) {
  plan.state = state;
  if (state === 'needs_payment' && canSubmitHybrid(owner, plan)) {
    plan.confirmation = paymentConfirmation(basis(plan),methods(plan.hybrid.caps),planHybridEnv(plan));
    return;
  }
  plan.confirmation = (state === check || (state === 'ready' && !owner.sitPreparationOnly))
    ? { ref:'confirm_' + crypto.randomUUID().replace(/-/g,''), basis:basis(plan) } : null;
}
function requireRef(plan, args, state) {
  if (plan.state !== state || !plan.confirmation?.ref || args.confirmation_ref !== plan.confirmation.ref
    || plan.confirmation.basis !== basis(plan)) {
    fail('hybrid_confirmation_changed','本次操作与已有模型、预检或报价不一致。请查看原请求，按当前内容重新确认。');
  }
}

function fileInfo(plan, caps, readBytes, env) {
  const filename = path.basename(plan.hybrid_file.path);
  const format = path.extname(filename).slice(1).toLowerCase();
  if (!caps.supportedFormats.includes(format)) fail('hybrid_format_invalid',envTitle(env) + '当前支持的文件格式为 ' + caps.supportedFormats.join('、') + '。请核对文件后重新准备。');
  const bytes = readBytes(plan.hybrid_file);
  if (!bytes.length || [...filename].length > 255 || filename.includes('\\')) fail('hybrid_file_invalid','请使用非空模型文件，文件名不可含反斜杠且不超过 255 个字符。');
  if (bytes.length > caps.maxUploadBytes) fail('hybrid_size_limit','原文件超过上传限制（bytes=' + bytes.length + ', maxUploadBytes=' + caps.maxUploadBytes + '）。请核对文件。');
  return { bytes, filename, format };
}

function updatePreparation(owner, plan, caps, client, readBytes) {
  const previous = plan.hybrid;
  if (previous && (previous.environment || 'sit') !== client.environment) {
    fail('hybrid_environment_mismatch','计划与当前混合求解环境不一致。请在原运行环境继续，或新建准备。');
  }
  let preflight = previous?.preflight;
  let pending_import = previous?.pending_import;
  if (pending_import && (previous.caps.schemaDigest !== caps.schemaDigest
    || previous.account !== client.account
    || (pending_import.account && pending_import.account !== client.account)
    || !plan.hybrid_file
    || pending_import.file_sha256 !== plan.hybrid_file.sha256)) {
    pending_import = undefined;
  }
  if (preflight && previous.caps.schemaDigest !== caps.schemaDigest) {
    if (preflight.modelId) fail('hybrid_precheck_changed','服务端模型规范已更新。请用原文件新建准备并重新授权导入，原快照仍保留。');
    preflight = undefined;
    plan.notice = needsSeparatePrecheck(owner, plan)
      ? '服务端模型规范已更新。再次发送原模型预检前需要重新授权。'
      : '服务端模型规范已更新，本次未提交。再次提交前请重新确认，提交时将按新规范重新免费校验。';
  }
  plan.hybrid_environment = client.environment;
  plan.hybrid = { environment:client.environment, api_base_url:client.baseUrl, caps, account:client.account,
    timeLimit:plan.time_limit ?? caps.defaultTimeLimit, preflight, ...(pending_import ? { pending_import } : {}) };
  plan.payment = null;
  checkLimits(plan,plan.hybrid,readBytes);
  transition(owner,plan,(preflight || !needsSeparatePrecheck(owner, plan)) ? 'needs_payment' : check);
}

function checkLimits(plan, h, readBytes) {
  const { caps,timeLimit,preflight } = h;
  if (!Number.isSafeInteger(timeLimit) || timeLimit < caps.minTimeLimit || timeLimit > caps.maxTimeLimit) {
    fail('hybrid_time_limit_invalid','时限须为 ' + caps.minTimeLimit + ' 到 ' + caps.maxTimeLimit + ' 的整数秒（time_limit=' + timeLimit + '）。请按范围重新准备。');
  }
  if (plan.hybrid_file && !preflight) {
    const info = fileInfo(plan,caps,readBytes,h.environment || 'sit');
    if (h.pending_import?.preflight && h.pending_import.preflight.bits > caps.maxEncodedBits) {
      fail('hybrid_size_limit','编码规模超过' + envTitle(h.environment || 'sit') + '上限（numBits=' + h.pending_import.preflight.bits + ', maxEncodedBits=' + caps.maxEncodedBits + '）。请核对原模型。');
    }
    return info;
  }
  if (!preflight?.modelId) {
    const bytes = Buffer.byteLength(JSON.stringify(plan.or_model));
    if (bytes > caps.maxFileBytes) fail('hybrid_size_limit','OR JSON 超过模型限制（bytes=' + bytes + ', maxFileBytes=' + caps.maxFileBytes + '）。请核对原模型。');
  }
  if (preflight && (preflight.bits > caps.maxEncodedBits || preflight.modelDigest !== plan.or_model_summary.model_sha256)) {
    fail('hybrid_precheck_changed','模型或编码上限已变化，请重新准备原模型并预检。');
  }
}

function prepareView(owner, plan, full = true, { readOnly = false, readOnlyNotice = null, priorModelShown = false } = {}) {
  const h = plan.hybrid;
  const s = plan.state;
  const env = planHybridEnv(plan) || (owner.sitPreparationOnly ? 'sit' : 'prod');
  const compactPreflight = Boolean((owner.sitPreparationOnly || env === 'prod') && !readOnly && priorModelShown && !plan.issue
    && (s === 'needs_payment' || s === 'ready'));
  const verifyModel = full && s !== 'cancelled';
  const rawModeling = plan.or_model ? owner.modelArtifacts.view(plan,{full:verifyModel}) : null;
  const modeling = rawModeling && (!verifyModel || compactPreflight) ? { ...rawModeling, display: 'files_only' } : rawModeling;
  const actions = [];
  const lines = [];
  const submittable = !readOnly && canSubmitHybrid(owner, plan);
  const combined = s === 'needs_payment' && submittable && Boolean(plan.confirmation?.refs) && plan.confirmation.basis === basis(plan);
  let localProfileCount = 0;
  if (!readOnly && !owner.sitPreparationOnly && env === 'prod' && s === 'needs_payment') {
    try {
      const listed = owner.service?.profileList?.();
      localProfileCount = Array.isArray(listed) ? listed.length : (listed?.profiles?.length || 0);
    } catch (_) {}
  }
  const hasReusableImport = Boolean(plan.hybrid_file && h?.pending_import?.preflight?.modelId
    && h.pending_import.file_sha256 === plan.hybrid_file.sha256
    && h.pending_import.schemaDigest === h.caps?.schemaDigest
    && (!h.pending_import.account || h.pending_import.account === h.account));
  const fileNoticeLine = () => (hasReusableImport
    ? '已导入原文件 ' + JSON.stringify(path.basename(plan.hybrid_file.path))
      + '（格式 ' + path.extname(plan.hybrid_file.path).slice(1).toUpperCase()
      + '，编码 ' + h.pending_import.preflight.bits + ' 位）。尚未求解，无法判断可行性或最优性。'
    : '待提交原文件 ' + JSON.stringify(path.basename(plan.hybrid_file.path))
      + '（格式 ' + path.extname(plan.hybrid_file.path).slice(1).toUpperCase() + '）。尚未求解，无法判断可行性或最优性。');
  const deferredSubmitLine = (targetLabel, caps) => plan.hybrid_file
    ? (hasReusableImport
      ? '提交时将复用本次已导入的模型（不重复上传原文件；若导出校验失败或超过 ' + caps.maxEncodedBits + ' 位编码上限将直接停止，不冻结扣费），通过后按上述报价创建任务。'
      : '提交时将先上传原文件至' + targetLabel + '免费解析校验并留存到当前账户（若解析失败或超过 ' + caps.maxEncodedBits + ' 位编码上限将直接停止，不冻结扣费），通过后按上述报价创建任务。')
    : '提交时将先发送完整模型至' + targetLabel + '免费校验（若校验失败或超过 ' + caps.maxEncodedBits + ' 位编码上限将直接停止，不冻结扣费），通过后按上述报价创建任务。';
  if (h?.caps && [check,'needs_payment','ready'].includes(s)) {
    const { caps,preflight } = h;
    if (readOnly) {
      lines.push('目标为' + (env === 'sit' ? '伊辛云 SIT ' : '伊辛云生产环境') + '混合求解器，时限 ' + h.timeLimit + ' 秒。');
      if (preflight) lines.push('已完成预检，编码 ' + preflight.bits + ' 位。尚未求解，无法判断可行性或最优性。');
    } else if (owner.sitPreparationOnly) {
      lines.push('目标为伊辛云 SIT 混合求解器，时限 ' + h.timeLimit + ' 秒。');
      if (s === check) {
        lines.push(plan.hybrid_file
          ? '可以把原文件 ' + JSON.stringify(path.basename(plan.hybrid_file.path)) + ' 上传到伊辛云 SIT 做免费预检并留存到当前账户吗？'
          : '可以把这份完整模型发到伊辛云 SIT 做免费预检吗？');
      }
      if (preflight) lines.push('已完成预检，编码 ' + preflight.bits + ' 位。尚未求解，无法判断可行性或最优性。');
      else if (s !== check) lines.push(plan.hybrid_file ? fileNoticeLine() : '尚未求解，无法判断可行性或最优性。');
      if (s !== check) lines.push('本次正式报价为余额 ' + caps.price.toFixed(2) + ' 元' + (caps.creditEnabled ? ' 或 ' + caps.creditCost + ' 张算力券。' : '，不支持算力券。')
        + BILLING_RULES);
      if (combined) lines.push(preflight
        ? (preflight.modelId ? '提交时将使用本次导入的模型。' : '提交时将发送已校验的完整模型。')
        : deferredSubmitLine('伊辛云 SIT ', caps));
      if (plan.payment) lines.push('付款来源为' + (plan.payment === 'credits' ? '算力券' : '账户余额') + '。');
      if (s === 'ready') lines.push(!submittable ? '预检不扣费。'
        : preflight ? (preflight.modelId ? '确认后将使用原导入记录创建任务。' : '确认后将发送已校验的完整模型创建任务。')
        : deferredSubmitLine('伊辛云 SIT ', caps));
    } else if (env === 'prod') {
      lines.push('目标为伊辛云生产环境混合求解器，时限 ' + h.timeLimit + ' 秒。');
      if (s === check) {
        lines.push(plan.hybrid_file
          ? '可以把原文件 ' + JSON.stringify(path.basename(plan.hybrid_file.path)) + ' 上传到伊辛云生产环境做免费预检并留存到当前账户吗？'
          : '可以把这份完整模型发到伊辛云生产环境做免费预检吗？');
      }
      if (preflight) lines.push('已完成预检，编码 ' + preflight.bits + ' 位。尚未求解，无法判断可行性或最优性。');
      else if (s !== check) lines.push(plan.hybrid_file ? fileNoticeLine() : '尚未求解，无法判断可行性或最优性。');
      if (s !== check) lines.push('本次报价为余额 ' + caps.price.toFixed(2) + ' 元' + (caps.creditEnabled ? ' 或 ' + caps.creditCost + ' 张算力券。' : '，不支持算力券。')
        + BILLING_RULES);
      if (combined) lines.push(preflight
        ? (preflight.modelId ? '提交时将使用本次导入的模型。' : '提交时将发送已校验的完整模型。')
        : deferredSubmitLine('伊辛云生产环境', caps));
      if (plan.payment) lines.push('付款来源为' + (plan.payment === 'credits' ? '算力券' : '账户余额') + '。');
      if (s === 'ready') lines.push(preflight
        ? (preflight.modelId ? '确认后将使用原导入记录创建任务。' : '确认后将发送已校验的完整模型创建任务。')
        : deferredSubmitLine('伊辛云生产环境', caps));
      if (s === 'needs_payment' && localProfileCount > 0) {
        lines.push('本机已配置本地求解器（不扣云端费用）。如需改用本地求解器，请改用 QUBO 矩阵路径准备。');
      }
    } else {
      lines.push('SIT 混合求解器（' + SIT + '），时限 ' + h.timeLimit + ' 秒。');
      if (s === check) lines.push((plan.hybrid_file
        ? '待发送原文件 ' + JSON.stringify(path.basename(plan.hybrid_file.path)) + '，导入后绑定当前账户。'
        : '待发送完整 OR JSON 进行预检。') + '请先明确同意模型外发。预检不会创建任务或扣费。');
      if (preflight) lines.push('已预检 ' + preflight.type + ' 模型，编码 ' + preflight.bits + ' 位。尚未求解，无法判断可行性或最优性。');
      else if (s !== check) lines.push(plan.hybrid_file ? fileNoticeLine() : '尚未求解，无法判断可行性或最优性。');
      if (s !== check) lines.push('本次报价为余额 ' + caps.price.toFixed(2) + ' 元' + (caps.creditEnabled ? ' 或 ' + caps.creditCost + ' 张算力券。' : '，不支持算力券。')
        + BILLING_RULES);
      if (combined) lines.push(preflight
        ? (preflight.modelId ? '提交时将使用本次导入的模型。' : '提交时将发送已校验的 OR 模型。')
        : deferredSubmitLine(' SIT ', caps));
      if (plan.payment) lines.push('付款来源为' + (plan.payment === 'credits' ? '算力券' : '账户余额') + '。');
      if (s === 'ready') lines.push(preflight
        ? (preflight.modelId ? '确认后将使用原导入记录创建任务。' : '确认后将发送已预检的 OR JSON 创建任务。')
        : deferredSubmitLine(' SIT ', caps));
    }
  }
  if (readOnly) {
    actions.push(action('history','查看调用历史'));
  } else {
    if (s === check) actions.push(action('precheck',
      owner.sitPreparationOnly ? '同意将模型发送至伊辛云 SIT 预检'
        : env === 'sit' ? '同意将模型发送至 SIT 预检' : '同意将模型发送至伊辛云生产环境预检',
      {confirmation_ref:plan.confirmation.ref}));
    if (combined) actions.push(...paymentActions(plan.confirmation));
    else if (s === 'needs_payment' && !submittable) actions.push(action('funding','选择付款来源',{payments:methods(h.caps)}));
    if (s === 'ready' && !owner.sitPreparationOnly) actions.push(action('confirm','确认按本次时限和报价创建混合任务',{confirmation_ref:plan.confirmation.ref}));
    if (s === 'cancelled' || s === 'submission_unknown') actions.push(action('history','查看调用历史'));
    else if (s === 'needs_payment' && (combined || !submittable)) actions.push(action('revise','修改模型'),action('cancel','暂不求解'));
    else actions.push(action('refresh','刷新能力及报价'),action('cancel','暂不提交'));
  }
  return { request_id:plan.request_id, status:combined ? 'ready' : s, ready:readOnly ? false : (combined || s === 'ready'), actions, modeling,
    ...(plan.or_model ? {summary:owner.summary(plan)} : {}),
    ...(plan.issue ? {blockers:[plan.issue]} : {}), notice:(readOnly ? [readOnlyNotice,...lines] : [plan.notice,...lines]).filter(Boolean).join('\n'),
    ...(readOnly ? { _read_only:true } : {}),
    ...(env === 'sit' ? { _hybrid_sit:true } : { _hybrid_prod:true }),
    ...(owner.allowHybridSubmit && submittable ? { _hybrid_submit:true } : {}) };
}

function hybridReadOnlyView(owner, plan, readOnlyNotice) {
  return prepareView(owner, plan, false, { readOnly:true, readOnlyNotice });
}

async function runPreflight(owner, plan, client, readBytes, precheckedFile = undefined) {
  const h = plan.hybrid;
  if (plan.or_model) owner.modelArtifacts.verify(plan);
  const file = precheckedFile !== undefined ? precheckedFile : checkLimits(plan,h,readBytes);
  const reusableImport = file && h.pending_import?.preflight?.modelId
    && h.pending_import.file_sha256 === plan.hybrid_file?.sha256
    && h.pending_import.schemaDigest === h.caps?.schemaDigest
    && (!h.pending_import.account || h.pending_import.account === client.account)
    ? h.pending_import : null;
  if (reusableImport && reusableImport.preflight.bits > h.caps.maxEncodedBits) {
    fail('hybrid_size_limit','编码规模超过' + envTitle(client.environment) + '上限（numBits=' + reusableImport.preflight.bits + ', maxEncodedBits=' + h.caps.maxEncodedBits + '）。请核对原模型。');
  }
  const { validated,preflight } = reusableImport
    ? { validated: reusableImport.validated, preflight: reusableImport.preflight }
    : file
      ? await client.importFile(file.bytes,file.filename,file.format,h.caps)
      : await client.validate(plan.or_model,h.caps);
  const prev = { preflight:h.preflight, or_model:plan.or_model, or_model_summary:plan.or_model_summary, artifacts:plan.artifacts };
  let written = null;
  try {
    h.preflight = preflight;
    if (file) {
      plan.or_model = validated.or_model;
      plan.or_model_summary = validated.summary;
      written = owner.modelArtifacts.export(plan);
    }
    owner.modelArtifacts.verify(plan);
    delete h.pending_import;
  } catch (error) {
    if (Array.isArray(written) && written.length && typeof owner.modelArtifacts.cleanupWritten === 'function') {
      owner.modelArtifacts.cleanupWritten(written);
    }
    h.preflight = prev.preflight;
    if (file && preflight?.modelId) {
      h.pending_import = {
        preflight,
        validated,
        file_sha256: plan.hybrid_file.sha256,
        schemaDigest: h.caps.schemaDigest,
        account: client.account,
      };
    }
    plan.or_model = prev.or_model;
    plan.or_model_summary = prev.or_model_summary;
    plan.artifacts = prev.artifacts;
    throw error;
  }
}

async function precheck(owner, plan, client, readBytes) {
  await runPreflight(owner,plan,client,readBytes);
  transition(owner,plan,'needs_payment');
}

const crossEnvNotice = (planEnv, currentEnv) => '该记录绑定' + envTitle(planEnv) + '，当前运行环境'
  + (currentEnv ? '为' + envTitle(currentEnv) : '未启用混合求解')
  + '，不能跨环境继续或提交。请在原运行环境继续，或新建准备。';

async function hybridFlow(owner, plan, args, readBytes) {
  const { engine,service } = owner;
  const priorModelShown = Boolean(args.request_id && plan.or_model);
  const full = args.action !== 'status' && args.action !== 'cancel' && plan.state !== 'cancelled';
  const finish = () => { owner.save(plan); return prepareView(owner,plan,full,{ priorModelShown }); };
  if (plan.state === 'cancelled') return prepareView(owner,plan,full);
  const planEnv = planHybridEnv(plan);
  const currentEnv = hybridEnvironment(engine.environment);
  if (plan.solve_id || ['submitting','submission_unknown'].includes(plan.state)) {
    const raw = plan.solve_id ? service.store.get(plan.solve_id) : owner.existing(plan);
    if (!raw || !isHybridRun(raw) || raw.request_id !== plan.request_id
      || (planEnv && raw.target?.environment !== planEnv)) {
      if (planEnv && currentEnv !== planEnv) {
        const notice = crossEnvNotice(planEnv, currentEnv);
        if (args.action === 'status') return hybridReadOnlyView(owner,plan,notice);
        fail(currentEnv ? 'hybrid_environment_mismatch' : 'hybrid_disabled', notice);
      }
      transition(owner,plan,'submission_unknown');
      return finish();
    }
    if (!canRetrySubmission(raw)) {
      const view = args.action === 'status' ? await hybridStatus(service,raw) : hybridRunView(publicHybrid(raw));
      return owner.attachHybridModeling ? owner.attachHybridModeling(view, raw, plan) : view;
    }
    if (planEnv && currentEnv !== planEnv) {
      const notice = crossEnvNotice(planEnv, currentEnv);
      if (args.action === 'status') return hybridReadOnlyView(owner,plan,notice);
      fail(currentEnv ? 'hybrid_environment_mismatch' : 'hybrid_disabled', notice);
    }
    // Process interrupted after a durable rejection. Invalidate the previous
    // confirmation even if the current price has since returned to its old value.
    transition(owner,plan,'blocked');
    plan.notice = '上次创建明确未受理。请刷新并重新选择付款方式。';
    plan.payment = null;
    return finish();
  }
  if (planEnv && currentEnv !== planEnv) {
    const notice = crossEnvNotice(planEnv, currentEnv);
    if (args.action === 'status') return hybridReadOnlyView(owner,plan,notice);
    fail(currentEnv ? 'hybrid_environment_mismatch' : 'hybrid_disabled', notice);
  }
  if (owner.sitPreparationOnly && currentEnv !== 'sit') {
    fail('hybrid_environment_mismatch','当前 SIT 入口仅允许连接伊辛云 SIT，禁止访问生产混合服务。');
  }
  if (args.action === 'cancel') {
    plan.notice = plan.issue = null;
    transition(owner,plan,'cancelled');
    return finish();
  }
  if (!currentEnv) fail('hybrid_disabled','当前运行环境未启用混合求解。请在原运行环境继续。');
  if (args.action === 'choose' || plan.preferred_target) fail('hybrid_target_invalid','OR 求解仅支持混合服务，不能沿用矩阵目标。请核对数据去向和目标。');
  if (args.action === 'precheck') requireRef(plan,args,check);
  if (args.action === 'confirm') {
    if (owner.sitPreparationOnly) fail('preparation_only','当前 SIT 入口禁止使用旧 confirm 提交。');
    requireRef(plan,args,'ready');
  }
  if (args.action === 'confirm_payment') {
    if (!canSubmitHybrid(owner, plan)) fail('preparation_only','当前请求不允许通过 confirm_payment 提交混合任务。');
    if (!matchesPayment(plan,args,basis(plan),owner) || !methods(plan.hybrid.caps).includes(args.payment)) {
      fail('hybrid_confirmation_changed','报价、模型或付款方式与确认内容不一致。请查看原请求并重新确认。');
    }
  }
  if (args.action === 'funding') {
    if (owner.sitPreparationOnly && owner.allowHybridSubmit) {
      fail('hybrid_payment_invalid','混合提交请直接选择本次报价中的具体付款求解选项，不使用旧 funding 步骤。');
    }
    if (plan.state !== 'needs_payment' || (needsSeparatePrecheck(owner, plan) && !plan.hybrid?.preflight)
      || !['credits','balance'].includes(args.payment) || (args.payment === 'credits' && !plan.hybrid.caps.creditEnabled)) {
      fail('hybrid_payment_invalid','请先完成混合准备并从当前报价选择可用的付款方式。');
    }
  }
  if (args.action !== 'status') {
    plan.intent = 'solve_prepare';
    plan.hybrid_environment ||= currentEnv;
  }
  try {
    if (plan.or_model) owner.modelArtifacts.verify(plan);
    if (args.action === 'status') return prepareView(owner,plan,false);
    const client = new HybridClient(engine,plan.request_id,plan.hybrid?.account,plan.hybrid_environment);
    plan.notice = plan.issue = null;
    if (['prepare','refresh'].includes(args.action)) {
      const caps = await client.capabilities();
      updatePreparation(owner,plan,caps,client,readBytes);
      // Optional explicit free precheck/import preview when user requests it.
      // A refresh, retry or schema change cannot replay the authorization.
      if (args.action === 'prepare' && args.precheck_consent && !plan.hybrid?.preflight) {
        await precheck(owner,plan,client,readBytes);
      }
    } else if (args.action === 'precheck') {
      await precheck(owner,plan,client,readBytes);
    } else if (args.action === 'funding' && !owner.sitPreparationOnly) {
      // Compatibility only. A previously issued funding callback can select
      // a method but never serves as permission to submit.
      plan.payment = args.payment;
      transition(owner,plan,'ready');
    } else if (args.action === 'confirm' || args.action === 'confirm_payment' || args.action === 'funding') {
      const h = plan.hybrid;
      const payment = args.action === 'confirm' ? plan.payment : args.payment;
      if (!methods(h.caps).includes(payment)) fail('hybrid_payment_invalid','请从当前报价选择可用的付款方式。');
      if (needsSeparatePrecheck(owner, plan) && !h.preflight) fail('hybrid_precheck_required','请先完成原模型预检并选择付款方式。');
      const caps = await client.capabilities();
      if (plan.or_model) owner.modelArtifacts.verify(plan);
      if (digest(caps) !== digest(h.caps)) {
        plan.notice = '能力或报价已更新，本次未提交。请核对新报价后重新确认。';
        updatePreparation(owner,plan,caps,client,readBytes);
        return finish();
      }
      const precheckedFile = checkLimits(plan,h,readBytes);
      plan.payment = payment;
      if (owner.sitPreparationOnly && !canSubmitHybrid(owner, plan)) {
        transition(owner,plan,'ready');
        return finish();
      }
      if (!h.preflight) {
        await runPreflight(owner,plan,client,readBytes,precheckedFile);
      }
      transition(owner,plan,'submitting');
      owner.save(plan);
      let run;
      try { run = await startHybrid(engine,plan,client); }
      catch (error) {
        if (error.run && error.run.submission_outcome !== 'not_created') run = error.run;
        else throw error;
      }
      plan.solve_id = run.solve_id;
      plan.state = run.status;
      // The reservation and optional supplemental receipt already protect the
      // remote task if the private guided plan can no longer be updated.
      try { owner.save(plan); } catch (_) { /* keep the task number visible */ }
      const view = hybridRunView(run);
      return owner.attachHybridModeling ? owner.attachHybridModeling(view, null, plan, run) : view;
    } else fail('action_invalid','请沿用当前混合流程提供的操作。');
  } catch (error) {
    plan.payment = null;
    transition(owner,plan,'blocked');
    plan.issue = error.guided || error.code === 'file_too_large'
      ? {code:error.code,message:error.message}
      : {code:'hybrid_flow_failed',message:'混合流程未能完成，请核对本机文件和原任务记录后刷新。'};
  }
  return finish();
}

module.exports = { hybridFlow, hybridReadOnlyView, hybridRunView, hybridStatus, planHybridEnv };
