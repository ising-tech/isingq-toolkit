'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { SolverService } = require('../packages/core');
const { SolveStore } = require('../packages/core/src/store');
const { WorkspaceArtifacts } = require('../packages/core/src/workspace');
const { createHandler } = require('../src/server');
const { validateOrModel, OrModelError, OR_MODEL_INPUT_SCHEMA } = require('../packages/core/src/or-model');
const { GUIDED_TOOL_DEFINITION, ORDINARY_INSTRUCTIONS, ordinaryModelingGuide, ordinaryResource } = require('../packages/core/src/guided-tools');

const docExample = {
  name: 'allocate_three',
  variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
  objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
  constraints: [{ name: 'total', sense: '=', rhs: 3, linear: { x: 1, y: 1 } }],
};

const fullTypesModel = {
  name: 'mixed_portfolio',
  variables: {
    b: { vtype: 'BINARY', lb: 0, ub: 1 },
    k: { vtype: 'INTEGER', lb: -2, ub: 5, encode: false },
    w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: true, precision: 0.05 },
  },
  objective: {
    sense: 'MINIMIZE',
    constant: -0.75,
    linear: { b: 1.5, k: -0.25, w: 3.125 },
    quadratic: { 'k,w': 0.125, 'w,k': 0.375, 'k,k': 0.5 },
  },
  constraints: [
    { name: 'upper_cap', sense: '<=', rhs: 12.5, linear: { b: 1, w: 1 } },
    { name: 'lower_floor', sense: '>=', rhs: 1, linear: { k: 1, w: 0.5 } },
    { name: 'quad_bound', sense: '<=', rhs: 20.5, quadratic: { 'b,w': 2.5, 'w,b': 0.25 } },
    { name: 'const_zero', sense: '<=', rhs: 3 },
    { name: 'const_empty_linear', sense: '=', rhs: 0, linear: {} },
  ],
};

const sampleQubo = {
  num_bits: 2,
  linear: [{ index: 0, coefficient: -1 }, { index: 1, coefficient: -2 }],
  quadratic: [{ i: 0, j: 1, coefficient: 4 }],
  offset: 3,
};

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const ZERO_CALLS = { listTargets: 0, profileList: 0, prepareTarget: 0, startTarget: 0, catalog: 0, localProbe: 0, localSubmit: 0, cloudSubmit: 0 };

function noAudit(value) {
  const forbidden = new Set([
    'task_mode', 'solver_options', 'execution_mode', 'environment', 'contract_version',
    'provider_energy', 'preparation_token', 'idempotency_key', 'model_sha256',
    'matrix_sha256', 'sha256', 'precision', 'encoding', 'adapter_version', 'post_process', 'calculate_count',
  ]);
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) { assert.ok(!forbidden.has(k), 'leaked audit key: ' + k); visit(v); }
  })(value);
}

