'use strict';

const crypto = require('node:crypto');
const { HybridClient, PROD, SIT, digest, fail, invalid, normalizedModel } = require('./hybrid-client');
const { reserveStart, canRetrySubmission, submitReservedRun, updatePolledRun, canAdvancePoll, TERMINAL } = require('./solve-lifecycle');

const SCHEMA = 'isingq-hybrid-solve/v1';
const isHybridRun = run => run?.schema === SCHEMA;
const TARGETS = Object.freeze({
  prod: Object.freeze({ kind:'hybrid', environment:'prod', name:'混合求解器', api_base_url:PROD }),
  sit: Object.freeze({ kind:'hybrid', environment:'sit', name:'混合求解器', api_base_url:SIT }),
});
const tolerance = 1e-6;

function runTarget(run) {
  const env = run?.target?.environment;
  if (!Object.hasOwn(TARGETS, env) || run.target.kind !== 'hybrid'
    || run.target.api_base_url !== TARGETS[env].api_base_url) invalid('target');
  return TARGETS[env];
}

function valueOf(expr, x) {
  let linear = 0, quadratic = 0;
  for (const [name, coefficient] of Object.entries(expr.linear || {})) linear += x[name] * coefficient;
  for (const [pair, coefficient] of Object.entries(expr.quadratic || {})) {
    const [a,b] = pair.split(',');
    quadratic += x[a] * x[b] * coefficient;
  }
  return (expr.constant || 0) + linear + quadratic;
}

// Match the provider's original-model tolerances, independently of billing,
// Gurobi projections and any solution found by a different solver.
function verifyCandidate(model, result) {
  const x = result?.x;
  if (result?.validated !== true || result.feasible !== true || result.provenInfeasible === true || !['FEASIBLE','OPTIMAL'].includes(result.status)
    || !x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).length !== Object.keys(model.variables).length) return null;
  for (const [key,spec] of Object.entries(model.variables)) {
    const v = x[key];
    if (!Object.hasOwn(x,key) || !Number.isFinite(v) || v < (spec.lb ?? 0) - tolerance || v > (spec.ub ?? 1) + tolerance
      || (spec.vtype !== 'CONTINUOUS' && Math.abs(v - Math.round(v)) > tolerance)) return null;
  }
  for (const constraint of model.constraints) {
    const delta = valueOf(constraint,x) - constraint.rhs;
    if (!Number.isFinite(delta) || (constraint.sense !== '>=' && delta > tolerance)
      || (constraint.sense !== '<=' && delta < -tolerance)) return null;
  }
  const objective = valueOf(model.objective,x);
  if (!Number.isFinite(objective) || !Number.isFinite(result.objVal)
    || Math.abs(result.objVal - objective) > Math.max(tolerance,1e-9 * Math.max(Math.abs(result.objVal),Math.abs(objective)))) return null;
  return { variables:structuredClone(x), objective, provider_proven_optimal:result.status === 'OPTIMAL' && result.provenOptimal === true };
}

function originalModel(run) {
  if (!isHybridRun(run) || !run.account || !run.request_id) invalid('target');
  runTarget(run);
  const normalized = normalizedModel(run.or_model,Boolean(run.model_id));
  if (normalized.summary.model_sha256 !== run.submitted_problem_sha256) invalid('model');
  return normalized.or_model;
}

function observe(run, detail) {
  const { id,type,status,payload,billingStatus,hasDeliverable,result } = detail;
  if (id !== run.provider_task_id || type !== 3 || ![0,1,2,3].includes(status) || !payload
    || payload.timeLimit !== run.time_limit || payload.useCredit !== (run.payment === 'credits')
    || payload.modelId !== run.model_id || payload.pricingVersion !== run.quote.pricingVersion
    || normalizedModel(payload.model,Boolean(run.model_id)).summary.model_sha256 !== run.submitted_problem_sha256) invalid('task/payload');
  if (!['pending','unpaid','paid','free'].includes(billingStatus) || typeof hasDeliverable !== 'boolean'
    || (result?.billingStatus !== undefined && result.billingStatus !== billingStatus)) invalid('billingStatus');
  const observed = { billing:billingStatus, deliverable:false, result:null, conclusion:null, error:null };
  if (status !== 2) {
    if (hasDeliverable || billingStatus !== (status === 3 ? 'free' : 'pending')) invalid('status');
    return { ...observed, status:['queued','running',null,'failed'][status] };
  }
  if (billingStatus === 'unpaid' || billingStatus === 'pending') return { ...observed, status:'result_pending' };
  if (billingStatus === 'paid' && hasDeliverable && verifyCandidate(originalModel(run),result)) {
    const { x, objVal, validated, feasible, provenOptimal } = result;
    return { ...observed, status:'succeeded', deliverable:true,
      result:{ x, objVal, validated, feasible, status:result.status, provenOptimal:provenOptimal === true } };
  }
  if (!hasDeliverable && billingStatus === 'paid' && result?.formalSolveStarted === true
    && result.feasible === false && result.validated === false && result.timeLimitSeconds === run.time_limit
    && Number.isFinite(result.runtime) && result.runtime >= 0 && !result.x && result.objVal == null) {
    if (result.status === 'INFEASIBLE' && result.stopReason === 'infeasible' && result.provenInfeasible === true) {
      return { ...observed, status:'succeeded', conclusion:'proven_infeasible' };
    }
    if (result.status === 'NO_FEASIBLE_SOLUTION' && result.stopReason === 'time_limit' && result.runtime >= run.time_limit) {
      return { ...observed, status:'succeeded', conclusion:'time_limit' };
    }
  }
  return { ...observed, status:'result_invalid' };
}

