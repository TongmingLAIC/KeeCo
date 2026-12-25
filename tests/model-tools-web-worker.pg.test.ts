import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { PgRunStore } from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { AccountParticipationService } from '@keeco/identity';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { PgSessionAdmission, SessionService, pgSessionStore } from '@keeco/plugins/sessions';
import { createPool } from '@keeco/storage';
import { afterEach, expect, it } from 'vitest';
import { createSessionGuard, readSessionToken } from '../apps/api/src/session-auth.js';
import { accountCookie, accountWorld } from './helpers/account-world.js';

const capabilities = ['model.media', 'model.embed'];
const retired = ['session.model.media', 'session.model.embed', 'session.continuation'];
const isRetired = (name: string) => /^session[._](?:model(?:[._]|$)|continuation$)/.test(name);
const wireName = (name: string) => name.replaceAll('.', '_');
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6xkAAAAASUVORK5CYII=';
const imageArgs = {
  model: 'model-tool-fixture/image',
  protocol: 'openai.images.generations',
  parameters: { prompt: 'isolated pixel' }
};
const embedArgs = { model: 'model-tool-fixture/embed', input: 'isolated embedding' };
const vector = [0.25, 0.5];
const completedText = 'Isolated model tools completed.';
const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function modelProvider(spelling: 'dotted' | 'wire') {
  const requests: { path: string; body: object }[] = [];
  const advertised = new Set<string>();
  const oldCalls = retired.map((name, index) => ({
    id: 'retired-' + index,
    name: spelling === 'wire' ? wireName(name) : name,
    // Supply valid former arguments for the model tools to distinguish an
    // unknown-tool refusal from a schema rejection.
    args: [imageArgs, embedArgs, {}][index]!
  }));
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    const path = request.url ?? '';
    if (path === '/v1/images/generations' || path === '/v1/embeddings') {
      requests.push({ path, body });
      if (path.endsWith('/embeddings'))
        return json({
          object: 'list',
          model: 'embed',
          data: [{ object: 'embedding', index: 0, embedding: vector }],
          usage: { prompt_tokens: 2, total_tokens: 2 }
        });
      return json({ data: [{ b64_json: png }] });
    }
    if (path !== '/v1/chat/completions') return json({ error: 'Unexpected model route' }, 404);

    const offered = new Set<string>(
      body.tools?.map((entry: { function: { name: string } }) => entry.function.name)
    );
    for (const name of offered) advertised.add(name);
    const messages: { role: string; tool_call_id?: string }[] = body.messages ?? [];
    const replied = new Set(
      messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
    );
    const available = (name: string) => [wireName(name), name].find((id) => offered.has(id));
    const call = (id: string, name: string, args: object) => ({
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) }
    });
    let calls: ReturnType<typeof call>[] = [];
    if (!replied.has('discovery')) {
      const discovery = available('tools.load');
      if (!discovery) return json({ error: 'tools.load missing' }, 400);
      calls = [call('discovery', discovery, { module: 'model-routing', names: capabilities })];
    } else if (!oldCalls.every(({ id }) => replied.has(id))) {
      calls = oldCalls.map(({ id, name, args }) => call(id, name, args));
    } else if (!replied.has('image') || !replied.has('embed')) {
      const image = available('model.media');
      const embed = available('model.embed');
      if (!image || !embed) return json({ error: 'Discovered model tools missing' }, 400);
      calls = [call('image', image, imageArgs), call('embed', embed, embedArgs)];
    }
    const finish = calls.length ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
    if (!body.stream) {
      return json({
        choices: [
          {
            finish_reason: finish,
            message: calls.length
              ? { role: 'assistant', tool_calls: calls }
              : { role: 'assistant', content: completedText }
          }
        ],
        usage
      });
    }
    const delta = calls.length
      ? { tool_calls: calls.map((entry, index) => ({ index, ...entry })) }
      : { content: completedText };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n` +
        'data: [DONE]\n\n'
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    advertised,
    oldCalls,
    requests
  };
}

type World = Awaited<ReturnType<typeof accountWorld>>;

async function admitWorkerSession(
  world: World,
  cookie: string,
  submission: { kind: 'advance'; text: string; modelId: string }
) {
  const runs = world.built.runtime.context.agentRuns.runs;
  const runStore = world.built.runStore!;
  const { identity, config, accounts } = world;
  const participation = new AccountParticipationService(world.pool);
  const guard = createSessionGuard({
    identity,
    accounts,
    participation,
    cookieName: config.identity.cookieName
  });
  const principal = await guard.resolve(readSessionToken(cookie, config.identity.cookieName)!);
  expect(principal?.accountAuthentication).toBeDefined();
  const scope = { tenantId: principal!.user.tenantId, workspaceId: config.runtime.workspaceId };
  const actor = {
    type: 'human' as const,
    id: principal!.user.id,
    authorityCeiling: { ...scope, accountAuthentication: principal!.accountAuthentication }
  };
  const pool = createPool(config.database!, () => {}, config.runtime.authority);
  cleanup.push(() => pool.end());
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  // Ordinary Web turns also bind Web-only tools. Submit through the real
  // Session and Run admission ports with a tool scope the standalone lane serves.
  const session = new SessionService({
    store,
    admission,
    execution: createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs,
      runStore,
      session: { store, admission },
      workspaceId: scope.workspaceId,
      nativeTools: ['tools.load', ...capabilities],
      serviceToolScope: (_input, tools) => ({ kind: 'restricted', tools })
    }),
    kick: () => {}
  });
  await runs.quiesce();
  const draft = await session.createDraft(scope.tenantId, actor);
  const submitted = await session.submit(scope, actor, {
    ...submission,
    submissionToken: draft.submissionToken
  });
  if (!submitted.ok) throw new Error(JSON.stringify(submitted));
  return submitted.sessionId;
}

async function startWorker(world: World, workerId: string) {
  const configPath = join(world.directory, 'worker.json');
  await writeFile(
    configPath,
    JSON.stringify({
      ...world.config,
      runtime: { ...world.config.runtime, workerId }
    }),
    { mode: 0o600 }
  );
  const child = spawn(process.execPath, [
    resolve('tests/fixtures/loopback-worker.mjs'),
    configPath
  ]);
  let output = '';
  let spawnError: Error | undefined;
  child.on('error', (error) => (spawnError = error));
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => (output = (output + chunk).slice(-5000)));
  cleanup.push(async () => {
    if (spawnError || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((done) => {
      child.once('exit', () => done());
      child.kill('SIGKILL');
    });
  });
  return () => {
    if (spawnError || child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Independent Worker exited: ${spawnError?.message ?? output}`);
  };
}

