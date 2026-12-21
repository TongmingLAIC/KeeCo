import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { runAndroidFeishu } from './mobile-feishu-android.mjs';
import { startGateway } from './mobile-feishu-android-gateway.mjs';

// Check admission and failure handling only. No device, model response or tenant is used here.
function isolated(t) {
  const values = {
    KEECO_ACCEPTANCE_ADB: '/invalid/no-device',
    KEECO_ACCEPTANCE_MODEL_URL: 'https://gateway.invalid/api/llm/v1',
    KEECO_ACCEPTANCE_MODEL_ID: 'target',
    KEECO_ACCEPTANCE_MODEL_KEY: randomBytes(32).toString('hex')
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('rejects ordinary packages, implicit scopes and command-line secrets before device access', async (t) => {
  isolated(t);
  const app = 'ac.cn.tlaic.keeco.acceptance.feishuqa123';
  for (const tail of [
    ['ac.cn.tlaic.keeco'],
    ['ac.cn.tlaic.keeco.acceptance'],
    [app + '.test'],
    [app, '--mode', 'authorize'],
    [app, '--mode', 'read'],
    [app, '--mode', 'read', '--case', 'all'],
    [app, '--mode', 'live'],
    [app, '--apiKey', 'forbidden']
  ]) {
    assert.deepEqual(await runAndroidFeishu(['--serial', 'offline', '--package', ...tail]), {
      ok: false,
      reason: 'isolated_package_serial_and_mode_required'
    });
  }
});

async function offlineInstrumentation(mode, access, fields, exitFailure = false) {
  const app = 'ac.cn.tlaic.keeco.acceptance.feishuqa123';
  const runner = app + '.test/androidx.test.runner.AndroidJUnitRunner';
  const commands = [];
  const execute = async (_binary, args, options) => {
    const command = args.slice(2);
    commands.push(command);
    assert.ok(!options.env.KEECO_ACCEPTANCE_MODEL_KEY);
    if (command[0] === 'get-state') return { stdout: 'device' };
    if (command[1] === 'pm')
      return { stdout: 'instrumentation:' + runner + ' (target=' + app + ')' };
    if (command[1] === 'cmd') return { stdout: 'com.ss.android.lark/.RouterActivity' };
    if (command[2] === 'force-stop') return { stdout: '' };
    const stdout = [
      ...Object.entries(fields).map(
        ([key, value]) => 'INSTRUMENTATION_STATUS: ' + key + '=' + value
      ),
      'INSTRUMENTATION_STATUS: userCode=12345',
      'INSTRUMENTATION_STATUS: private=true',
      'INSTRUMENTATION_STATUS: details=private',
      exitFailure ? 'FAILURES!!!' : 'OK (1 test)',
      'INSTRUMENTATION_CODE: -1'
    ].join('\r\n');
    if (exitFailure) throw Object.assign(Error('private'), { stdout });
    return { stdout };
  };
  const report = await runAndroidFeishu(
    ['--serial', 'offline', '--package', app, '--mode', mode, '--case', access],
    execute
  );
  assert.ok(
    !commands.some((command) => command.includes('reverse') || command.includes('feishuPort'))
  );
  const invocation = commands.find((command) => command[2] === 'instrument');
  assert.deepEqual(invocation?.slice(-10), [
    '-e',
    'feishuMode',
    mode,
    '-e',
    'feishuCase',
    access,
    '-e',
    mode === 'read' ? 'feishuReadConfirmed' : 'feishuAuthorizeConfirmed',
    '1',
    runner
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private|userCode|details/u);
  return report;
}

test('direct reads require a matching scope and a numeric receipt for every selected case', async (t) => {
  isolated(t);
  process.env.KEECO_ACCEPTANCE_MODEL_URL = 'invalid';
  const ready = { hostReady: true, connected: true, databasePresent: true, scopeMatched: true };
  const calendar = {
    calendarVerified: true,
    eventReceiptCount: 0,
    calendarCount: 1,
    eventMore: false
  };
  const tasks = { tasksVerified: true, taskReceiptCount: 5, taskMore: true };
  for (const [access, evidence] of [
    ['calendar', calendar],
    ['tasks', tasks],
    ['both', { ...calendar, ...tasks }]
  ]) {
    const fields = { ...ready, ...evidence };
    assert.deepEqual(await offlineInstrumentation('read', access, fields), { ok: true, ...fields });
  }
  for (const missing of [
    'hostReady',
    'connected',
    'scopeMatched',
    'calendarVerified',
    'tasksVerified',
    'eventReceiptCount',
    'taskReceiptCount'
  ]) {
    const fields = { ...ready, ...calendar, ...tasks };
    delete fields[missing];
    assert.equal((await offlineInstrumentation('read', 'both', fields)).ok, false);
  }
  for (const value of [-1, 'private', false, 1.5]) {
    const result = await offlineInstrumentation('read', 'calendar', {
      ...ready,
      ...calendar,
      eventReceiptCount: value
    });
    assert.ok(!result.ok && !('eventReceiptCount' in result));
  }
});

test('partial direct reads and failed authorization preserve only approved diagnostic fields', async (t) => {
  isolated(t);
  const partial = {
    hostReady: true,
    connected: true,
    scopeMatched: true,
    calendarCount: 0,
    emptyCalendarList: true,
    calendarVerified: false,
    tasksVerified: true,
    taskReceiptCount: 0
  };
  for (const interrupted of [true, false]) {
    const report = await offlineInstrumentation('read', 'both', partial, interrupted);
    assert.deepEqual(report, {
      ...partial,
      ok: false,
      reason: interrupted ? 'instrumentation_interrupted' : 'read_evidence_incomplete'
    });
  }
  const grant = {
    hostReady: true,
    application: true,
    consent: true,
    connected: false,
    pollCount: 3,
    grantDenied: false,
    grantExpired: false,
    grantRetry: true,
    grantFailed: false,
    grantUnavailable: false
  };
  assert.deepEqual(await offlineInstrumentation('authorize', 'both', grant), {
    ...grant,
    ok: false,
    reason: 'native_acceptance_failed'
  });
});

test('model preflight reports only the target match or a fixed failure code', async (t) => {
  isolated(t);
  for (const [status, body, expected] of [
    [401, { error: { code: 'invalid_api_key' } }, { reason: 'invalid_api_key' }],
    [403, { error: { code: 'gateway_scope_denied' } }, { reason: 'gateway_scope_denied' }],
    [403, { error: { code: 'private', message: 'private' } }, { reason: 'model_forbidden' }],
    [200, { data: [{ id: 'private' }, { id: 'target' }] }, { ok: true, modelListed: true }],
    [200, { data: [{ id: 'private' }] }, { modelListed: false, reason: 'model_not_listed' }],
    [200, { items: [] }, { reason: 'model_list_invalid' }]
  ]) {
    const upstream = t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url.href, 'https://gateway.invalid/api/llm/v1/models');
      assert.equal(init.redirect, 'error');
      assert.ok(!init.body && !init.method);
      assert.ok(init.headers.authorization === 'Bearer ' + process.env.KEECO_ACCEPTANCE_MODEL_KEY);
      return Response.json(body, { status });
    });
    assert.deepEqual(await runAndroidFeishu(['--mode', 'preflight']), {
      ok: false,
      modelStatus: status,
      ...expected
    });
    upstream.mock.restore();
  }
});

