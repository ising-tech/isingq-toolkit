'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  McpProtocolError,
  SolverService,
  TOOLS,
  createHandler,
  serve,
} = require('../src/server');
const { SolveStore, saveApiKey } = require('../packages/core/src/store');
const { GUIDED_TOOL_DEFINITION } = require('../packages/core/src/guided-tools');
const srcDisplay = require('../src/workbuddy-display.cjs');
const compatDisplay = require('../scripts/workbuddy-display.cjs');

const BIN = path.resolve(__dirname, '..', 'bin', 'isingq-mcp.js');
const COMMENT_RE = /<!-- isingq-actions:([^\r\n]+) -->/g;

const QUBO = {
  num_bits: 2,
  linear: [{ index: 0, coefficient: -3 }, { index: 1, coefficient: -2 }],
  quadratic: [{ i: 0, j: 1, coefficient: 4 }],
  offset: 3,
  variables: [{ index: 0, name: 'xA', meaning: '方案A' }, { index: 1, name: 'xB', meaning: '方案B' }],
};

const OR_MODEL = {
  name: 'prod_wb_demo',
  variables: { x: { vtype: 'BINARY' }, y: { vtype: 'INTEGER', lb: 0, ub: 3 } },
  objective: { sense: 'MAXIMIZE', constant: 1.25, linear: { x: 2, y: 1 }, quadratic: { 'x,y': 0.5 } },
  constraints: [{ name: 'sum', linear: { x: 1, y: 1 }, sense: '=', rhs: 3 }],
};

const PROSE = '### 业务说明\n- 变量：x 主力线路，y 备用班次。\n- 目标：最大化综合收益。\n- 公式：$$\\max 1.25+2x+y+0.5xy$$';

const callReq = (args, name = 'isingq_solve') => ({ method: 'tools/call', params: { name, arguments: args } });

function sandbox(t, prefix = 'wb-prod-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(home, extra = {}) {
  const env = { ...process.env };
  delete env.ISINGQ_HYBRID_ENV;
  delete env.ISINGQ_API_KEY;
  delete env.ISINGQ_SIT_API_KEY;
  delete env.ISINGQ_MANAGED_MCP_ID;
  delete env.ISINGQ_MANAGED_MCP_TOKEN;
  delete env.ISINGQ_MANAGED_MCP_REQUIRE_RECORD;
  delete env.ISINGQ_RUNTIME_DIR;
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    ISINGQ_UPDATE_CHECK: 'off',
    ...extra,
  };
}

function parseOutput(text) {
  const matches = [...text.matchAll(COMMENT_RE)];
  assert.ok(matches.length <= 1, '最多只能有一个隐藏续接注释');
  if (!matches.length) return { visible: text, continuation: null };
  const [full, inner] = matches[0];
  assert.ok(!inner.includes('--') && !inner.includes('<') && !inner.includes('>'));
  const idx = text.lastIndexOf(full);
  return { visible: text.slice(0, idx).trimEnd(), continuation: JSON.parse(inner) };
}

function runStdioMessages(args, messages, env) {
  const input = messages.map(msg => JSON.stringify(msg)).join('\n') + '\n';
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    input,
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split('\n').filter(line => line.trim());
  return lines.map(line => JSON.parse(line));
}

