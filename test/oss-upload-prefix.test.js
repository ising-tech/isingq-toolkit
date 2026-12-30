'use strict';
process.env.ISINGQ_UPDATE_CHECK = 'off';

// Intercept the HTTP implementation used by core; never fall through to cloud.
const http = require('undici');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const core = require('../packages/core');
const { IsingQError, IsingQTransport } = require('../src/isingq');

const PRIVATE_KEY = 'private-api-key-sentinel';
const PRIVATE_POLICY = 'PRIVATE_POLICY_SENTINEL';
const PRIVATE_SIGNATURE = 'PRIVATE_SIGNATURE_SENTINEL';
const PRIVATE_CREDENTIAL = 'PRIVATE_CREDENTIAL_SENTINEL';
const PRIVATE_TOKEN = 'PRIVATE_TOKEN_SENTINEL';
const PROD_DIR = 'open-api/123456/20261224/a1b2c3d4e5f60718293a4b5c6d7e8f90/';
const MATRIX = { content: Buffer.from('0,1\n1,0\n'), sha256: 'a'.repeat(64) };
const ARGS = {
  qubo: { num_bits: 1 },
  model_summary: 'oss upload prefix contract',
  idempotency_key: 'oss-upload-prefix-contract',
  solver_options: { use_credit: false },
};

function makeSignaturePayload(overrides = {}) {
  const data = {
    host: 'https://bucket.oss-cn-hangzhou.aliyuncs.com/',
    policy: PRIVATE_POLICY,
    signature: PRIVATE_SIGNATURE,
    x_oss_credential: PRIVATE_CREDENTIAL,
    x_oss_date: '20261224T080000Z',
    security_token: PRIVATE_TOKEN,
    ...overrides,
  };
  return { data };
}

function makeServiceFixture() {
  const runs = new Map();
  const store = {
    findByIdempotency(digest) { return [...runs.values()].find(run => run.idempotency_digest === digest); },
    save(run) { runs.set(run.solve_id, structuredClone(run)); },
    get(id) { return runs.get(id); },
  };
  const transport = new IsingQTransport({ apiKey: () => PRIVATE_KEY });
  return { service: new core.SolverService({ store, transport }), store, transport };
}

test('prepends validated server dir to OSS form key and matching inputJFile while preserving policy and unique filenames', async t => {
  const previous = http.fetch;
  t.after(() => { http.fetch = previous; });

  const cases = [
    {
      name: 'production trailing-slash dir with trailing-slash host',
      host: 'https://bucket.oss-cn-hangzhou.aliyuncs.com/',
      dir: PROD_DIR,
      expectedHostPrefix: 'https://bucket.oss-cn-hangzhou.aliyuncs.com',
      expectedDirPrefix: PROD_DIR,
    },
    {
      name: 'valid relative dir without trailing slash and host with base path',
      host: 'https://oss.example/upload',
      dir: PROD_DIR.slice(0, -1),
      expectedHostPrefix: 'https://oss.example/upload',
      expectedDirPrefix: PROD_DIR,
    },
  ];

  for (const item of cases) {
    const uploadedForms = [];
    const createdBodies = [];
    http.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes('/files/getPostSignatureForOssUpload')) {
        return Response.json(makeSignaturePayload({ host: item.host, dir: item.dir }));
      }
      if (target === new URL(item.host).toString()) {
        uploadedForms.push(init.body);
        return new Response('');
      }
      if (target.includes('/tasks/create-general')) {
        createdBodies.push(JSON.parse(init.body));
        return Response.json({ task_id: `task-${createdBodies.length}` });
      }
      throw new Error(`UNEXPECTED_MOCK_REQUEST:${target}`);
    };

    const transport = new IsingQTransport({ apiKey: () => PRIVATE_KEY });
    const first = await transport.submit(MATRIX, { use_credit: false });
    const second = await transport.submit(MATRIX, { use_credit: false });
    assert.equal(first.task_id, 'task-1');
    assert.equal(second.task_id, 'task-2');
    assert.equal(uploadedForms.length, 2, item.name);
    assert.equal(createdBodies.length, 2, item.name);

    const keys = [];
    for (let i = 0; i < 2; i += 1) {
      const form = uploadedForms[i];
      const key = form.get('key');
      keys.push(key);
      assert.ok(key.startsWith(item.expectedDirPrefix), `${item.name}: key must start with dir`);
      assert.match(key.slice(item.expectedDirPrefix.length), /^[0-9a-f]{8}\/isingq-mcp-qubo\.csv$/, `${item.name}: unique filename preserved`);
      assert.equal(createdBodies[i].inputJFile, `${item.expectedHostPrefix}/${key}`, `${item.name}: inputJFile must match uploaded object key`);
      assert.equal(form.get('policy'), PRIVATE_POLICY, `${item.name}: policy must remain untouched`);
      assert.equal(form.get('x-oss-signature'), PRIVATE_SIGNATURE);
      assert.equal(form.get('x-oss-signature-version'), 'OSS4-HMAC-SHA256');
      assert.equal(form.get('x-oss-credential'), PRIVATE_CREDENTIAL);
      assert.equal(form.get('x-oss-date'), '20261224T080000Z');
      assert.equal(form.get('x-oss-security-token'), PRIVATE_TOKEN);
      assert.equal(form.get('success_action_status'), '200');
      assert.equal(form.get('file')?.name, 'isingq-mcp-qubo.csv');
    }
    assert.notEqual(keys[0], keys[1], `${item.name}: repeated uploads must keep unique keys`);
  }
});