function offlineFixture(t, { allowTargets = false, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-or-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const environment = { XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'), ...env };
  const calls = { ...ZERO_CALLS };

  function buildService() {
    const service = new SolverService({
      store: new SolveStore(environment),
      targetOptions: {
        environment,
        hybridFetch: async () => { throw new Error('OR_MUST_NOT_CALL_HYBRID'); },
        catalogClientFactory: () => ({
          get: async () => {
            calls.catalog++;
            if (!allowTargets) throw new Error('OR_MUST_NOT_QUERY_CLOUD');
            return { schemaVersion: 1, uploadLimits: { maxCsvBytes: 1048576 }, computerTypes: [] };
          },
        }),
        localTransportFactory: () => ({
          execution_mode: 'simulation',
          prepareSubmission: () => ({}),
          probe: async () => {
            calls.localProbe++;
            if (!allowTargets) throw new Error('OR_MUST_NOT_PROBE_LOCAL');
            return { config: { deviceName: 'offline', version: '1', maxScale: 64, maxPrecision: '8bit' }, runtime: { bootTimestamp: 1 }, status: { status: 'stable' } };
          },
          submit: async () => {
            calls.localSubmit++;
            if (!allowTargets) throw new Error('OR_MUST_NOT_SUBMIT_LOCAL');
            return { task_id: 'offline-qubo-task' };
          },
          poll: async () => ({ status: 'succeeded', bits: [0, 1], energy: -2 }),
        }),
        cloudTransportFactory: () => ({
          execution_mode: 'simulation',
          prepareSubmission: () => ({}),
          submit: async () => { calls.cloudSubmit++; throw new Error('OR_MUST_NOT_SUBMIT_CLOUD'); },
          poll: async () => { throw new Error('OR_MUST_NOT_POLL_CLOUD'); },
        }),
      },
    });
    for (const method of ['listTargets', 'profileList', 'prepareTarget', 'startTarget']) {
      const orig = service[method].bind(service);
      service[method] = (...args) => {
        calls[method]++;
        if (!allowTargets) throw new Error('OR_MUST_NOT_CALL_' + method);
        return orig(...args);
      };
    }
    service.openTargetConfig = async () => ({ url: 'http://127.0.0.1:4321/config' });
    return service;
  }

  const service = buildService();
  if (allowTargets) service.profileSave({ name: '本地设备', api_base_url: 'http://fixture.test/local' });

  const writeFile = (content, name = 'or-input.json') => {
    const file = path.join(root, name);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
    fs.writeFileSync(file, bytes);
    return { path: file, sha256: sha256(bytes) };
  };
  const guidedDir = () => path.join(service.store.directory, '.guided');
  const requestFiles = () => fs.existsSync(guidedDir()) ? fs.readdirSync(guidedDir()).filter(n => /^request_[a-f0-9]{32}\.json$/.test(n)) : [];
  const readPlan = id => JSON.parse(fs.readFileSync(path.join(guidedDir(), `${id}.json`), 'utf8'));

  return { root, calls, service, restart: buildService, writeFile, guidedDir, requestFiles, readPlan };
}

const actionCall = (res, name) => {
  const item = res.actions.find(a => a.call.arguments.action === name);
  assert.ok(item, `missing action ${name} in ${JSON.stringify(res.actions)}`);
  return structuredClone(item.call.arguments);
};
const fileMap = res => Object.fromEntries((res.modeling?.files || []).map(f => [path.basename(f.path), f.path]));

test('OR diagnostics preserve the failing path without coercing untrusted field values', () => {
  let converted = false;
  const bad = { toString() { converted = true; return 'unexpected'; } };
  for (const [value, path] of [
    [{ ...docExample, objective: { sense: bad } }, 'objective.sense'],
    [{ ...docExample, variables: { x: { vtype: bad } } }, 'variables.x.vtype'],
    [{ ...docExample, constraints: [{ sense: bad, rhs: 0 }] }, 'constraints[0].sense'],
  ]) assert.throws(() => validateOrModel(value), err => err instanceof OrModelError && err.path === path);
  assert.equal(converted, false);
});

test('validateOrModel enforces cloud OR contract (boolean encode, continuous precision, binary bounds, constant constraints, swapped quadratic) and rejects invalid/result inputs', () => {
  const doc = validateOrModel(docExample);
  assert.deepEqual(doc.or_model, docExample);
  assert.equal(doc.summary.variable_count, 2);
  assert.deepEqual(doc.summary.variable_counts, { BINARY: 1, INTEGER: 1, CONTINUOUS: 0 });

  // Preserves both swapped quadratic terms and constant constraints without dropping coefficients
  const mixed = validateOrModel(fullTypesModel);
  assert.deepEqual(mixed.or_model.objective.quadratic, { 'k,w': 0.125, 'w,k': 0.375, 'k,k': 0.5 });
  assert.deepEqual(mixed.or_model.constraints[2].quadratic, { 'b,w': 2.5, 'w,b': 0.25 });
  assert.deepEqual(mixed.or_model.constraints[3], { name: 'const_zero', sense: '<=', rhs: 3 });
  assert.deepEqual(mixed.or_model.constraints[4], { name: 'const_empty_linear', sense: '=', rhs: 0, linear: {} });
  assert.equal(mixed.or_model.variables.w.encode, true);
  assert.equal(mixed.or_model.variables.w.precision, 0.05);
  assert.equal(mixed.or_model.variables.k.encode, false);

  // Production import-hybrid & validate-hybrid accept optional boolean encode on BINARY variables
  const importedBinary = validateOrModel({
    name: 'imported_lp',
    variables: {
      x_a: { vtype: 'BINARY', lb: 0, ub: 1, encode: true },
      x_b: { vtype: 'BINARY', encode: false },
    },
    objective: { sense: 'MAXIMIZE', constant: 0, linear: { x_a: 8, x_b: 11 }, quadratic: {} },
    constraints: [{ name: 'budget', sense: '<=', rhs: 5, linear: { x_a: 3, x_b: 5 }, quadratic: {} }],
  }, { imported: true });
  assert.equal(importedBinary.or_model.variables.x_a.encode, true);
  assert.equal(importedBinary.or_model.variables.x_b.encode, false);
  // Exported or-model.json from an import must also pass normal (non-imported) re-validation
  assert.deepEqual(validateOrModel(importedBinary.or_model).or_model, importedBinary.or_model);

  // No arbitrary 200-char identifier length cap
  const longName = 'v_' + 'a'.repeat(260);
  const longModel = validateOrModel({
    name: 'm_' + 'n'.repeat(260),
    variables: { [longName]: { vtype: 'BINARY' } },
    objective: { sense: 'MINIMIZE', linear: { [longName]: 1 } },
    constraints: [{ name: 'c_' + 'k'.repeat(260), sense: '<=', rhs: 1, linear: { [longName]: 1 } }],
  });
  assert.ok(Object.hasOwn(longModel.or_model.variables, longName));

  const invalidCases = [
    ['continuous encode string log', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: 'log', precision: 0.05 } } }, /variables\.w\.encode/],
    ['continuous encode false', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: false, precision: 0.05 } } }, /variables\.w\.encode/],
    ['continuous missing encode', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, precision: 0.05 } } }, /variables\.w\.encode/],
    ['continuous missing precision', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: true } } }, /variables\.w\.precision/],
    ['continuous non-positive precision', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: true, precision: 0 } } }, /variables\.w\.precision/],
    ['continuous bound conflict', { ...docExample, variables: { w: { vtype: 'CONTINUOUS', lb: 2, ub: 1, encode: true, precision: 0.1 } } }, /variables\.w/],
    ['integer string encode', { ...docExample, variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3, encode: 'binary' } } }, /variables\.y\.encode/],
    ['integer precision rejected', { ...docExample, variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3, precision: 1 } } }, /variables\.y\.precision/],
    ['integer non-safe ub', { ...docExample, variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 1e20 } } }, /variables\.y\.ub/],
    ['integer decimal lb', { ...docExample, variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0.5, ub: 3 } } }, /variables\.y\.lb/],
    ['integer bound conflict', { ...docExample, variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 4, ub: 3 } } }, /variables\.y/],
    ['binary explicit lb!=0', { ...docExample, variables: { x: { vtype: 'BINARY', lb: 1 }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } } }, /variables\.x\.lb/],
    ['binary explicit ub!=1', { ...docExample, variables: { x: { vtype: 'BINARY', ub: 0 }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } } }, /variables\.x\.ub/],
    ['binary non-boolean encode rejected', { ...docExample, variables: { x: { vtype: 'BINARY', encode: 'binary' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } } }, /variables\.x\.encode/],
    ['binary precision rejected', { ...docExample, variables: { x: { vtype: 'BINARY', precision: 0.1 }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } } }, /variables\.x\.precision/],
    ['unknown top field', { ...docExample, extra_param: 1 }, /or_model\.extra_param/],
    ['comma in variable name', { variables: { 'a,b': { vtype: 'BINARY' } }, objective: { sense: 'MINIMIZE' } }, /variables\["a,b"\]/],
    ['non-finite constant', { ...docExample, objective: { ...docExample.objective, constant: Infinity } }, /objective\.constant/],
    ['non-finite linear', { ...docExample, objective: { ...docExample.objective, linear: { x: Number.NaN } } }, /objective\.linear\["x"\]/],
    ['undeclared objective linear', { ...docExample, objective: { ...docExample.objective, linear: { z: 1 } } }, /objective\.linear\["z"\]/],
    ['undeclared objective quadratic', { ...docExample, objective: { ...docExample.objective, quadratic: { 'x,z': 0.5 } } }, /objective\.quadratic\["x,z"\]/],
    ['malformed quadratic key', { ...docExample, objective: { ...docExample.objective, quadratic: { 'x,y,x': 0.5 } } }, /objective\.quadratic\["x,y,x"\]/],
    ['invalid objective sense', { ...docExample, objective: { sense: 'max' } }, /objective\.sense/],
    ['invalid constraint sense', { ...docExample, constraints: [{ sense: '==', rhs: 3, linear: { x: 1 } }] }, /constraints\[0\]\.sense/],
    ['undeclared constraint var', { ...docExample, constraints: [{ sense: '<=', rhs: 3, linear: { missing: 1 } }] }, /constraints\[0\]\.linear\["missing"\]/],
    ['result JSON x/objVal', { x: { x: 1, y: 2 }, objVal: 6.25 }, /or_model\.x/],
    ['result JSON bits/energy', { bits: [1, 0], energy: -3 }, /or_model\.bits/],
    ['result JSON solved variables', { variables: { x: 1, y: 2 }, objective: { sense: 'MAXIMIZE' } }, /variables\.x/],
    ['result field mixed into model', { ...docExample, objVal: 6.25 }, /or_model\.objVal/],
  ];

  for (const [label, payload, pathPattern] of invalidCases) {
    assert.throws(
      () => validateOrModel(payload),
      err => {
        assert.ok(err instanceof OrModelError, label);
        assert.equal(err.code, 'or_model_invalid', `${label}: ${err.message}`);
        assert.match(err.message, pathPattern, `${label}: ${err.message}`);
        return true;
      },
      label
    );
  }
});