function withProcessHybridEnv(value, fn) {
  const had = Object.hasOwn(process.env, 'ISINGQ_HYBRID_ENV');
  const prev = process.env.ISINGQ_HYBRID_ENV;
  if (value === undefined) delete process.env.ISINGQ_HYBRID_ENV;
  else process.env.ISINGQ_HYBRID_ENV = value;
  const restore = () => {
    if (had) process.env.ISINGQ_HYBRID_ENV = prev;
    else delete process.env.ISINGQ_HYBRID_ENV;
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

test('packaging & re-export: src/workbuddy-display.cjs is packaged and scripts/workbuddy-display.cjs re-exports it without package code referencing scripts/', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('src/'));
  assert.equal(compatDisplay.displayInstructions, srcDisplay.displayInstructions);
  assert.equal(compatDisplay.formatSolveResult, srcDisplay.formatSolveResult);
  assert.equal(compatDisplay.productionInstructions, srcDisplay.productionInstructions);
  assert.equal(compatDisplay.enhanceWorkBuddyTools, srcDisplay.enhanceWorkBuddyTools);

  const serverSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'server.js'), 'utf8');
  const binSrc = fs.readFileSync(BIN, 'utf8');
  assert.doesNotMatch(serverSrc, /require\(['"][^'"]*scripts\//);
  assert.doesNotMatch(binSrc, /require\(['"][^'"]*scripts\//);
});

test('CLI serve --workbuddy is mutually exclusive with --technical, refuses non-prod ISINGQ_HYBRID_ENV, and leaves configure-host untouched', async t => {
  const home = sandbox(t);
  const env = cleanEnv(home);

  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /serve \[--technical \| --workbuddy\]/);

  for (const args of [
    ['serve', '--technical', '--workbuddy'],
    ['serve', '--workbuddy', '--technical'],
  ]) {
    const res = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--workbuddy.*--technical|--technical.*--workbuddy/);
    assert.match(res.stderr, /互斥/);
  }

  const badSecret = 'sk-accidental-secret-must-not-echo-999';
  for (const badEnv of ['sit', '', '   ', 'PROD', 'prod ', 'staging', 'true', badSecret]) {
    const res = spawnSync(process.execPath, [BIN, 'serve', '--workbuddy'], {
      encoding: 'utf8',
      input: '',
      env: cleanEnv(home, { ISINGQ_HYBRID_ENV: badEnv }),
    });
    assert.equal(res.status, 1, `ISINGQ_HYBRID_ENV=${JSON.stringify(badEnv)} must be rejected`);
    assert.match(res.stderr, /scripts\/workbuddy-sit\.cjs/);
    assert.match(res.stderr, /isingq-mcp serve/);
    assert.equal(res.stderr.includes(badSecret), false, '非法值不得回显');
    assert.equal(res.stderr.includes('sk-accidental'), false, '非法值片段不得回显');
    if (badEnv === 'sit') {
      assert.match(res.stderr, /生产/);
      assert.match(res.stderr, /SIT 请使用/);
    }
    withProcessHybridEnv(badEnv, () => {
      assert.throws(
        () => createHandler({}, { tools_profile: 'workbuddy' }),
        err => /scripts\/workbuddy-sit\.cjs/.test(err.message)
          && !err.message.includes(badSecret)
          && !err.message.includes('sk-accidental'),
      );
    });
  }

  // Explicit ISINGQ_HYBRID_ENV=off stays usable for QUBO & local devices while disabling cloud hybrid OR.
  const offResponses = runStdioMessages(
    ['serve', '--workbuddy'],
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'isingq_modeling_guide_get', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'isingq_solve', arguments: { action: 'model', problem_summary: 'off 模式下本地 QUBO', qubo: QUBO } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'isingq_solve', arguments: { action: 'prepare', problem_summary: 'off 模式下混合 OR 应阻断', or_model: { variables: { x: { vtype: 'BINARY' } }, objective: { sense: 'MAXIMIZE', linear: { x: 1 } }, constraints: [] } } } },
    ],
    cleanEnv(home, { ISINGQ_HYBRID_ENV: 'off' }),
  );
  assert.equal(offResponses[1].result.structuredContent.data.capabilities.hybrid_prepare, false);
  assert.equal(offResponses[1].result.structuredContent.data.capabilities.qubo_solve, true);
  assert.equal(offResponses[2].result.structuredContent.data.status, 'modeled');
  assert.equal(offResponses[3].result.structuredContent.data.status, 'blocked');
  assert.equal(offResponses[3].result.structuredContent.data.blockers[0].code, 'hybrid_openapi_unavailable');

  // Conflict 1: process.env is default/prod, while injected SolverService runs on SIT or invalid env.
  const prodBaseEnv = cleanEnv(home);
  const sitService = new SolverService({
    store: new SolveStore(cleanEnv(home, { ISINGQ_HYBRID_ENV: 'sit' })),
    targetOptions: { environment: cleanEnv(home, { ISINGQ_HYBRID_ENV: 'sit' }) },
  });
  const secretInvalidService = new SolverService({
    store: new SolveStore(cleanEnv(home, { ISINGQ_HYBRID_ENV: badSecret })),
    targetOptions: { environment: cleanEnv(home, { ISINGQ_HYBRID_ENV: badSecret }) },
  });
  await withProcessHybridEnv(undefined, async () => {
    assert.throws(() => createHandler(sitService, { tools_profile: 'workbuddy' }), /scripts\/workbuddy-sit\.cjs/);
    await assert.rejects(() => serve(sitService, { tools_profile: 'workbuddy' }), /scripts\/workbuddy-sit\.cjs/);
    // Extra environment option must never mask the real service environment.
    assert.throws(() => createHandler(sitService, { tools_profile: 'workbuddy', environment: {} }), /scripts\/workbuddy-sit\.cjs/);
    assert.throws(
      () => createHandler(secretInvalidService, { tools_profile: 'workbuddy' }),
      err => /scripts\/workbuddy-sit\.cjs/.test(err.message) && !err.message.includes('sk-accidental'),
    );
  });

  // Conflict 2: process.env is SIT/invalid, while injected SolverService has prod env (must still refuse).
  const prodService = new SolverService({
    store: new SolveStore(prodBaseEnv),
    targetOptions: { environment: { ...prodBaseEnv, ISINGQ_HYBRID_ENV: 'prod' } },
  });
  await withProcessHybridEnv('sit', async () => {
    assert.throws(() => createHandler(prodService, { tools_profile: 'workbuddy' }), /scripts\/workbuddy-sit\.cjs/);
    assert.throws(() => createHandler(prodService, { tools_profile: 'workbuddy', environment: {} }), /scripts\/workbuddy-sit\.cjs/);
    await assert.rejects(() => serve(prodService, { tools_profile: 'workbuddy' }), /scripts\/workbuddy-sit\.cjs/);
    // Normal and technical profiles remain allowed under process.env SIT.
    assert.doesNotThrow(() => createHandler(prodService, { tools_profile: 'normal' }));
    assert.doesNotThrow(() => createHandler(prodService, { tools_profile: 'technical' }));
  });

  // Conflict 3: bidirectional off vs prod mismatch between process.env and injected SolverService must be rejected,
  // while aligned off + off succeeds and preserves QUBO/local capabilities with hybrid disabled.
  const offService = new SolverService({
    store: new SolveStore(cleanEnv(home, { ISINGQ_HYBRID_ENV: 'off' })),
    targetOptions: { environment: cleanEnv(home, { ISINGQ_HYBRID_ENV: 'off' }) },
  });
  await withProcessHybridEnv('off', async () => {
    assert.throws(() => createHandler(prodService, { tools_profile: 'workbuddy' }), /进程环境（off）与注入服务环境（prod）不一致/);
    await assert.rejects(() => serve(prodService, { tools_profile: 'workbuddy' }), /进程环境（off）与注入服务环境（prod）不一致/);
    const offHandler = createHandler(offService, { tools_profile: 'workbuddy' });
    const modeledQubo = await offHandler(callReq({ action: 'model', problem_summary: '对齐 off 本地 QUBO', qubo: QUBO }));
    assert.equal(modeledQubo.structuredContent.data.status, 'modeled');
    const blockedOr = await offHandler(callReq({ action: 'prepare', problem_summary: '对齐 off 阻断 OR', or_model: OR_MODEL }));
    assert.equal(blockedOr.structuredContent.data.status, 'blocked');
    assert.equal(blockedOr.structuredContent.data.blockers[0].code, 'hybrid_openapi_unavailable');
  });
  for (const procProd of [undefined, 'prod']) {
    await withProcessHybridEnv(procProd, async () => {
      assert.throws(() => createHandler(offService, { tools_profile: 'workbuddy' }), /进程环境（prod）与注入服务环境（off）不一致/);
      await assert.rejects(() => serve(offService, { tools_profile: 'workbuddy' }), /进程环境（prod）与注入服务环境（off）不一致/);
    });
  }

  // Untrusted Proxy service must never be accessed during createHandler().
  const forbiddenProxy = new Proxy({}, {
    get() { throw new Error('PROXY_GET_FORBIDDEN'); },
    getPrototypeOf() { throw new Error('PROXY_PROTO_FORBIDDEN'); },
  });
  withProcessHybridEnv(undefined, () => {
    assert.doesNotThrow(() => createHandler(forbiddenProxy, { tools_profile: 'workbuddy' }));
  });

  // configure-host and config --json do not auto-rewrite to --workbuddy.
  const cfgRes = spawnSync(process.execPath, [BIN, 'configure-host', '--name', 'workbuddy'], { encoding: 'utf8', env });
  assert.equal(cfgRes.status, 0, cfgRes.stderr);
  const wbCfg = JSON.parse(fs.readFileSync(path.join(home, '.workbuddy', 'mcp.json'), 'utf8'));
  assert.deepEqual(wbCfg.mcpServers.isingq.args.slice(-1), ['serve']);
  assert.equal(wbCfg.mcpServers.isingq.args.includes('--workbuddy'), false);
});

