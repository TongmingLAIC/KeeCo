// Agent studio browser acceptance. Personal account, isolated schema/cookie/files.
// T9 agent-development seeding: captures a model publication revision, pins a
// runnable draft agent to it (the client factory's exact spec shape), and
// drives ONE real debug conversation through the debug-snapshot → session
// submit chain, so the browser walk opens with genuine 调试历史 instead
// of an empty studio.
import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../../apps/api/dist/app.js';
const verify = process.argv.includes('--verify');
const supervised = process.argv.includes('--supervised');
const fixtureIndex = process.argv.indexOf('--definition-fixture');
const fixturePath = fixtureIndex < 0 ? null : process.argv[fixtureIndex + 1];
if (fixtureIndex >= 0 && (!fixturePath || fixturePath.startsWith('--')))
  throw Error('--definition-fixture requires a bundled client factory path');
const sandboxConfigIndex = process.argv.indexOf('--opensandbox-config');
const sandboxConfigPath = sandboxConfigIndex < 0 ? null : process.argv[sandboxConfigIndex + 1];
if (sandboxConfigIndex >= 0 && (!sandboxConfigPath || sandboxConfigPath.startsWith('--')))
  throw Error('--opensandbox-config requires a private YAML config path');
const opensandbox = sandboxConfigPath ? (await loadConfig(sandboxConfigPath)).opensandbox : null;
if (sandboxConfigPath && !opensandbox) throw Error('OpenSandbox configuration required');
const port = 4322;
const schema = 'agent_studio_browser_' + randomBytes(8).toString('hex');
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-agent-studio-browser-'));
const realModelIndex = process.argv.indexOf('--real-model');
const realModel = realModelIndex < 0 ? undefined : process.argv[realModelIndex + 1];
if (realModelIndex >= 0 && (!realModel || realModel.startsWith('--')))
  throw Error('--real-model requires an exact configured shared model ID');
