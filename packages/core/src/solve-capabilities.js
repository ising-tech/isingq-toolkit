'use strict';

const HYBRID_OPENAPI_UNAVAILABLE_CODE = 'hybrid_openapi_unavailable';
function hybridEnvironment(environment = process.env) {
  const raw = environment?.ISINGQ_HYBRID_ENV;
  if (raw === undefined) return 'prod';
  if (raw === 'prod' || raw === 'sit') return raw;
  return null;
}
const hybridEnabled = (environment = process.env) => hybridEnvironment(environment) !== null;

// These are the capabilities of this loaded build. Metadata discovery is
// offline and does not assert that a particular target or account is ready.
function solveCapabilities(environment = process.env) {
  const env = hybridEnvironment(environment);
  return Object.freeze({
    or_model: 'isingq-or-model-v1',
    or_model_file: true,
    qubo_solve: true,
    confirm_payment: true,
    hybrid_prepare: Boolean(env),
    hybrid_submit: Boolean(env),
    ...(env ? { hybrid_environment: env, hybrid_file: true, hybrid_precheck: true, hybrid_auto_precheck: true }
      : { hybrid_blocker: HYBRID_OPENAPI_UNAVAILABLE_CODE }),
  });
}
const SOLVE_CAPABILITIES = solveCapabilities(process.env);

const OR_MODEL_FLOW = '核对当前连接的 capabilities.or_model 和字段。OR 用 or_model、or_model_file 或原生 hybrid_file，不混矩阵和 review_file，不改投 QUBO。默认接入伊辛云混合求解（可由运行环境切换 SIT 或关闭）。普通求解 prepare 不上传模型，仅读能力与实时报价并直接进入唯一一次求解确认。用户确认付款提交时由程序先自动免费校验或导入（原文件留存当前账户），校验失败或超限直接停止、不冻结扣费。仅当用户主动要求先做免费预检/导入查看编码位数且明确同意外发时，才传 precheck_consent（validate_model/import_file）或执行 precheck。提交时冻结，不自动换付或重提。';
const UNSOLVED_BOUNDARY = 'model/prepare 均未求解，只展示模型与状态，禁止自行补算候选解、目标值或最优性。';

module.exports = {
  OR_MODEL_FLOW,
  UNSOLVED_BOUNDARY,
  HYBRID_OPENAPI_UNAVAILABLE_CODE,
  hybridEnvironment,
  hybridEnabled,
  solveCapabilities,
  SOLVE_CAPABILITIES,
};
