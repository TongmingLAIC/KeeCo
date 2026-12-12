// Explicit real-provider acceptance: synthetic data, dedicated TEST schema,
// private artifact directory/cookie, read-only source catalog, bounded calls.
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
import { buildApp } from '../../apps/api/dist/app.js';

if (!process.argv.includes('--execute')) {
  console.log(
    'Use --execute for bounded paid real-model acceptance; cleans all isolated business data.'
  );
  process.exit(0);
}
const models = [
  { identifier: 'sophnet/claude-opus-4-7', protocol: 'anthropic.messages' },
  ...(process.argv.includes('--include-deepseek')
    ? [{ identifier: 'deepseek/deepseek-flash', protocol: 'openai.chat' }]
    : [])
];
const schema = `tool_discovery_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-tool-discovery-'));
const cookieName = `test_${schema}`;
const evidence = resolve('.local/on-demand-tools-real');
mkdirSync(evidence, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  schema,
  cookieName,
  directory,
  realProvider: true,
  baseline:
    'Current isolated app with discovery schema disabled: full catalog and strict finish compatibility policy; model replies unchanged.',
  limits: { requests: 32, requestBytes: 512000, outputTokens: 8192, requestTimeoutMs: 180000 },
  wireCalls: [],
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
          body: { ...body, max_tokens: Math.min(body.max_tokens ?? 8192, 8192) },
          signal: globalThis.AbortSignal.any([
            cancellation.signal,
            globalThis.AbortSignal.timeout(report.limits.requestTimeoutMs)
          ])
        }
      },
      call
    );
    res.writeHead(upstream.status, {
      'content-type': upstream.headers['content-type'] ?? 'application/json'
    });
    for await (const chunk of upstream.body) res.write(chunk);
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
async function request(method, url, payload) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload })
  });
  assert.ok(
    response.statusCode < 300,
    `${method} ${url}: ${response.statusCode} ${response.body.slice(0, 1000)}`
  );
  return response.json();
}
async function runRound(name, model, text, extra = {}) {
  phase = name;
  const started = Date.now();
  const draft = await request('POST', '/api/v1/session-drafts', {});
  const submitted = await request('POST', '/api/v1/session-inputs', {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text,
    modelId: catalog.get(model.identifier),
    ...extra
  });
  const result = {
    name,
    model: model.identifier,
    inputId: submitted.inputId,
    sessionId: submitted.sessionId,
    approvals: []
  };
  report.rounds.push(result);
  persist();
  let run;
  for (let attempt = 0; attempt < 2400; attempt++) {
    if (upstreamFailure) throw Error(upstreamFailure);
    run = (
      await pool.query(
        'SELECT id,status,output,failure,binding,driver_state,execution_kind FROM agent_runs WHERE idempotency_key=$1',
        [`session-input:${submitted.inputId}`]
      )
    ).rows[0];
    if (run) {
      const pending = (
        await pool.query(
          "SELECT id,capability_id,input,approval FROM agent_calls WHERE run_id=$1 AND approval->>'status'='pending'",
          [run.id]
        )
      ).rows;
      for (const call of pending) {
        assert.equal(name, 'complex-claude', 'Greeting must not request a write approval');
        assert.equal(
          call.capability_id,
          'workspace.files.write',
          'Only requested project outputs may be approved'
        );
        assert.ok(['summary.json', 'report.md'].includes(call.input.path));
        await request('POST', `/api/v1/runs/${run.id}/approvals/${call.id}`, {
          requestDigest: call.approval.requestDigest,
          decision: 'approved'
        });
        result.approvals.push({ callId: call.id, tool: call.capability_id, path: call.input.path });
      }
      if (['succeeded', 'failed', 'canceled'].includes(run.status)) break;
    }
    await delay(250);
  }
  assert.ok(run, 'Run was admitted');
  const calls = (
    await pool.query(
      'SELECT id,kind,capability_id,status,input,result,error,created_at FROM agent_calls WHERE run_id=$1 ORDER BY created_at,id',
      [run.id]
    )
  ).rows;
  Object.assign(result, {
    runId: run.id,
    executionKind: run.execution_kind,
    status: run.status,
    output: run.output,
    failure: run.failure,
    durationMs: Date.now() - started,
    boundTools: run.binding.tools.map((tool) => tool.capability),
    driverState: run.driver_state,
    calls
  });
  const inference = calls.filter((call) => call.kind === 'model');
  result.modelCalls = inference.length;
  result.toolCalls = calls
    .filter((call) => call.kind === 'tool')
    .map((call) => ({ name: call.capability_id, status: call.status, round: call.input.round }));
  result.usage = inference.reduce(
    (sum, call) => {
      const usage = call.result?.usage;
      assert.ok(
        usage && Number.isSafeInteger(usage.promptTokens),
        'Actual provider usage must be present'
      );
      for (const key of ['promptTokens', 'completionTokens', 'totalTokens']) sum[key] += usage[key];
      return sum;
    },
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  );
  persist();
  console.log(
    JSON.stringify({
      phase: name,
      status: run.status,
      modelCalls: result.modelCalls,
      usage: result.usage,
      tools: result.toolCalls
    })
  );
  assert.equal(run.status, 'succeeded', JSON.stringify(run.failure));
  return result;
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
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  const built = await buildApp(
    configSchema.parse({
      database: { ...test.database, schema },
      artifacts: { directory },
      identity: { cookieName },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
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
  const native = built.runtime.context.nativeAgentTools.target;
  const describe = native.describeCapability.bind(native);
  for (const model of process.argv.includes('--complex-only') ? [] : models) {
    // Exercise the existing compatibility branch in this isolated host only.
    // Does not replace model responses, tools, transcripts or business receipts.
    native.describeCapability = (id) => {
      const capability = describe(id);
      return id === 'tools.load' && capability
        ? {
            ...capability,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false }
          }
        : capability;
    };
    let baseline;
    try {
      baseline = await runRound(`baseline-${model.protocol}`, model, '你好');
    } finally {
      native.describeCapability = describe;
    }
    const current = await runRound(`discovery-${model.protocol}`, model, '你好');
    assert.deepEqual([...current.boundTools].sort(), [...baseline.boundTools].sort());
    assert.equal(current.modelCalls, 1);
    assert.equal(current.toolCalls.length, 0);
    assert.deepEqual(
      current.calls[0].input.tools.map((tool) => tool.id),
      ['tools.load', 'agent.plan', 'session.question']
    );
    assert.ok(baseline.calls[0].input.tools.length > 30);
    assert.ok(baseline.toolCalls.some((tool) => tool.name === 'agent.finish'));
    assert.ok(current.usage.promptTokens < baseline.usage.promptTokens);
  }
  phase = 'prepare-complex';
  const project = (
    await request('POST', '/api/v1/projects', {
      name: '销售分析隔离验收',
      commandKey: 'sales-project'
    })
  ).project;
  const csv =
    'order_id,region,amount,status\nO-001,east,120,completed\nO-002,east,80,completed\nO-003,south,200,completed\nO-004,south,50,canceled\nO-005,north,150,completed\nO-006,north,100,completed\nO-007,east,30,canceled\nO-008,south,60,completed\n';
  await request('POST', `/api/v1/projects/${project.id}/files/write`, {
    path: 'sales.csv',
    content: csv,
    expectedVersion: 0
  });
  const complex = await runRound(
    'complex-claude',
    models[0],
    '请完成当前项目的销售分析交付：先制定并维护多阶段计划，然后读取项目中的 sales.csv，只统计 completed 订单，排除 canceled。生成 summary.json（字段为 completedCount、canceledCount、totalAmount、regionTotals，regionTotals 为地区到金额的对象）和中文 report.md（列出地区金额、取消订单处理和总额）。保存后重新读取这两个文件，核对它们与源数据一致，再完成任务并给出简短结论。不要修改源文件。',
    { projectId: project.id }
  );
  const summaryFile = await request(
    'GET',
    `/api/v1/projects/${project.id}/files/entry?path=summary.json`
  );
  const reportFile = await request(
    'GET',
    `/api/v1/projects/${project.id}/files/entry?path=report.md`
  );
  const sourceFile = await request(
    'GET',
    `/api/v1/projects/${project.id}/files/entry?path=sales.csv`
  );
  report.artifacts = { summaryFile, reportFile, sourceFile };
  persist();
  const summary = JSON.parse(summaryFile.text);
  assert.deepEqual(summary, {
    completedCount: 6,
    canceledCount: 2,
    totalAmount: 710,
    regionTotals: { east: 200, north: 250, south: 260 }
  });
  assert.equal(sourceFile.text, csv);
  for (const amount of ['200', '250', '260', '710']) assert.ok(reportFile.text.includes(amount));
  const successfulTools = complex.calls.filter(
    (call) => call.kind === 'tool' && call.status === 'succeeded'
  );
  assert.ok(
    successfulTools.some(
      (call) =>
        call.capability_id === 'tools.load' &&
        call.result?.loadedTools?.includes('workspace.files.read')
    )
  );
  assert.ok(successfulTools.some((call) => call.capability_id === 'agent.plan'));
  for (const path of ['summary.json', 'report.md']) {
    const write = successfulTools.find(
      (call) => call.capability_id === 'workspace.files.write' && call.input.path === path
    );
    const read = successfulTools.find(
      (call) =>
        call.capability_id === 'workspace.files.read' &&
        call.input.path === path &&
        call.created_at > write?.created_at
    );
    assert.ok(write && read, `Committed ${path} must be read back by the model`);
  }
  const finish = successfulTools.find((call) => call.capability_id === 'agent.finish');
  assert.ok(finish && finish.result.status === 'completed');
  assert.ok(
    complex.driverState.plan.length >= 2 &&
      complex.driverState.plan.every((step) => step.status === 'completed')
  );
  assert.ok(
    complex.calls
      .filter((call) => call.kind === 'tool' && call.input.round === finish.input.round)
      .every((call) => ['agent.finish', 'agent.plan'].includes(call.capability_id))
  );
  report.assertions = {
    greetingSingleCall: process.argv.includes('--complex-only') ? 'not-run' : true,
    sameCatalogComparison: process.argv.includes('--complex-only') ? 'not-run' : true,
    onDemandDiscovery: true,
    realFileWrites: true,
    readbackVerified: true,
    independentTotals: true,
    sourceUnchanged: true,
    completedPlan: true,
    finishAfterWork: true
  };
  report.passed = true;
  persist();
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  persist();
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await close();
}
