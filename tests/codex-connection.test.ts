import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { Context } from '@keeco/cordis';
import {
  CodexConnection,
  openExternalAgentStore,
  createCodexCordisPlugin,
  CODEX_RUN_CAPABILITY,
  type CodexConnectionConfig,
  type CodexRpcFactory
} from '@keeco/plugins/external-agents';
import { AgentRpc } from '../packages/plugins/src/modules/external-agents/rpc.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('uses an explicit Responses provider and keeps its key out of process arguments and receipts', async () => {
  const w = await world();
  const apiCredentials = { apiKey: 'owned-codex-key', baseUrl: 'https://responses.example/v1' };
  const connection = new CodexConnection({ ...w.config, apiCredentials }, w.store, w.factory);
  cleanup.push(() => connection.close());
  const result = await connection.run(w.input);
  expect(result).toMatchObject({ state: 'completed' });
  expect(w.launches[0]?.env.KEECO_CODEX_API_KEY).toBe(apiCredentials.apiKey);
  expect(w.launches[0]?.args).toContain('model_providers.keeco.wire_api="responses"');
  expect(JSON.stringify(w.launches[0]?.args)).not.toContain(apiCredentials.apiKey);
  expect(JSON.stringify(result)).not.toContain(apiCredentials.apiKey);
});
async function world(model = '') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-codex-test-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const store = await openExternalAgentStore(db);
  const launches: Parameters<CodexRpcFactory>[0][] = [];
  const factory: CodexRpcFactory = (launch) => {
    launches.push(launch);
    return new AgentRpc(
      {
        ...launch,
        command: process.execPath,
        args: [fileURLToPath(new URL('./fixtures/codex-host/server.mjs', import.meta.url))]
      },
      1000
    );
  };
  const config: CodexConnectionConfig = {
    executable: process.execPath,
    home: join(root, 'profile'),
    workspaceRoot: join(root, 'work'),
    writable: false,
    timeoutMs: 10_000,
    model
  };
  const connection = new CodexConnection(config, store, factory, {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENAI_API_KEY: 'test-must-not-inherit',
    NODE_OPTIONS: '--inspect'
  });
  cleanup.push(() => connection.close());
  const controller = new AbortController();
  const input = {
    ownerId: owner.ownerId,
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'call-1',
    prompt: 'Use only this supplied task context.',
    authorize: vi.fn(async () => {}),
    signal: controller.signal
  };
  return { root, db, store, factory, config, connection, launches, input, controller };
}

it('uses the official handshake, persists references, and deduplicates a completed call', async () => {
  const w = await world();
  const result = await w.connection.run(w.input);
  expect(result).toMatchObject({
    state: 'completed',
    output: 'isolated result',
    duplicate: false,
    memoryWrite: 'not-inferred-from-agent-output'
  });
  expect((await w.store.find(w.input.runId, w.input.callId))?.threadId).toBe('external-thread-1');
  expect((await w.connection.run(w.input)).duplicate).toBe(true);
  expect(w.launches).toHaveLength(1);
  expect(Object.keys(w.launches[0]!.env)).not.toContain('OPENAI_API_KEY');
  expect(Object.keys(w.launches[0]!.env)).not.toContain('NODE_OPTIONS');
  expect(w.launches[0]!.env.CODEX_HOME).toBe(w.config.home);
  expect(w.launches[0]!.args).toEqual(['app-server', '--listen', 'stdio://']);
});

it('accepts terminal events arriving before the turn start response', async () => {
  const w = await world('early');
  expect(await w.connection.run(w.input)).toMatchObject({
    state: 'completed',
    output: 'isolated result'
  });
});

it('answers runtime privilege escalation with decline', async () => {
  const w = await world('approval');
  expect(await w.connection.run(w.input)).toMatchObject({ state: 'completed' });
});

it('treats malformed runtime output as unknown rather than successful completion', async () => {
  const w = await world('malformed');
  await expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
});