test('CLI serve --workbuddy runs independently offline in default prod and explicit prod, preserves runtime_identity and managed lifecycle', t => {
  const home = sandbox(t);
  const runtimeDir = path.join(home, 'runtime');
  const managedId = 'wb-prod-conn-1';
  const managedToken = 'a'.repeat(64);

  for (const extraEnv of [
    { ISINGQ_MANAGED_MCP_ID: managedId, ISINGQ_MANAGED_MCP_TOKEN: managedToken, ISINGQ_RUNTIME_DIR: runtimeDir },
    { ISINGQ_HYBRID_ENV: 'prod' },
  ]) {
    const responses = runStdioMessages(
      ['serve', '--workbuddy'],
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'isingq_modeling_guide_get', arguments: { problem_summary: '预算分配' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'isingq_knowledge_get', arguments: { topic: 'company' } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'isingq_solve', arguments: { action: 'model', problem_summary: '预算分配', or_model: OR_MODEL, model_markdown: PROSE } } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'isingq_solve', arguments: { action: 'model', problem_summary: '错误顶层名', name: 'bad_top', or_model: OR_MODEL } } },
      ],
      cleanEnv(home, extraEnv),
    );
    assert.equal(responses.length, 6);

    const init = responses[0].result;
    assert.equal(init.serverInfo.name, 'isingq-mcp');
    assert.ok(init.instructions.includes(srcDisplay.displayInstructions));
    assert.match(init.instructions, /or_model\.name/);
    assert.match(init.instructions, /伊辛云生产环境/);
    assert.match(init.instructions, /主机能力/);
    assert.match(init.instructions, /报价.*时限/);
    assert.match(init.instructions, /冻结.*结算.*解冻/);
    assert.match(init.instructions, /快捷建议.*继续/);
    assert.match(init.instructions, /AskUserQuestion/);
    assert.doesNotMatch(init.instructions, /仅混合.*采用.*冻结/);
    assert.match(init.instructions, /pending.*已冻结/);
    assert.match(init.instructions, /free.*解冻/);
    assert.match(init.instructions, /unpaid.*核查原任务/);
    assert.doesNotMatch(init.instructions, /api\.isingq\.com|api-sit\.isingq\.com|\bSIT\b/);

    const list = responses[1].result;
    assert.deepEqual(list.tools.map(tool => tool.name), [
      'isingq_api_key_setup',
      'isingq_knowledge_get',
      'isingq_modeling_guide_get',
      'isingq_solve',
    ]);
    const solve = list.tools.find(tool => tool.name === 'isingq_solve');
    assert.ok(solve.description.includes(srcDisplay.displayInstructions));
    assert.match(solve.description, /or_model\.name/);
    assert.match(solve.description, /伊辛云生产环境/);
    assert.match(solve.description, /冻结.*结算.*解冻/);
    assert.doesNotMatch(solve.description, /api\.isingq\.com|api-sit\.isingq\.com|\bSIT\b/);
    assert.equal(solve.inputSchema.additionalProperties, false);
    assert.equal(solve.inputSchema.properties.name, undefined);
    const baseOrDesc = GUIDED_TOOL_DEFINITION.inputSchema.properties.or_model.description;
    assert.ok(solve.inputSchema.properties.or_model.description.includes(baseOrDesc), '应保留既有 or_model.description');
    assert.match(solve.inputSchema.properties.or_model.description, /or_model\.name.*顶层 name/);
    assert.match(solve.inputSchema.properties.or_model.properties.name.description, /or_model\.name/);
    assert.match(solve.inputSchema.properties.precheck_consent.description, /伊辛云生产环境/);
    for (const key of ['or_model', 'precheck_consent', 'hybrid_file', 'confirmation_ref', 'payment']) {
      assert.doesNotMatch(solve.inputSchema.properties[key].description, /\bSIT\b|api\.isingq\.com|api-sit\.isingq\.com/);
    }

    // Non-solve tools keep JSON text matching structuredContent, plus runtime_identity.
    const guideRes = responses[2].result;
    assert.equal(guideRes.isError, false);
    assert.deepEqual(JSON.parse(guideRes.content[0].text), guideRes.structuredContent);
    assert.equal(guideRes.structuredContent.runtime_identity.contract_version, 'isingq-runtime-identity-v1');
    assert.equal(guideRes.structuredContent.runtime_identity.tools_profile, 'workbuddy');
    if (extraEnv.ISINGQ_MANAGED_MCP_ID) {
      assert.equal(guideRes.structuredContent.runtime_identity.connection_id, managedId);
      assert.equal(guideRes.structuredContent.runtime_identity.connection_token, managedToken);
    }

    const knowRes = responses[3].result;
    assert.equal(knowRes.isError, false);
    assert.deepEqual(JSON.parse(knowRes.content[0].text), knowRes.structuredContent);

    // isingq_solve model is formatted into Markdown with links and hidden continuation, hiding internal parameters.
    const modelRes = responses[4].result;
    assert.equal(modelRes.isError, false);
    assert.equal(modelRes.structuredContent.ok, true);
    assert.equal(modelRes.structuredContent.data.status, 'modeled');
    const out = parseOutput(modelRes.content[0].text);
    assert.ok(!out.visible.trimStart().startsWith('{'));
    assert.ok(out.visible.includes('最大化综合收益'));
    assert.match(out.visible, /model\.md/);
    assert.match(out.visible, /or-model\.json/);
    assert.doesNotMatch(out.visible, /request_id|confirmation_ref|isingq_solve|solve_id|target_id/);
    assert.ok(out.continuation.actions.some(a => a.call.arguments.action === 'prepare'));

    // Top-level name is strictly rejected.
    const badName = responses[5].result;
    assert.equal(badName.structuredContent.data.status, 'blocked');
    assert.equal(badName.structuredContent.data.blockers[0].code, 'input_invalid');
  }

  // Managed live state file is cleaned up cleanly when serve --workbuddy exits.
  const connDir = path.join(runtimeDir, 'mcp-connections');
  if (fs.existsSync(connDir)) {
    assert.equal(fs.readdirSync(connDir).filter(name => name.endsWith('.live.json')).length, 0);
  }
});