test('model exports model.md and or-model.json locally via native and MCP paths without QUBO or target calls', async t => {
  const f = offlineFixture(t);
  const handler = createHandler(f.service);
  const prose = '混合变量模型说明。';
  const mcpRes = await handler({
    method: 'tools/call',
    params: { name: 'isingq_solve', arguments: { action: 'model', or_model: fullTypesModel, problem_summary: '混合变量分配', model_markdown: prose } },
  });
  const result = mcpRes.structuredContent.data;
  assert.equal(result.status, 'modeled', JSON.stringify(result));
  assert.equal(result.ready, false);
  noAudit(result);

  const files = fileMap(result);
  assert.deepEqual(Object.keys(files).sort(), ['model.md', 'or-model.json']);
  assert.deepEqual(fs.readdirSync(path.dirname(files['model.md'])).sort(), ['model.md', 'or-model.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(files['or-model.json'], 'utf8')), validateOrModel(fullTypesModel).or_model);

  const md = fs.readFileSync(files['model.md'], 'utf8');
  assert.equal(result.modeling.markdown, md);
  assert.ok(md.includes(prose));
  for (const pattern of [/BINARY/, /INTEGER/, /CONTINUOUS/, /MINIMIZE/, /precision=0\.05/, /encode=true/, /encode=false/, /const_zero/, /0\.125/, /0\.375/, /不生成.*QUBO/]) {
    assert.match(md, pattern);
  }
  if (process.platform !== 'win32') {
    for (const file of Object.values(files)) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  // MCP path also rejects invalid CONTINUOUS encode string or missing precision with field diagnostics
  for (const badVar of [
    { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: 'log', precision: 0.05 },
    { vtype: 'CONTINUOUS', lb: 0, ub: 1, encode: true },
  ]) {
    const bad = (await handler({
      method: 'tools/call',
      params: { name: 'isingq_solve', arguments: { action: 'model', problem_summary: '反例', or_model: { variables: { w: badVar }, objective: { sense: 'MINIMIZE' } } } },
    })).structuredContent.data;
    assert.equal(bad.status, 'blocked');
    assert.equal(bad.blockers[0].code, 'or_model_invalid');
    assert.match(bad.blockers[0].message, /variables\.w\.(encode|precision)/);
  }

  // Large OR model (>40 vars) produces bounded compact model.md while keeping full or-model.json
  const largeVars = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`v${i}`, { vtype: 'INTEGER', lb: 0, ub: 10 }]));
  const largeLinear = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`v${i}`, i + 0.5]));
  const large = await f.service.guideSolve({
    action: 'model',
    or_model: { name: 'large_or', variables: largeVars, objective: { sense: 'MAXIMIZE', linear: largeLinear }, constraints: [{ sense: '<=', rhs: 100, linear: largeLinear }] },
    problem_summary: '大规模 OR',
  });
  assert.equal(large.status, 'modeled');
  assert.ok(large.modeling.markdown.length < 3000);
  assert.match(large.modeling.markdown, /\\sum_/);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(fileMap(large)['or-model.json'], 'utf8')).variables).length, 50);
  assert.deepEqual(f.calls, ZERO_CALLS);
});