test('preserves legacy compatibility when server omits dir field completely', async t => {
  const previous = http.fetch;
  t.after(() => { http.fetch = previous; });

  let uploadedForm = null;
  let createdBody = null;
  http.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('/files/getPostSignatureForOssUpload')) {
      return Response.json(makeSignaturePayload({ host: 'https://oss.example/upload' }));
    }
    if (target === 'https://oss.example/upload') {
      uploadedForm = init.body;
      return new Response('');
    }
    if (target.includes('/tasks/create-general')) {
      createdBody = JSON.parse(init.body);
      return Response.json({ task_id: 'legacy-task-1' });
    }
    throw new Error(`UNEXPECTED_MOCK_REQUEST:${target}`);
  };

  const transport = new IsingQTransport({ apiKey: () => PRIVATE_KEY });
  const result = await transport.submit(MATRIX, { use_credit: false });
  assert.equal(result.task_id, 'legacy-task-1');
  const key = uploadedForm.get('key');
  assert.match(key, /^[0-9a-f]{8}\/isingq-mcp-qubo\.csv$/);
  assert.equal(createdBody.inputJFile, `https://oss.example/upload/${key}`);
  assert.equal(uploadedForm.get('policy'), PRIVATE_POLICY);
});

test('rejects invalid or malformed server dir at upload_signature without retry, fallback, upload, task creation or secret leakage', async t => {
  const previous = http.fetch;
  t.after(() => { http.fetch = previous; });

  const invalidDirs = [
    '',
    '   ',
    null,
    0,
    12345,
    false,
    true,
    ['open-api/SECRET_DIR_SENTINEL/'],
    { dir: 'open-api/SECRET_DIR_SENTINEL/' },
    '/',
    '/open-api/SECRET_DIR_SENTINEL/',
    'C:/open-api/SECRET_DIR_SENTINEL/',
    '../SECRET_DIR_SENTINEL/',
    'open-api/../SECRET_DIR_SENTINEL/',
    'open-api/123/..',
    './SECRET_DIR_SENTINEL/',
    'open-api/./SECRET_DIR_SENTINEL/',
    '.',
    '..',
    'open-api/%2e%2e/SECRET_DIR_SENTINEL/',
    'https://evil.example/SECRET_DIR_SENTINEL/',
    'http://evil.example/SECRET_DIR_SENTINEL/',
    'oss://bucket/SECRET_DIR_SENTINEL/',
    '//evil.example/SECRET_DIR_SENTINEL/',
    'open-api\\SECRET_DIR_SENTINEL\\',
    'open-api/..\\SECRET_DIR_SENTINEL/',
    'open-api/SECRET_DIR_SENTINEL/?foo=bar',
    'open-api/SECRET_DIR_SENTINEL/#frag',
    'open-api/123?SECRET_DIR_SENTINEL=1/',
    'open-api/123#SECRET_DIR_SENTINEL/',
    'open-api//SECRET_DIR_SENTINEL/',
    'open-api/SECRET_DIR_SENTINEL//',
    'open-api/SECRET_DIR_SENTINEL/\n',
    'open-api/SECRET_DIR_SENTINEL\r/',
    'open-api/SECRET_DIR_SENTINEL\x00/',
    'open-api/SECRET_DIR_SENTINEL\x1f/',
    'open-api/SECRET_DIR_SENTINEL\x7f/',
    'open-api/SECRET_DIR_SENTINEL\t/',
    'open-api/ SECRET_DIR_SENTINEL/',
    `open-api/${'a'.repeat(512)}/`,
  ];

  const leakedPattern = /SECRET_DIR_SENTINEL|evil\.example|foo=bar|frag|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_CREDENTIAL_SENTINEL|PRIVATE_TOKEN_SENTINEL|private-api-key-sentinel/;

  for (const dir of invalidDirs) {
    let signatureCalls = 0;
    let uploadCalls = 0;
    let createCalls = 0;
    http.fetch = async url => {
      const target = String(url);
      if (target.includes('/files/getPostSignatureForOssUpload')) {
        signatureCalls += 1;
        return Response.json(makeSignaturePayload({ dir }));
      }
      if (target.includes('/tasks/create-general')) {
        createCalls += 1;
        throw new Error('CREATE_MUST_NOT_RUN');
      }
      uploadCalls += 1;
      throw new Error('UPLOAD_MUST_NOT_RUN');
    };

    const transport = new IsingQTransport({ apiKey: () => PRIVATE_KEY });
    await assert.rejects(
      () => transport.submit(MATRIX, { use_credit: false }),
      error => {
        assert.ok(error instanceof IsingQError);
        assert.equal(error.phase, 'upload_signature');
        assert.equal(error.retryable, false);
        assert.equal(error.submissionOutcome, 'not_created');
        assert.equal(error.submissionUnknown, false);
        assert.equal(error.providerMessage, null);
        assert.ok(error.message.length > 0);
        assert.doesNotMatch(error.message, leakedPattern);
        return true;
      },
    );
    assert.equal(signatureCalls, 1, `dir=${JSON.stringify(dir)} must not retry signature`);
    assert.equal(uploadCalls, 0, `dir=${JSON.stringify(dir)} must not upload`);
    assert.equal(createCalls, 0, `dir=${JSON.stringify(dir)} must not create task`);
  }
});

