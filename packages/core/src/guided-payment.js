'use strict';

const crypto = require('node:crypto');
const { isOrPlan } = require('./guided-model-artifacts');
const { hybridEnvironment } = require('./solve-capabilities');

// A consent to submit is specific to both a quoted request and the selected
// funding source. A legacy funding action never contains one of these refs.
function paymentConfirmation(basis, methods, environment = null) {
  const refs = Object.fromEntries(methods.map(method => [method, 'confirm_' + crypto.randomUUID().replace(/-/g, '')]));
  return { basis, refs, ...(environment ? { environment } : {}) };
}
function matchesPayment(plan, args, basis, owner = null) {
  const allowedByMode = plan.sit_preparation_only
    ? owner?.sitPreparationOnly === true && owner.allowHybridSubmit === true && plan.sit_hybrid_submit === true && isOrPlan(plan)
    : !plan.sit_hybrid_submit && !owner?.sitPreparationOnly;
  if (!allowedByMode) return false;
  if (plan.hybrid || plan.confirmation?.environment) {
    const planEnv = plan.hybrid ? (plan.hybrid.environment || 'sit') : plan.confirmation.environment;
    if (!['prod', 'sit'].includes(planEnv)) return false;
    if (plan.confirmation?.environment && plan.confirmation.environment !== planEnv) return false;
    if (owner?.sitPreparationOnly && planEnv !== 'sit') return false;
    if (owner?.engine?.environment && hybridEnvironment(owner.engine.environment) !== planEnv) return false;
  }
  return plan.state === 'needs_payment' && plan.confirmation?.basis === basis
    && ['credits','balance'].includes(args.payment) && typeof args.confirmation_ref === 'string'
    && plan.confirmation.refs?.[args.payment] === args.confirmation_ref;
}
function paymentActions(confirmation) {
  return Object.entries(confirmation.refs).map(([payment,confirmation_ref])=>({
    action:'confirm_payment',payment,confirmation_ref,
    label:payment==='credits' ? '使用算力券求解' : '使用账户余额求解',
  }));
}

module.exports={paymentConfirmation,matchesPayment,paymentActions};