test('or_model_file enforces exclusivity, review_file rejection, path/size/sha256 checks, and isolated snapshot semantics', async t => {
  const f = offlineFixture(t);
  const orDesc = f.writeFile(docExample, 'allocate.json');
  const imported = await f.service.guideSolve({ action: 'model', or_model_file: orDesc, problem_summary: '文件导入' });
  const inline = await f.service.guideSolve({ action: 'model', or_model: docExample, problem_summary: '文件导入' });
  assert.equal(imported.status, 'modeled');
  assert.deepEqual(fs.readFileSync(fileMap(imported)['or-model.json']), fs.readFileSync(fileMap(inline)['or-model.json']));
  assert.equal(fs.readFileSync(fileMap(imported)['model.md'], 'utf8'), fs.readFileSync(fileMap(inline)['model.md'], 'utf8'));

  // Deleting original source file does not break continuations
  fs.unlinkSync(orDesc.path);
  const afterDelete = await f.restart().guideSolve({ action: 'status', request_id: actionCall(imported, 'prepare').request_id });
  assert.equal(afterDelete.status, 'modeled');
  assert.equal(afterDelete.modeling.display, 'files_only');

  const reviewFile = { manifest_path: path.join(f.root, 'review.json'), content_digest: 'a'.repeat(64) };
  const cases = [
    ['missing problem_summary', () => ({ or_model: docExample, problem_summary: '' }), 'problem_required'],
    ['missing all 4 inputs', () => ({}), 'qubo_input_invalid'],
    ['qubo + or_model', () => ({ qubo: sampleQubo, or_model: docExample }), 'model_input_invalid'],
    ['or_model + or_model_file', ff => ({ or_model: docExample, or_model_file: ff.writeFile(docExample) }), 'model_input_invalid'],
    ['qubo_file + or_model_file', ff => ({ qubo_file: ff.writeFile(sampleQubo, 'q.json'), or_model_file: ff.writeFile(docExample, 'o.json') }), 'model_input_invalid'],
    ['or_model + review_file', () => ({ or_model: docExample, review_file: reviewFile }), 'input_invalid'],
    ['or_model_file + review_file', ff => ({ or_model_file: ff.writeFile(docExample), review_file: reviewFile }), 'input_invalid'],
    ['invalid descriptor', () => ({ or_model_file: { path: '/tmp/a.json' } }), 'or_model_file_invalid'],
    ['digest mismatch', ff => ({ or_model_file: { ...ff.writeFile(docExample), sha256: '0'.repeat(64) } }), 'or_model_file_digest_mismatch'],
    ['invalid UTF-8', ff => ({ or_model_file: ff.writeFile(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d])) }), 'or_model_file_json_invalid'],
    ['invalid JSON no echo', ff => ({ or_model_file: ff.writeFile('{"secret":"do-not-echo-or",') }), 'or_model_file_json_invalid'],
    ['directory as or_model_file', ff => ({ or_model_file: { path: ff.root, sha256: '0'.repeat(64) } }), 'file_type_invalid'],
    ['symlink as or_model_file', (ff, action) => {
      const real = ff.writeFile(docExample, `real-${action}.json`);
      const link = path.join(ff.root, `link-${action}.json`);
      fs.symlinkSync(real.path, link);
      return { or_model_file: { path: link, sha256: real.sha256 } };
    }, 'file_type_invalid'],
    ['missing file', ff => ({ or_model_file: { path: path.join(ff.root, 'absent.json'), sha256: '0'.repeat(64) } }), 'or_model_file_unavailable'],
    ['result JSON in file', ff => ({ or_model_file: ff.writeFile({ x: { x: 1 }, objVal: 6.25 }) }), 'or_model_invalid'],
    ['file_too_large', ff => ({ or_model_file: ff.writeFile(docExample) }), 'file_too_large', { ISINGQ_MAX_LOCAL_FILE_BYTES: '10' }],
    ['file_limit_invalid', ff => ({ or_model_file: ff.writeFile(docExample) }), 'file_limit_invalid', { ISINGQ_MAX_LOCAL_FILE_BYTES: '10MiB' }],
  ];

  for (const [name, buildArgs, expectedCode, env] of cases) {
    await t.test(name, async t => {
      for (const action of ['model', 'prepare']) {
        const ff = offlineFixture(t, { env });
        const res = await ff.service.guideSolve({ action, problem_summary: '负例', ...buildArgs(ff, action) });
        assert.equal(res.status, 'blocked', `${name}/${action}`);
        assert.equal(res.ready, false);
        assert.equal(res.blockers[0].code, expectedCode, `${name}/${action}: ${JSON.stringify(res.blockers)}`);
        assert.doesNotMatch(JSON.stringify(res), /do-not-echo-or/);
        assert.deepEqual(ff.requestFiles(), []);
        assert.deepEqual(ff.calls, ZERO_CALLS);
      }
    });
  }
});

