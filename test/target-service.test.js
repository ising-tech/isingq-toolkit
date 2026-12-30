'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../packages/core');

test('a finite input whose recomputed objective overflows is a result validation issue, not a successful business value', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-target-overflow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = { id: 1, name: 'isolated', spinNumber: '2', price: 0, computeCreditCost: 0,
    executionCapabilities: { problemTypes: ['qubo'], minDimension: 1, maxDimension: 2, inputFormats: ['csv'], maxCalculateCount: 1, supportsH: false, fixedPostProcess: null } };
  const service = new core.SolverService({ store: new SolveStore({ XDG_DATA_HOME: directory, XDG_CONFIG_HOME: directory }), targetOptions: {
    catalogClientFactory: () => ({ get: async () => ({ schemaVersion: 1, uploadLimits: { maxCsvBytes: 1048576 }, computerTypes: [entry] }) }),
    cloudTransportFactory: () => ({ execution_mode: 'unknown', prepareSubmission: () => ({}),
      submit: async () => ({ task_id: 'finite-input-fixture' }),
      poll: async () => ({ status: 'succeeded', provider_status: 2, bits: [1, 1], energy: 0 }) }),
  } });
  const input = { target: { kind: 'cloud', environment: 'sit', computer_type_id: 1 },
    qubo: { num_bits: 2, linear: [{ index: 0, coefficient: 1e308 }, { index: 1, coefficient: 1e308 }] },
    solver_options: { post_process: 0, use_credit: false } };
  const preparation = await service.prepareTarget(input);
  const run = await service.startTarget({ ...input, preparation_token: preparation.preparation_token, model_summary: 'finite input', idempotency_key: 'finite-input' });
  const observed = await service.poll(run.solve_id);
  assert.equal(observed.status, 'result_invalid');
  assert.equal(observed.provider_status, 2);
  assert.equal(observed.result, null);
  assert.match(observed.error.message, /复算.*有限/);
});


test('explicit solver targets expose a versioned capability separate from legacy cloud start', () => {
  assert.equal(core.SOLVER_TARGET_CONTRACT_VERSION, 'isingq-solver-target-v1');
  for (const name of ['listTargets', 'prepareTarget', 'startTarget', 'listRuns', 'profileList', 'profileSave', 'profileDelete', 'openTargetConfig']) {
    assert.equal(typeof core.SolverService.prototype[name], 'function', name);
  }
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SolveStore } = require('../packages/core/src/store');
const { IsingQError } = require('../packages/core/src/isingq');

test('unknown uploaded problem cannot be resubmitted by changing only offset or variable labels and a fresh key', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-target-identity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SolveStore({ XDG_DATA_HOME: directory, XDG_CONFIG_HOME: directory });
  const entry = { id: 1, name: 'isolated', spinNumber: '2', price: 0, computeCreditCost: 0,
    executionCapabilities: { problemTypes: ['qubo'], minDimension: 1, maxDimension: 2, inputFormats: ['csv', 'npz'],
      maxCalculateCount: 1, supportsH: false, fixedPostProcess: null } };
  let creates = 0;
  const service = new core.SolverService({ store, targetOptions: {
    catalogClientFactory: () => ({ get: async () => ({ schemaVersion: 1, uploadLimits: { maxCsvBytes: 1048576 }, computerTypes: [entry] }) }),
    cloudTransportFactory: () => ({ execution_mode: 'unknown', prepareSubmission: () => ({}),
      submit: async () => { creates += 1; throw new IsingQError('isolated missing receipt', { phase: 'create_task', submissionOutcome: 'unknown' }); } }),
  } });
  const input = { target: { kind: 'cloud', environment: 'sit', computer_type_id: 1 },
    qubo: { num_bits: 2, linear: [{ index: 0, coefficient: -1 }], offset: 3, variables: [{ index: 0, name: 'A' }] },
    solver_options: { post_process: 0, use_credit: false } };
  const prepared = await service.prepareTarget(input);
  await assert.rejects(service.startTarget({ ...input, preparation_token: prepared.preparation_token, model_summary: 'fixture', idempotency_key: 'original' }));
  for (const qubo of [
    { ...input.qubo, offset: 9 },
    { ...input.qubo, variables: [{ index: 0, name: 'renamed' }] },
  ]) {
    const variant = { ...input, qubo };
    const ready = await service.prepareTarget(variant);
    assert.equal(ready.ready, true);
    await assert.rejects(service.startTarget({ ...variant, preparation_token: ready.preparation_token,
      model_summary: 'metadata changed only', idempotency_key: 'changed-' + String(qubo.offset) + qubo.variables[0].name }),
      error => error.code === 'target_unresolved_submission');
  }
  assert.equal(creates, 1, 'offset and labels are absent from the actual uploaded matrix');
});