it('retains uncertainty if process cleanup cannot be confirmed after a terminal response', async () => {
  const w = await world();
  const connection = new CodexConnection(w.config, w.store, (launch) => {
    const rpc = w.factory(launch);
    return {
      request: (method, params) => rpc.request(method, params),
      notify: (method, params) => rpc.notify(method, params),
      subscribe: (listener) => rpc.subscribe(listener),
      onFailure: (listener) => rpc.onFailure(listener),
      async close() {
        await rpc.close();
        throw new Error('cleanup unconfirmed');
      }
    };
  });
  cleanup.push(() => connection.close());
  await expect(connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
});

it('refuses a server that does not honor the requested sandbox', async () => {
  const w = await world('unsafe');
  await expect(w.connection.run(w.input)).rejects.toThrow('policy_mismatch');
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('failed');
});

it('records a broken connection as unknown and forbids blind retries or further session turns', async () => {
  const w = await world('crash');
  await expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
  await expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  await expect(w.connection.run({ ...w.input, callId: 'call-2' })).rejects.toMatchObject({
    code: 'EXTERNAL_UNKNOWN'
  });
  expect(w.launches).toHaveLength(1);
});

it('refuses changed arguments or account ownership on the same dispatch identity', async () => {
  const w = await world();
  await w.connection.run(w.input);
  await expect(w.connection.run({ ...w.input, prompt: 'different' })).rejects.toThrow(
    'call_conflict'
  );
  await expect(w.connection.run({ ...w.input, ownerId: newEntityId() })).rejects.toThrow(
    'call_conflict'
  );
});

it('requires current authorization before launching any process', async () => {
  const w = await world();
  w.input.authorize.mockRejectedValue(new Error('revoked'));
  await expect(w.connection.run(w.input)).rejects.toThrow('revoked');
  expect(w.launches).toHaveLength(0);
});

it('interrupts on cancellation and records confirmed interruption separately', async () => {
  const w = await world('hang');
  const job = w.connection.run(w.input);
  const rejected = expect(job).rejects.toThrow('interrupted');
  await vi.waitFor(async () =>
    expect((await w.store.find(w.input.runId, w.input.callId))?.turnId).toBeTruthy()
  );
  w.controller.abort();
  await rejected;
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('interrupted');
});

it('does not confuse an interrupt acknowledgement with termination', async () => {
  const w = await world('cancel-unconfirmed');
  const job = w.connection.run(w.input);
  const rejected = expect(job).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  await vi.waitFor(async () =>
    expect((await w.store.find(w.input.runId, w.input.callId))?.turnId).toBeTruthy()
  );
  w.controller.abort();
  await rejected;
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
});

it('revalidates permissions while running and interrupts revoked execution', async () => {
  const w = await world('hang');
  const job = w.connection.run(w.input);
  const rejected = expect(job).rejects.toThrow('revoked');
  await vi.waitFor(async () =>
    expect((await w.store.find(w.input.runId, w.input.callId))?.turnId).toBeTruthy()
  );
  w.input.authorize.mockRejectedValue(new Error('revoked'));
  await rejected;
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('interrupted');
});

it('fences persisted in-flight protocol facts after restart without resending', async () => {
  const w = await world();
  const id = newEntityId();
  await w.store.insert({
    ...w.input,
    id,
    digest: 'opaque',
    binding: 'test',
    state: 'dispatched',
    threadId: 'peer',
    turnId: null,
    output: null
  });
  const restarted = await openExternalAgentStore(w.db);
  expect((await restarted.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
  expect(w.launches).toHaveLength(0);
});

it('reconciles only known owned turn references and never resends the task', async () => {
  const w = await world('crash');
  await expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  // The crash may race the ACK: only a known reference can be reconciled.
  await w.store.update((await w.store.find(w.input.runId, w.input.callId))!.id, {
    turnId: 'external-turn-1'
  });
  expect(await w.connection.reconcile(w.input)).toMatchObject({
    checked: 1,
    unresolved: 0,
    retried: false
  });
  expect((await w.connection.run(w.input)).output).toBe('reconciled result');
  expect(w.launches).toHaveLength(2);
  expect(await w.connection.reconcile({ ...w.input, ownerId: newEntityId() })).toMatchObject({
    checked: 0
  });
  expect(w.launches).toHaveLength(2);
});

it('ties contributed tools and live connections to the Cordis fiber', async () => {
  const w = await world();
  const ctx = new Context();
  const fiber = ctx.plugin(
    createCodexCordisPlugin({
      config: w.config,
      store: w.store,
      factory: w.factory,
      runs: { getRun: async () => null },
      authority: { authorize: async () => w.input.ownerId }
    })
  );
  await fiber;
  const tools = ctx.codexConnection.tools;
  expect(tools.find((tool) => tool.id === CODEX_RUN_CAPABILITY)?.sideEffect).toBe(
    'external-unknown'
  );
  expect(tools.find((tool) => tool.id === CODEX_RUN_CAPABILITY)?.description).toContain(
    'DLP 未覆盖'
  );
  expect(tools.find((tool) => tool.id === CODEX_RUN_CAPABILITY)?.description).toContain(
    'DLP 未覆盖'
  );
  await fiber.dispose();
  expect(tools.every((tool) => tool.lifecycle?.active === false)).toBe(true);
});

it('refuses a plugin call whose session grant has been revoked before reaching the runtime', async () => {
  const w = await world();
  const { buildExecutionBinding } = await import('@keeco/agent-runtime');
  const principal = {
    tenantId: newEntityId(),
    workspaceId: newEntityId(),
    subject: { kind: 'user' as const, id: newEntityId() },
    source: 'http-session' as const,
    delegatedBy: null
  };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [
      { capability: CODEX_RUN_CAPABILITY, capabilityVersion: '1.0.0', plugin: null, operations: [] }
    ],
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 10000 },
    compilerVersion: 'test',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });
  const run = {
    id: w.input.runId,
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    status: 'running',
    binding,
    input: { principal, sessionContext: { sessionId: w.input.sessionId } }
  } as unknown as import('@keeco/agent-runtime').RunRecord;
  const authority = { authorize: vi.fn(async () => w.input.ownerId) };
  let permitted = false;
  const ctx = new Context();
  const fiber = ctx.plugin(
    createCodexCordisPlugin({
      config: w.config,
      store: w.store,
      factory: w.factory,
      runs: {
        getRun: async () => run,
        revalidateSessionRun: async () =>
          permitted ? { ok: true, run } : { ok: false, reason: 'revoked', message: 'revoked' }
      },
      authority
    })
  );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const tool = ctx.codexConnection.tools.find((item) => item.id === CODEX_RUN_CAPABILITY)!;
  await expect(
    tool.run({ prompt: 'task' }, run, w.input.signal, { callId: w.input.callId })
  ).rejects.toThrow('authorization_revoked');
  expect(authority.authorize).not.toHaveBeenCalled();
  expect(w.launches).toHaveLength(0);
  expect(tool.schema.safeParse({ prompt: 'task', executable: '/arbitrary/program' }).success).toBe(
    false
  );
  permitted = true;
  const result = await tool.run({ prompt: 'task' }, run, w.input.signal, {
    callId: w.input.callId
  });
  expect(result).toMatchObject({
    state: 'completed',
    modelContentPolicy: { dlp: 'not-covered', modelAuthority: 'external-private' }
  });
  expect(w.launches).toHaveLength(1);
});