function relay(port, method, path, ticket = '', body = '', host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          host,
          authorization: 'Bearer ' + ticket,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          output += chunk;
        });
        res.on('end', () =>
          resolve({ status: res.statusCode, body: output, code: res.headers['x-keeco-failure'] })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('reverse tunnel issues one ticket, refuses unrelated calls and strips model rejection bodies', async (t) => {
  isolated(t);
  const upstream = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, 'https://gateway.invalid/api/llm/v1/chat/completions');
    assert.equal(init.redirect, 'error');
    assert.equal(JSON.parse(init.body).model, 'target');
    assert.ok(init.headers.authorization === 'Bearer ' + process.env.KEECO_ACCEPTANCE_MODEL_KEY);
    return Response.json(
      { error: { code: 'gateway_scope_denied', message: 'private' } },
      { status: 403 }
    );
  });
  const { port, stats, close } = await startGateway();
  t.after(close);
  const config = '/native-config',
    chat = '/v1/chat/completions';
  const deny = async (...args) => {
    const response = await relay(port, ...args);
    assert.ok(response.status === 403 && !response.body);
  };
  await deny('GET', config, '', '', 'other.invalid');
  await deny('GET', config + '?changed');
  const { ticket } = JSON.parse((await relay(port, 'GET', config)).body);
  assert.ok(/^[0-9a-f]{64}$/u.test(ticket) && ticket !== process.env.KEECO_ACCEPTANCE_MODEL_KEY);
  await deny('GET', config);
  await deny('POST', '/v1/models', ticket);
  const intent = (content) =>
    JSON.stringify({ model: 'keeco-android-acceptance', messages: [{ role: 'user', content }] });
  await deny('POST', chat, 'wrong', intent('飞书'));
  await deny('POST', chat, ticket, intent('飞书USER-42'));
  await deny('POST', chat, ticket, intent('other'));
  assert.equal(upstream.mock.callCount(), 0);
  assert.deepEqual(await relay(port, 'POST', chat, ticket, intent('飞书')), {
    status: 403,
    code: 'gateway_scope_denied',
    body: ''
  });
  assert.deepEqual(stats, {
    modelRequests: 1,
    modelAccepted: 0,
    modelFailure: 'gateway_scope_denied',
    modelStatus: 403
  });
});