test('normal and technical profiles keep original tool count, raw JSON output, and untouched shared definitions', async t => {
  const home = sandbox(t);
  const toolsSnapshot = structuredClone(TOOLS);
  const guidedSnapshot = structuredClone(GUIDED_TOOL_DEFINITION);

  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const service = new SolverService({
    store: new SolveStore(env),
    targetOptions: { environment: env },
  });

  const wbHandle = withProcessHybridEnv(undefined, () => createHandler(service, { tools_profile: 'workbuddy' }));
  const wbList = await wbHandle({ method: 'tools/list' });
  assert.equal(wbList.tools.length, 4);
  assert.deepEqual(TOOLS, toolsSnapshot, 'workbuddy tools/list must not mutate shared TOOLS');
  assert.deepEqual(GUIDED_TOOL_DEFINITION, guidedSnapshot, 'workbuddy tools/list must not mutate GUIDED_TOOL_DEFINITION');

  const normalHandle = createHandler(service, { tools_profile: 'normal' });
  const normalInit = await normalHandle({ method: 'initialize', params: {} });
  assert.equal(normalInit.instructions.includes(srcDisplay.displayInstructions), false);
  const normalList = await normalHandle({ method: 'tools/list' });
  assert.deepEqual(normalList.tools.map(x => x.name), [
    'isingq_api_key_setup',
    'isingq_knowledge_get',
    'isingq_modeling_guide_get',
    'isingq_solve',
  ]);
  const normalModel = await normalHandle(callReq({ action: 'model', problem_summary: '普通模式', qubo: QUBO, model_markdown: PROSE }));
  assert.deepEqual(JSON.parse(normalModel.content[0].text), normalModel.structuredContent.data);

  const techHandle = createHandler(service, { tools_profile: 'technical' });
  const techList = await techHandle({ method: 'tools/list' });
  assert.equal(techList.tools.length, TOOLS.length);
  const techModel = await techHandle(callReq({ action: 'model', problem_summary: '技术模式', qubo: QUBO }));
  assert.deepEqual(JSON.parse(techModel.content[0].text), techModel.structuredContent.data);

  // Normal and technical handlers are unaffected when process.env ISINGQ_HYBRID_ENV=sit or off.
  withProcessHybridEnv('sit', () => {
    assert.doesNotThrow(() => createHandler(service, { tools_profile: 'normal' }));
  });
  withProcessHybridEnv('off', () => {
    assert.doesNotThrow(() => createHandler(service, { tools_profile: 'technical' }));
  });
});