test('direct prepare and model->prepare reach hybrid_openapi_unavailable blocked branch when ISINGQ_HYBRID_ENV=off and resist all bypasses and file tampering', async t => {
  const { solveCapabilities } = require('../packages/core/src/solve-capabilities');
  const f = offlineFixture(t, { env: { ISINGQ_HYBRID_ENV: 'off' } });

  const direct = await f.service.guideSolve({ action: 'prepare', or_model: fullTypesModel, problem_summary: '直接准备 OR' });
  assert.equal(direct.status, 'blocked');
  assert.equal(direct.ready, false);
  assert.equal(direct.blockers[0].code, 'hybrid_openapi_unavailable');
  assert.equal(direct.blockers[0].code, solveCapabilities({ ISINGQ_HYBRID_ENV: 'off' }).hybrid_blocker);
  assert.match(direct.reply, /未求解.*候选/);
  assert.equal(direct.result, undefined);
  assert.match(direct.blockers[0].message, /当前运行环境未启用混合求解/);
  assert.deepEqual(direct.actions.map(a => a.call.arguments.action), ['refresh', 'cancel']);
  assert.equal(direct.targets, undefined);
  assert.doesNotMatch(JSON.stringify(direct), /templateId/);
  noAudit(direct);

  // model -> prepare continuation reuses files without rewriting
  let writes = 0;
  const origWrite = WorkspaceArtifacts.prototype.write;
  WorkspaceArtifacts.prototype.write = function (...args) { writes++; return origWrite.apply(this, args); };
  t.after(() => { WorkspaceArtifacts.prototype.write = origWrite; });

  const modeled = await f.service.guideSolve({ action: 'model', or_model: docExample, problem_summary: '先建模后准备' });
  const prepCall = actionCall(modeled, 'prepare');
  const reqId = prepCall.request_id;
  assert.equal(writes, 2);

  // Artifact tampering detection & recovery without overwrite
  const orFile = fileMap(modeled)['or-model.json'];
  const original = fs.readFileSync(orFile, 'utf8');
  const edited = original.replace('"rhs":3', '"rhs":4');
  assert.equal(Buffer.byteLength(edited), Buffer.byteLength(original));
  fs.writeFileSync(orFile, edited);
  const damaged = await f.restart().guideSolve({ action: 'refresh', request_id: reqId });
  assert.equal(damaged.blockers[0].code, 'model_artifacts_changed');
  assert.equal(damaged.modeling.integrity, 'failed');
  assert.equal(fs.readFileSync(orFile, 'utf8'), edited);
  fs.writeFileSync(orFile, original);
  assert.equal((await f.restart().guideSolve({ action: 'refresh', request_id: reqId })).status, 'modeled');

  // Continue via ready-made prepare call
  const continued = await f.restart().guideSolve(prepCall);
  assert.equal(continued.status, 'blocked');
  assert.equal(continued.blockers[0].code, 'hybrid_openapi_unavailable');
  assert.equal(writes, 2);

  // status & refresh stay blocked without target calls
  const status = await f.restart().guideSolve({ action: 'status', request_id: reqId });
  assert.equal(status.status, 'blocked');
  assert.equal(status.modeling.display, 'files_only');
  assert.equal((await f.restart().guideSolve(actionCall(continued, 'refresh'))).blockers[0].code, 'hybrid_openapi_unavailable');

  // Malicious choose, funding, confirm, model replacement, review cannot bypass
  for (const [args, code] of [
    [{ action: 'choose', request_id: reqId }, 'hybrid_openapi_unavailable'],
    [{ action: 'choose', request_id: reqId, target_id: 'target_' + '1'.repeat(32) }, 'hybrid_openapi_unavailable'],
    [{ action: 'funding', request_id: reqId, payment: 'credits' }, 'hybrid_openapi_unavailable'],
    [{ action: 'funding', request_id: reqId, payment: 'balance' }, 'hybrid_openapi_unavailable'],
    [{ action: 'confirm', request_id: reqId, confirmation_ref: 'confirm_' + 'f'.repeat(32) }, 'hybrid_openapi_unavailable'],
    [{ action: 'prepare', request_id: reqId, qubo: sampleQubo }, 'input_invalid'],
    [{ action: 'review', request_id: reqId }, 'review_not_ready'],
  ]) {
    const res = await f.restart().guideSolve(args);
    assert.equal(res.status, 'blocked');
    assert.equal(res.ready, false);
    assert.equal(res.blockers[0].code, code);
  }

  // On-disk tampering to fake ready + confirmation_ref still blocked
  const planPath = path.join(f.guidedDir(), `${reqId}.json`);
  const tampered = { ...f.readPlan(reqId), state: 'ready', confirmation: { ref: 'confirm_' + '9'.repeat(32), basis: '0'.repeat(64) }, preparation: { ready: true, preparation_token: 'fake' } };
  fs.writeFileSync(planPath, JSON.stringify(tampered));
  const forged = await f.restart().guideSolve({ action: 'confirm', request_id: reqId, confirmation_ref: tampered.confirmation.ref });
  assert.equal(forged.status, 'blocked');
  assert.equal(forged.blockers[0].code, 'hybrid_openapi_unavailable');
  assert.equal(f.readPlan(reqId).confirmation, null);

  // cancel stops preparation permanently and suppresses full model markdown while keeping clickable links
  const cancelled = await f.restart().guideSolve(actionCall(forged, 'cancel'));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.modeling.display, 'files_only');
  assert.equal(cancelled.modeling.markdown, undefined);
  assert.equal(cancelled.modeling.files.length, 2);
  for (const action of ['prepare', 'refresh', 'confirm', 'choose', 'funding']) {
    const after = await f.restart().guideSolve({ action, request_id: reqId, ...(action === 'funding' ? { payment: 'credits' } : {}) });
    assert.equal(after.status, 'cancelled');
    assert.equal(after.ready, false);
    assert.equal(after.modeling.display, 'files_only');
    assert.equal(after.modeling.markdown, undefined);
    assert.equal(after.modeling.files.length, 2);
  }
  assert.deepEqual(f.calls, ZERO_CALLS);
});

