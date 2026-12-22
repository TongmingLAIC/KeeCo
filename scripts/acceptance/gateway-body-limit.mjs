// Synthetic requests only: isolated TEST schema, attachments, cookie and local upstream.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { DEFAULT_GATEWAY_MAX_BODY_BYTES, GatewaySecurityPolicyService } from '@keeco/model-gateway';
import { buildApp } from '../../apps/api/dist/app.js';
import { readCheckoutRelease } from '../lib/release-receipt.mjs';

const release = readCheckoutRelease();
const loaded = await loadConfig('.local/test-database.yaml');
const proxyUrl = process.env['GATEWAY_ACCEPTANCE_PROXY'];
assert.ok(loaded.database, 'Independent TEST database required');
const schema = `gateway_body_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const pool = createPool(database, () => {});
const directory = await mkdtemp(resolve(tmpdir(), 'keeco-gateway-body-'));
let api;
let calls = 0;
let receivedBytes = 0;
const upstream = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  receivedBytes = Buffer.byteLength(raw);
  calls++;
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      id: 'external-test-response',
      object: 'chat.completion',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'accepted' }, finish_reason: 'stop' }
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  );
});
const report = { passed: false, schemasRemoved: false, attachmentsRemoved: false };
const cancellation = new globalThis.AbortController();
const stop = () => cancellation.abort(new Error('Acceptance interrupted'));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  assert.equal(DEFAULT_GATEWAY_MAX_BODY_BYTES, 134217728);
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
  api = await buildApp(
    configSchema.parse({
      database,
      artifacts: { directory },
      identity: { cookieName: `keeco_${schema}` },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
    })
  );
  if (proxyUrl) await api.app.listen({ host: '0.0.0.0', port: 4310 });
  const send = async (options) => {
    if (!proxyUrl) return api.app.inject(options);
    const response = await globalThis.fetch(new URL(options.url, proxyUrl), {
      method: options.method,
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(options.payload),
      signal: cancellation.signal
    });
    const body = await response.text();
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body,
      json: () => {
        try {
          return JSON.parse(body);
        } catch {
          return { raw: body };
        }
      }
    };
  };
  const registered = await send({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'body-limit@example.test', password: randomBytes(24).toString('base64url') }
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const cookie = String(registered.headers['set-cookie']).split(';')[0];
  const post = async (url, payload, status = 200, headers = { cookie }) => {
    cancellation.signal.throwIfAborted();
    const response = await send({ method: 'POST', url, payload, headers });
    assert.equal(response.statusCode, status, response.body.slice(0, 1000));
    return response.json();
  };
  const provider = await post(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'body-limit',
      name: 'Isolated body limit',
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
      apiKey: 'synthetic'
    },
    201
  );
  const model = await post(
    '/api/v1/models?scope=own',
    {
      providerId: provider.data.id,
      modelId: 'body-limit',
      upstreamModelId: 'synthetic',
      name: { zh: 'Body limit' }
    },
    201
  );
  const key = await post(
    '/api/self/v1/gateway/api-keys',
    { name: 'isolated-body-limit', modelScope: [model.data.id], expiresAt: null },
    201
  );
  const { token } = await post('/api/self/v1/gateway/api-keys/copy?id=' + key.id, {});
  const body = {
    model: 'body-limit/synthetic',
    messages: [{ role: 'user', content: 'context '.repeat(10_000_000) }]
  };
  const headers = { authorization: `Bearer ${token}` };
  const route = '/api/llm/v1/chat/completions';
  await post(route, body, 200, headers);
  assert.ok(receivedBytes > 64 * 1024 * 1024);
  await post('/api/self/v1/gateway/chat/completions', { ...body, model: 'body-limit' });
  assert.equal(calls, 2);
  const actor = (
    await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [
      'body-limit@example.test'
    ])
  ).rows[0];
  const policies = new GatewaySecurityPolicyService(pool);
  assert.equal((await policies.get(actor.tenant_id)).maxBodyBytes, 134217728);
  await policies.update(actor.tenant_id, actor.id, { maxBodyBytes: 1048576 });
  assert.equal((await post(route, body, 413, headers)).error.code, 'body_too_large');
  assert.equal(calls, 2);
  await policies.update(actor.tenant_id, actor.id, { maxBodyBytes: 0 });
  await post(route, body, 200, headers);
  const oversized = { ...body, messages: [{ role: 'user', content: 'x'.repeat(134217728) }] };
  await post(route, oversized, 413, headers);
  assert.equal(calls, 3);
  cancellation.signal.throwIfAborted();
  Object.assign(report, {
    passed: true,
    defaultBytes: 134217728,
    acceptedBytes: receivedBytes,
    customLimitEnforced: true,
    zeroUsesDefault: true,
    overLimitRejected: true,
    upstreamCalls: calls,
    throughProxy: !!proxyUrl,
    release
  });
} finally {
  try {
    await api?.app.close();
  } finally {
    upstream.closeAllConnections();
    await new Promise((done) => upstream.close(done));
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      report.schemasRemoved =
        (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount === 0;
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
      report.attachmentsRemoved = true;
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await writeFile('.local/image-validation.json', JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify(report));
    }
  }
}