test('workbuddy mode runs offline local/cloud QUBO, preserves errors & update_notice, hides internal parameters, and never leaks credentials', async t => {
  const home = sandbox(t);
  const secret = 'prod-super-secret-fixture-key-987654';
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'cfg'),
    XDG_DATA_HOME: path.join(home, 'data'),
    ISINGQ_API_KEY: secret,
  };
  saveApiKey(secret, env);

  let noticeDelivered = false;
  const backgroundUpdates = {
    takeNotice() {
      if (noticeDelivered) return null;
      noticeDelivered = true;
      return { text: '已检测到新版本提示。' };
    },
  };

  const service = new SolverService({
    store: new SolveStore(env),
    targetOptions: {
      environment: env,
      catalogClientFactory: () => ({
        get: async () => ({
          schemaVersion: 1,
          uploadLimits: { maxCsvBytes: 1048576 },
          computerTypes: [{
            id: 7,
            name: '生产云矩阵机',
            spinNumber: '512',
            price: 4,
            computeCreditCost: 8,
            executionCapabilities: {
              problemTypes: ['qubo'],
              inputFormats: ['csv', 'npz'],
              minDimension: 1,
              maxDimension: 512,
              maxCalculateCount: 1,
              fixedPostProcess: 1,
              supportsH: false,
            },
          }],
        }),
      }),
      cloudTransportFactory: () => ({
        execution_mode: 'live',
        prepareSubmission: () => ({ Authorization: secret, channel: 'sdk' }),
        submit: async () => ({ task_id: 'cloud-qubo-100' }),
        poll: async () => ({ status: 'succeeded', bits: [1, 0], energy: -3 }),
      }),
      localTransportFactory: () => ({
        execution_mode: 'live',
        prepareSubmission: () => ({}),
        probe: async () => ({ config: { deviceName: 'local-prod', version: '1', maxScale: 64, maxPrecision: '8bit' }, runtime: { bootTimestamp: 1 }, status: { status: 'stable' } }),
        submit: async () => ({ task_id: 'local-qubo-55' }),
        poll: async () => ({ status: 'succeeded', bits: [0, 1], energy: -2 }),
      }),
    },
  });
  service.profileSave({ name: '本地机A', api_base_url: 'http://offline-local.test/device', web_base_url: 'http://offline-local.test/web' });

  const handle = withProcessHybridEnv(undefined, () => createHandler(service, {
    tools_profile: 'workbuddy',
    backgroundUpdates,
    configureApiKey: () => ({
      configured: true,
      status: 'configured',
      execution_mode: 'live',
      credential_effect: 'written',
      remote_verification: 'unverified',
      no_real_credentials: false,
      credential_presence: 'available',
    }),
  }));

  // update_notice works on modeling guide; setup stays ordinary JSON and leaks no secret.
  const guide = await handle(callReq({}, 'isingq_modeling_guide_get'));
  assert.deepEqual(guide.structuredContent.update_notice, { text: '已检测到新版本提示。' });
  const setup = await handle(callReq({}, 'isingq_api_key_setup'));
  assert.deepEqual(JSON.parse(setup.content[0].text), setup.structuredContent);
  assert.doesNotMatch(JSON.stringify(setup), new RegExp(secret));

  // Local QUBO solve + status + history: Markdown display, no internal params, no hybrid freeze wording.
  const prepLocal = await handle(callReq({ action: 'prepare', problem_summary: '本地求解', qubo: QUBO, preferred_target: '本地机A', model_markdown: PROSE }));
  const localOut = parseOutput(prepLocal.content[0].text);
  assert.ok(localOut.visible.includes('最大化综合收益'));
  assert.doesNotMatch(localOut.visible, /request_id|confirmation_ref|isingq_solve|target_id|混合冻结|混合结算/);
  const confirmLocal = prepLocal.structuredContent.data.actions.find(a => a.call.arguments.action === 'confirm').call.arguments;
  const subLocal = await handle(callReq(confirmLocal));
  const statLocal = await handle(callReq({ action: 'status', request_id: confirmLocal.request_id }));
  const statOut = parseOutput(statLocal.content[0].text);
  assert.ok(statOut.visible.includes('local-qubo-55'));
  assert.doesNotMatch(statOut.visible, /OR 混合|混合结算|混合冻结|request_id|solve_id/);
  assert.doesNotMatch(JSON.stringify(subLocal) + JSON.stringify(statLocal), new RegExp(secret));

  // Cloud QUBO prepare -> confirm_payment -> status: no secret leak, no hybrid freeze wording.
  const prepCloud = await handle(callReq({ action: 'prepare', problem_summary: '云矩阵求解', qubo: QUBO, preferred_target: '生产云矩阵机', model_markdown: PROSE }));
  const payCloud = prepCloud.structuredContent.data.actions.find(a => a.call.arguments.action === 'confirm_payment' && a.call.arguments.payment === 'balance').call.arguments;
  const subCloud = await handle(callReq(payCloud));
  const statCloud = await handle(callReq({ action: 'status', request_id: payCloud.request_id }));
  assert.doesNotMatch(statCloud.content[0].text, /OR 混合|混合结算|混合冻结|待补付/);
  assert.doesNotMatch(JSON.stringify(prepCloud) + JSON.stringify(subCloud) + JSON.stringify(statCloud), new RegExp(secret));

  // Protocol errors are not swallowed.
  await assert.rejects(() => handle({ method: 'unknown/method' }), err => err instanceof McpProtocolError && err.code === -32601);
  await assert.rejects(() => handle({ method: 'resources/read', params: { uri: 'isingq://missing' } }), err => err instanceof McpProtocolError && err.code === -32002);
});

