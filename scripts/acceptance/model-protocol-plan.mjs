import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';
import { applyModelProtocolPlan } from '../maintenance/apply-model-protocol-plan.mjs';

const source = JSON.parse(await readFile(process.argv[2], 'utf8'));
const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database);
const schema = `protocol_plan_${randomBytes(8).toString('hex')}`,
  cookieName = `test_${schema}`;
const database = { ...loaded.database, schema },
  pool = createPool(database, () => {});
const directory = await mkdtemp(resolve(tmpdir(), 'keeco-protocol-plan-'));
let app;
const calls = [];
const upstream = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  calls.push({ path: req.url, body });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'external-fixture',
      output: [],
      content: [{ type: 'text', text: 'OK' }],
      choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  );
});
try {
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
  app = (
    await buildApp(
      configSchema.parse({
        database,
        artifacts: { directory },
        identity: { cookieName },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        logging: { level: 'silent' }
      })
    )
  ).app;
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'protocol@example.test', password: randomBytes(24).toString('base64url') }
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const cookie = String(registered.headers['set-cookie']).split(';')[0];
  const post = async (url, payload, status = 200, headers = { cookie }) => {
    const r = await app.inject({ method: 'POST', url, payload, headers });
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const provider = (
    await post(
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'isolated',
        name: 'Isolated',
        baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
        apiKey: 'synthetic'
      },
      201
    )
  ).data;
  const mapped = new Map();
  for (const row of new Map(
    [...source.add, ...source.disable].map((r) => [r.catalogId, r])
  ).values()) {
    const model = (
      await post(
        '/api/v1/models?scope=own',
        {
          providerId: provider.id,
          modelId: row.modelId,
          upstreamModelId: row.modelId,
          name: { zh: row.modelId },
          protocol: row.expectedRoutes[0].protocol
        },
        201
      )
    ).data;
    const routes = (
      await pool.query(
        `SELECT id,route_kind AS kind,status,protocol,upstream_model_id AS "upstreamModelId" FROM model_routes WHERE model_catalog_id=$1 ORDER BY id`,
        [model.id]
      )
    ).rows;
    mapped.set(row.catalogId, {
      ...row,
      catalogId: model.id,
      tenantId: (await pool.query('SELECT tenant_id FROM models WHERE id=$1', [model.id])).rows[0]
        .tenant_id,
      providerId: provider.id,
      upstreamModelId: row.modelId,
      expectedRoutes: routes
    });
  }
  const plan = {
    add: source.add.map((r) => ({
      ...mapped.get(r.catalogId),
      protocol: r.protocol,
      observation: r.observation
    })),
    disable: source.disable.map((r) => mapped.get(r.catalogId))
  };
  const before = (
    await pool.query('SELECT id,protocol,priority,status FROM model_routes ORDER BY id')
  ).rows;
  const preview = await applyModelProtocolPlan(pool, plan);
  assert.equal(preview.applied, false);
  assert.deepEqual(
    (await pool.query('SELECT id,protocol,priority,status FROM model_routes ORDER BY id')).rows,
    before
  );
  const receipt = await applyModelProtocolPlan(pool, plan, true);
  assert.equal(receipt.added.length, source.add.length);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT id,protocol,priority,status FROM model_routes WHERE route_kind='catalog_default' ORDER BY id"
      )
    ).rows,
    before
  );
  await assert.rejects(applyModelProtocolPlan(pool, plan, true)); // stale/repeated plan cannot duplicate routes
  const key = await post(
    '/api/self/v1/gateway/api-keys',
    {
      name: 'isolated-protocol',
      modelScope: [...new Set(plan.add.map((row) => row.catalogId))],
      expiresAt: null
    },
    201
  );
  const { token } = await post('/api/self/v1/gateway/api-keys/copy?id=' + key.id, {});
  for (const row of plan.add) {
    const endpoint =
      row.protocol === 'openai.responses'
        ? 'responses'
        : row.protocol === 'anthropic.messages'
          ? 'messages'
          : 'chat/completions';
    const payload = {
      model: `isolated/${row.modelId}`,
      ...(row.protocol === 'openai.responses'
        ? { input: 'hello', max_output_tokens: 32768 }
        : { messages: [{ role: 'user', content: 'hello' }], max_tokens: 32768 })
    };
    await post(
      row.protocol === 'anthropic.messages'
        ? '/api/llm/anthropic/v1/messages'
        : `/api/llm/v1/${endpoint}`,
      payload,
      200,
      {
        authorization: `Bearer ${token}`
      }
    );
    assert.equal(calls.at(-1).path, `/v1/${endpoint}`);
    assert.deepEqual(calls.at(-1).body, { ...payload, model: row.modelId });
  }
  for (const row of plan.disable)
    await post(
      '/api/llm/v1/chat/completions',
      { model: `isolated/${row.modelId}`, messages: [{ role: 'user', content: 'hello' }] },
      403,
      { authorization: `Bearer ${token}` }
    );
  console.log(
    JSON.stringify({
      passed: true,
      added: receipt.added.length,
      disabled: receipt.disabled.length,
      requests: calls.length,
      originalRoutesPreserved: true,
      callerOutputLimitPreserved: true
    })
  );
} finally {
  await app?.close();
  upstream.closeAllConnections();
  await new Promise((done) => upstream.close(done));
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
    await rm(directory, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ schemaRemoved: true, attachmentsRemoved: true }));
}