test('SolverService and DSH isingq_solve_start enforce dir prefix and reject invalid dir cleanly without task creation', async t => {
  const previousFetch = http.fetch;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isingq-oss-prefix-dsh-'));
  const replacements = {
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    XDG_DATA_HOME: path.join(directory, 'data'),
    ISINGQ_API_KEY: PRIVATE_KEY,
  };
  const previousEnv = Object.fromEntries(Object.keys(replacements).map(name => [name, process.env[name]]));
  Object.assign(process.env, replacements);
  t.after(() => {
    http.fetch = previousFetch;
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // 1. SolverService rejects invalid dir with sanitized persisted run and zero upload/create calls.
  {
    let uploadCalls = 0;
    let createCalls = 0;
    http.fetch = async url => {
      const target = String(url);
      if (target.includes('/files/getPostSignatureForOssUpload')) {
        return Response.json(makeSignaturePayload({ dir: '../SECRET_DIR_SENTINEL/' }));
      }
      if (target.includes('/tasks/create-general')) {
        createCalls += 1;
        throw new Error('CREATE_MUST_NOT_RUN');
      }
      uploadCalls += 1;
      throw new Error('UPLOAD_MUST_NOT_RUN');
    };
    const f = makeServiceFixture();
    await assert.rejects(
      () => f.service.start(ARGS),
      error => {
        assert.equal(error.run.status, 'failed');
        assert.equal(error.run.submission_outcome, 'not_created');
        assert.doesNotMatch(error.message, /SECRET_DIR_SENTINEL|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
        assert.doesNotMatch(JSON.stringify(error.run), /SECRET_DIR_SENTINEL|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
        return true;
      },
    );
    assert.equal(uploadCalls, 0);
    assert.equal(createCalls, 0);
  }

  // 2. DSH isingq_solve_start succeeds with production dir and matches form key with inputJFile.
  const plugin = await import(pathToFileURL(path.join(__dirname, '../packages/dsh-plugin/index.mjs')));
  const tools = [];
  plugin.apply({ tools: { register(tool) { tools.push(tool); } } });
  const start = tools.find(tool => tool.name === 'isingq_solve_start');
  assert.ok(start);

  {
    let uploadedForm = null;
    let createdBody = null;
    http.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes('/files/getPostSignatureForOssUpload')) {
        return Response.json(makeSignaturePayload({ dir: PROD_DIR }));
      }
      if (target === 'https://bucket.oss-cn-hangzhou.aliyuncs.com/') {
        uploadedForm = init.body;
        return new Response('');
      }
      if (target.includes('/tasks/create-general')) {
        createdBody = JSON.parse(init.body);
        return Response.json({ task_id: 'dsh-task-1' });
      }
      throw new Error(`UNEXPECTED_MOCK_REQUEST:${target}`);
    };

    const run = await start.execute({ ...ARGS, idempotency_key: 'dsh-valid-dir' });
    assert.equal(run.status, 'submitted');
    const key = uploadedForm.get('key');
    assert.ok(key.startsWith(PROD_DIR));
    assert.equal(uploadedForm.get('policy'), PRIVATE_POLICY);
    assert.equal(createdBody.inputJFile, `https://bucket.oss-cn-hangzhou.aliyuncs.com/${key}`);
  }

  // 3. DSH isingq_solve_start rejects malformed dir without upload/create or leaking dir/signature.
  {
    let uploadCalls = 0;
    let createCalls = 0;
    http.fetch = async url => {
      const target = String(url);
      if (target.includes('/files/getPostSignatureForOssUpload')) {
        return Response.json(makeSignaturePayload({ dir: 'open-api/SECRET_DIR_SENTINEL/?bad=1' }));
      }
      if (target.includes('/tasks/create-general')) {
        createCalls += 1;
        throw new Error('CREATE_MUST_NOT_RUN');
      }
      uploadCalls += 1;
      throw new Error('UPLOAD_MUST_NOT_RUN');
    };

    await assert.rejects(
      () => start.execute({ ...ARGS, idempotency_key: 'dsh-invalid-dir' }),
      error => {
        assert.ok(error instanceof core.SolveStartError);
        assert.equal(error.run.status, 'failed');
        assert.equal(error.run.submission_outcome, 'not_created');
        assert.doesNotMatch(error.message, /SECRET_DIR_SENTINEL|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
        assert.doesNotMatch(JSON.stringify(error.run), /SECRET_DIR_SENTINEL|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
        return true;
      },
    );
    assert.equal(uploadCalls, 0);
    assert.equal(createCalls, 0);
  }
});

test('upload 403 does not retry, fallback or create task, and redacts server dir and signature values from provider errors', async t => {
  const previous = http.fetch;
  t.after(() => { http.fetch = previous; });

  let signatureCalls = 0;
  let uploadCalls = 0;
  let createCalls = 0;
  http.fetch = async url => {
    const target = String(url);
    if (target.includes('/files/getPostSignatureForOssUpload')) {
      signatureCalls += 1;
      return Response.json(makeSignaturePayload({ dir: PROD_DIR }));
    }
    if (target === 'https://bucket.oss-cn-hangzhou.aliyuncs.com/') {
      uploadCalls += 1;
      return Response.json(
        {
          message: `AccessDenied for prefix ${PROD_DIR} and ${PROD_DIR.slice(0, -1)} policy=${PRIVATE_POLICY} signature=${PRIVATE_SIGNATURE} token=${PRIVATE_TOKEN}`,
        },
        { status: 403 },
      );
    }
    if (target.includes('/tasks/create-general')) {
      createCalls += 1;
      throw new Error('CREATE_MUST_NOT_RUN');
    }
    throw new Error(`UNEXPECTED_MOCK_REQUEST:${target}`);
  };

  const transport = new IsingQTransport({ apiKey: () => PRIVATE_KEY });
  await assert.rejects(
    () => transport.submit(MATRIX, { use_credit: false }),
    error => {
      assert.ok(error instanceof IsingQError);
      assert.equal(error.phase, 'upload');
      assert.equal(error.status, 403);
      assert.equal(error.retryable, false);
      assert.equal(error.submissionOutcome, 'not_created');
      assert.equal(error.submissionUnknown, false);
      assert.match(error.providerMessage, /AccessDenied/);
      assert.doesNotMatch(error.providerMessage, /123456|a1b2c3d4e5f60718293a4b5c6d7e8f90|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
      assert.doesNotMatch(error.message, /123456|a1b2c3d4e5f60718293a4b5c6d7e8f90|PRIVATE_POLICY_SENTINEL|PRIVATE_SIGNATURE_SENTINEL|PRIVATE_TOKEN_SENTINEL/);
      return true;
    },
  );
  assert.equal(signatureCalls, 1);
  assert.equal(uploadCalls, 1);
  assert.equal(createCalls, 0);
});