type CapabilitySetting = {
  id: string;
  enabled: boolean;
  settingsRevision: number;
  definitionDigest: string;
};

const test = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? it
  : it.skip;

test.each(['web', 'worker'] as const)(
  '%s discovers, authorizes and executes model-routing tools and refuses retired Session tool names',
  async (host) => {
    const provider = await modelProvider(host === 'web' ? 'dotted' : 'wire');
    const world = await accountWorld(
      cleanup,
      `model_tools_${host}`,
      {
        secrets: { masterKey: randomBytes(32).toString('base64') },
        runtime: { authority: 'isolated-model-tool-tests', leaseTtlMs: 2000 }
      },
      { modelProviderFetch: createModelProviderFetch({ allowPrivate: true }) }
    );
    const registration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `model-tools-${host}@example.test`, password: 'Isolated-model-tools-123' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const cookie = accountCookie(registration);
    const headers = { cookie, origin: 'http://localhost', host: 'localhost' };
    const call = async (url: string, payload?: object, status = 200) => {
      const response = await world.app.inject({
        method: payload ? 'POST' : 'GET',
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };
    const modelProviderId = (
      await call(
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'model-tool-fixture',
          name: 'Isolated model tools fixture',
          baseUrl: provider.baseUrl,
          apiKey: 'fixture-only'
        },
        201
      )
    ).data.id;
    let chatId = '';
    for (const [name, protocol] of [
      ['chat', 'openai.chat'],
      ['image', 'openai.images.generations'],
      ['embed', 'openai.embeddings']
    ]) {
      const model = await call(
        '/api/v1/models?scope=own',
        { providerId: modelProviderId, name, modelId: name, upstreamModelId: name, protocol },
        201
      );
      if (name === 'chat') chatId = model.data.id;
    }

    const settings = async () => {
      const result = await call('/api/v1/account/permission-activity');
      const entries = result.capabilities as CapabilitySetting[];
      expect(entries.some(({ id }) => isRetired(id))).toBe(false);
      return entries.filter(({ id }) => capabilities.includes(id));
    };
    const current = await settings();
    expect(current.map(({ id }) => id).sort()).toEqual([...capabilities].sort());
    expect(current.map(({ enabled }) => enabled)).toEqual([false, false]);

    const submission = {
      kind: 'advance' as const,
      text: 'Discover and run the isolated model routing tools.',
      modelId: chatId
    };
    const workerId = 'isolated-model-tools-worker';
    let assertWorkerRunning = () => {};
    let sessionId: string;
    if (host === 'web') {
      const draft = await call('/api/v1/session-drafts', {}, 201);
      const submitted = await call(
        '/api/v1/session-inputs',
        { ...submission, submissionToken: draft.submissionToken },
        202
      );
      sessionId = submitted.sessionId;
    } else {
      sessionId = await admitWorkerSession(world, cookie, submission);
      expect(provider.advertised.size).toBe(0);
      assertWorkerRunning = await startWorker(world, workerId);
    }

    const ledger = new PgRunStore(world.pool);
    let runId: string | undefined;
    const loadRun = async () => {
      assertWorkerRunning();
      runId ??= (
        await world.pool.query<{ main_run_id: string }>(
          'SELECT main_run_id FROM sessions WHERE id=$1',
          [sessionId]
        )
      ).rows[0]?.main_run_id;
      return runId ? ledger.getRun(runId) : null;
    };
    await expect
      .poll(
        async () => {
          const run = await loadRun();
          if (run?.status === 'failed') throw new Error(JSON.stringify(run.failure));
          if (!run || run.status !== 'running') return run?.status;
          const calls = await ledger.listCalls(run.id);
          return calls.map((entry) => ({
            capability: entry.capabilityId,
            status: entry.status,
            approval: entry.approval?.status,
            error: entry.error
          }));
        },
        { timeout: 25_000, interval: 75 }
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ capability: 'model.media', approval: 'pending' })
        ])
      );
    const pending = (await ledger.listCalls(runId!)).filter(
      (entry) => entry.approval?.status === 'pending'
    );
    expect(pending.map((entry) => entry.capabilityId)).toEqual(['model.media']);
    expect(provider.requests.map(({ path }) => path)).not.toContain('/v1/images/generations');
    await call(`/api/v1/runs/${runId}/approvals/${pending[0]!.id}`, {
      requestDigest: pending[0]!.approval!.requestDigest,
      decision: 'approved'
    });
    await expect
      .poll(
        async () => {
          const run = await loadRun();
          return run?.failure ?? run?.status;
        },
        { timeout: 20_000, interval: 75 }
      )
      .toBe('succeeded');
    const run = (await loadRun())!;
    expect(run.output).toContain(completedText);
    expect(run.binding?.tools.some(({ capability }) => isRetired(capability))).toBe(false);
    expect([...provider.advertised].some(isRetired)).toBe(false);
    for (const capability of capabilities)
      expect(provider.advertised.has(wireName(capability))).toBe(true);

    const calls = await ledger.listCalls(run.id);
    const byWireId = new Map(calls.map((entry) => [entry.input.toolCallId, entry]));
    expect(byWireId.get('discovery')).toMatchObject({
      capabilityId: 'tools.load',
      status: 'succeeded'
    });
    expect([...(byWireId.get('discovery')!.result!.loadedTools as string[])].sort()).toEqual(
      [...capabilities].sort()
    );
    const retiredIds = provider.oldCalls.map(({ id, name }) => {
      const entry = byWireId.get(id);
      expect(entry).toMatchObject({
        capabilityId: name,
        status: 'failed',
        attemptCount: 0,
        approval: null,
        error: { code: 'tool_not_allowed' }
      });
      return entry!.id;
    });
    const sideEffects = await world.pool.query(
      `SELECT 'dispatch' AS kind FROM agent_outbox WHERE run_id=$1 AND call_id=ANY($2)
       UNION ALL SELECT 'attempt' FROM agent_attempts WHERE run_id=$1 AND call_id=ANY($2)
       UNION ALL SELECT 'approval event' FROM agent_run_events
         WHERE run_id=$1 AND type LIKE 'call.approval_%' AND payload->>'callId'=ANY($2)
       UNION ALL SELECT 'native approval' FROM agent_run_tool_approvals
         WHERE run_id=$1 AND (call_id=ANY($2) OR call_id=ANY($3) OR tool_name=ANY($4))`,
      [
        run.id,
        retiredIds,
        provider.oldCalls.map(({ id }) => id),
        [...retired, ...retired.map(wireName)]
      ]
    );
    expect(sideEffects.rows).toEqual([]);
    const image = byWireId.get('image');
    const embed = byWireId.get('embed');
    expect(image).toMatchObject({
      capabilityId: 'model.media',
      status: 'succeeded',
      attemptCount: 1,
      approval: { status: 'approved' },
      result: { data: [{ mediaIndex: 0 }] }
    });
    expect(embed).toMatchObject({
      capabilityId: 'model.embed',
      status: 'succeeded',
      attemptCount: 1
    });
    expect(embed?.result).toMatchObject({
      data: [{ index: 0, embedding: vector }],
      usage: { inputTokens: 2, totalTokens: 2 }
    });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests).toEqual(
      expect.arrayContaining([
        {
          path: '/v1/images/generations',
          body: expect.objectContaining({ model: 'image', prompt: imageArgs.parameters.prompt })
        },
        {
          path: '/v1/embeddings',
          body: expect.objectContaining({ model: 'embed', input: embedArgs.input })
        }
      ])
    );
    const parts = image!.result!.modelContentParts as {
      type: string;
      source: { attachmentId: string; mediaType: string };
    }[];
    expect(parts).toEqual([
      expect.objectContaining({
        type: 'image',
        source: expect.objectContaining({
          attachmentId: expect.any(String),
          mediaType: 'image/png'
        })
      })
    ]);
    expect(JSON.stringify(image?.result)).not.toContain(png);
    const download = await world.app.inject({
      url: `/api/v1/agent-attachments/download?attachmentId=${parts[0]!.source.attachmentId}`,
      headers
    });
    expect(download.statusCode, download.body).toBe(200);
    expect(download.rawPayload).toEqual(Buffer.from(png, 'base64'));

    if (host === 'worker') {
      const claims = await world.pool.query(
        'SELECT call_id, claimed_by FROM agent_outbox WHERE run_id=$1 AND call_id=ANY($2)',
        [run.id, ['discovery', 'image', 'embed'].map((id) => byWireId.get(id)!.id)]
      );
      expect(claims.rows).toHaveLength(3);
      expect(claims.rows.map((entry) => entry.claimed_by)).toEqual([workerId, workerId, workerId]);
    }
  },
  70_000
);