test('OR model.md describes local check scope only, escapes constraint table expressions without italics, and preserves legacy exported artifact hashes', async t => {
  const f = offlineFixture(t);
  const specialModel = {
    name: 'italic_guard',
    variables: {
      A: { vtype: 'BINARY' },
      B: { vtype: 'INTEGER', lb: 0, ub: 5 },
      C: { vtype: 'INTEGER', lb: 0, ub: 5 },
      'v`1': { vtype: 'BINARY' },
      'v|1': { vtype: 'BINARY' },
      'v*1': { vtype: 'BINARY' },
    },
    objective: {
      sense: 'MAXIMIZE',
      constant: 0,
      linear: { A: 4, B: 6, C: 3 },
      quadratic: { 'A,B': -2, 'B,B': 0.5 },
    },
    constraints: [
      { name: 'linear_pos', sense: '<=', rhs: 10, linear: { A: 4, B: 6, C: 3 } },
      { name: 'linear_neg', sense: '>=', rhs: -5, linear: { A: -4, B: -1, C: 2 } },
      { name: 'quad_mix', sense: '<=', rhs: 12, linear: { A: -1 }, quadratic: { 'A,B': 2.5, 'B,C': -1, 'C,C': -0.5 } },
      { name: 'special_vars', sense: '<=', rhs: 2, linear: { 'v`1': 2, 'v|1': 3, 'v*1': 4 } },
      { name: 'const_zero', sense: '=', rhs: 0 },
    ],
  };
  const modeled = await f.service.guideSolve({ action: 'model', or_model: specialModel, problem_summary: '约束表转义回归' });
  assert.equal(modeled.status, 'modeled');

  const files = fileMap(modeled);
  const md = fs.readFileSync(files['model.md'], 'utf8');
  assert.deepEqual(JSON.parse(fs.readFileSync(files['or-model.json'], 'utf8')), validateOrModel(specialModel).or_model);

  // Static model.md states local check scope and never claims cloud compilation is unverified.
  assert.doesNotMatch(md, /云端编译能力与可行性尚未验证/);
  const scopeSection = md.split('## 核对范围')[1] || '';
  assert.match(scopeSection, /本机.*校验.*数学表达/);
  assert.match(scopeSection, /可行性|最优性/);

  // Constraint table wraps expressions in code spans so * is never parsed as Markdown italics.
  const tableRows = md.split('\n').filter(line => /^\| (linear_pos|linear_neg|quad_mix|special_vars|const_zero) \|/.test(line));
  assert.equal(tableRows.length, 5);
  assert.match(tableRows[0], /\| linear_pos \| `4\*A \+ 6\*B \+ 3\*C` \| <= \| 10 \|/);
  assert.match(tableRows[1], /\| linear_neg \| `- 4\*A - B \+ 2\*C` \| >= \| -5 \|/);
  assert.match(tableRows[2], /\| quad_mix \| `- A \+ 2\.5\*A\*B - B\*C - 0\.5\*C\^2` \| <= \| 12 \|/);
  assert.match(tableRows[3], /\| special_vars \| ``2\*v`1 \+ 3\*v\\\|1 \+ 4\*v\*1`` \| <= \| 2 \|/);
  assert.match(tableRows[4], /\| const_zero \| `0` \| = \| 0 \|/);
  for (const row of tableRows) {
    const exprCell = row.split(/(?<!\\)\|/).slice(2, 3)[0].trim();
    const withoutCodeSpans = exprCell.replace(/(`+)(?:(?!\1).)+\1/g, '');
    assert.ok(!withoutCodeSpans.includes('*'), '表达式单元格在代码跨度外不得含裸星号: ' + exprCell);
  }

  // Many backtick runs in a long variable name must not throw RangeError (iterative max, no spread).
  const { renderOrModel } = require('../packages/core/src/or-model');
  const manyTicksVar = 'x' + '`a'.repeat(150000);
  const longTickValidated = validateOrModel({
    variables: { [manyTicksVar]: { vtype: 'BINARY' } },
    objective: { sense: 'MINIMIZE', linear: { [manyTicksVar]: 1 } },
    constraints: [{ name: 'long_ticks', sense: '<=', rhs: 1, linear: { [manyTicksVar]: 2 } }],
  });
  const longTickMd = renderOrModel(longTickValidated.or_model, longTickValidated.summary);
  assert.ok(longTickMd.includes('| long_ticks | ``2*' + manyTicksVar + '`` | <= | 1 |'));

  // >20 terms summary stays plain text (not code-fenced).
  const manyVars = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`x${i}`, { vtype: 'BINARY' }]));
  const manyLin = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`x${i}`, 1]));
  const manyRes = await f.service.guideSolve({
    action: 'model',
    or_model: { variables: manyVars, objective: { sense: 'MINIMIZE', linear: manyLin }, constraints: [{ name: 'wide', sense: '<=', rhs: 5, linear: manyLin }] },
    problem_summary: '多系数约束摘要',
  });
  assert.match(manyRes.modeling.markdown, /\| wide \| 共 22 个线性项、0 个二次项（完整系数见 or-model\.json） \| <= \| 5 \|/);

  // Legacy exported model.md with the old wording and matching recorded hash still verifies untouched.
  const reqId = actionCall(modeled, 'prepare').request_id;
  const legacyMd = md.replace(/## 核对范围[\s\S]*$/, '## 核对范围\n\n本机已校验 OR 模型结构并生成数学表达。请对照业务说明检查约束是否完整。云端编译能力与可行性尚未验证。\n');
  const legacyBytes = Buffer.from(legacyMd, 'utf8');
  fs.writeFileSync(files['model.md'], legacyBytes);
  const planPath = path.join(f.guidedDir(), `${reqId}.json`);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const mdEntry = plan.artifacts.files.find(entry => entry.relative_path.endsWith('/model.md'));
  mdEntry.sha256 = sha256(legacyBytes);
  mdEntry.size_bytes = legacyBytes.length;
  plan.artifacts.markdown = legacyMd;
  fs.writeFileSync(planPath, JSON.stringify(plan));

  const verifiedLegacy = await f.restart().guideSolve({ action: 'refresh', request_id: reqId });
  assert.equal(verifiedLegacy.status, 'modeled');
  assert.equal(verifiedLegacy.modeling.integrity, 'current_verified');
  assert.equal(fs.readFileSync(files['model.md'], 'utf8'), legacyMd);
});