test('default cloud target transport isolates SIT credentials from production API keys', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-target-sit-cred-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { roots, saveApiKey } = require('../packages/core/src/store');
  const fileOnlyEnv = {
    HOME: directory,
    USERPROFILE: directory,
    LOCALAPPDATA: directory,
    XDG_DATA_HOME: directory,
    XDG_CONFIG_HOME: directory,
  };
  for (const platform of [process.platform, 'win32']) {
    const resolved = roots(fileOnlyEnv, platform);
    assert.ok(resolved.config.startsWith(directory + path.sep), `config dir must stay inside tmpdir (${platform})`);
    assert.ok(resolved.data.startsWith(directory + path.sep), `data dir must stay inside tmpdir (${platform})`);
  }
  saveApiKey('prod-file-key', fileOnlyEnv);
  const store = new SolveStore(fileOnlyEnv);

  const serviceFileOnly = new core.SolverService({ store, targetOptions: { environment: fileOnlyEnv } });
  const sitFromFileOnly = serviceFileOnly.targetEngine.transport({
    kind: 'cloud', environment: 'sit', api_base_url: 'https://api-sit.isingq.com',
  });
  assert.throws(() => sitFromFileOnly.prepareSubmission(), error => error.code === 'target_credentials_required');
  const prodFromFileOnly = serviceFileOnly.targetEngine.transport({
    kind: 'cloud', environment: 'prod', api_base_url: 'https://api.isingq.com',
  });
  assert.equal(prodFromFileOnly.prepareSubmission().Authorization, 'prod-file-key');

  const prodEnv = { ...fileOnlyEnv, ISINGQ_API_KEY: 'prod-only-key' };
  const serviceNoSit = new core.SolverService({ store, targetOptions: { environment: prodEnv } });
  const sitTransportNoKey = serviceNoSit.targetEngine.transport({
    kind: 'cloud', environment: 'sit', api_base_url: 'https://api-sit.isingq.com',
  });
  assert.throws(() => sitTransportNoKey.prepareSubmission(), error => error.code === 'target_credentials_required');

  const prodTransport = serviceNoSit.targetEngine.transport({
    kind: 'cloud', environment: 'prod', api_base_url: 'https://api.isingq.com',
  });
  assert.equal(prodTransport.prepareSubmission().Authorization, 'prod-only-key');

  const sitEnv = { ...prodEnv, ISINGQ_SIT_API_KEY: 'isolated-sit-key' };
  const serviceWithSit = new core.SolverService({ store, targetOptions: { environment: sitEnv } });
  const sitTransport = serviceWithSit.targetEngine.transport({
    kind: 'cloud', environment: 'sit', api_base_url: 'https://api-sit.isingq.com',
  });
  assert.equal(sitTransport.prepareSubmission().Authorization, 'isolated-sit-key');
});

