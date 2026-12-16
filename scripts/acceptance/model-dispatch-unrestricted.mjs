// Independent TEST database, local protocol fixture, temporary files and cookie only.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers';
import { configSchema, loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, PgFairScheduler } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';

const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database, 'Independent TEST database required');
const schema = 'model_dispatch_' + newEntityId().replaceAll('-', '');
const database = { ...loaded.database, schema };
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-model-dispatch-'));
const pool = createPool(database, () => {});
const report = { passed: false, cleaned: false, checks: [] };
const check = (name) => {
  report.checks.push(name);
  console.log('PASS ' + name);
};
let api,
  received = 0,
  hold = true;
const pending = [];
const respond = (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'external-response',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  );
};
const upstream = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    received++;
    if (hold) pending.push(res);
    else respond(res);
  });
});
try {
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => upstream.listen(0, '0.0.0.0', done));
  const port = upstream.address().port;
  api = await buildApp(
    configSchema.parse({
      database,
      artifacts: { directory },
      identity: { cookieName: 'test_' + schema },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
    })
  );
  const registered = await api.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'dispatch@example.test', password: 'Dispatch-isolated-123' }
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const raw = registered.headers['set-cookie'];
  const headers = { cookie: (Array.isArray(raw) ? raw[0] : raw).split(';')[0] };
  const created = await api.app.inject({
    method: 'POST',
    url: '/api/v1/model-providers?scope=own',
    headers,
    payload: {
      providerKey: 'isolated',
      name: 'Isolated',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'isolated-test-key'
    }
  });
  assert.equal(created.statusCode, 201, created.body);
  const catalog = await api.app.inject({
    method: 'POST',
    url: '/api/v1/models?scope=own',
    headers,
    payload: {
      providerId: created.json().data.id,
      modelId: 'isolated/chat',
      upstreamModelId: 'chat',
      name: 'Chat',
      protocol: 'openai.chat'
    }
  });
  assert.equal(catalog.statusCode, 201, catalog.body);
  const key = await api.app.inject({
    method: 'POST',
    url: '/api/self/v1/gateway/api-keys',
    headers,
    payload: { name: 'isolated-key', modelScope: [catalog.json().data.id], expiresAt: null }
  });
  assert.equal(key.statusCode, 201, key.body);
  const copied = await api.app.inject({
    method: 'POST',
    url: '/api/self/v1/gateway/api-keys/copy?id=' + key.json().id,
    headers
  });
  assert.equal(copied.statusCode, 200);
  const subject = (await pool.query('SELECT id,tenant_id,owner_user_id FROM model_providers'))
    .rows[0];
  const scheduler = new PgFairScheduler(pool);
  const slots = [];
  for (let i = 0; i < 4; i++)
    for (const resource of ['model-dispatch', `provider:${subject.tenant_id}:${subject.id}`]) {
      const id = newEntityId();
      assert.equal(
        await scheduler.enqueue({
          id,
          resource,
          actor: subject.owner_user_id,
          limit: 4,
          actorLimit: 4
        }),
        true
      );
      assert.equal(await scheduler.claim(id), true);
      slots.push(id);
    }
  const request = (token) =>
    api.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/chat/completions',
      headers: { authorization: `Bearer ${token ?? copied.json().token}` },
      payload: {
        model: 'isolated/chat',
        messages: [{ role: 'user', content: 'test' }],
        max_tokens: 8
      }
    });
  const calls = Array.from({ length: 33 }, () => Promise.resolve(request()));
  const completed = Promise.all(calls);
  try {
    const until = Date.now() + 8000;
    while (received < 33 && Date.now() < until) await new Promise((done) => setTimeout(done, 20));
    assert.equal(received, 33, 'All 33 requests must reach upstream before any completes');
  } finally {
    hold = false;
    for (const res of pending.splice(0)) respond(res);
  }
  for (const response of await completed) assert.equal(response.statusCode, 200, response.body);
  check('33 concurrent calls pass despite four historical active slots at both model scopes');
  assert.deepEqual(
    (await pool.query('SELECT id FROM resource_dispatch_queue ORDER BY id')).rows.map(
      (row) => row.id
    ),
    slots.sort()
  );
  check('model traffic neither reads nor creates retired dispatch slots');
  assert.equal((await request('invalid-test-key')).statusCode, 401);
  assert.equal(received, 33);
  check('authentication remains enforced before upstream');
  await pool.query('UPDATE model_providers SET rpm_limit=1');
  assert.equal((await request()).statusCode, 200);
  const limited = await request();
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'quota_exceeded');
  assert.ok(limited.headers['retry-after']);
  assert.equal(received, 34);
  check('configured provider RPM still rejects before upstream with Retry-After');
  report.passed = true;
} finally {
  hold = false;
  for (const res of pending.splice(0)) respond(res);
  await api?.app.close();
  upstream.closeAllConnections();
  await new Promise((done) => upstream.close(done));
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    report.cleaned = true;
  } finally {
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
    writeFileSync(
      '.local/model-dispatch-unrestricted-result.json',
      JSON.stringify(report, null, 2)
    );
  }
}
