// Explicit real-provider acceptance: synthetic data, dedicated TEST schema,
// private artifact directory/cookie, read-only source catalog, bounded calls.
/* global performance */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentRunService } from '@keeco/agent-runtime';
import { AgentContextService } from '@keeco/agent-context';
import { buildApp } from '../../apps/api/dist/app.js';

if (!process.argv.includes('--execute')) {
  console.log(
    'Use --execute for bounded paid real-model acceptance; cleans all isolated business data.'
  );
  process.exit(0);
}
const models = [{ identifier: 'deepseek/deepseek-flash', protocol: 'openai.chat' }];
const schema = `session_latency_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-session-latency-'));
const cookieName = `test_${schema}`;
const evidence = resolve(process.env.KEECO_LATENCY_EVIDENCE ?? '.local/session-latency-real');
mkdirSync(evidence, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  schema,
  cookieName,
  directory,
  realProvider: true,
  baseline:
    'Unmodified actual DeepSeek responses, current workspace execution and tools; timing-only instrumentation.',
  limits: { requests: 30, requestBytes: 512000, outputTokens: 4096, requestTimeoutMs: 180000 },
  wireCalls: [],
  spans: [],
  http: [],
  rounds: [],
  assertions: {},
  cleaned: false,
  passed: false
};
const persist = () =>
  writeFileSync(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  });
let app,
  pool,
  sourcePool,
  closing,
  liveCall,
  cookie,
  phase = 'setup',
  upstreamFailure;
const principal = { tenantId: 'local', userId: newEntityId() };
const token = randomBytes(32).toString('hex');
const catalog = new Map();
const proxy = createServer((req, res) => {
  void (async () => {
    if (req.headers.authorization !== `Bearer ${token}` && req.headers['x-api-key'] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
      if (chunks.reduce((n, c) => n + c.length, 0) > report.limits.requestBytes)
        throw Error('Input byte limit');
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const selected = models.find((model) => model.identifier === body.model);
    assert.ok(selected, 'Exact configured model required');
    assert.equal(
      req.url,
      selected.protocol === 'anthropic.messages' ? '/v1/messages' : '/v1/chat/completions'
    );
    assert.ok(report.wireCalls.length < report.limits.requests, 'Paid call limit');
    const call = {
      number: report.wireCalls.length + 1,
      phase,
      model: selected.identifier,
      protocol: selected.protocol,
      startedAt: new Date().toISOString(),
      tools: (body.tools ?? []).map((tool) => tool.name ?? tool.function?.name),
      inputBytes: Buffer.concat(chunks).length
    };
    report.wireCalls.push(call);
    persist();
    console.log(
      JSON.stringify({
        phase,
        request: call.number,
        model: selected.identifier,
        tools: call.tools.length
      })
    );
    const cancellation = new globalThis.AbortController();
    res.once('close', () => {
      if (!res.writableFinished) cancellation.abort();
    });
    const upstream = await liveCall(
      {
        ...principal,
        modelIdentifier: selected.identifier,
        request: {
          protocol: selected.protocol,
          operation: 'inference',
          body: { ...body, max_tokens: Math.min(body.max_tokens ?? 4096, 4096) },
          signal: globalThis.AbortSignal.any([
            cancellation.signal,
            globalThis.AbortSignal.timeout(report.limits.requestTimeoutMs)
          ])
        }
      },
      call
    );
    call.headersAt = new Date().toISOString();
    call.status = upstream.status;
    res.writeHead(upstream.status, {
      'content-type': upstream.headers['content-type'] ?? 'application/json'
    });
    for await (const chunk of upstream.body) {
      call.firstByteAt ??= new Date().toISOString();
      res.write(chunk);
    }
    call.endedAt = new Date().toISOString();
    persist();
    res.end();
  })().catch((error) => {
    upstreamFailure = error.message;
    report.upstreamFailure = error.message;
    persist();
    if (res.headersSent) res.destroy(error);
    else {
      res.writeHead(502);
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
});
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
        report.cleaned = report.schemaRemoved === true && report.directoryRemoved;
        report.endedAt = new Date().toISOString();
        persist();
        console.log(
          JSON.stringify({
            cleaned: report.cleaned,
            passed: report.passed,
            requests: report.wireCalls.length
          })
        );
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(1)));
// Timing wrappers preserve original arguments, results and authorization. No fake responses.
const spanScope = new AsyncLocalStorage();
function timed(name, fn) {
  return async function (...args) {
    const parent = spanScope.getStore();
    const first = args[0];
    const span = {
      index: report.spans.length,
      name,
      phase,
      parent: parent?.index,
      runId:
        first?.runId ??
        first?.run?.id ??
        (name === 'runtime.assembleModelCall' ? first?.id : parent?.runId),
      callId: first?.call?.id ?? parent?.callId,
      startedAt: new Date().toISOString()
    };
    report.spans.push(span);
    const start = performance.now();
    return spanScope.run(span, async () => {
      try {
        return await fn.apply(this, args);
      } catch (e) {
        span.error = e.name;
        throw e;
      } finally {
        span.durationMs = performance.now() - start;
      }
    });
  };
}
// Count database round trips inside each timed operation, without SQL parameters or secrets.
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const span = spanScope.getStore(),
    start = performance.now();
  const record = () => {
    if (span) {
      span.sqlCount = (span.sqlCount ?? 0) + 1;
      span.sqlMs = (span.sqlMs ?? 0) + performance.now() - start;
    }
  };
  const last = args.length - 1;
  if (typeof args[last] === 'function') {
    const cb = args[last];
    args[last] = function (...values) {
      record();
      return cb.apply(this, values);
    };
    return originalQuery.apply(this, args);
  }
  const result = originalQuery.apply(this, args);
  if (result?.then)
    return result.then(
      (value) => {
        record();
        return value;
      },
      (error) => {
        record();
        throw error;
      }
    );
  return result;
};
for (const name of [
  'assembleModelCall',
  'prepareSavedModelInput',
  'revalidate',
  'resolveModelCapacity'
]) {
  const fn = AgentRunService.prototype[name];
  assert.equal(typeof fn, 'function');
  AgentRunService.prototype[name] = timed('runtime.' + name, fn);
}
for (const name of [
  'assemble',
  'assembleReferences',
  'validateReferences',
  'validateHistory',
  'validateInput'
]) {
  AgentContextService.prototype[name] = timed(
    'context.' + name,
    AgentContextService.prototype[name]
  );
}
const addContributor = AgentContextService.prototype.addContributor;
AgentContextService.prototype.addContributor = function (c) {
  return addContributor.call(this, {
    ...c,
    contribute: timed(c.id + '.read', c.contribute.bind(c)),
    ...(c.validate ? { validate: timed(c.id + '.validate', c.validate.bind(c)) } : {})
  });
};
async function request(method, url, payload) {
  const entry = { phase, method, url, startedAt: new Date().toISOString() };
  const started = performance.now();
  const response = app.server.listening
    ? await fetch(app.listeningOrigin + url, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
      }).then(async (r) => ({ statusCode: r.status, body: await r.text() }))
    : await app.inject({
        method,
        url,
        headers: { cookie },
        ...(payload === undefined ? {} : { payload })
      });
  entry.durationMs = performance.now() - started;
  entry.status = response.statusCode;
  if (method !== 'GET') {
    report.http.push(entry);
    persist();
  }
  assert.ok(
    response.statusCode < 300,
    `${method} ${url}: ${response.statusCode} ${response.body.slice(0, 500)}`
  );
  return JSON.parse(response.body);
}
async function submit(text, extra = {}) {
  const draft = await request('POST', '/api/v1/session-drafts', {});
  return request('POST', '/api/v1/session-inputs', {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text,
    modelId: catalog.get(models[0].identifier),
    ...extra
  });
}
async function waitRun(inputId) {
  const deadline = Date.now() + 12 * 60 * 1000;
  while (Date.now() < deadline) {
    if (upstreamFailure) throw Error(upstreamFailure);
    const run = (
      await pool.query(
        'SELECT id,status,output,failure,created_at,updated_at FROM agent_runs WHERE idempotency_key=$1',
        [`session-input:${inputId}`]
      )
    ).rows[0];
    if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
      assert.equal(run.status, 'succeeded', JSON.stringify(run.failure));
      return run;
    }
    await delay(1000);
  }
  throw Error('Real model run timed out');
}
async function capture(sessionId, name) {
  const runs = (
    await pool.query(
      'SELECT id,status,output,failure,created_at,updated_at FROM agent_runs WHERE session_id=$1 ORDER BY created_at',
      [sessionId]
    )
  ).rows;
  const ids = runs.map((r) => r.id);
  const calls = (
    await pool.query(
      'SELECT id,run_id,kind,capability_id,status,error,created_at,updated_at,result FROM agent_calls WHERE run_id=ANY($1) ORDER BY created_at',
      [ids]
    )
  ).rows;
  const events = (
    await pool.query(
      'SELECT run_id,type,occurred_at,payload FROM agent_run_events WHERE run_id=ANY($1) ORDER BY occurred_at',
      [ids]
    )
  ).rows;
  const attempts = (
    await pool.query(
      'SELECT call_id,generation,status,dispatched_at,settled_at FROM agent_attempts WHERE run_id=ANY($1) ORDER BY dispatched_at',
      [ids]
    )
  ).rows;
  const view = await request('GET', `/api/v1/sessions/${sessionId}`);
  const page = await request('GET', `/api/v1/sessions/${sessionId}/items`);
  report.rounds.push({
    name,
    sessionId,
    runs,
    calls,
    events,
    attempts,
    timeline: { inputs: view.inputs, items: page.items }
  });
  persist();
  console.log(
    JSON.stringify({
      phase: name,
      runs: runs.map((r) => r.status),
      tools: calls
        .filter((c) => c.kind === 'tool')
        .map((c) => ({ name: c.capability_id, status: c.status })),
      modelCalls: calls.filter((c) => c.kind === 'model').length
    })
  );
}
async function runScenarios() {
  phase = 'greeting';
  const first = await submit('你好，请用一句话回应。');
  await waitRun(first.inputId);
  await capture(first.sessionId, phase);
  phase = 'question';
  const next = await submit(
    '帮我整理一份 AgentOS 技术汇报的简短提纲。AgentOS 可能指多个项目：请先用会话问题卡让我选择是概念综述还是 Agno AgentOS，等我回答后再研究。回答后只需要检索一到两个官方来源，给出三点提纲及来源链接，不要生成文件。'
  );
  await waitRun(next.inputId);
  await capture(next.sessionId, phase);
  const questions = (await request('GET', `/api/v1/sessions/${next.sessionId}/questions`))
    .questions;
  assert.equal(questions.length, 1, 'Real model must create exactly one question');
  phase = 'answer';
  const answer = await request(
    'POST',
    `/api/v1/sessions/${next.sessionId}/questions/${encodeURIComponent(questions[0].questionId)}/answers`,
    { answer: 'Agno AgentOS，面向技术团队，概述运行时、接口与部署。', followUp: true }
  );
  assert.ok(answer.followUpInputId, 'Answer must enqueue continuation');
  await waitRun(answer.followUpInputId);
  await capture(next.sessionId, phase);
  const final = report.rounds.at(-1);
  assert.equal(final.runs.length, 2);
  assert.ok(
    final.calls.some(
      (c) => c.status === 'succeeded' && ['web.search', 'web.fetch'].includes(c.capability_id)
    ),
    'Must execute actual web tool'
  );
  assert.ok(final.runs.at(-1).output?.includes('http'), 'Final response must include source');
  report.assertions = {
    realModel: true,
    durableQuestion: true,
    continued: true,
    realWebTool: true,
    twoSuccessfulRuns: true
  };
}
try {
  const source = await loadConfig('config/local.yaml');
  const test = await loadConfig('.local/test-database.yaml');
  assert.ok(source.database && source.secrets && test.database);
  sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
  await sourcePool.query('BEGIN READ ONLY');
  report.databaseRoundTrips = [];
  for (const [name, connection] of [['source-read-only', sourcePool]]) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      await connection.query('SELECT 1');
      samples.push(performance.now() - start);
    }
    report.databaseRoundTrips.push({ name, samples });
  }
  pool = createPool({ ...test.database, schema }, () => {});
  const endpoint = async (db) =>
    (
      await db.query(
        'SELECT current_database() AS db,inet_server_addr()::text AS host,inet_server_port() AS port'
      )
    ).rows[0];
  const sourceEndpoint = await endpoint(sourcePool),
    testEndpoint = await endpoint(pool);
  assert.notDeepEqual(sourceEndpoint, testEndpoint, 'Daily and TEST databases must differ');
  report.isolation = {
    sourceCatalogReadOnly: true,
    dedicatedTestDatabase: testEndpoint.db,
    distinctDatabase: true
  };
  const store = new SqlModelCatalogStore(postgresEngine(sourcePool, { detached: true }), {
      preferences: { owner: 'account' }
    }),
    policy = new TenantScopeModelAccessPolicy(store);
  for (const model of models) {
    const binding = await resolveAuthorizedModel(
      store,
      policy,
      principal,
      model.identifier,
      model.protocol
    );
    assert.equal(binding.model.ownerUserId, null);
    assert.equal(binding.provider.ownerUserId, null);
    assert.equal(
      binding.provider.spendLimitMicros,
      null,
      'Capped providers require durable source settlement'
    );
  }
  liveCall = (input, call) =>
    createNativeModelCall({
      store,
      policy,
      credentials: new ProviderCredentialResolver(new SecretsBox(source.secrets)),
      onStart: async () => ({
        settle: async (receipt) => {
          call.receipt = receipt;
          persist();
        }
      })
    })(input);
  const testSamples = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await pool.query('SELECT 1');
    testSamples.push(performance.now() - start);
  }
  report.databaseRoundTrips.push({ name: 'test', samples: testSamples });
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  const built = await buildApp(
    configSchema.parse({
      database: { ...test.database, schema },
      artifacts: { directory },
      identity: { cookieName },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' },
      websearch: source.websearch
    })
  );
  app = built.app;
  const auth = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: 'tool-discovery@example.test',
      password: randomBytes(32).toString('base64url')
    }
  });
  assert.equal(auth.statusCode, 201, auth.body);
  const setCookie = auth.headers['set-cookie'];
  cookie = (Array.isArray(setCookie) ? setCookie : [setCookie])
    .find((value) => value.startsWith(`${cookieName}=`))
    .split(';')[0];
  const provider = (
    await request('POST', '/api/v1/model-providers?scope=own', {
      providerKey: 'real-isolated',
      name: '真实模型隔离验收',
      baseUrl: `http://127.0.0.1:${proxy.address().port}/v1`,
      apiKey: token
    })
  ).data;
  for (const model of models) {
    const entry = (
      await request('POST', '/api/v1/models?scope=own', {
        providerId: provider.id,
        modelId: model.identifier,
        upstreamModelId: model.identifier,
        name: { zh: model.identifier },
        protocol: model.protocol,
        contextLength: 200000,
        maxOutputTokens: 8192
      })
    ).data;
    catalog.set(model.identifier, entry.id);
  }
  await app.listen({ host: '127.0.0.1', port: 0 });
  await runScenarios();
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  process.exitCode = 1;
  console.error(error.message);
} finally {
  await close();
}