test('workbuddy mode formats hybrid pending/free/unpaid accurately without supplemental-payment prompts and isolates non-hybrid tasks', async () => {
  const errHandle = withProcessHybridEnv(undefined, () => createHandler({
    guideSolve: async () => {
      throw new Error('simulated failure');
    },
  }, { tools_profile: 'workbuddy' }));
  const errRes = await errHandle(callReq({ action: 'history' }));
  assert.equal(errRes.isError, true);
  assert.deepEqual(JSON.parse(errRes.content[0].text), errRes.structuredContent);

  const histHandle = withProcessHybridEnv(undefined, () => createHandler({
    guideSolve: async () => ({
      status: 'history',
      reply: '本页共有 4 条调用记录。',
      total: 4,
      next_offset: null,
      records: [
        {
          status: 'payment_pending',
          reply: '计算已完成，结果尚不可交付。',
          task: { task_number: 'hyb-unpaid-1', target: { name: '混合求解器', location: '云端' }, status: 'payment_pending', model_kind: 'or_model', billing_status: 'unpaid', has_deliverable: false },
          result: { objective: 999999, variables: { x: 1 } },
          actions: [],
        },
        {
          status: 'running',
          reply: '原任务正在运行。',
          task: { task_number: 'hyb-pending-2', target: { name: '混合求解器', location: '云端' }, status: 'running', model_kind: 'or_model', billing_status: 'pending', has_deliverable: false },
          result: { objective: 888888, variables: { x: 1 } },
          actions: [],
        },
        {
          status: 'failed',
          reply: '本次调用未成功完成。',
          task: { task_number: 'hyb-free-3', target: { name: '混合求解器', location: '云端' }, status: 'failed', model_kind: 'or_model', billing_status: 'free', has_deliverable: false },
          result: { objective: 777777, variables: { x: 1 } },
          actions: [],
        },
        {
          status: 'candidate_ready',
          reply: '本地任务完成。',
          task: { task_number: 'local-task-4', target: { name: '本地机A', location: '本地' }, status: 'candidate_ready' },
          result: { objective: -2, bits: [0, 1] },
          actions: [],
        },
      ],
      actions: [],
    }),
  }, { tools_profile: 'workbuddy' }));

  const histRes = await histHandle(callReq({ action: 'history' }));
  const text = histRes.content[0].text;
  assert.equal(histRes.isError, false);
  assert.equal(histRes.structuredContent.ok, true);
  assert.doesNotMatch(text, /补付/);
  assert.doesNotMatch(text, /999999|888888|777777/);
  assert.match(text, /hyb-unpaid-1.*OR 混合，混合结算：未结算，请核查原任务/);
  assert.match(text, /hyb-pending-2.*OR 混合，混合结算：已冻结，待结算/);
  assert.match(text, /hyb-free-3.*OR 混合，混合结算：未计费，如有冻结已解冻/);
  assert.match(text, /local-task-4[^\n]*目标值：-2/);
  const localLine = text.split('\n').find(line => line.includes('local-task-4'));
  assert.doesNotMatch(localLine, /OR 混合|混合结算|冻结|解冻/);
});
