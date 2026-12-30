'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const http = require('undici');
const { CLOUD_ENVIRONMENTS } = require('./cloud-target');
const { boundedJson } = require('./isingq');
const { fileLimit } = require('./file-limits');
const { validateOrModel } = require('./or-model');
const { apiKey } = require('./store');
const { hybridEnvironment } = require('./solve-capabilities');

const HYBRID_URLS = Object.freeze({
  prod: CLOUD_ENVIRONMENTS.prod.api_base_url,
  sit: CLOUD_ENVIRONMENTS.sit.api_base_url,
});
const PROD = HYBRID_URLS.prod;
const SIT = HYBRID_URLS.sit;
const isId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const envTitle = env => env === 'sit' ? '伊辛云 SIT' : '伊辛云';

function fail(code, message, rejected = false) {
  throw Object.assign(new Error(message), { code, guided:true, rejected });
}
function invalid(field) {
  fail('hybrid_response_invalid', '混合服务返回的内容无法核对（field=' + field + '）。请保留原请求并检查接口版本，不自动重提。');
}
function hybridBaseUrl(env) {
  if (!Object.hasOwn(HYBRID_URLS, env)) fail('hybrid_disabled', '当前运行环境不支持所请求的混合求解环境。');
  return HYBRID_URLS[env];
}

function capabilities(raw) {
  const { supportedFormats, maxUploadBytes, maxFileBytes, maxEncodedBits, defaultTimeLimit, minTimeLimit, maxTimeLimit,
    price, creditCost, creditEnabled, pricingVersion } = raw;
  if (raw.schema?.type !== 'object' || !raw.schema.properties?.variables || !raw.schema.properties?.objective) invalid('schema');
  if (!Array.isArray(supportedFormats) || !supportedFormats.length
    || supportedFormats.some(x => typeof x !== 'string' || !/^[a-z0-9]+$/.test(x))) invalid('supportedFormats');
  if (![maxUploadBytes,maxFileBytes,maxEncodedBits].every(positive)) invalid('limits');
  if (![minTimeLimit,maxTimeLimit,defaultTimeLimit].every(positive)
    || minTimeLimit > defaultTimeLimit || defaultTimeLimit > maxTimeLimit) invalid('timeLimit');
  if (!Number.isFinite(price) || price < 0.01 || price > 9999999999.99 || Number(price.toFixed(2)) !== price
    || !positive(creditCost) || creditCost > 2147483647 || typeof creditEnabled !== 'boolean'
    || typeof pricingVersion !== 'string' || !pricingVersion.trim() || pricingVersion.length > 128) invalid('pricing');
  return { supportedFormats, maxUploadBytes, maxFileBytes, maxEncodedBits, defaultTimeLimit, minTimeLimit, maxTimeLimit,
    price, creditCost, creditEnabled, pricingVersion, schemaDigest:digest(raw.schema) };
}

function normalizedModel(raw, imported) {
  try { return validateOrModel(raw, { imported }); }
  catch (_) { invalid('model'); }
}

function checkPreflight(data, caps, model, format, filename, env) {
  const imported = Boolean(format);
  if (imported && (!isId(data.modelId) || data.format !== format || data.fileName !== filename)) invalid('modelId/format/fileName');
  if (!imported && !isDeepStrictEqual(model,data.model)) invalid('model');
  const validated = normalizedModel(data.model, imported);
  if (imported) {
    const names = data.variableNames;
    // Integer-like keys can be reordered by the JS JSON parser. Check the
    // exact set and cardinality rather than relying on object iteration order.
    if (!Array.isArray(names) || new Set(names).size !== names.length || names.length !== validated.summary.variable_count
      || names.some(name=>typeof name !== 'string' || !Object.hasOwn(validated.or_model.variables,name))) invalid('variableNames');
    if (!Array.isArray(data.constraintNames) || data.constraintNames.length !== validated.summary.constraint_count
      || validated.or_model.constraints.some((row,i)=>row.name !== undefined && data.constraintNames[i] !== row.name)) invalid('constraintNames');
  }
  const s = data.summary;
  const quadratic = [data.model.objective, ...validated.or_model.constraints].some(x => Object.keys(x.quadratic || {}).length);
  if (!s || s.numVars !== validated.summary.variable_count || s.numConstrs !== validated.summary.constraint_count
    || s.sense !== validated.summary.objective_sense || s.format !== (format || 'json').toUpperCase()
    || s.modelType !== (quadratic ? 'MIQP' : 'MILP') || !Number.isSafeInteger(s.numBits) || s.numBits < 0) invalid('summary');
  if (s.numBits > caps.maxEncodedBits) fail('hybrid_size_limit','编码规模超过' + envTitle(env) + '上限（numBits=' + s.numBits + ', maxEncodedBits=' + caps.maxEncodedBits + '）。请核对原模型。');
  return { validated, preflight:{ bits:s.numBits, type:s.modelType, modelDigest:validated.summary.model_sha256,
    ...(imported ? { modelId:data.modelId } : {}) } };
}