it('refuses symlinked session workspaces before launching', async () => {
  const w = await world();
  const { mkdir } = await import('node:fs/promises');
  const parent = join(w.config.workspaceRoot, w.input.ownerId);
  await mkdir(parent, { recursive: true });
  await symlink(w.root, join(parent, w.input.sessionId));
  await expect(w.connection.run(w.input)).rejects.toThrow('symlink_refused');
  expect(w.launches).toHaveLength(0);
});

it('cannot resume an arbitrary native thread without a project grant and native configuration', async () => {
  const w = await world();
  await expect(w.connection.run({ ...w.input, nativeSessionRef: 'external-ref' })).rejects.toThrow(
    'native_session_authorization_required'
  );
  expect(w.launches).toHaveLength(0);
});

it('persists stable presentation identities, does not duplicate completed dispatch, and repairs unfinished facts on restart', async () => {
  const w = await world();
  const presented = vi.fn(async () => {});
  await w.connection.run({ ...w.input, present: presented });
  const first = await w.store.activities(w.input.sessionId);
  expect(first).toHaveLength(2);
  expect(first.filter((item) => item.value.kind === 'turn')).toMatchObject([
    { value: { status: 'succeeded' } }
  ]);
  const message = first.find((item) => item.value.kind === 'message')!;
  expect(message.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(message.value).toMatchObject({
    kind: 'message',
    status: 'succeeded',
    text: 'isolated result'
  });
  await w.connection.run({ ...w.input, present: presented });
  expect(await w.store.activities(w.input.sessionId)).toEqual(first);
  expect(await w.store.activities(newEntityId())).toEqual([]);
  const pending = await w.store.saveActivity(w.input.sessionId, message.externalCallId, {
    ...message.value,
    itemRef: 'unfinished',
    kind: 'tool',
    status: 'running',
    output: 'partial'
  });
  const restarted = await openExternalAgentStore(w.db);
  expect(
    (await restarted.activities(w.input.sessionId)).find((x) => x.id === pending.id)
  ).toMatchObject({
    revision: pending.revision + 1,
    value: { status: 'unknown', output: 'partial' }
  });
});

it('publishes before terminal completion and converges duplicate and late events to one final message', async () => {
  const w = await world('presentation');
  const updates: import('@keeco/plugins/external-agents').StoredExternalActivity[] = [];
  let settled = false;
  const job = w.connection.run({
    ...w.input,
    present: async (value) => {
      updates.push(value);
    }
  });
  void job.then(() => {
    settled = true;
  });
  await vi.waitFor(
    () => {
      expect(updates.some((x) => x.value.kind === 'plan')).toBe(true);
      expect(updates.some((x) => x.value.itemRef === 'cmd' && x.value.status === 'running')).toBe(
        true
      );
    },
    { timeout: 3000 }
  );
  expect(settled).toBe(false);
  const partial = await w.store.activities(w.input.sessionId);
  expect(partial.find((x) => x.value.itemRef === 'cmd')?.value.status).toBe('running');
  const result = await job;
  expect(result.output).toBe('隔离验收完成，工作步骤和工具活动已保存。');
  const final = await w.store.activities(w.input.sessionId);
  expect(final.filter((x) => x.value.itemRef === 'final')).toHaveLength(1);
  expect(
    final.find((x) => x.value.kind === 'plan')?.value.steps?.every((x) => x.status === 'completed')
  ).toBe(true);
  expect(final.filter((x) => x.value.kind === 'tool')).toHaveLength(3);
  expect(final.some((x) => x.value.kind === 'input')).toBe(false);
  expect(JSON.stringify(final)).not.toContain('不应重复');
}, 15000);

it.each(['presentation-cancel', 'presentation-crash'])(
  'preserves partial presentation after %s',
  async (model) => {
    const w = await world(model);
    const job = w.connection.run(w.input);
    const failure = expect(job).rejects.toThrow();
    if (model === 'presentation-cancel') {
      await vi.waitFor(
        async () =>
          expect(
            (await w.store.activities(w.input.sessionId)).some((x) => x.value.kind === 'plan')
          ).toBe(true),
        { timeout: 3000 }
      );
      w.controller.abort();
    }
    await failure;
    const saved = await w.store.activities(w.input.sessionId);
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.every((x) => x.value.status !== 'running')).toBe(true);
    expect(
      saved.some(
        (x) => x.value.status === (model === 'presentation-cancel' ? 'canceled' : 'unknown')
      )
    ).toBe(true);
  }
);