const proxyToken = randomBytes(32).toString('hex');
const { AbortController, AbortSignal, fetch, setTimeout } = globalThis;
let pool, app, closing, sourcePool, liveCall, liveBinding;
const sourcePrincipal = { tenantId: 'local', userId: newEntityId() };
let modelRequests = 0;
const model = createServer((request, response) => {
  void serveModel(request, response).catch((error) => {
    console.error('Isolated model fixture failed:', error.message);
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: { code: 'isolated_model_unavailable', message: 'Model request failed' }
      })
    );
  });
});
async function serveModel(request, response) {
  if (
    request.headers.authorization !== 'Bearer ' + proxyToken ||
    request.url !== '/v1/chat/completions'
  ) {
    response.writeHead(403);
    response.end();
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (
    modelRequests >= (liveCall ? 8 : 24) ||
    (liveCall && body.model !== realModel) ||
    Buffer.concat(chunks).byteLength > 65536
  ) {
    response.writeHead(429);
    response.end();
    return;
  }
  modelRequests += 1;
  if (liveCall) {
    const cancellation = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) cancellation.abort();
    });
    const result = await liveCall({
      ...sourcePrincipal,
      modelIdentifier: realModel,
      request: {
        protocol: 'openai.chat',
        operation: 'inference',
        body: { ...body, model: realModel, max_tokens: 512 },
        signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(45000)])
      }
    });
    response.writeHead(result.status, {
      'content-type': result.headers['content-type'] ?? 'application/json'
    });
    for await (const chunk of result.body) response.write(chunk);
    response.end();
    return;
  }
  const content = '隔离调试成功：已收到当前提示词和测试问题。';
  // Deterministic model drives the actual tool loop against real Docker.
  const previousTools = (body.messages ?? []).filter((message) => message.role === 'tool');
  const toolNamed = (id) =>
    body.tools?.find(
      (tool) =>
        tool.function?.name === id ||
        tool.function?.name?.replaceAll('_', '.').endsWith(id.replaceAll('_', '.'))
    )?.function;
  const sandboxSteps = [
    [
      'sandbox.write_file',
      { path: '/workspace/result.txt', content: 'keeco-opensandbox-verified' }
    ],
    [
      'sandbox.exec',
      {
        command:
          "python -c \"from pathlib import Path; p=Path('/workspace/result.txt'); assert p.read_text() == 'keeco-opensandbox-verified'; print(p.read_text()); assert not Path('/var/run/docker.sock').exists(); assert not Path('/app/config/test.yaml').exists()\""
      }
    ],
    ['sandbox.read_file', { path: '/workspace/result.txt' }],
    [
      'sandbox.exec',
      {
        command:
          "python -c \"import socket; s=socket.socket(); s.settimeout(1); result=s.connect_ex(('1.1.1.1',443)); assert result != 0, 'egress bypass'; print('network-denied')\""
      }
    ]
  ];
  const step = opensandbox && !liveCall ? sandboxSteps[previousTools.length] : null;
  let sandboxTool;
  if (step) {
    sandboxTool = toolNamed(step[0]);
    if (!sandboxTool)
      throw Error(
        'Sandbox tool missing: ' +
          step[0] +
          ' available=' +
          JSON.stringify(body.tools?.map((tool) => tool.function?.name))
      );
  }
  if (opensandbox && !liveCall && !step) {
    const evidence = JSON.stringify(previousTools);
    if (
      !evidence.includes('keeco-opensandbox-verified') ||
      !evidence.includes('network-denied') ||
      evidence.includes('sandbox_execution_failed')
    )
      throw Error('Missing actual sandbox execution evidence');
  }
  const finishTool = body.tools?.find((tool) =>
    tool.function?.description?.startsWith('Finalize this request')
  )?.function;
  const toolCalls = sandboxTool
    ? [
        {
          index: 0,
          id: 'sandbox-call-' + previousTools.length,
          type: 'function',
          function: { name: sandboxTool.name, arguments: JSON.stringify(step[1]) }
        }
      ]
    : finishTool
      ? [
          {
            index: 0,
            id: 'fixture-finish-call',
            type: 'function',
            function: {
              name: finishTool.name,
              arguments: JSON.stringify({ status: 'completed', summary: content })
            }
          }
        ]
      : undefined;
  const message = toolCalls
    ? { role: 'assistant', tool_calls: toolCalls }
    : { role: 'assistant', content };
  const finishReason = toolCalls ? 'tool_calls' : 'stop';
  if (body.stream) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture-completion',
          object: 'chat.completion.chunk',
          model: 'studio-fixture',
          choices: [{ index: 0, delta: message, finish_reason: null }]
        }) +
        '\n\n'
    );
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture-completion',
          object: 'chat.completion.chunk',
          model: 'studio-fixture',
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
        }) +
        '\n\n'
    );
    response.end('data: [DONE]\n\n');
  } else {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'fixture-completion',
        model: 'studio-fixture',
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
      })
    );
  }
}
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (pool) await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      } finally {
        await pool?.end();
        if (sourcePool) {
          await sourcePool.query('ROLLBACK');
          await sourcePool.end();
        }
        model.closeAllConnections();
        if (model.listening) await new Promise((done) => model.close(done));
        rmSync(directory, { recursive: true, force: true });
        console.log(JSON.stringify({ cleaned: true, schema, modelRequests }));
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  if (realModel) {
    const source = await loadConfig('config/local.yaml');
    if (!source.database || !source.secrets) throw Error('Configured model catalog required');
    sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
    await sourcePool.query('BEGIN READ ONLY');
    const store = new SqlModelCatalogStore(postgresEngine(sourcePool, { detached: true }), {
      preferences: { owner: 'account' }
    });
    const policy = new TenantScopeModelAccessPolicy(store);
    liveBinding = await resolveAuthorizedModel(
      store,
      policy,
      sourcePrincipal,
      realModel,
      'openai.chat'
    );
    if (
      liveBinding.model.ownerUserId !== null ||
      liveBinding.provider.ownerUserId !== null ||
      liveBinding.provider.spendLimitMicros !== null
    )
      throw Error('This opt-in acceptance only supports uncapped shared models');
    liveCall = createNativeModelCall({
      store,
      policy,
      credentials: new ProviderCredentialResolver(new SecretsBox(source.secrets))
    });
  }
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    server: { host: '127.0.0.1', port },
    artifacts: { directory },
    identity: { cookieName: 'keeco_' + schema },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' },
    ...(opensandbox ? { opensandbox } : {})
  });
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  if (supervised) {
    const filename = resolve(directory, 'api.json');
    writeFileSync(filename, JSON.stringify(config), { mode: 0o600 });
    const child = spawn(process.execPath, ['apps/api/dist/index.js', '--config', filename], {
      stdio: 'inherit'
    });
    const exited = new Promise((done) => child.once('exit', done));
    app = {
      async close() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        await exited;
      },
      async listen() {},
      async inject({ method, url, headers = {}, payload }) {
        const response = await fetch('http://127.0.0.1:' + port + url, {
          method,
          headers: {
            ...headers,
            ...(payload === undefined ? {} : { 'content-type': 'application/json' })
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await response.text();
        return {
          statusCode: response.status,
          headers: { 'set-cookie': response.headers.getSetCookie() },
          body,
          json: () => JSON.parse(body)
        };
      }
    };
    let ready = false;
    for (let attempt = 0; attempt < 120 && !ready; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw Error('Supervised API exited');
      try {
        ready = (await app.inject({ method: 'GET', url: '/health/ready' })).statusCode === 200;
      } catch {
        /* Startup has not bound the socket yet. */
      }
      if (!ready) await new Promise((done) => setTimeout(done, 500));
    }
    if (!ready) throw Error('Supervised API readiness timed out');
  } else app = (await buildApp(config)).app;
  const email = 'agent-studio@example.test',
    password = 'Agent-studio-isolated-123';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password, displayName: '智能体页面验收' }
  });
  if (registered.statusCode !== 201) throw Error('Registration failed');
  const rawCookie = registered.headers['set-cookie'];
  const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie).split(';')[0];
  const create = async (url, payload) => {
    const result = await app.inject({ method: 'POST', url, headers: { cookie }, payload });
    if (result.statusCode >= 300) throw Error(url + ': ' + result.body);
    return result.json().data;
  };
  // Agent-platform and session routes send views directly (no {data} wrapper).
  const post = async (url, payload) => {
    const result = await app.inject({
      method: 'POST',
      url,
      headers: { cookie },
      ...(payload === undefined ? {} : { payload })
    });
    if (result.statusCode >= 300) throw Error(url + ': ' + result.body);
    return result.json();
  };
  const get = async (url) => {
    const result = await app.inject({ method: 'GET', url, headers: { cookie } });
    if (result.statusCode >= 300) throw Error(url + ': ' + result.body);
    return result.json();
  };
  const provider = await create('/api/v1/model-providers?scope=own', {
    providerKey: 'studio-fixture',
    name: '隔离调试服务',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1',
    apiKey: proxyToken
  });
  const catalogModel = await create('/api/v1/models?scope=own', {
    providerId: provider.id,
    modelId: realModel ?? 'studio-fixture',
    upstreamModelId: realModel ?? 'studio-fixture',
    name: { zh: liveBinding?.model.displayName ?? '隔离调试模型' },
    protocol: 'openai.chat'
  });
  await app.listen({ host: '127.0.0.1', port: verify ? 0 : port });
  // ---- T9 seeding: one completed debug conversation behind the same guard --
  const revision = await post(`/api/v1/models/${catalogModel.id}/publication-revisions`, {});
  // The runnable spec comes from the client factory itself (the studio's own
  // authoring shape) parameterized with the captured publication — no
  // hand-transcribed graph JSON that could drift from the real draft surface.
  const specs = JSON.parse(
    execFileSync(
      process.execPath,
      [
        ...(fixturePath
          ? [fixturePath]
          : [
              'node_modules/tsx/dist/cli.mjs',
              '--tsconfig',
              'src/client/tsconfig.json',
              'tests/fixtures/agent-definition/from-client.mjs'
            ]),
        JSON.stringify({
          key: 'studio-debug-agent',
          name: 'StudioDebugAgent',
          goal: 'Answer the acceptance question concisely.',
          modelId: realModel ?? 'studio-fixture',
          modelCatalogId: catalogModel.id,
          modelRevisionDigest: revision.revisionDigest
        })
      ],
      { encoding: 'utf8' }
    )
  );
  const agent = await post('/api/v1/agents', {
    name: 'StudioDebugAgent',
    spec: specs.runnableAgent
  });
  if (opensandbox) {
    specs.runnableAgent.executionRequirements.sandbox = true;
    specs.runnableAgent.executionRequirements.sandboxProvider = 'opensandbox';
  }
  // The deployment has a project command sandbox, not an agent execution
  // lane. A sandbox-pinned draft must remain refused with an actionable cause.
  const sandboxRefusal = await app.inject({
    method: 'POST',
    url: '/api/v1/agents/session-debug-snapshots',
    headers: { cookie },
    payload: {
      agentId: agent.id,
      spec: {
        ...specs.runnableAgent,
        executionRequirements: { ...specs.runnableAgent.executionRequirements, sandbox: true }
      }
    }
  });
  if (
    !opensandbox &&
    (sandboxRefusal.statusCode !== 422 || sandboxRefusal.json().code !== 'sandbox_unavailable')
  ) {
    throw Error('Sandbox-pinned debug must report its unavailable execution lane');
  }
  if (opensandbox && sandboxRefusal.statusCode !== 200 && sandboxRefusal.statusCode !== 201)
    throw Error('OpenSandbox debug snapshot refused: ' + sandboxRefusal.body);
  // Exercise the real app session guard, not only an isolated route plugin:
  // authenticated connector routes must resolve the same principal as Agent/Session.
  const connectorCatalog = await get('/api/v1/connectors');
  const connectorAccounts = await get('/api/v1/connections');
  if (!Array.isArray(connectorCatalog.connectors) || !Array.isArray(connectorAccounts.connections))
    throw Error('Authenticated connector catalog/accounts are unavailable');
  for (const path of ['/api/v1/connectors', '/api/v1/connections']) {
    const anonymous = await app.inject({ method: 'GET', url: path });
    if (anonymous.statusCode !== 401) throw Error('Connector route accepted an anonymous request');
  }
  const reference = await post('/api/v1/agents/session-debug-snapshots', {
    agentId: agent.id,
    spec: specs.runnableAgent
  });
  const draft = await post('/api/v1/session-drafts', {});
  const submitted = await post('/api/v1/session-inputs', {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text:
      opensandbox && realModel
        ? '请使用 sandbox.exec 执行 python -c "print(1 + 1)"，根据输出回答结果，然后完成任务。'
        : '请回答这个验收问题。',
    agentDebug: reference
  });
  // The in-process dispatch loop executes the run against the model lane; poll
  // until the session settles so the history rail opens on a COMPLETED
  // conversation. A seed that never settles (or lands non-accepted) aborts the
  // walk — it must never be papered over as readiness.
  let seeded;
  for (let attempt = 0; attempt < 120 && !seeded; attempt++) {
    await new Promise((done) => setTimeout(done, 1000));
    if (opensandbox) {
      // Exercise the existing approval API for this script's synthetic tools;
      // do not weaken the product's approval policy to make a test pass.
      const runs = await pool.query('SELECT id FROM agent_runs WHERE session_id=$1', [
        submitted.sessionId
      ]);
      for (const run of runs.rows) {
        const { approvals } = await get('/api/v1/runs/' + run.id + '/approvals');
        for (const approval of approvals.filter((item) => item.actionable)) {
          if (
            !['sandbox.exec', 'sandbox.write_file', 'sandbox.read_file'].includes(
              approval.capabilityId
            )
          )
            throw Error('Unexpected tool approval in isolated acceptance');
          await post('/api/v1/runs/' + run.id + '/approvals/' + approval.callId, {
            decision: 'approved',
            requestDigest: approval.requestDigest
          });
        }
      }
    }
    const view = await get('/api/v1/sessions/' + submitted.sessionId);
    if (view.liveRun || view.inputs.some((input) => input.status === 'queued')) continue;
    seeded = view;
  }
  if (!seeded) throw Error('Seeded debug session never settled');
  const unsettled = seeded.inputs.filter((input) => input.status !== 'processed');
  if (unsettled.length)
    throw Error('Seeded debug input not processed: ' + JSON.stringify(unsettled));
  if (verify) {
    if (modelRequests < 1) throw Error('No model invocation observed');
    const runs = await pool.query('SELECT status FROM agent_runs WHERE session_id=$1', [
      submitted.sessionId
    ]);
    if (!runs.rows.length || runs.rows.some((run) => run.status !== 'succeeded'))
      throw Error('Debug run did not succeed: ' + JSON.stringify(runs.rows));
    console.log(
      JSON.stringify({
        verified: true,
        supervised,
        scenario: opensandbox
          ? realModel
            ? 'debug-snapshot/session/real-model/opensandbox-docker/settlement'
            : 'debug-snapshot/session/model/opensandbox-docker/files/denied-egress/settlement'
          : 'debug-snapshot/session/model/settlement',
        modelRequests
      })
    );
    await close();
  } else {
    console.log(
      JSON.stringify({
        url: 'http://127.0.0.1:' + port + '/market/agent',
        email,
        password,
        schema,
        model: realModel ?? 'fixture',
        agentId: agent.id,
        debugSessionId: submitted.sessionId,
        seededModelRequests: modelRequests
      })
    );
  }
} catch (error) {
  console.error('Isolated debug acceptance failed:', error.message);
  await close();
  throw error;
}