test('default cloud target transport rejects unknown or mismatched environment and api_base_url before reading credentials', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-target-env-mismatch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = {
    HOME: directory,
    USERPROFILE: directory,
    LOCALAPPDATA: directory,
    XDG_DATA_HOME: directory,
    XDG_CONFIG_HOME: directory,
    ISINGQ_API_KEY: 'prod-only-key',
    ISINGQ_SIT_API_KEY: 'isolated-sit-key',
  };
  const store = new SolveStore(env);
  const service = new core.SolverService({ store, targetOptions: { environment: env } });

  for (const snapshot of [
    { kind: 'cloud', api_base_url: 'https://api-sit.isingq.com' },
    { kind: 'cloud', environment: 'staging', api_base_url: 'https://api-sit.isingq.com' },
  ]) {
    assert.throws(() => service.targetEngine.transport(snapshot), error => error.code === 'target_environment_invalid');
    assert.throws(() => service.targetEngine.transport(snapshot, { restore: true }), error => error.code === 'target_environment_invalid');
  }
  for (const snapshot of [
    { kind: 'cloud', environment: 'prod', api_base_url: 'https://api-sit.isingq.com' },
    { kind: 'cloud', environment: 'sit', api_base_url: 'https://api.isingq.com' },
    { kind: 'cloud', environment: 'prod', api_base_url: 'https://evil.example' },
    { kind: 'cloud', environment: 'prod', api_base_url: '' },
  ]) {
    assert.throws(() => service.targetEngine.transport(snapshot), error => error.code === 'target_environment_mismatch');
    assert.throws(() => service.targetEngine.transport(snapshot, { restore: true }), error => error.code === 'target_environment_mismatch');
  }

  const entry = { id: 1, name: 'isolated', spinNumber: '2', price: 0, computeCreditCost: 0,
    executionCapabilities: { problemTypes: ['qubo'], minDimension: 1, maxDimension: 2, inputFormats: ['csv'], maxCalculateCount: 1, supportsH: false, fixedPostProcess: null } };
  const producer = new core.SolverService({ store, targetOptions: {
    environment: env,
    catalogClientFactory: () => ({ get: async () => ({ schemaVersion: 1, uploadLimits: { maxCsvBytes: 1048576 }, computerTypes: [entry] }) }),
    cloudTransportFactory: () => ({ execution_mode: 'live', prepareSubmission: () => ({}), submit: async () => ({ task_id: 'hist-1' }) }),
  } });
  const input = { target: { kind: 'cloud', environment: 'prod', computer_type_id: 1 },
    qubo: { num_bits: 2, linear: [{ index: 0, coefficient: -1 }] },
    solver_options: { post_process: 0, use_credit: false } };
  const prep = await producer.prepareTarget(input);
  const run = await producer.startTarget({ ...input, preparation_token: prep.preparation_token, model_summary: 'restore-check', idempotency_key: 'restore-mismatch' });
  const stored = store.get(run.solve_id);
  stored.target.api_base_url = 'https://api-sit.isingq.com';
  store.save(stored);

  const observed = await service.poll(run.solve_id);
  assert.equal(observed.observation.remote_request_performed, false);
  assert.equal(observed.error.code, 'target_environment_mismatch');

  let credReads = 0;
  const trackedEnv = {
    HOME: directory,
    USERPROFILE: directory,
    LOCALAPPDATA: directory,
    XDG_DATA_HOME: directory,
    XDG_CONFIG_HOME: directory,
  };
  Object.defineProperty(trackedEnv, 'ISINGQ_API_KEY', {
    enumerable: true,
    get() { credReads += 1; return 'prod-only-key'; },
  });
  Object.defineProperty(trackedEnv, 'ISINGQ_SIT_API_KEY', {
    enumerable: true,
    get() { credReads += 1; return 'isolated-sit-key'; },
  });
  const overridden = new core.SolverService({
    store,
    targetOptions: {
      environment: trackedEnv,
      environments: { prod: { api_base_url: 'https://api-sit.isingq.com' }, sit: { api_base_url: 'https://api.isingq.com' } },
    },
  });
  for (const snapshot of [
    { kind: 'cloud', environment: 'prod', api_base_url: 'https://api-sit.isingq.com' },
    { kind: 'cloud', environment: 'sit', api_base_url: 'https://api.isingq.com' },
  ]) {
    assert.throws(() => overridden.targetEngine.transport(snapshot), error => error.code === 'target_environment_mismatch');
    assert.throws(() => overridden.targetEngine.transport(snapshot, { restore: true }), error => error.code === 'target_environment_mismatch');
  }
  const overriddenObserved = await overridden.poll(run.solve_id);
  assert.equal(overriddenObserved.observation.remote_request_performed, false);
  assert.equal(overriddenObserved.error.code, 'target_environment_mismatch');
  assert.equal(credReads, 0, 'mismatched or overridden cloud target must reject before reading any credential');
});