function createdBilling(data, body, quote) {
  if (typeof body?.useCredit !== 'boolean') return null;
  if (data.billingStatus !== 'pending' || ![0, 1].includes(data.status)
    || data.hasDeliverable !== false || data.creditUsed !== body.useCredit) return null;
  if (data.paidAmount != null && data.paidAmount !== 0) return null;
  if (data.price != null && data.price !== quote?.price) return null;
  if (body.useCredit && data.creditAmount != null && data.creditAmount !== quote?.creditCost) return null;
  if (!body.useCredit && data.creditAmount != null && data.creditAmount !== 0) return null;
  if (data.result != null) return null;
  if (data.payload != null) {
    const p = data.payload;
    if (typeof p !== 'object' || Array.isArray(p)) return null;
    if (body.model && p.model != null && !isDeepStrictEqual(p.model, body.model)) return null;
    if ((p.useCredit != null && p.useCredit !== body.useCredit)
      || (p.pricingVersion != null && p.pricingVersion !== body.pricingVersion)
      || (p.timeLimit != null && p.timeLimit !== body.timeLimit)
      || (p.modelId != null && p.modelId !== body.modelId)) return null;
  }
  return 'pending';
}

// Only a documented application-level rejection is safe to retry. In
// particular a proxy failure, truncated receipt or timeout may hide acceptance.
function reject(status, data, phase, env) {
  const label = envTitle(env);
  const context = '（phase=' + phase + ', HTTP=' + status + '）';
  if (status === 409 && data?.code === 409 && phase === 'create') {
    fail('hybrid_price_changed', label + '报价已失效' + context + '。请刷新报价，重新选择付款方式并确认。', true);
  }
  if (status === 401 || status === 403) {
    fail('hybrid_credentials_invalid', label + '鉴权失败' + context + '。请通过安全配置核对' + (env === 'sit' ? ' SIT ' : '当前') + '账户。', true);
  }
  if (status === 400 && data?.code === 30008) {
    fail('hybrid_account_not_found', label + '账户不存在或尚未开通' + context + '。本次未创建任务，请核对当前账户配置后再刷新重试。', true);
  }
  if (status === 400 && [30001,30009].includes(data?.code)) {
    fail('hybrid_funds_insufficient','所选余额或算力券不足' + context + '。请核对账户后重新选择，不自动切换。',true);
  }
  if (status === 400 && data?.code === 400) {
    const info = data.data;
    if (phase === 'create' && info?.field === '$.requestId') {
      fail('hybrid_request_conflict','原请求号可能已关联其他任务。请保留原记录并核查' + label + '，不换号重提。');
    }
    const limit = ['maxUploadBytes','maxFileBytes','maxEncodedBits','maxRequestBytes'].includes(info?.limitName)
      && Number.isFinite(info.actual) && Number.isFinite(info.limit)
      ? ' ' + info.limitName + '=' + info.limit + ', actual=' + info.actual : '';
    fail('hybrid_request_rejected', label + '未接受请求' + context + limit + '。请检查原模型、格式、时限和当前账户。', true);
  }
  fail('hybrid_request_failed','混合接口响应异常' + context + '。请保留原请求，核对服务状态。');
}

