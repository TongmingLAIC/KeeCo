// Real Office + Agent browser acceptance. All business writes use dedicated TEST storage.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SecretsBox } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../../apps/api/dist/app.js';

const { AbortController, AbortSignal } = globalThis;

const schema = `office_agent_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-office-agent-'));
const evidence = resolve(process.env.KEECO_OFFICE_EVIDENCE || '.local/office-agent-evidence');
mkdirSync(evidence, { recursive: true });
const cookieName = `test_${schema}`;
const token = randomBytes(32).toString('base64url');
const model = 'sophnet/claude-opus-4-7';
const report = {
  schema,
  cookieName,
  directory,
  startedAt: new Date().toISOString(),
  realProvider: true,
  requests: [],
  cleaned: false
};
const persist = () =>
  writeFileSync(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
let pool, sourcePool, app, liveCall, closing, cookie;
const proxy = createServer(
  (req, res) =>
    void (async () => {
      assert.equal(
        req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /, ''),
        token
      );
      assert.equal(req.url, '/v1/messages');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        assert.ok(size <= 1_024_000, 'Bounded synthetic request');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.model, model);
      assert.ok(report.requests.length < 48, 'Real provider call budget');
      const entry = {
        number: report.requests.length + 1,
        startedAt: new Date().toISOString(),
        tools: (body.tools ?? []).map((tool) => tool.name)
      };
      report.requests.push(entry);
      persist();
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) controller.abort();
      });
      const result = await liveCall({
        tenantId: 'local',
        userId: newEntityId(),
        modelIdentifier: model,
        request: {
          protocol: 'anthropic.messages',
          operation: 'inference',
          body: { ...body, max_tokens: Math.min(body.max_tokens ?? 8192, 8192) },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180000)])
        }
      });
      entry.status = result.status;
      persist();
      res.writeHead(result.status, result.headers);
      if (result.body && Symbol.asyncIterator in result.body) {
        for await (const chunk of result.body) res.write(chunk);
      } else if (result.body) res.write(result.body);
      res.end();
    })().catch((error) => {
      report.upstreamFailure = error.message;
      persist();
      if (res.headersSent) res.destroy(error);
      else {
        res.writeHead(502);
        res.end(JSON.stringify({ error: { message: error.message } }));
      }
    })
);

async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      proxy.closeAllConnections();
      if (proxy.listening) await new Promise((done) => proxy.close(done));
      try {
        if (pool) {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          report.schemaRemoved =
            (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount ===
            0;
        }
      } finally {
        await pool?.end();
        if (sourcePool) {
          await sourcePool.query('ROLLBACK');
          await sourcePool.end();
        }
        rmSync(directory, { recursive: true, force: true });
        report.directoryRemoved = !existsSync(directory);
        report.cleaned = report.schemaRemoved && report.directoryRemoved;
        persist();
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
async function request(method, url, payload, key) {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(key ? { 'idempotency-key': key } : {})
    },
    ...(payload === undefined ? {} : { payload })
  });
  assert.ok(
    response.statusCode < 300,
    `${method} ${url}: ${response.statusCode} ${response.body.slice(0, 500)}`
  );
  return response.json();
}
try {
  const source = await loadConfig('config/local.yaml');
  const test = await loadConfig('.local/test-database.yaml');
  assert.ok(source.database && source.secrets && test.database);
  sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
  await sourcePool.query('BEGIN READ ONLY');
  pool = createPool({ ...test.database, schema }, () => {});
  const endpoint = async (db) =>
    (
      await db.query(
        'SELECT current_database() AS db,inet_server_addr()::text AS host,inet_server_port() AS port'
      )
    ).rows[0];
  assert.notDeepEqual(
    await endpoint(sourcePool),
    await endpoint(pool),
    'Dedicated TEST database required'
  );
  const store = new SqlModelCatalogStore(postgresEngine(sourcePool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  liveCall = createNativeModelCall({
    store,
    policy: new TenantScopeModelAccessPolicy(store),
    credentials: new ProviderCredentialResolver(new SecretsBox(source.secrets)),
    onStart: async () => ({ settle: async () => {} })
  });
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  app = (
    await buildApp(
      configSchema.parse({
        database: { ...test.database, schema },
        artifacts: { directory },
        identity: { cookieName },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
        logging: { level: 'silent' }
      })
    )
  ).app;
  const email = 'office-agent@example.test';
  const password = 'Office-browser-isolated-20261016';
  const auth = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: 'Office 实测' }
  });
  assert.equal(auth.statusCode, 201, auth.body);
  const cookies = auth.headers['set-cookie'];
  cookie = (Array.isArray(cookies) ? cookies : [cookies])
    .find((value) => value.startsWith(`${cookieName}=`))
    .split(';')[0];
  const provider = (
    await request('POST', '/api/v1/model-providers?scope=own', {
      providerKey: 'real-office-isolated',
      name: 'Office 真实模型',
      baseUrl: `http://127.0.0.1:${proxy.address().port}/v1`,
      apiKey: token
    })
  ).data;
  const selected = (
    await request('POST', '/api/v1/models?scope=own', {
      providerId: provider.id,
      modelId: model,
      upstreamModelId: model,
      name: { zh: 'Office 真实 Agent' },
      protocol: 'anthropic.messages',
      contextLength: 200000,
      maxOutputTokens: 8192
    })
  ).data;
  const office = (operation, input, key = newEntityId()) =>
    request(
      'POST',
      `/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/${operation}`,
      { input },
      key
    );
  const word = await office('create', {
    title: '周末读书会',
    format: 'docx',
    plan: {
      kind: 'docx',
      title: '周末读书会',
      blocks: [
        {
          type: 'paragraph',
          text: '本次读书会希望邀请社区朋友一起阅读《小王子》，通过分享摘录和交流感受，重新发现日常生活中的想象力与温暖。',
          fontSizePt: 12
        },
        {
          type: 'paragraph',
          text: '活动安排在周六下午三点，于社区图书室举行，欢迎第一次参加的朋友。',
          fontSizePt: 12
        },
        {
          type: 'paragraph',
          text: '请每位参与者提前准备一段喜欢的摘录，并说明它打动自己的原因。',
          fontSizePt: 12
        },
        { type: 'paragraph', text: '提前阅读并选择摘录', style: 'ListBullet' },
        { type: 'paragraph', text: '带上纸笔并准时签到', style: 'ListBullet' },
        {
          type: 'table',
          rows: [
            ['环节', '时长'],
            ['共读', '20分钟'],
            ['交流', '40分钟']
          ]
        }
      ]
    }
  });
  const exported = await office('export', {
    documentId: word.documentId,
    targetVersion: word.version
  });
  const download = await app.inject({
    method: 'GET',
    url: `/api/self/v1/agent-attachments/download?attachmentId=${exported.attachmentId}`,
    headers: { cookie }
  });
  assert.equal(download.statusCode, 200);
  writeFileSync(resolve(evidence, '周末读书会-原始.docx'), download.rawPayload);
  const draft = await request('POST', '/api/v1/session-drafts', {});
  report.word = word;
  report.modelId = selected.id;
  report.sessionId = draft.sessionId;
  await app.listen({ host: '127.0.0.1', port: 4329 });
  const context = {
    url: 'http://127.0.0.1:4329/session',
    email,
    password,
    cookie,
    modelId: selected.id,
    word: { documentId: word.documentId, name: '周末读书会.docx' },
    schema,
    directory
  };
  writeFileSync(resolve(evidence, 'browser.private.json'), JSON.stringify(context, null, 2), {
    mode: 0o600
  });
  persist();
  console.log(JSON.stringify({ ...context, cookie: '[isolated cookie saved privately]' }));
} catch (error) {
  report.failure = error.message;
  await close();
  throw error;
}