test('OR plans coexist with QUBO flow/legacy records and MCP schema/guidance match real OR contract', async t => {
  const f = offlineFixture(t, { allowTargets: true });
  assert.equal((await f.service.guideSolve({ action: 'model', or_model: docExample, problem_summary: '共存 OR' })).status, 'modeled');

  const quboPrepared = await f.service.guideSolve({ action: 'prepare', qubo: sampleQubo, problem_summary: '共存 QUBO' });
  assert.equal(quboPrepared.ready, true);
  assert.equal(quboPrepared.modeling.files.length, 3);
  const confirmArgs = actionCall(quboPrepared, 'confirm');
  assert.equal((await f.restart().guideSolve(confirmArgs)).status, 'submitted');
  assert.equal((await f.restart().guideSolve({ action: 'history' })).records.length, 1);
  assert.equal(f.readPlan(confirmArgs.request_id).model_kind, undefined);
  assert.equal((await f.restart().guideSolve({ action: 'status', request_id: confirmArgs.request_id })).status, 'candidate_ready');

  const handler = createHandler(f.service);
  const init = await handler({ method: 'initialize' });
  assert.ok(init.instructions.length < 1500);
  assert.match(init.instructions, /or_model/);
  assert.doesNotMatch(init.instructions, /OpenAPI暂未开放/);
  assert.match(init.instructions, /伊辛云混合求解/);

  const varSchemas = OR_MODEL_INPUT_SCHEMA.properties.variables.additionalProperties.oneOf;
  assert.equal(varSchemas.length, 3);
  assert.equal(varSchemas[0].properties.lb.const, 0);
  assert.equal(varSchemas[0].properties.ub.const, 1);
  assert.equal(varSchemas[0].properties.encode.type, 'boolean');
  assert.equal(varSchemas[1].properties.encode.type, 'boolean');
  assert.equal(varSchemas[2].properties.encode.const, true);
  assert.ok(varSchemas[2].required.includes('precision'));
  assert.equal(OR_MODEL_INPUT_SCHEMA.properties.name.maxLength, undefined);
  assert.deepEqual(GUIDED_TOOL_DEFINITION.inputSchema.allOf[0].then.oneOf.map(x=>x.required[0]),
    ['qubo','qubo_file','or_model','or_model_file','hybrid_file']);

  const guide = ordinaryModelingGuide();
  noAudit(guide);
  assert.doesNotMatch(guide.or_model_workflow, /OpenAPI暂未开放/);
  assert.match(guide.or_model_workflow, /伊辛云混合求解/);
  assert.ok(ORDINARY_INSTRUCTIONS.length < 1500);
  for (const uri of ['isingq://modeling/qubo', 'isingq://security/data-flow']) {
    const r = ordinaryResource(uri);
    assert.ok(r.text.length < 5000);
    assert.doesNotMatch(r.text, /OpenAPI暂未开放/);
    assert.match(r.text, /伊辛云混合求解/);
  }
});