class HybridClient {
  #key;
  constructor(engine, requestId, account, expectedEnv = null) {
    const env = engine.environment;
    const currentEnv = hybridEnvironment(env);
    if (!currentEnv) {
      fail('hybrid_disabled', expectedEnv
        ? '原任务使用' + envTitle(expectedEnv) + '。请在原运行环境启用' + envTitle(expectedEnv) + '后继续，不跨环境切换。'
        : '当前运行环境未启用混合求解（请核对 ISINGQ_HYBRID_ENV 设置）。');
    }
    if (expectedEnv && currentEnv !== expectedEnv) {
      fail('hybrid_environment_mismatch', '原记录绑定' + envTitle(expectedEnv) + '，当前运行环境为' + envTitle(currentEnv) + '。请在原运行环境继续，不跨环境提交或查询。');
    }
    this.environment = currentEnv;
    this.baseUrl = hybridBaseUrl(currentEnv);
    let key;
    if (currentEnv === 'prod') {
      try { key = apiKey(env); }
      catch (_) {
        fail('hybrid_credentials_required', '请通过安全配置入口（isingq_api_key_setup 或 isingq-mcp setup）或 ISINGQ_API_KEY 配置伊辛云 API Key，勿在对话中发送。');
      }
      if (!key || /\s/.test(key)) {
        fail('hybrid_credentials_required', '当前伊辛云 API Key 格式无效。请通过安全配置入口重新核对，勿在对话中发送。');
      }
    } else {
      // A production key or the default credential file must never be used for SIT.
      key = env.ISINGQ_SIT_API_KEY?.trim();
      if (!key || /\s/.test(key)) fail('hybrid_credentials_required','请在运行主机安全配置独立的 ISINGQ_SIT_API_KEY，勿在对话中发送。');
    }
    this.#key = key;
    // Preserve legacy SIT HMAC input for existing persisted SIT records while
    // domain-separating prod so even an identical key cannot cross environments.
    const hmacInput = currentEnv === 'sit' ? requestId : currentEnv + ':' + requestId;
    this.account = crypto.createHmac('sha256', this.#key).update(hmacInput).digest('hex');
    if (account && this.account !== account) {
      fail('hybrid_account_changed', envTitle(currentEnv) + '凭据已变化。请恢复原凭据后继续原请求，不跨账户提交或查询。');
    }
    this.fetch = engine.hybridFetch || http.fetch;
    this.maxBytes = fileLimit('record',env);
  }

  async request(phase, path, body) {
    const headers = { Authorization:this.#key, channel:'sdk' };
    const options = { method:body === undefined ? 'GET' : 'POST', headers, redirect:'error', credentials:'omit',
      signal:AbortSignal.timeout(30000) };
    if (body instanceof http.FormData) options.body = body;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    try {
      const response = await this.fetch(this.baseUrl + '/tasks/' + path, options);
      // The detail envelope contains the full model, result and projections.
      const data = await boundedJson(response,'hybrid_' + phase,this.maxBytes);
      if (!response.ok) reject(response.status,data,phase,this.environment);
      if (phase !== 'detail' && data.code !== 200) invalid('code');
      return data;
    } catch (error) {
      if (error.guided) throw error;
      fail('hybrid_transport_error','无法核实混合接口响应（phase=' + phase + '）。请保留原请求，检查网络及响应容量，不自动重提。');
    }
  }
  async capabilities() { return capabilities(await this.request('capabilities','hybrid-capabilities')); }
  async validate(model, caps) {
    return checkPreflight(await this.request('validate','validate-hybrid',{ model }),caps,model,null,null,this.environment);
  }
  async importFile(bytes, filename, format, caps) {
    const body = new http.FormData();
    body.set('file',new Blob([bytes]),filename);
    return checkPreflight(await this.request('import','import-hybrid',body),caps,null,format,filename,this.environment);
  }
  async create(body, quote) {
    const response = await this.request('create','create-hybrid',body);
    if (!isId(response.taskId) || response.data?.id !== response.taskId || response.data.type !== 3) invalid('taskId/type');
    const billing = createdBilling(response.data, body, quote);
    return { task_id:response.taskId, ...(billing ? { billing } : {}) };
  }
  detail(id) {
    if (!isId(id)) invalid('taskId');
    return this.request('detail',id);
  }
}

module.exports = { HybridClient, PROD, SIT, HYBRID_URLS, hybridBaseUrl, envTitle, digest, fail, invalid, normalizedModel };