function publicHybrid(run) {
  const resolvedTarget = runTarget(run);
  const candidate = run.status === 'succeeded' && run.deliverable && run.billing === 'paid'
    ? verifyCandidate(originalModel(run),run.result) : null;
  return { schema:SCHEMA, solve_id:run.solve_id, status:run.deliverable && !candidate ? 'result_invalid' : run.status,
    submission_outcome:run.submission_outcome, provenance:{ provider_task_id:run.provider_task_id || null },
    provider_task_id:run.provider_task_id || null, target:resolvedTarget, payment:run.payment, time_limit:run.time_limit,
    billing:run.billing || null, has_deliverable:Boolean(candidate), conclusion:run.conclusion || null, result:candidate,
    created_at:run.created_at, updated_at:run.updated_at, error:run.error || null,
    ...(run.receipt_persistence ? { receipt_persistence:run.receipt_persistence } : {}) };
}

async function pollHybrid(engine, run) {
  if (!run.provider_task_id || TERMINAL.has(run.status)) return publicHybrid(run);
  const resolvedTarget = runTarget(run);
  originalModel(run);
  const client = new HybridClient(engine,run.request_id,run.account,resolvedTarget.environment);
  const observed = observe(run,await client.detail(run.provider_task_id));
  return updatePolledRun({ store:engine.store, lock:key=>engine.lock(key), original:run, project:publicHybrid,
    sameSource:latest=>latest.account === run.account && latest.request_digest === run.request_digest
      && latest.submitted_problem_sha256 === run.submitted_problem_sha256
      && latest.target?.environment === resolvedTarget.environment
      && latest.target?.api_base_url === resolvedTarget.api_base_url,
    apply:latest=>{
      if (!canAdvancePoll(latest.status,observed.status)) return {remote:true};
      const date = engine.now();
      Object.assign(latest,observed,{ updated_at:date });
      if (TERMINAL.has(observed.status)) latest.completed_at = date;
      return { save:true,remote:true };
    } });
}

async function startHybrid(engine, plan, client) {
  const { caps,preflight,timeLimit } = plan.hybrid;
  const env = plan.hybrid.environment || 'sit';
  if (env !== client.environment || !Object.hasOwn(TARGETS, env)) {
    fail('hybrid_environment_mismatch','计划与当前混合求解环境不一致。请在原运行环境继续，不跨环境提交。');
  }
  const resolvedTarget = TARGETS[env];
  const { price,creditCost,pricingVersion } = caps;
  const key = crypto.createHash('sha256').update(plan.idempotency_key).digest('hex');
  const body = { name:'Toolkit-' + plan.request_id.slice(8), requestId:plan.request_id,
    ...(preflight.modelId ? { modelId:preflight.modelId } : { model:plan.or_model }),
    timeLimit, useCredit:plan.payment === 'credits', pricingVersion };
  const problemSha = preflight.modelDigest;
  const requestDigest = digest(body);
  const { run,replay } = reserveStart({ store:engine.store, lock:id=>engine.lock(id), key, problemSha, project:publicHybrid,
    toIssue:()=>({ code:'hybrid_reservation_failed' }),
    inspect:({existing,unresolved})=>{
      if (existing && !canRetrySubmission(existing)) {
        if (!isHybridRun(existing) || existing.request_digest !== requestDigest || existing.account !== client.account
          || existing.target?.environment !== env || existing.target?.api_base_url !== resolvedTarget.api_base_url) invalid('requestId');
        return publicHybrid(existing);
      }
      if (unresolved) fail('target_unresolved_submission','同一 OR 模型已有受理情况未知的请求。请核查原任务，不创建新任务。');
    },
    create:()=>{
      const date = engine.now();
      return { schema:SCHEMA, solve_id:'solve_' + crypto.randomUUID().replace(/-/g,''), status:'submitting', stage:'create',
        submission_outcome:'unknown', idempotency_digest:key, request_digest:requestDigest, submitted_problem_sha256:problemSha,
        request_id:plan.request_id, account:client.account, or_model:plan.or_model, model_id:preflight.modelId,
        target:resolvedTarget, time_limit:timeLimit, payment:plan.payment, quote:{ price,creditCost,pricingVersion }, created_at:date, updated_at:date };
    } });
  if (replay) return replay;
  return submitReservedRun({ store:engine.store, run, project:publicHybrid, submit:async ()=>{
      const created = await client.create(body, run.quote);
      if (created.billing === 'pending') run.billing = 'pending';
      return created;
    },
    onError:error=>({
      fields:{ status:error.rejected ? 'failed' : 'submission_unknown', submission_outcome:error.rejected ? 'not_created' : 'unknown',
        error:{code:error.code || 'hybrid_creation_unknown'} },
      error:failed=>Object.assign(error,{run:publicHybrid(failed)}),
    }) });
}

module.exports = { isHybridRun, publicHybrid, pollHybrid, startHybrid };
